# SPDX-FileCopyrightText: 2026 Erwan Gouriou
# SPDX-License-Identifier: Apache-2.0

import contextlib
import io
import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from collector.collect import (
    Platforms,
    affiliation,
    aggregate,
    complete_pr_quarters,
    link_prs,
    quarter,
    resolve_ambiguous,
)
from collector.github import fetch_prs, search_window

VENDORS = [
    {"id": "st", "domains": ["st.com"], "areas": ["^STM32 Platforms"]},
    {"id": "nxp", "domains": ["nxp.com"], "areas": ["^NXP Platforms"]},
]


def commit(sha, vendor, person="person", date="2022-Q1", platforms=("st",), known=True):
    return {
        "sha": sha, "quarter": date, "vendor": vendor, "person": person, "known": known,
        "platform_classified": True,
        "available": {"all": 3, "mcu": 3},
        "platforms": {"all": list(platforms), "mcu": list(platforms)},
    }


def pr(number, sha, count=1, merged="2022-03-31T23:59:59Z"):
    return {
        "number": number, "mergeCommit": {"oid": sha},
        "commits": {"totalCount": count}, "mergedAt": merged,
    }


class AttributionTests(unittest.TestCase):
    def test_integrator_signoff_does_not_assign_vendor(self):
        body = (
            "Signed-off-by: Author <author@example.org>\n"
            "Signed-off-by: Integrator <integrator@st.com>\n"
        )
        self.assertEqual(affiliation("Author", "author@example.org", body, VENDORS), (None, True))

    def test_author_name_can_match_corporate_signoff(self):
        body = "Signed-off-by: Alice Author <alice@engineering.st.com>"
        self.assertEqual(affiliation("Alice Author", "alice@personal.org", body, VENDORS),
                         ("st", True))

    def test_ambiguous_author_names_remain_unknown(self):
        body = "Signed-off-by: Alex <one@st.com>\nSigned-off-by: Alex <two@nxp.com>"
        self.assertEqual(affiliation("Alex", "alex@example.org", body, VENDORS), (None, False))

    def test_domain_suffix_is_bounded(self):
        body = "Signed-off-by: Alice <alice@notst.com>"
        self.assertEqual(affiliation("Alice", "alice@notst.com", body, VENDORS), (None, True))

    def test_missing_author_signoff_is_unknown(self):
        self.assertEqual(
            affiliation("Alice", "alice@st.com", "Signed-off-by: Bob <bob@nxp.com>", VENDORS),
            (None, False),
        )

    def test_quarter_is_utc(self):
        self.assertEqual(quarter("2022-04-01T00:30:00+02:00"), "2022-Q1")

    def test_partial_backfill_never_marks_missing_months_complete(self):
        from datetime import UTC, datetime
        through = datetime(2022, 5, 1, tzinfo=UTC)
        self.assertEqual(
            complete_pr_quarters(["2022-01", "2022-02", "2022-03", "2022-04"], through),
            ["2022-Q1"],
        )
        self.assertEqual(
            complete_pr_quarters(
                ["2022-01", "2022-02", "2022-03", "2022-04", "2022-05"], through
            ),
            ["2022-Q1", "2022-Q2"],
        )


class PlatformTests(unittest.TestCase):
    def setUp(self):
        def matcher(globs, regexes):
            self.assertFalse(globs)
            return re.compile("|".join(regexes)).search if regexes else None
        self.platforms = Platforms({"vendors": VENDORS, "mpu_areas": ["MPU"]}, matcher)

    def test_snapshot_replacement_exclusions_and_area_union(self):
        self.platforms.load("""
STM32 Platforms:
  files-regex: ['^drivers/']
  files-regex-exclude: ['^drivers/shared/']
STM32 Platforms (Wireless):
  files-regex: ['^drivers/radio/']
STM32 Platforms (MPU):
  files-regex: ['^soc/mpu/']
""")
        self.assertEqual(self.platforms.classify("drivers/radio/a.c"), ({"st"}, {"st"}))
        self.assertEqual(self.platforms.classify("drivers/shared/a.c"), (set(), set()))
        self.assertEqual(self.platforms.classify("soc/mpu/a.c"), ({"st"}, set()))
        self.platforms.load("STM32 Platforms:\n  files-regex: ['^soc/']")
        self.assertEqual(self.platforms.classify("drivers/radio/a.c"), (set(), set()))

    def test_invalid_snapshot_never_reuses_previous_membership(self):
        self.platforms.load("STM32 Platforms:\n  files-regex: ['^drivers/']")
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            self.platforms.load("STM32 Platforms: [broken", "bad-sha")
        self.assertFalse(self.platforms.valid)
        self.assertIn("bad-sha", errors.getvalue())
        self.assertEqual(self.platforms.classify("drivers/a.c"), (set(), set()))
        self.platforms.load("STM32 Platforms:\n  files-regex: ['^drivers/']")
        self.assertTrue(self.platforms.valid)

    def test_platform_coverage_is_not_invented_for_missing_legacy_area(self):
        self.platforms.load("SiLabs Platforms:\n  files-regex: ['^soc/silabs/']")
        self.assertEqual(self.platforms.availability["all"], 0)
        self.platforms.load("sTm32 Platforms:\n  files-regex: ['^soc/st/']")
        self.assertEqual(self.platforms.availability, {"all": 1, "mcu": 1})


class AggregationTests(unittest.TestCase):
    def test_activity_threshold_is_per_vendor_and_quarter(self):
        commits = (
            [commit(f"a{i}", "st", "active") for i in range(8)]
            + [commit(f"b{i}", "st", "seven") for i in range(7)]
            + [commit("c", "st", "one")]
            + [commit("d", "st", "active", "2022-Q2")]
            + [commit("e", "nxp", "active")]
        )
        result = aggregate(commits, [], VENDORS, ["2022-Q1", "2022-Q2"])
        rows = {(row["quarter"], row["vendor"]): row for row in result["rows"]}
        self.assertEqual(rows["2022-Q1", "st"]["contributor_activity"],
                         {"active": 1, "seldom": 2})
        self.assertEqual(rows["2022-Q2", "st"]["contributor_activity"],
                         {"active": 0, "seldom": 1})
        self.assertEqual(rows["2022-Q1", "nxp"]["contributor_activity"],
                         {"active": 0, "seldom": 1})
        self.assertEqual(rows["2022-Q2", "nxp"]["contributor_activity"],
                         {"active": 0, "seldom": 0})

    def test_contributors_are_unioned_not_summed(self):
        commits = [
            commit("a", "st", "same", "2022-Q1"),
            commit("b", "st", "same", "2022-Q2"),
            commit("c", "st", "other", "2022-Q2"),
        ]
        result = aggregate(commits, [], VENDORS, ["2022-Q1", "2022-Q2"])
        total = next(item for item in result["contributor_totals"]
                     if item["from"] == "2022-Q1" and item["to"] == "2022-Q2")
        self.assertEqual(total["counts"]["st"], 2)

    def test_platform_pr_affiliation_only_uses_commits_touching_platform(self):
        commits = [
            commit("a", "st", platforms=("st",)),
            commit("b", "nxp", platforms=("nxp",)),
        ]
        result = aggregate(commits, [pr(1, "b", 2)], VENDORS, ["2022-Q1"])
        st = result["rows"][0]
        self.assertEqual(st["prs"], 1)
        self.assertEqual(st["platform"]["all"]["prs"], {"vendor": 1, "external": 0, "unknown": 0})

    def test_mixed_pr_and_unknown_are_not_silently_combined(self):
        commits = [
            commit("a", "st"),
            commit("b", "nxp"),
            commit("c", None, known=False),
        ]
        result = aggregate(commits, [pr(1, "c", 3)], VENDORS, ["2022-Q1"])
        st = result["rows"][0]
        self.assertEqual(st["platform"]["mcu"]["commits"],
                         {"vendor": 1, "external": 1, "unknown": 1})
        self.assertEqual(st["platform"]["mcu"]["prs"],
                         {"vendor": 1, "external": 1, "unknown": 1})

    def test_pr_quarter_uses_merge_time(self):
        result = aggregate(
            [commit("a", "st")], [pr(1, "a", merged="2022-04-01T00:00:01Z")],
            VENDORS, ["2022-Q1", "2022-Q2"],
        )
        rows = {row["quarter"]: row for row in result["rows"] if row["vendor"] == "st"}
        self.assertEqual(rows["2022-Q1"]["commits"], 1)
        self.assertEqual(rows["2022-Q1"]["prs"], 0)
        self.assertEqual(rows["2022-Q2"]["prs"], 1)

    def test_overlapping_or_missing_pr_ranges_are_reported(self):
        commits = [commit("a", "st"), commit("b", "st"), commit("c", "nxp")]
        linked, coverage = link_prs(
            commits, [pr(1, "a"), pr(2, "c", 3), pr(3, "missing")]
        )
        self.assertEqual([item[0]["number"] for item in linked], [1])
        self.assertEqual(coverage["unlinked_prs"], 2)
        self.assertEqual(coverage["conflicting_prs"], 1)

    def test_exact_associations_resolve_overlap_without_crediting_inherited_commit(self):
        commits = [commit("a", "nxp"), commit("b", "st")]
        prs = [pr(1, "a"), pr(2, "b", 2)]
        associations = {
            "a": [
                {"number": 1, "mergedAt": "2022-01-01T00:00:00Z", "baseRefName": "main"},
                {"number": 2, "mergedAt": "2022-01-02T00:00:00Z", "baseRefName": "main"},
            ],
            "b": [{"number": 2, "mergedAt": "2022-01-02T00:00:00Z", "baseRefName": "main"}],
        }
        with patch("collector.collect.fetch_associations", return_value=associations):
            resolved = resolve_ambiguous(commits, prs, None)
        self.assertEqual(resolved[2], [commits[1]])
        linked, coverage = link_prs(commits, prs, resolved)
        self.assertEqual(len(linked), 2)
        self.assertEqual(coverage["unlinked_prs"], 0)
        self.assertEqual(coverage["verified_ambiguous_prs"], 1)

    def test_absent_filter_has_zero_history_coverage_not_false_activity(self):
        item = commit("a", "st")
        item["available"] = {"all": 1, "mcu": 1}
        result = aggregate([item], [], VENDORS, ["2022-Q1"])
        st, nxp = result["rows"]
        self.assertEqual(st["platform"]["all"]["covered_history_commits"], 1)
        self.assertEqual(nxp["platform"]["all"]["covered_history_commits"], 0)
        self.assertEqual(nxp["platform"]["all"]["total_history_commits"], 1)


class SearchTests(unittest.TestCase):
    def test_partial_month_is_refetched_after_calendar_rollover(self):
        from datetime import UTC, datetime
        through = datetime(2022, 2, 1, tzinfo=UTC)
        with tempfile.TemporaryDirectory() as temporary:
            cache = Path(temporary)
            (cache / "2022-01.json").write_text(json.dumps({
                "schema_version": 1, "complete": False,
                "through": "2022-01-15T00:00:00+00:00", "rows": [],
            }))

            def search(begin, end):
                return [{
                    "number": begin.month, "mergedAt": begin.isoformat(), "baseRefName": "main",
                }]

            with patch("collector.github.search_window", side_effect=search) as api:
                rows, months = fetch_prs(cache, through)
            self.assertEqual(api.call_count, 2)
            self.assertEqual({item["number"] for item in rows}, {1, 2})
            self.assertEqual(months, ["2022-01", "2022-02"])
            january = json.loads((cache / "2022-01.json").read_text())
            self.assertTrue(january["complete"])
            self.assertEqual(january["through"], "2022-01-31T23:59:59+00:00")

    def test_splits_search_cap_without_overlap(self):
        from datetime import UTC, datetime
        start = datetime(2022, 1, 1, tzinfo=UTC)
        end = datetime(2022, 1, 1, 0, 0, 3, tzinfo=UTC)
        page = {"issueCount": 1, "nodes": [{"number": 1}],
                "pageInfo": {"hasNextPage": False, "endCursor": None}}
        with patch("collector.github.graphql", side_effect=[
            {"search": {"issueCount": 1001}},
            {"search": page},
            {"search": {**page, "nodes": [{"number": 2}]}},
        ]) as api:
            self.assertEqual(len(search_window(start, end)), 2)
        left, right = api.call_args_list[1].kwargs["query"], api.call_args_list[2].kwargs["query"]
        self.assertIn("..2022-01-01T00:00:01Z", left)
        self.assertIn("merged:2022-01-01T00:00:02Z..", right)

    def test_incomplete_search_is_a_failure(self):
        from datetime import UTC, datetime
        date = datetime(2022, 1, 1, tzinfo=UTC)
        with patch("collector.github.graphql", return_value={"search": {
            "issueCount": 2, "nodes": [{"number": 1}],
            "pageInfo": {"hasNextPage": False, "endCursor": None},
        }}), self.assertRaisesRegex(RuntimeError, "expected 2, got 1"):
            search_window(date, date)


if __name__ == "__main__":
    unittest.main()
