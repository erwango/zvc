# SPDX-FileCopyrightText: 2026 Erwan Gouriou
# SPDX-License-Identifier: Apache-2.0

"""Bounded GitHub search, with a resumable local cache and explicit API failures."""

import json
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path

SEARCH = """
query($query:String!, $cursor:String) {
  search(query:$query, type:ISSUE, first:25, after:$cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number mergedAt baseRefName mergeCommit { oid } commits { totalCount }
      }
    }
  }
}
"""


def atomic_json(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(data, separators=(",", ":")) + "\n", encoding="utf-8")
    temporary.replace(path)


def graphql(document: str, **variables: object) -> dict:
    payload = {"query": document, "variables": variables}
    for attempt in range(4):
        result = subprocess.run(
            ["gh", "api", "graphql", "--input", "-"],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode == 0:
            response = json.loads(result.stdout)
            if response.get("errors"):
                raise RuntimeError(f"GitHub GraphQL errors: {response['errors']}")
            return response["data"]
        transient = any(
            text in result.stderr.lower()
            for text in (
                "502", "503", "504", "secondary rate", "timeout", "timed out",
                "unexpected end of json input", "connection reset", "tls handshake",
                "deadline exceeded",
            )
        )
        if not transient or attempt == 3:
            raise RuntimeError(f"GitHub API failed: {result.stderr.strip()}")
        delay = 15 * (attempt + 1)
        print(f"Transient GitHub error; retrying in {delay}s: {result.stderr.strip()}", flush=True)
        time.sleep(delay)
    raise AssertionError("unreachable")


def search_window(start: datetime, end: datetime) -> list[dict]:
    # GitHub's range endpoints are inclusive; split with a one-second offset.
    query = (
        "repo:zephyrproject-rtos/zephyr is:pr is:merged base:main sort:created-asc "
        f"merged:{start.strftime('%Y-%m-%dT%H:%M:%SZ')}..{end.strftime('%Y-%m-%dT%H:%M:%SZ')}"
    )
    cursor = None
    rows = []
    expected = None
    while True:
        page = graphql(SEARCH, query=query, cursor=cursor)["search"]
        if page["issueCount"] > 1000:
            midpoint = start + timedelta(seconds=int((end - start).total_seconds()) // 2)
            if midpoint >= end:
                raise RuntimeError("More than 1000 merged PRs in one second")
            return search_window(start, midpoint) + search_window(
                midpoint + timedelta(seconds=1), end
            )
        if expected is None:
            expected = page["issueCount"]
        rows.extend(page["nodes"])
        if not page["pageInfo"]["hasNextPage"]:
            break
        cursor = page["pageInfo"]["endCursor"]
        time.sleep(0.15)
    if len(rows) != expected:
        raise RuntimeError(
            f"Search changed during collection: expected {expected}, got {len(rows)}"
        )
    return rows


def fetch_prs(cache: Path, through: datetime) -> tuple[list[dict], list[str]]:
    """Fetch complete calendar months, refreshing the open month on every run."""
    cache.mkdir(parents=True, exist_ok=True)
    start = datetime(2022, 1, 1, tzinfo=UTC)
    windows = []
    while start <= through:
        next_month = (
            start.replace(year=start.year + 1, month=1)
            if start.month == 12
            else start.replace(month=start.month + 1)
        )
        end = min(through, next_month - timedelta(seconds=1))
        windows.append((start, end, next_month))
        start = next_month

    def fetch_month(window: tuple) -> list[dict]:
        begin, end, next_month = window
        path = cache / f"{begin:%Y-%m}.json"
        if path.exists() and next_month <= through:
            cached = json.loads(path.read_text(encoding="utf-8"))
            if (
                isinstance(cached, dict) and cached["complete"]
                and cached["through"] == end.isoformat()
            ):
                return cached["rows"]
        print(f"Fetching merged PRs: {begin:%Y-%m}", flush=True)
        rows = search_window(begin, end)
        if len({row["number"] for row in rows}) != len(rows):
            raise RuntimeError(f"Duplicate PRs returned for {begin:%Y-%m}")
        atomic_json(path, {
            "schema_version": 1, "complete": next_month <= through,
            "through": end.isoformat(), "rows": rows,
        })
        return rows

    result = {}
    with ThreadPoolExecutor(max_workers=6) as executor:
        for rows in executor.map(fetch_month, windows):
            for row in rows:
                if row["baseRefName"] != "main" or row["mergedAt"] is None:
                    raise RuntimeError(f"Unexpected PR search result: {row['number']}")
                result[row["number"]] = row
    return list(result.values()), [f"{begin:%Y-%m}" for begin, _, _ in windows]


def fetch_associations(shas: set[str], path: Path) -> dict:
    """Verify ambiguous rebase ranges with GitHub's main-commit PR associations."""
    cache = json.loads(path.read_text()) if path.exists() else {}
    missing = sorted(shas - cache.keys())
    for offset in range(0, len(missing), 40):
        batch = missing[offset:offset + 40]
        fields = []
        for index, sha in enumerate(batch):
            fields.append(
                f"c{index}:object(oid:{json.dumps(sha)})"
                "{... on Commit{associatedPullRequests(first:100){"
                "pageInfo{hasNextPage} nodes{number mergedAt baseRefName}}}}"
            )
        document = (
            '{repository(owner:"zephyrproject-rtos",name:"zephyr"){'
            + " ".join(fields) + "}}"
        )
        data = graphql(document)["repository"]
        for index, sha in enumerate(batch):
            if data[f"c{index}"] is None:
                raise RuntimeError(f"GitHub cannot find upstream commit {sha}")
            associations = data[f"c{index}"]["associatedPullRequests"]
            if associations["pageInfo"]["hasNextPage"]:
                raise RuntimeError(f"More than 100 associated PRs for {sha}; cannot resolve safely")
            cache[sha] = associations["nodes"]
        atomic_json(path, cache)
        print(f"Verified PR provenance for {min(offset + 40, len(missing))} commits", flush=True)
    return cache
