# SPDX-FileCopyrightText: 2026 Erwan Gouriou
# SPDX-License-Identifier: Apache-2.0

"""Build aggregate-only dashboard data from upstream Git history and merged PRs."""

import argparse
import ast
import bisect
import hashlib
import json
import re
import subprocess
import sys
import unicodedata
from collections import Counter, defaultdict
from datetime import UTC, datetime
from email.utils import parseaddr
from pathlib import Path

import yaml

from collector.github import atomic_json, fetch_associations, fetch_prs

START = "2022-01-01T00:00:00Z"
FREQUENT_COMMIT_THRESHOLD = 8
SIGNOFF = re.compile(r"^Signed-off-by:\s*(.+)$", re.IGNORECASE | re.MULTILINE)
ROOT = Path(__file__).resolve().parent.parent


def git(repo: Path, *args: str) -> str:
    return subprocess.check_output(
        ["git", "-C", str(repo), "--no-pager", *args], text=True, encoding="utf-8"
    ).strip()


def normalized(value: str) -> str:
    return " ".join(unicodedata.normalize("NFC", value).casefold().split())


def affiliation(name: str, email: str, message: str, vendors: list[dict]) -> tuple:
    """Only use sign-offs identifying the author; never credit an added integrator."""
    signers = {
        (normalized(signer), address.casefold().strip())
        for line in SIGNOFF.findall(message)
        for signer, address in [parseaddr(line)]
        if address.count("@") == 1
    }
    matches = {address for _, address in signers if address == email.casefold().strip()}
    if not matches:
        matches = {address for signer, address in signers if signer == normalized(name)}
    if len(matches) != 1:
        return None, False
    domain = matches.pop().rsplit("@", 1)[1]
    companies = {
        vendor["id"]
        for vendor in vendors
        if any(domain == item or domain.endswith("." + item) for item in vendor["domains"])
    }
    if len(companies) > 1:
        raise ValueError(f"Domain belongs to multiple vendors: {domain}")
    return next(iter(companies), None), True


def quarter(timestamp: str | int) -> str:
    date = (
        datetime.fromtimestamp(timestamp, UTC)
        if isinstance(timestamp, int)
        else datetime.fromisoformat(timestamp.replace("Z", "+00:00")).astimezone(UTC)
    )
    return f"{date.year}-Q{(date.month - 1) // 3 + 1}"


def quarters_until(through: datetime) -> list[str]:
    result = []
    year, number = 2022, 1
    while (year, number) <= (through.year, (through.month - 1) // 3 + 1):
        result.append(f"{year}-Q{number}")
        year, number = (year + 1, 1) if number == 4 else (year, number + 1)
    return result


def complete_pr_quarters(months: list[str], through: datetime) -> list[str]:
    available = set(months)
    complete = []
    for label in quarters_until(through):
        year, number = int(label[:4]), int(label[-1])
        required = {
            f"{year}-{month:02d}"
            for month in range((number - 1) * 3 + 1, number * 3 + 1)
            if (year, month) <= (through.year, through.month)
        }
        if required <= available:
            complete.append(label)
    return complete


def upstream_matcher(repo: Path, revision: str):
    """Reuse Zephyr's matcher without importing unrelated CLI dependencies."""
    source = git(repo, "show", f"{revision}:scripts/get_maintainer.py")
    tree = ast.parse(source)
    helper = next(
        node for node in tree.body if isinstance(node, ast.FunctionDef)
        and node.name == "_get_match_fn"
    )
    namespace = {"re": re}
    code = compile(ast.Module(body=[helper], type_ignores=[]), "get_maintainer.py", "exec")
    exec(code, namespace)
    return namespace["_get_match_fn"], hashlib.sha256(source.encode()).hexdigest()


class Platforms:
    def __init__(self, config: dict, matcher):
        self.vendors = config["vendors"]
        self.names = {
            vendor["id"]: [re.compile(item, re.IGNORECASE) for item in vendor["areas"]]
            for vendor in self.vendors
        }
        self.mpu = [re.compile(item) for item in config["mpu_areas"]]
        self.matcher = matcher
        self.rules = []
        self.cache = {}
        self.areas = defaultdict(dict)
        self.valid = True
        self.invalid_snapshots = {}
        self.availability = {"all": 0, "mcu": 0}

    def load(self, contents: str, revision: str = "fixture") -> None:
        self.rules = []
        self.cache.clear()
        self.availability = {"all": 0, "mcu": 0}
        try:
            snapshot = yaml.load(contents, Loader=yaml.CSafeLoader)
        except yaml.YAMLError as error:
            self.valid = False
            self.invalid_snapshots[revision] = str(error)
            print(
                f"WARNING: Invalid historical MAINTAINERS.yml at {revision}: {error}. "
                "Platform membership is unclassified until the next valid snapshot.",
                file=sys.stderr, flush=True,
            )
            return
        self.valid = True
        for name, area in snapshot.items():
            companies = [
                company for company, expressions in self.names.items()
                if any(expression.search(name) for expression in expressions)
            ]
            if not companies:
                continue
            include = self.matcher(area.get("files"), area.get("files-regex"))
            exclude = self.matcher(area.get("files-exclude"), area.get("files-regex-exclude"))
            mpu = any(expression.search(name) for expression in self.mpu)
            for company in companies:
                self.areas[company][name] = {"name": name, "mpu": mpu}
                if include is not None:
                    self.rules.append((company, include, exclude, mpu))
                    bit = 1 << next(
                        index for index, vendor in enumerate(self.vendors)
                        if vendor["id"] == company
                    )
                    self.availability["all"] |= bit
                    if not mpu:
                        self.availability["mcu"] |= bit

    def classify(self, path: str) -> tuple[set, set]:
        if path not in self.cache:
            all_platforms, mcu = set(), set()
            for company, include, exclude, mpu in self.rules:
                if include(path) and (exclude is None or not exclude(path)):
                    all_platforms.add(company)
                    if not mpu:
                        mcu.add(company)
            self.cache[path] = all_platforms, mcu
        return self.cache[path]


def records(repo: Path, revision_range: str, mailmap_blob: str):
    command = [
        "git", "-C", str(repo), "-c", "core.bare=true",
        "-c", f"mailmap.blob={mailmap_blob}", "-c", "mailmap.file=/dev/null",
        "--no-pager", "log", "--reverse", "--first-parent",
        "--no-merges", f"--since-as-filter={START}", "--no-renames",
        "--format=%x1e%H%x00%ct%x00%an%x00%ae%x00%aE%x00%B%x00",
        "--name-only", "-z", revision_range,
    ]
    with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
        pending = b""
        while chunk := process.stdout.read(1024 * 1024):
            parts = (pending + chunk).split(b"\x1e")
            pending = parts.pop()
            for part in parts:
                if part.strip(b"\n\0"):
                    yield decode_record(part)
        if pending.strip(b"\n\0"):
            yield decode_record(pending)
        if process.wait() != 0:
            raise RuntimeError(f"Git history walk failed: {process.returncode}")


def decode_record(record: bytes) -> dict:
    sha, timestamp, name, email, canonical, body, paths = record.split(b"\0", 6)
    return {
        "sha": sha.decode("ascii"),
        "timestamp": int(timestamp),
        "name": name.decode("utf-8", "replace"),
        "email": email.decode("utf-8", "replace"),
        "canonical": canonical.decode("utf-8", "replace"),
        "message": body.decode("utf-8", "replace"),
        "paths": [
            item.decode("utf-8", "replace")
            for item in paths.lstrip(b"\n\0").split(b"\0") if item
        ],
    }


def collect_commits(repo: Path, revision: str, config: dict, cache: Path) -> tuple:
    matcher, matcher_hash = upstream_matcher(repo, revision)
    mailmap_blob = git(repo, "rev-parse", f"{revision}:.mailmap")
    fingerprint = hashlib.sha256(
        (json.dumps(config, sort_keys=True) + matcher_hash + mailmap_blob
         + "classification-2").encode()
    ).hexdigest()
    previous = json.loads(cache.read_text()) if cache.exists() else None
    platforms = Platforms(config, matcher)
    if previous is not None and previous["fingerprint"] == fingerprint:
        ancestor = subprocess.run(
            ["git", "-C", str(repo), "merge-base", "--is-ancestor",
             previous["revision"], revision], check=False
        )
        if ancestor.returncode != 0:
            raise RuntimeError(
                "Cached history is no longer an ancestor; remove .cache/commits.json"
            )
        commits = previous["commits"]
        platforms.areas.update(previous["areas"])
        platforms.invalid_snapshots.update(previous["invalid_snapshots"])
        revision_range = f"{previous['revision']}..{revision}"
        baseline = previous["revision"]
    else:
        if previous is not None:
            print("Matcher or configuration changed; rebuilding commit cache", flush=True)
        commits = []
        revision_range = revision
        oldest = git(
            repo, "rev-list", "--first-parent", "--reverse",
            f"--since-as-filter={START}", revision
        ).splitlines()[0]
        baseline = oldest + "^"
    platforms.load(git(repo, "show", f"{baseline}:MAINTAINERS.yml"), baseline)
    for record in records(repo, revision_range, mailmap_blob):
        if "MAINTAINERS.yml" in record["paths"]:
            platforms.load(
                git(repo, "show", f"{record['sha']}:MAINTAINERS.yml"), record["sha"]
            )
        all_platforms, mcu = set(), set()
        for path in record["paths"]:
            matches, mcu_matches = platforms.classify(path)
            all_platforms.update(matches)
            mcu.update(mcu_matches)
        company, known = affiliation(
            record["name"], record["email"], record["message"], config["vendors"]
        )
        identity = record["canonical"].casefold().strip()
        identity = config["identity_aliases"].get(identity, identity)
        commits.append({
            "sha": record["sha"],
            "quarter": quarter(record["timestamp"]),
            "vendor": company,
            "known": known,
            "person": hashlib.sha256(identity.encode()).hexdigest(),
            "platform_classified": platforms.valid,
            "available": dict(platforms.availability),
            "platforms": {"all": sorted(all_platforms), "mcu": sorted(mcu)},
        })
        if len(commits) % 10000 == 0:
            print(f"Classified {len(commits):,} commits", flush=True)
    if not platforms.valid:
        raise ValueError("Current MAINTAINERS.yml is invalid; refusing to publish")
    areas = {
        company: dict(sorted(names.items())) for company, names in platforms.areas.items()
    }
    atomic_json(cache, {
        "fingerprint": fingerprint, "revision": revision, "commits": commits, "areas": areas,
        "invalid_snapshots": platforms.invalid_snapshots,
    })
    return commits, areas, platforms.invalid_snapshots


def link_prs(commits: list[dict], prs: list[dict], resolved: dict | None = None) -> tuple:
    """Resolve linear rebase merges, refusing ranges that overlap another PR endpoint."""
    positions = {commit["sha"]: index for index, commit in enumerate(commits)}
    endpoints = defaultdict(list)
    for pr in prs:
        sha = pr["mergeCommit"]["oid"] if pr["mergeCommit"] else None
        if sha in positions:
            endpoints[positions[sha]].append(pr)
    sorted_ends = sorted(endpoints)
    linked = []
    conflicts = 0
    verified = 0
    for end in sorted_ends:
        for pr in endpoints[end]:
            if resolved and pr["number"] in resolved:
                linked.append((pr, resolved[pr["number"]]))
                verified += 1
                continue
            count = pr["commits"]["totalCount"]
            start = end - count + 1
            before = bisect.bisect_left(sorted_ends, end) - 1
            overlap = before >= 0 and sorted_ends[before] >= start
            if len(endpoints[end]) != 1 or overlap:
                conflicts += 1
                continue
            if count <= 0 or start < 0:
                continue
            linked.append((pr, commits[start:end + 1]))
    return linked, {
        "merged_prs": len(prs),
        "linked_prs": len(linked),
        "unlinked_prs": len(prs) - len(linked),
        "conflicting_prs": conflicts,
        "verified_ambiguous_prs": verified,
    }


def resolve_ambiguous(commits: list[dict], prs: list[dict], cache: Path) -> dict:
    linked, _ = link_prs(commits, prs)
    numbers = {pr["number"] for pr, _ in linked}
    positions = {commit["sha"]: index for index, commit in enumerate(commits)}
    candidates = {}
    for pr in prs:
        if pr["number"] in numbers or pr["mergeCommit"] is None:
            continue
        end = positions.get(pr["mergeCommit"]["oid"])
        if end is None:
            continue
        count = pr["commits"]["totalCount"]
        if count <= 0:
            continue
        candidates[pr["number"]] = commits[max(0, end - count + 1):end + 1]
    shas = {item["sha"] for items in candidates.values() for item in items}
    associations = fetch_associations(shas, cache)
    resolved = {}
    for number, items in candidates.items():
        owned = []
        for item in items:
            merged = [
                pr for pr in associations[item["sha"]]
                if pr["mergedAt"] is not None and pr["baseRefName"] == "main"
            ]
            if merged and min(merged, key=lambda pr: (pr["mergedAt"], pr["number"]))[
                "number"
            ] == number:
                owned.append(item)
        if owned:
            resolved[number] = owned
    return resolved


def empty_contributions() -> dict:
    return {"vendor": 0, "external": 0, "unknown": 0}


def category(commit: dict, platform: str) -> str:
    if not commit["known"]:
        return "unknown"
    return "vendor" if commit["vendor"] == platform else "external"


def aggregate(
    commits: list[dict], prs: list[dict], vendors: list[dict], quarters: list,
    resolved: dict | None = None,
) -> dict:
    rows = {
        (date, vendor["id"]): {
            "quarter": date, "vendor": vendor["id"], "contributors": 0, "commits": 0, "prs": 0,
            "contributor_activity": {"active": 0, "seldom": 0},
            "platform": {
                scope: {
                    "commits": empty_contributions(), "prs": empty_contributions(),
                    "covered_history_commits": 0, "total_history_commits": 0,
                }
                for scope in ("all", "mcu")
            },
        }
        for date in quarters for vendor in vendors
    }
    people = defaultdict(set)
    activity = defaultdict(Counter)
    for commit in commits:
        if commit["quarter"] not in quarters:
            continue
        date, company = commit["quarter"], commit["vendor"]
        for index, vendor in enumerate(vendors):
            for scope in ("all", "mcu"):
                membership = rows[date, vendor["id"]]["platform"][scope]
                membership["total_history_commits"] += 1
                if commit["available"][scope] & (1 << index):
                    membership["covered_history_commits"] += 1
        if company is not None:
            rows[date, company]["commits"] += 1
            people[date, company].add(commit["person"])
            activity[date, company][commit["person"]] += 1
        for scope, platforms in commit["platforms"].items():
            for platform in platforms:
                rows[date, platform]["platform"][scope]["commits"][category(commit, platform)] += 1
    for key, identities in people.items():
        rows[key]["contributors"] = len(identities)
        active = sum(count >= FREQUENT_COMMIT_THRESHOLD for count in activity[key].values())
        rows[key]["contributor_activity"] = {
            "active": active, "seldom": len(identities) - active,
        }
    linked, coverage = link_prs(commits, prs, resolved)
    for pr, contributions in linked:
        date = quarter(pr["mergedAt"])
        if date not in quarters:
            continue
        for company in {item["vendor"] for item in contributions} - {None}:
            rows[date, company]["prs"] += 1
        for scope in ("all", "mcu"):
            recipients = set().union(*(set(item["platforms"][scope]) for item in contributions))
            for platform in recipients:
                categories = {
                    category(item, platform) for item in contributions
                    if platform in item["platforms"][scope]
                }
                for value in categories:
                    rows[date, platform]["platform"][scope]["prs"][value] += 1
    totals = []
    for index, start in enumerate(quarters):
        identities = {vendor["id"]: set() for vendor in vendors}
        for end in quarters[index:]:
            for company, values in identities.items():
                values.update(people[end, company])
            totals.append({
                "from": start, "to": end,
                "counts": {company: len(values) for company, values in identities.items()},
            })
    return {
        "rows": list(rows.values()),
        "contributor_totals": totals,
        "coverage": {
            "total_commits": len(commits),
            "matched_signoffs": sum(item["known"] for item in commits),
            "unknown_affiliation": sum(not item["known"] for item in commits),
            "unclassified_platform_commits": sum(
                not item["platform_classified"] for item in commits
            ),
            **coverage,
        },
    }


METHODOLOGY = [
    "Contributor activity is classified separately for each vendor and calendar quarter: "
    "frequent means at least 8 attributed commits; occasional means 1 to 7. The chart shows "
    "absolute contributor identity counts, not percentages or commit counts. Contributors are "
    "counted once per vendor-quarter and may change category between quarters. Zero-contributor "
    "quarters have no bar. The current partial quarter may understate the frequent count.",
    "Scope: upstream zephyrproject-rtos/zephyr main, from 2022-01-01; no vendor forks, "
    "maintenance branches or external HAL repositories. Merge commits are excluded.",
    "Vendor activity covers the entire repository, not only a vendor's platform. "
    "Vendor affiliation comes from the author's matching Signed-off-by domain, never an "
    "integrator's additional sign-off. Match email first, then an unambiguous exact normalized "
    "author name. Missing or ambiguous matches remain unknown.",
    "The domain registry includes listed historical company domains and their subdomains. "
    "This measures declared contribution affiliation, not employment. Unmapped domains, "
    "including personal email, are external; affiliation cannot be inferred beyond the sign-off.",
    "Contributors are distinct canonical Git author email identities, using the checkout's "
    ".mailmap and any configured verified aliases. Unresolved aliases may overcount people. "
    "Selected-period contributor counts are set unions, never sums of quarters. "
    "A person changing affiliation can appear under multiple vendors.",
    "Calendar quarters use UTC. Commits use committer timestamps; PRs use mergedAt. "
    "Current-quarter values are partial and must not be compared as a completed quarter.",
    "Historical MAINTAINERS.yml snapshots determine platform membership at each commit. "
    "The upstream get_maintainer.py matching helper applies files, files-regex and exclusions. "
    "Multiple matching areas of one vendor count once; cross-vendor platform counts overlap.",
    "Some vendors had no dedicated platform area in early MAINTAINERS.yml versions. "
    "Those intervals have no platform coverage, not zero contributions. Coverage counts "
    "repository commits occurring while a valid applicable ownership filter existed. "
    "Partially covered quarters show only classified contributions.",
    "Some historical MAINTAINERS.yml snapshots are invalid YAML. Platform membership during "
    "those intervals is unclassified, not guessed from a later or earlier snapshot. These "
    "commits remain in vendor-wide activity; excluded platform commits and invalid revisions "
    "are published in coverage.",
    "MCU-focused scope excludes only explicitly MPU-designated areas (MPU, R-Car, RZ, TI K3). "
    "Legacy combined MCU/MPU areas cannot be separated by these ownership filters and remain "
    "included. All-platform scope includes every mapped area.",
    "Merged PRs targeting main are fetched through GitHub search, split below its 1000-result "
    "limit. Zephyr uses linear rebase merges: mergeCommit and commits.totalCount locate the "
    "corresponding main-history range. Ambiguous ranges are verified using GitHub's per-commit "
    "associatedPullRequests, crediting the earliest merged main PR. Unresolved ranges and "
    "unavailable merge endpoints are excluded and reported; PR counts are a lower bound.",
    "A PR counts for each vendor contributing a commit. For platform PRs, only commits touching "
    "that platform establish contributor affiliation. A mixed PR may count under both own "
    "vendor and external. Vendor and platform totals must not be summed as unique PR totals.",
    "External means a matched author sign-off not belonging to the platform's vendor, "
    "including other companies and other MCU vendors. Unknown sign-offs are excluded from "
    "the two plotted platform series and retained in the data and CSV exports.",
    "These are contribution-activity metrics, not engineering hours, quality, review effort "
    "or a ranking of vendor support. Only aggregates are published; no email directory "
    "or individual leaderboard is exported.",
]


def validate(data: dict) -> None:
    coverage = data["coverage"]
    if coverage["total_commits"] <= 0:
        raise ValueError("Refusing to publish an empty commit dataset")
    if coverage["merged_prs"] <= 0 or coverage["linked_prs"] <= 0:
        raise ValueError("Refusing to publish empty PR metrics")
    if coverage["matched_signoffs"] + coverage["unknown_affiliation"] != coverage["total_commits"]:
        raise ValueError("Sign-off coverage does not reconcile")
    if coverage["linked_prs"] + coverage["unlinked_prs"] != coverage["merged_prs"]:
        raise ValueError("PR coverage does not reconcile")
    complete = coverage["pr_complete_quarters"]
    if len(complete) != len(set(complete)) or not set(complete) <= set(data["quarters"]):
        raise ValueError("Invalid PR quarter coverage")
    expected = {(q, vendor["id"]) for q in data["quarters"] for vendor in data["vendors"]}
    if len({vendor["id"] for vendor in data["vendors"]}) != len(data["vendors"]):
        raise ValueError("Duplicate vendor identifiers")
    actual = {(row["quarter"], row["vendor"]) for row in data["rows"]}
    if expected != actual or len(actual) != len(data["rows"]):
        raise ValueError("Missing or duplicate vendor-quarter rows")
    for row in data["rows"]:
        if any(type(row[key]) is not int or row[key] < 0
               for key in ("contributors", "commits", "prs")):
            raise ValueError("Invalid vendor activity counts")
        if not 0 <= row["contributors"] <= row["commits"]:
            raise ValueError("Contributor count exceeds commit count")
        activity = row["contributor_activity"]
        if (
            set(activity) != {"active", "seldom"}
            or any(type(value) is not int or value < 0 for value in activity.values())
            or sum(activity.values()) != row["contributors"]
            or activity["active"] * FREQUENT_COMMIT_THRESHOLD + activity["seldom"] > row["commits"]
        ):
            raise ValueError("Invalid contributor activity counts")
        for scope in row["platform"].values():
            if not 0 <= scope["covered_history_commits"] <= scope["total_history_commits"]:
                raise ValueError("Invalid platform history coverage")
            for metric in (scope["commits"], scope["prs"]):
                if any(not isinstance(value, int) or value < 0 for value in metric.values()):
                    raise ValueError("Invalid platform counts")
            if sum(scope["commits"].values()) > scope["covered_history_commits"]:
                raise ValueError("Platform contributions exceed covered history")
    if sum(row["commits"] for row in data["rows"]) > coverage["matched_signoffs"]:
        raise ValueError("Vendor commit totals exceed author sign-offs")
    rows = {(row["quarter"], row["vendor"]): row for row in data["rows"]}
    intervals = {
        (start, end)
        for index, start in enumerate(data["quarters"]) for end in data["quarters"][index:]
    }
    totals = {(item["from"], item["to"]): item for item in data["contributor_totals"]}
    if totals.keys() != intervals or len(totals) != len(data["contributor_totals"]):
        raise ValueError("Missing or duplicate contributor ranges")
    for (start, end), item in totals.items():
        dates = [q for q in data["quarters"] if start <= q <= end]
        for vendor in data["vendors"]:
            count = item["counts"][vendor["id"]]
            lower = max(rows[q, vendor["id"]]["contributors"] for q in dates)
            upper = sum(rows[q, vendor["id"]]["contributors"] for q in dates)
            if not isinstance(count, int) or not lower <= count <= upper:
                raise ValueError("Range contributor totals are inconsistent with quarterly counts")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--ref", default="refs/remotes/origin/main")
    parser.add_argument("--cache", type=Path, default=ROOT / ".cache")
    parser.add_argument("--output", type=Path, default=ROOT / "data/dashboard.json")
    args = parser.parse_args()
    config = json.loads((ROOT / "vendors.json").read_text())
    revision = git(args.repo, "rev-parse", args.ref)
    now = datetime.now(UTC).replace(microsecond=0)
    commits, areas, invalid_snapshots = collect_commits(
        args.repo, revision, config, args.cache / "commits.json"
    )
    prs, complete_months = fetch_prs(args.cache / "prs", now)
    resolved = resolve_ambiguous(commits, prs, args.cache / "associations.json")
    quarters = quarters_until(now)
    data = {
        "schema_version": 1,
        "generated_at": now.isoformat(),
        "source": {
            "repository": "zephyrproject-rtos/zephyr", "revision": revision,
            "start": "2022-01-01", "through": now.isoformat(),
        },
        "vendors": [
            {key: vendor[key] for key in ("id", "name", "color", "domains")}
            for vendor in config["vendors"]
        ],
        "quarters": quarters,
        **aggregate(commits, prs, config["vendors"], quarters, resolved),
        "methodology": METHODOLOGY,
        "platform_areas": {
            company: list(names.values()) for company, names in areas.items()
        },
    }
    data["coverage"]["invalid_maintainer_snapshots"] = sorted(invalid_snapshots)
    data["coverage"]["pr_complete_quarters"] = complete_pr_quarters(complete_months, now)
    validate(data)
    if args.output.exists():
        previous = json.loads(args.output.read_text())
        if data["coverage"]["total_commits"] < previous["coverage"]["total_commits"]:
            raise ValueError("Refusing to replace published data with a shorter history")
        if data["coverage"]["merged_prs"] < previous["coverage"]["merged_prs"]:
            raise ValueError("Refusing to replace published data with fewer merged PRs")
    atomic_json(args.output, data)
    print(json.dumps(data["coverage"], indent=2), flush=True)


if __name__ == "__main__":
    main()
