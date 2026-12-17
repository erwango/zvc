<!--
SPDX-FileCopyrightText: 2026 Erwan Gouriou
SPDX-License-Identifier: Apache-2.0
-->

# Zephyr vendor contributions

Public, quarterly contribution activity in upstream Zephyr from January 2022.

**Dashboard:** https://erwango.github.io/zvc/

- **Vendor activity:** quarterly counts of distinct contributors, commits and merged PRs
  throughout Zephyr, plus frequent versus occasional contributor counts per vendor.
- **Platform contributions:** own-vendor versus external contributions to each vendor's
  platform code as absolute counts, aggregated across matching maintainer areas.

There is no individual leaderboard, external-contributor breakdown or collaboration tab.
Counts measure activity, not engineering hours, quality or maintenance effort.

## Counting and limitations

Vendor affiliation comes from the author's matching `Signed-off-by` email domain.
The author's email is matched first; an unambiguous exact normalized author name is
the fallback. Additional maintainer sign-offs do not earn vendor credit.
The registry in [vendors.json](vendors.json) includes historical domains and subdomains.
Unmapped domains, including personal addresses, are external, not proof of independence.
Missing or ambiguous author sign-offs are unknown.

Contributors are canonical Git author email identities, normalized through the checkout's
`.mailmap` and any verified aliases in the registry. Unresolved aliases can overcount people.
Selected-period contributor counts use unions, not sums of quarters.
Affiliation is evaluated for each contribution, not inferred from a current employer.

The contributor activity chart uses **frequent = 10 or more attributed commits per quarter**
and **occasional = 1–9**. Classification is independent for each vendor and quarter, using the
same canonical contributor identities as the contributor count. Stacked bars show absolute
contributor counts, not percentages; hover tooltips include the total contributor count.
Quarters with no contributors have no bar. The partial current quarter may understate
the number reaching 10 commits.

Contributor activity and platform chart tooltips keep both categories on one vendor
row, sorted by decreasing vendor total. Popups sit beside the hovered quarter;
on narrow screens they appear below the chart instead of covering its bars.

Only upstream `main` is measured: no forks, stable branches or separate HAL repositories.
Merge commits are excluded. Quarters use UTC committer timestamps for commits and
`mergedAt` for PRs. The current quarter is incomplete.

Historical `MAINTAINERS.yml` snapshots and the upstream `get_maintainer.py` matching
helper determine platform membership. Files, regexes and exclusions are respected.
A contribution matching several areas of one vendor counts once for that vendor.
Cross-vendor platform counts overlap. Historical invalid YAML intervals are explicitly
unclassified for platform metrics, never silently attributed using other snapshots.
Some vendors have no dedicated platform ownership area in early history. Those
intervals are not covered, rather than zero contributions. Partially covered quarters
show only the classified activity; coverage is measured in repository commits while
an applicable filter existed.

The MCU-focused view excludes explicitly named MPU, R-Car, RZ and TI K3 areas.
Legacy areas combining MCU and MPU code remain mixed; it is not a strict MCU-only filter.
The all-platform view includes all mapped areas. The area mapping card lists only historical
areas included in the selected scope and vendors. A visible checked radio identifies the
selected scope.

Zephyr's linear rebase merges are resolved from each PR's merge endpoint and commit
count. Ambiguous ranges are verified against GitHub's per-commit PR associations,
crediting the earliest merged main PR. Unresolved ranges and unavailable endpoints
are excluded and reported. PR counts are a **lower bound**, not an assertion of complete
commit-to-PR provenance. Mixed-vendor PRs count once per participating vendor.
For platform metrics, only the PR's commits touching that platform establish affiliation.
A mixed PR can count in both own-vendor and external series.
Unknown platform contributions remain in the data and CSV exports, not in the plotted series.

GitHub searches are partitioned below the 1,000-result cap and paginated completely.
Completed calendar months are cached; the current month is refreshed. Run a clean
backfill after historical GitHub metadata corrections. Published JSON contains aggregates,
coverage and source revisions, not names, email addresses or identity hashes.

## Run locally

Requires Python 3.11+, Git, and an authenticated GitHub CLI with access to public GraphQL.

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install .
python -m unittest discover -s tests
node --test tests/dashboard.test.cjs
python -m collector.collect --repo /path/to/zephyr --ref origin/main
python -m http.server 8000 --bind 127.0.0.1
```

Open http://127.0.0.1:8000. Collection caches live under `.cache/`, never in the published
site. A first backfill fetches all merged PRs since 2022 and can take several minutes.
Remove `.cache/commits.json` to rebuild commit classification; remove specific monthly
files under `.cache/prs/` to requery their PR metadata.

## Automation

The Refresh workflow runs weekly on Monday and supports manual dispatch. It tests the
collector, updates an upstream mirror, validates aggregates and commits only public data.
The Pages workflow publishes on pushes and successful refreshes. Failed collection never
replaces the live dataset. The page displays update age, coverage and an Actions status badge.
GitHub schedules are best effort; after prolonged repository inactivity a scheduled workflow
can require re-enabling.

Only `index.html`, `assets/` and aggregate JSON are deployed. Chart.js is pinned to 4.4.8
and loaded from a CDN. Deployment adds content hashes to local asset URLs so refreshed
pages do not reuse JavaScript or styles from an older deployment.
No GitHub token is sent to browsers.

## License

Apache-2.0. The collector executes the matching helper from the recorded upstream Zephyr
revision; that upstream code remains under its original Apache-2.0 license and copyright.
