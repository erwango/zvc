/*
 * SPDX-FileCopyrightText: Copyright 2026 Erwan Gouriou
 * SPDX-License-Identifier: Apache-2.0
 */
"use strict";

(() => {
  const state = {
    data: null,
    charts: {},
    activeTab: "activity",
    sort: { key: "vendor", direction: "ascending" },
  };

  const byId = (id) => document.getElementById(id);
  const quarterFrom = byId("quarter-from");
  const quarterTo = byId("quarter-to");
  const vendorOptions = byId("vendor-options");
  const message = byId("data-message");
  const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = String(text);
    }
    return node;
  }

  function safeColor(value) {
    return typeof value === "string" && /^#[\da-f]{6}$/i.test(value) ? value : "#087f82";
  }

  function setMessage(text, kind) {
    message.textContent = text;
    message.className = `notice${kind ? ` is-${kind}` : ""}`;
    message.hidden = text.length === 0;
  }

  function isNonnegativeInteger(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  function validateData(data) {
    if (!data || data.schema_version !== 1 || typeof data.generated_at !== "string" ||
        !data.source || !Array.isArray(data.vendors) || !Array.isArray(data.quarters) ||
        !Array.isArray(data.rows) || !Array.isArray(data.contributor_totals) ||
        !data.coverage || !data.platform_areas || !Array.isArray(data.methodology)) {
      throw new Error("The dashboard data file does not match the supported schema.");
    }

    if (data.source.repository !== "zephyrproject-rtos/zephyr" ||
        data.source.start !== "2022-01-01" || !Array.isArray(data.vendors) ||
        data.vendors.length === 0 || data.quarters.length === 0) {
      throw new Error("The dashboard data is missing required source, vendor, or quarter information.");
    }

    const vendorIds = new Set();
    for (const vendor of data.vendors) {
      if (!vendor || typeof vendor.id !== "string" || typeof vendor.name !== "string" ||
          !Array.isArray(vendor.domains) || vendorIds.has(vendor.id)) {
        throw new Error("The dashboard data contains an invalid or duplicate vendor.");
      }
      vendorIds.add(vendor.id);
    }

    const quarterSet = new Set(data.quarters);
    if (quarterSet.size !== data.quarters.length ||
        data.quarters.some((quarter) => typeof quarter !== "string" || !/^\d{4}-Q[1-4]$/.test(quarter))) {
      throw new Error("The dashboard data contains invalid quarter labels.");
    }

    const completeQuarters = data.coverage.pr_complete_quarters;
    if (!Array.isArray(completeQuarters) || new Set(completeQuarters).size !== completeQuarters.length ||
        completeQuarters.some((quarter) => !quarterSet.has(quarter))) {
      throw new Error("The dashboard data contains invalid PR backfill completeness.");
    }

    const rowKeys = new Set();
    for (const row of data.rows) {
      if (!row || !quarterSet.has(row.quarter) || !vendorIds.has(row.vendor) ||
          !isNonnegativeInteger(row.contributors) || !isNonnegativeInteger(row.commits) ||
          !isNonnegativeInteger(row.prs) || !row.platform) {
        throw new Error("The dashboard data contains an invalid contribution row.");
      }
      const key = `${row.quarter}\u0000${row.vendor}`;
      if (rowKeys.has(key)) {
        throw new Error("The dashboard data contains duplicate contribution rows.");
      }
      rowKeys.add(key);
      const activity = row.contributor_activity;
      if (!activity || !isNonnegativeInteger(activity.active) ||
          !isNonnegativeInteger(activity.seldom) ||
          activity.active + activity.seldom !== row.contributors) {
        throw new Error("The dashboard data contains invalid contributor activity counts.");
      }
      for (const scope of ["mcu", "all"]) {
        const history = row.platform[scope];
        if (!history || !isNonnegativeInteger(history.covered_history_commits) ||
            !isNonnegativeInteger(history.total_history_commits) ||
            history.covered_history_commits > history.total_history_commits) {
          throw new Error("The dashboard data contains invalid platform history coverage.");
        }
        for (const metric of ["commits", "prs"]) {
          const counts = row.platform[scope] && row.platform[scope][metric];
          if (!counts || !["vendor", "external", "unknown"].every((keyName) =>
            isNonnegativeInteger(counts[keyName]))) {
            throw new Error("The dashboard data contains invalid platform contribution counts.");
          }
        }
      }
    }

    if (rowKeys.size !== data.quarters.length * data.vendors.length) {
      throw new Error("The dashboard data is incomplete: every vendor needs a row for every quarter.");
    }

    for (const total of data.contributor_totals) {
      if (!total || !quarterSet.has(total.from) || !quarterSet.has(total.to) || !total.counts ||
          !data.vendors.every((vendor) => isNonnegativeInteger(total.counts[vendor.id]))) {
        throw new Error("The dashboard data contains invalid precomputed contributor totals.");
      }
    }

    return data;
  }

  function quarterIndex(label) {
    return state.data.quarters.indexOf(label);
  }

  function selectedVendors() {
    const chosen = new Set(
      [...vendorOptions.querySelectorAll('input[type="checkbox"]:checked')].map((input) => input.value),
    );
    return state.data.vendors.filter((vendor) => chosen.has(vendor.id));
  }

  function updateVendorSelectionCount() {
    byId("vendor-selection-count").textContent =
      `${selectedVendors().length} of ${state.data.vendors.length} selected`;
  }

  function selectedRange() {
    const first = quarterIndex(quarterFrom.value);
    const last = quarterIndex(quarterTo.value);
    if (first < 0 || last < first) {
      return [];
    }
    return state.data.quarters.slice(first, last + 1);
  }

  function rowFor(quarter, vendorId) {
    return state.data.rows.find((row) => row.quarter === quarter && row.vendor === vendorId);
  }

  function precomputedContributors(from, to, vendorId) {
    const total = state.data.contributor_totals.find((item) =>
      item.from === from && item.to === to);
    return total ? total.counts[vendorId] : null;
  }

  function prComplete(quarter) {
    return state.data.coverage.pr_complete_quarters.includes(quarter);
  }

  function activityValue(quarter, vendorId, metric) {
    if (metric === "prs" && !prComplete(quarter)) {
      return null;
    }
    return rowFor(quarter, vendorId)?.[metric] ?? null;
  }

  function periodValue(vendorId, metric) {
    if (metric === "contributors") {
      return precomputedContributors(quarterFrom.value, quarterTo.value, vendorId);
    }
    let sum = 0;
    for (const quarter of selectedRange()) {
      if (metric === "prs" && !prComplete(quarter)) {
        return null;
      }
      const row = rowFor(quarter, vendorId);
      if (!row) {
        return null;
      }
      sum += row[metric];
    }
    return sum;
  }

  function formatValue(value) {
    return value === null || value === undefined ? "Not available" : numberFormat.format(value);
  }

  function chartOptions(label, percentage, stacked) {
    const axisText = "#687b90";
    return {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { intersect: false, mode: "index" },
      plugins: {
        legend: {
          position: "bottom",
          labels: { color: "#43566c", boxWidth: 10, boxHeight: 10, usePointStyle: true, padding: 14 },
        },
        tooltip: {
          itemSort: (first, second) => second.parsed.y - first.parsed.y,
          callbacks: {
            label(context) {
              const value = context.parsed.y;
              return `${context.dataset.label}: ${percentage && value !== null
                ? `${value.toFixed(1)}%` : formatValue(value)}`;
            },
          },
        },
      },
      scales: {
        x: {
          stacked,
          grid: { display: false },
          ticks: { color: axisText, maxRotation: 0, autoSkip: true, maxTicksLimit: 12 },
        },
        y: {
          stacked,
          beginAtZero: true,
          max: percentage ? 100 : undefined,
          grid: { color: "#eaf0f4" },
          ticks: {
            color: axisText,
            callback(value) {
              return percentage ? `${value}%` : numberFormat.format(value);
            },
          },
          title: { display: true, text: label, color: axisText, font: { weight: "600" } },
        },
      },
    };
  }

  function createOrUpdateChart(name, canvasId, config) {
    if (!window.Chart) {
      return;
    }
    const existing = state.charts[name];
    if (existing) {
      existing.data = config.data;
      existing.options = config.options;
      existing.update();
    } else {
      state.charts[name] = new window.Chart(byId(canvasId), config);
    }
  }

  function hideGroupedTooltip() {
    const tooltip = byId("grouped-chart-tooltip");
    if (tooltip) {
      tooltip.hidden = true;
    }
  }

  function groupedTooltipOptions(quarters, vendors, categories, getCounts) {
    return {
      enabled: false,
      external({ chart, tooltip }) {
        if (tooltip.opacity === 0 || !tooltip.dataPoints?.length) {
          hideGroupedTooltip();
          return;
        }
        let popup = byId("grouped-chart-tooltip");
        if (!popup) {
          popup = element("div", "grouped-chart-tooltip");
          popup.id = "grouped-chart-tooltip";
          popup.setAttribute("role", "tooltip");
        }
        document.body.append(popup);
        popup.hidden = false;
        popup.style.position = "fixed";
        popup.style.left = "0px";
        popup.style.top = "0px";
        const quarter = quarters[tooltip.dataPoints[0].dataIndex];
        const visible = new Set(tooltip.dataPoints.map((item) => Math.floor(item.datasetIndex / 2)));
        const records = vendors.flatMap((vendor, index) => {
          const counts = visible.has(index) ? getCounts(quarter, vendor.id) : null;
          return counts ? [{
            vendor, counts, total: categories.reduce((sum, [key]) => sum + counts[key], 0),
          }] : [];
        }).sort((first, second) =>
          second.total - first.total || first.vendor.name.localeCompare(second.vendor.name));
        const table = element("table");
        const header = element("tr");
        for (const title of ["Vendor", ...categories.map(([, title]) => title), "Total"]) {
          const cell = element("th", "", title);
          cell.scope = "col";
          header.append(cell);
        }
        const head = element("thead");
        head.append(header);
        const body = element("tbody");
        for (const { vendor, counts, total } of records) {
          const row = element("tr");
          const name = element("th", "", vendor.name);
          name.scope = "row";
          name.style.borderLeft = `3px solid ${safeColor(vendor.color)}`;
          row.append(name);
          for (const value of [...categories.map(([key]) => counts[key]), total]) {
            row.append(element("td", "", numberFormat.format(value)));
          }
          body.append(row);
        }
        table.append(head, body);
        popup.replaceChildren(element("strong", "", quarter), table);

        const rect = chart.canvas.getBoundingClientRect();
        const scale = rect.width / chart.width;
        const bars = tooltip.dataPoints.map((item) =>
          chart.getDatasetMeta(item.datasetIndex).data[item.dataIndex]);
        const left = rect.left + Math.min(...bars.map((bar) => bar.x - bar.width / 2)) * scale;
        const right = rect.left + Math.max(...bars.map((bar) => bar.x + bar.width / 2)) * scale;
        const gap = 12;
        const width = popup.getBoundingClientRect().width;
        const viewportWidth = document.documentElement.clientWidth;
        const viewportHeight = document.documentElement.clientHeight;
        if (right + gap + width <= viewportWidth - gap) {
          popup.style.left = `${Math.max(gap, right + gap)}px`;
        } else if (left - gap - width >= gap) {
          popup.style.left = `${Math.min(viewportWidth - width - gap, left - gap - width)}px`;
        } else {
          chart.canvas.closest(".platform-chart-scroll").after(popup);
          popup.style.position = "static";
          return;
        }
        const height = popup.getBoundingClientRect().height;
        const anchorY = rect.top + tooltip.caretY * rect.height / chart.height;
        popup.style.top = `${Math.max(gap, Math.min(
          viewportHeight - height - gap, anchorY - height / 2,
        ))}px`;
      },
    };
  }

  function showChartEmpty(id, text, isEmpty) {
    const canvas = byId(`${id}-chart`);
    const empty = byId(`${id}-empty`);
    canvas.hidden = isEmpty;
    empty.hidden = !isEmpty;
    empty.textContent = isEmpty ? text : "";
  }

  function renderActivityChart(metric, title, chartId, quarters, vendors) {
    const values = new Map(vendors.map((vendor) => [
      vendor.id,
      quarters.map((quarter) => activityValue(quarter, vendor.id, metric)),
    ]));
    const anyValue = [...values.values()].some((series) =>
      series.some((value) => value !== null && value !== undefined));
    const hasChart = Boolean(window.Chart);
    const isEmpty = vendors.length === 0 || quarters.length === 0 || !anyValue || !hasChart;
    let emptyMessage = "No contribution data is available for this selection.";
    if (!hasChart) {
      emptyMessage = "Charts could not load because the Chart.js library is unavailable.";
    } else if (metric === "prs" && vendors.length > 0 && quarters.some((quarter) => !prComplete(quarter))) {
      emptyMessage = "PR history backfill in progress; no PR data is available for this selection.";
    }
    showChartEmpty(chartId.replace("-chart", ""), emptyMessage, isEmpty);
    if (!hasChart || vendors.length === 0 || quarters.length === 0) {
      return;
    }

    const datasets = vendors.map((vendor) => ({
      label: vendor.name,
      data: values.get(vendor.id),
      borderColor: safeColor(vendor.color),
      backgroundColor: safeColor(vendor.color),
      borderWidth: 2,
      pointRadius: 2,
      pointHoverRadius: 5,
      tension: .24,
      spanGaps: false,
      fill: false,
    }));
    createOrUpdateChart(chartId, chartId, {
      type: "line",
      data: { labels: quarters, datasets },
      options: {
        ...chartOptions(title, false, false),
        plugins: {
          ...chartOptions(title, false, false).plugins,
          legend: {
            ...chartOptions(title, false, false).plugins.legend,
            display: true,
          },
        },
      },
    });
  }

  function renderActivity() {
    if (!state.data) {
      return;
    }
    hideGroupedTooltip();
    const quarters = selectedRange();
    const vendors = selectedVendors();
    renderActivityChart("contributors", "Contributors", "contributors-chart", quarters, vendors);
    renderActivityChart("commits", "Commits", "commits-chart", quarters, vendors);
    renderActivityChart("prs", "Merged pull requests", "prs-chart", quarters, vendors);
    for (const metric of ["contributors", "commits", "prs"]) {
      const heading = byId(`${metric}-chart`).closest(".chart-card").querySelector("h3");
      heading.textContent = metric === "prs" ? "Merged pull requests" : metric[0].toUpperCase() + metric.slice(1);
      const description = heading.nextElementSibling;
      if (metric === "contributors") {
        description.textContent = "Quarterly canonical author email identities, not guaranteed unique people.";
      } else {
        description.textContent = `Quarterly ${metric === "prs" ? "merged pull requests" : metric} attributed to each vendor.`;
      }
    }
    renderContributorActivity(quarters, vendors);
    renderActivityTable(vendors);
  }

  function renderContributorActivity(quarters, vendors) {
    const hasChart = Boolean(window.Chart);
    const isEmpty = !hasChart || vendors.length === 0 || !quarters.some((quarter) =>
      vendors.some((vendor) => rowFor(quarter, vendor.id).contributors > 0));
    showChartEmpty("contributor-activity", hasChart
      ? "No contributors are available for this selection."
      : "Charts could not load because the Chart.js library is unavailable.", isEmpty);
    renderVendorLegend(vendors, isEmpty, "contributor-activity-legend",
      "Solid: active (10+ commits) · lighter: seldom (1–9)");
    byId("contributor-activity-chart").parentElement.style.minWidth =
      `${Math.max(0, quarters.length * (vendors.length * 22 + 16))}px`;
    if (!hasChart || isEmpty) {
      return;
    }

    const datasets = vendors.flatMap((vendor) => ["active", "seldom"].map((category) => ({
      label: `${vendor.name} · ${category}`,
      data: quarters.map((quarter) => {
        const row = rowFor(quarter, vendor.id);
        return row.contributors > 0 ? row.contributor_activity[category] : null;
      }),
      backgroundColor: `${safeColor(vendor.color)}${category === "seldom" ? "80" : ""}`,
      borderColor: safeColor(vendor.color),
      borderWidth: 1,
      stack: vendor.id,
    })));
    const options = chartOptions("Contributors", false, true);
    options.plugins.legend.display = false;
    options.plugins.tooltip = groupedTooltipOptions(
      quarters, vendors, [["active", "Active"], ["seldom", "Seldom"]],
      (quarter, vendorId) => rowFor(quarter, vendorId).contributor_activity,
    );
    createOrUpdateChart("contributor-activity-chart", "contributor-activity-chart", {
      type: "bar", data: { labels: quarters, datasets }, options,
    });
  }

  function renderActivityTable(vendors) {
    const body = byId("activity-table-body");
    body.replaceChildren();
    byId("table-range").textContent = selectedRange().length > 0
      ? `${quarterFrom.value} – ${quarterTo.value}`
      : "No quarters selected";
    if (vendors.length === 0) {
      const row = element("tr");
      const cell = element("td", "table-empty", "Select at least one vendor to see period totals.");
      cell.colSpan = 4;
      row.append(cell);
      body.append(row);
      return;
    }

    const records = vendors.map((vendor) => ({
      vendor,
      contributors: periodValue(vendor.id, "contributors"),
      commits: periodValue(vendor.id, "commits"),
      prs: periodValue(vendor.id, "prs"),
    }));
    const { key, direction } = state.sort;
    records.sort((a, b) => {
      if (key === "vendor") {
        const order = a.vendor.name.localeCompare(b.vendor.name);
        return (direction === "ascending" ? order : -order) || a.vendor.id.localeCompare(b.vendor.id);
      }
      if (a[key] === null || b[key] === null) {
        return a[key] === b[key] ? a.vendor.name.localeCompare(b.vendor.name) : a[key] === null ? 1 : -1;
      }
      const order = a[key] - b[key];
      return (direction === "ascending" ? order : -order) || a.vendor.name.localeCompare(b.vendor.name);
    });

    for (const record of records) {
      const { vendor } = record;
      const row = element("tr");
      const vendorCell = element("td");
      const name = element("span", "vendor-cell");
      const dot = element("span", "vendor-dot");
      dot.style.backgroundColor = safeColor(vendor.color);
      dot.setAttribute("aria-hidden", "true");
      name.append(dot, document.createTextNode(vendor.name));
      vendorCell.append(name);
      row.append(vendorCell);
      for (const metric of ["contributors", "commits", "prs"]) {
        const cell = element("td", "", formatValue(record[metric]));
        row.append(cell);
      }
      body.append(row);
    }
  }

  function platformData(quarter, vendorId, scope, metric) {
    if (metric === "prs" && !prComplete(quarter)) {
      return null;
    }
    const row = rowFor(quarter, vendorId);
    const history = row && row.platform[scope];
    return history && history.covered_history_commits > 0 ? history[metric] : null;
  }

  function formatQuarterRanges(quarters, predicate) {
    const ranges = [];
    let start = null;
    let end = null;
    for (const quarter of quarters) {
      if (predicate(quarter)) {
        start = start || quarter;
        end = quarter;
      } else if (start !== null) {
        ranges.push(start === end ? start : `${start}–${end}`);
        start = null;
      }
    }
    if (start !== null) {
      ranges.push(start === end ? start : `${start}–${end}`);
    }
    return ranges.join(", ");
  }

  function renderPlatformHistoryCoverage(vendors, quarters, scope) {
    const container = byId("platform-range-coverage");
    container.replaceChildren();
    if (vendors.length === 0 || quarters.length === 0) {
      container.textContent = "Select vendors and quarters to view platform history coverage.";
      return;
    }

    const items = [];
    for (const vendor of vendors) {
      const history = (quarter) => rowFor(quarter, vendor.id).platform[scope];
      let covered = 0;
      let total = 0;
      for (const quarter of quarters) {
        covered += history(quarter).covered_history_commits;
        total += history(quarter).total_history_commits;
      }
      const missing = formatQuarterRanges(quarters, (quarter) =>
        history(quarter).covered_history_commits === 0);
      const partial = formatQuarterRanges(quarters, (quarter) => {
        const counts = history(quarter);
        return counts.covered_history_commits > 0 &&
          counts.covered_history_commits < counts.total_history_commits;
      });
      if (missing || partial) {
        const ratio = total > 0 ? `${(covered * 100 / total).toFixed(1)}%` : "unavailable";
        const ranges = [
          missing ? `no coverage: ${missing}` : "",
          partial ? `partial coverage: ${partial}` : "",
        ].filter(Boolean).join("; ");
        items.push(`${vendor.name}: ${ratio} (${numberFormat.format(covered)} of ${numberFormat.format(total)} repository commits); ${ranges}.`);
      }
    }
    if (items.length === 0) {
      container.textContent = "Platform history coverage is complete for the selected vendors and quarters.";
      return;
    }
    container.append(element("p", "", "Platform history coverage is missing or partial. Gaps are not zero contributions; counts for partially covered periods are lower bounds. Coverage ratios measure repository history, not contribution completeness."));
    const list = element("ul");
    for (const item of items) {
      list.append(element("li", "", item));
    }
    container.append(list);
  }

  function renderPlatform() {
    if (!state.data) {
      return;
    }
    hideGroupedTooltip();
    const quarters = selectedRange();
    const vendors = selectedVendors();
    const metric = document.querySelector('input[name="platform-metric"]:checked').value;
    const scope = document.querySelector('input[name="platform-scope"]:checked').value;
    const metricLabel = metric === "prs" ? "Merged PRs" : "Commits";
    byId("platform-chart-heading").textContent = `${metricLabel} by platform vendor`;
    byId("unknown-description").textContent =
      `Unknown affiliation ${metric === "prs" ? "merged PRs" : "commits"} in covered history only; partial coverage makes this a lower bound.`;

    let unknown = 0;
    let coveredPeriods = 0;
    const dataByVendor = new Map();
    for (const vendor of vendors) {
      const records = quarters.map((quarter) => platformData(quarter, vendor.id, scope, metric));
      dataByVendor.set(vendor.id, records);
      for (const counts of records) {
        if (counts) {
          unknown += counts.unknown;
          coveredPeriods += 1;
        }
      }
    }
    const pendingPrPeriod = metric === "prs" && quarters.some((quarter) => !prComplete(quarter));
    byId("unknown-total").textContent = coveredPeriods > 0 && !pendingPrPeriod
      ? numberFormat.format(unknown) : "Unavailable";

    const hasValues = coveredPeriods > 0;
    const hasChart = Boolean(window.Chart);
    const isEmpty = vendors.length === 0 || quarters.length === 0 || !hasValues || !hasChart;
    byId("platform-chart").hidden = isEmpty;
    byId("platform-empty").hidden = !isEmpty;
    let emptyMessage = "No platform contribution data is available for this selection.";
    if (!hasChart) {
      emptyMessage = "Charts could not load because the Chart.js library is unavailable.";
    } else if (pendingPrPeriod && vendors.length > 0) {
      emptyMessage = "PR history backfill in progress; no platform PR data is available for this selection.";
    }
    byId("platform-empty").textContent = isEmpty ? emptyMessage : "";

    renderAreaMapping(vendors, scope);
    renderPlatformHistoryCoverage(vendors, quarters, scope);
    renderVendorLegend(vendors, isEmpty, "platform-legend", "Solid: own vendor · lighter: external");
    byId("platform-chart").parentElement.style.minWidth =
      `${Math.max(0, quarters.length * (vendors.length * 22 + 16))}px`;
    if (!hasChart || vendors.length === 0 || quarters.length === 0) {
      return;
    }

    const datasets = [];
    for (const vendor of vendors) {
      const counts = dataByVendor.get(vendor.id);
      const own = counts.map((item) => item ? item.vendor : null);
      const external = counts.map((item) => item ? item.external : null);
      const color = safeColor(vendor.color);
      datasets.push({
        label: `${vendor.name} · own vendor`,
        data: own,
        backgroundColor: color,
        borderColor: color,
        borderWidth: 1,
        stack: vendor.id,
      });
      datasets.push({
        label: `${vendor.name} · external`,
        data: external,
        backgroundColor: `${color}80`,
        borderColor: color,
        borderWidth: 1,
        stack: vendor.id,
      });
    }

    const options = chartOptions(metricLabel, false, true);
    options.plugins.legend.display = false;
    options.plugins.tooltip = groupedTooltipOptions(
      quarters, vendors, [["vendor", "Own vendor"], ["external", "External"]],
      (quarter, vendorId) => platformData(quarter, vendorId, scope, metric),
    );
    createOrUpdateChart("platform-chart", "platform-chart", {
      type: "bar",
      data: { labels: quarters, datasets },
      options,
    });
  }

  function renderVendorLegend(vendors, isEmpty, id, description) {
    const legend = byId(id);
    legend.replaceChildren();
    if (isEmpty) {
      return;
    }
    for (const vendor of vendors) {
      const item = element("span", "platform-legend-item");
      const swatch = element("span", "platform-legend-swatch");
      swatch.style.color = safeColor(vendor.color);
      swatch.style.backgroundColor = safeColor(vendor.color);
      swatch.setAttribute("aria-hidden", "true");
      item.append(swatch, document.createTextNode(vendor.name));
      legend.append(item);
    }
    legend.append(element("span", "platform-legend-item", description));
  }

  function renderAreaMapping(vendors, scope) {
    const container = byId("area-mapping");
    container.replaceChildren();
    let shown = 0;
    for (const vendor of vendors) {
      const areas = state.data.platform_areas[vendor.id] || [];
      for (const area of areas) {
        if (!area || typeof area.name !== "string") {
          continue;
        }
        if (scope === "mcu" && area.mpu === true) {
          continue;
        }
        const chip = element("span", `area-chip${area.mpu === true ? " is-mpu" : ""}`,
          `${vendor.name}: ${area.name}${area.mpu === true ? " · MPU" : ""}`);
        container.append(chip);
        shown += 1;
      }
    }
    if (shown === 0) {
      container.append(element("span", "loading-copy", vendors.length === 0
        ? "Select one or more vendors to view mapped platform areas."
        : "No explicit platform area mappings are available for this selection."));
    }
  }

  function formatDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? "Unknown"
      : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
  }

  function renderMetadata() {
    const generated = new Date(state.data.generated_at);
    byId("updated-at").textContent = formatDate(state.data.generated_at);
    const revision = typeof state.data.source.revision === "string" &&
      /^[\da-f]{7,64}$/i.test(state.data.source.revision)
      ? state.data.source.revision
      : "";
    const link = byId("revision-link");
    if (revision) {
      link.href = `https://github.com/zephyrproject-rtos/zephyr/commit/${encodeURIComponent(revision)}`;
      link.textContent = revision.slice(0, 12);
    } else {
      link.href = "https://github.com/zephyrproject-rtos/zephyr";
      link.textContent = "Unavailable";
    }

    const ageDays = (Date.now() - generated.getTime()) / 86400000;
    if (!Number.isNaN(ageDays) && ageDays > 9) {
      setMessage(`Data may be stale: it was last generated ${formatDate(state.data.generated_at)}. Refreshes older than 9 days are flagged.`, "stale");
    } else {
      setMessage("", "");
    }
  }

  function renderVendors() {
    vendorOptions.replaceChildren();
    for (const vendor of state.data.vendors) {
      const label = element("label", "vendor-option");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = vendor.id;
      input.checked = true;
      input.setAttribute("aria-label", `Include ${vendor.name}`);
      const dot = element("span", "vendor-dot");
      dot.style.backgroundColor = safeColor(vendor.color);
      dot.setAttribute("aria-hidden", "true");
      label.append(input, dot, document.createTextNode(vendor.name));
      vendorOptions.append(label);
    }
    byId("select-all-vendors").disabled = false;
    byId("clear-vendors").disabled = false;
    updateVendorSelectionCount();
  }

  function renderQuarterSelectors() {
    const now = new Date();
    const currentQuarter = `${now.getUTCFullYear()}-Q${Math.floor(now.getUTCMonth() / 3) + 1}`;
    byId("quarter-note").textContent = state.data.quarters.includes(currentQuarter)
      ? `${currentQuarter} is the current UTC quarter and is partial; do not compare it as a completed quarter.`
      : `The current UTC quarter (${currentQuarter}) is partial and is not included in this dataset.`;
    for (const select of [quarterFrom, quarterTo]) {
      select.replaceChildren();
      for (const quarter of state.data.quarters) {
        const option = element("option", "", quarter === currentQuarter ? `${quarter} (partial)` : quarter);
        option.value = quarter;
        select.append(option);
      }
      select.disabled = false;
    }
    quarterFrom.value = state.data.quarters[0];
    quarterTo.value = state.data.quarters[state.data.quarters.length - 1];
  }

  function renderMethodology() {
    const list = byId("methodology-list");
    list.replaceChildren();
    if (state.data.methodology.length === 0) {
      list.append(element("li", "", "No additional methodology notes were provided."));
    } else {
      for (const item of state.data.methodology) {
        if (typeof item === "string") {
          list.append(element("li", "", item));
        }
      }
    }

    const coverage = state.data.coverage;
    const linked = isNonnegativeInteger(coverage.linked_prs) ? numberFormat.format(coverage.linked_prs) : "unavailable";
    const merged = isNonnegativeInteger(coverage.merged_prs) ? numberFormat.format(coverage.merged_prs) : "unavailable";
    const unlinked = isNonnegativeInteger(coverage.unlinked_prs) ? numberFormat.format(coverage.unlinked_prs) : "unavailable";
    const conflicts = isNonnegativeInteger(coverage.conflicting_prs) ? numberFormat.format(coverage.conflicting_prs) : "unavailable";
    const pending = state.data.quarters.filter((quarter) => !prComplete(quarter));
    const coverageScope = pending.length > 0 ? " for collected quarters" : "";
    const prNote = `PR counts${coverageScope} are a lower bound: ${linked}/${merged} linked; ${unlinked} excluded (${conflicts} conflicting). Unresolved ranges are excluded; see methodology.`;
    byId("activity-pr-coverage").textContent = prNote;
    byId("platform-pr-coverage").textContent = prNote;
    for (const id of ["activity-pr-pending", "platform-pr-pending"]) {
      const warning = byId(id);
      warning.hidden = pending.length === 0;
      warning.textContent = pending.length > 0
        ? `PR historical backfill in progress; pending: ${pending.join(", ")}.`
        : "";
    }
    const names = [
      ["total_commits", "Total commits"],
      ["matched_signoffs", "Matched sign-offs"],
      ["unknown_affiliation", "Unknown affiliation"],
      ["merged_prs", "Merged PRs"],
      ["linked_prs", "PRs linked to commits"],
      ["unlinked_prs", "PRs not linked to commits"],
      ["conflicting_prs", "Conflicting PR attribution"],
      ["unclassified_platform_commits", "Commits without platform classification"],
    ];
    const summary = byId("coverage-summary");
    summary.replaceChildren();
    for (const [key, label] of names) {
      if (!isNonnegativeInteger(coverage[key])) {
        continue;
      }
      const item = element("span", "coverage-item");
      item.append(document.createTextNode(`${label}: `), element("strong", "", numberFormat.format(coverage[key])));
      summary.append(item);
    }

    const unclassified = coverage.unclassified_platform_commits;
    byId("platform-coverage-note").textContent = isNonnegativeInteger(unclassified)
      ? `Historical platform classification coverage: ${numberFormat.format(unclassified)} commits across the full dataset could not be classified because their MAINTAINERS.yml snapshots were invalid. They remain in vendor activity, but are excluded from platform contributions.`
      : "Historical platform classification coverage is unavailable. Commits from invalid MAINTAINERS.yml snapshots remain in vendor activity but are excluded from platform contributions.";

    const snapshots = coverage.invalid_maintainer_snapshots;
    const snapshotDetails = byId("invalid-snapshots");
    snapshotDetails.replaceChildren();
    if (!Array.isArray(snapshots)) {
      snapshotDetails.textContent = "Invalid MAINTAINERS.yml snapshot count: unavailable.";
      return;
    }

    const count = element("p", "", `Invalid MAINTAINERS.yml snapshots: ${numberFormat.format(snapshots.length)}.`);
    snapshotDetails.append(count);
    if (snapshots.length > 0) {
      const list = element("ul");
      for (const snapshot of snapshots) {
        const item = element("li");
        if (typeof snapshot === "string" && /^[\da-f]{7,64}$/i.test(snapshot)) {
          const link = element("a", "", snapshot);
          link.href = `https://github.com/zephyrproject-rtos/zephyr/commit/${encodeURIComponent(snapshot)}`;
          link.rel = "noopener noreferrer";
          item.append(link);
        } else {
          item.textContent = "Invalid snapshot revision unavailable";
        }
        list.append(item);
      }
      snapshotDetails.append(list);
    }
  }

  function switchTab(tabName, focus = false) {
    hideGroupedTooltip();
    state.activeTab = tabName;
    const isActivity = tabName === "activity";
    byId("activity-tab").setAttribute("aria-selected", String(isActivity));
    byId("activity-tab").tabIndex = isActivity ? 0 : -1;
    byId("platform-tab").setAttribute("aria-selected", String(!isActivity));
    byId("platform-tab").tabIndex = isActivity ? -1 : 0;
    byId("activity-panel").hidden = !isActivity;
    byId("platform-panel").hidden = isActivity;
    if (focus) {
      byId(isActivity ? "activity-tab" : "platform-tab").focus();
    }
    if (isActivity) {
      renderActivity();
    } else {
      renderPlatform();
    }
  }

  function csvCell(value) {
    const text = String(value ?? "");
    return `"${text.replaceAll('"', '""')}"`;
  }

  function downloadCsv() {
    if (!state.data) {
      return;
    }
    const vendors = selectedVendors();
    const quarters = selectedRange();
    let rows = [];
    if (state.activeTab === "activity") {
      const metrics = ["contributors", "commits", "prs"];
      const totals = new Map(metrics.map((metric) => [
        metric,
        new Map(vendors.map((vendor) => [vendor.id,
          quarters.map((quarter) => activityValue(quarter, vendor.id, metric))])),
      ]));
      rows.push([
        "quarter", "vendor_id", "vendor", "time_view", "value_unit",
        "contributors", "commits", "merged_prs",
        "active_contributors", "seldom_contributors",
      ]);
      for (const [index, quarter] of quarters.entries()) {
        for (const vendor of vendors) {
          const row = rowFor(quarter, vendor.id);
          const activity = row.contributor_activity;
          rows.push([
            quarter, vendor.id, vendor.name, "quarterly", "count",
            totals.get("contributors").get(vendor.id)[index],
            totals.get("commits").get(vendor.id)[index],
            totals.get("prs").get(vendor.id)[index],
            activity.active, activity.seldom,
          ]);
        }
      }
    } else {
      const metric = document.querySelector('input[name="platform-metric"]:checked').value;
      const scope = document.querySelector('input[name="platform-scope"]:checked').value;
      rows.push([
        "quarter", "vendor_id", "vendor", "scope", "metric", "value_unit",
        "own_vendor_count", "external_count", "unknown_count",
        "covered_history_commits", "total_history_commits",
      ]);
      for (const quarter of quarters) {
        for (const vendor of vendors) {
          const counts = platformData(quarter, vendor.id, scope, metric);
          const history = rowFor(quarter, vendor.id).platform[scope];
          rows.push([
            quarter, vendor.id, vendor.name, scope, metric, "count",
            counts?.vendor, counts?.external,
            counts?.unknown,
            history.covered_history_commits, history.total_history_commits,
          ]);
        }
      }
    }

    const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
    const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `zephyr-vendor-${state.activeTab}-${quarterFrom.value}-${quarterTo.value}.csv`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  function installEvents() {
    document.addEventListener("scroll", hideGroupedTooltip, true);
    window.addEventListener("resize", hideGroupedTooltip);
    for (const [id, checked] of [["select-all-vendors", true], ["clear-vendors", false]]) {
      byId(id).addEventListener("click", () => {
        vendorOptions.querySelectorAll('input[type="checkbox"]').forEach((input) => {
          input.checked = checked;
        });
        updateVendorSelectionCount();
        renderActivity();
        renderPlatform();
      });
    }
    document.querySelectorAll(".sort-button").forEach((button) => {
      button.addEventListener("click", () => {
        const key = button.dataset.sort;
        const direction = state.sort.key === key && state.sort.direction === "ascending"
          ? "descending"
          : "ascending";
        state.sort = { key, direction };
        document.querySelectorAll(".sort-button").forEach((item) => {
          const active = item === button;
          if (active) {
            item.parentElement.setAttribute("aria-sort", direction);
          } else {
            item.parentElement.removeAttribute("aria-sort");
          }
          item.querySelector("span").textContent = active
            ? direction === "ascending" ? "↑" : "↓"
            : "↕";
        });
        if (state.data) {
          renderActivityTable(selectedVendors());
        }
      });
    });
    for (const select of [quarterFrom, quarterTo]) {
      select.addEventListener("change", () => {
        if (quarterIndex(quarterFrom.value) > quarterIndex(quarterTo.value)) {
          if (select === quarterFrom) {
            quarterTo.value = quarterFrom.value;
          } else {
            quarterFrom.value = quarterTo.value;
          }
        }
        renderActivity();
        renderPlatform();
      });
    }
    vendorOptions.addEventListener("change", () => {
      updateVendorSelectionCount();
      renderActivity();
      renderPlatform();
    });
    document.querySelectorAll('input[name="platform-metric"], input[name="platform-scope"]').forEach((input) => {
      input.addEventListener("change", renderPlatform);
    });

    const tabs = [byId("activity-tab"), byId("platform-tab")];
    tabs.forEach((tab, index) => {
      tab.addEventListener("click", () => switchTab(index === 0 ? "activity" : "platform"));
      tab.addEventListener("keydown", (event) => {
        let nextIndex = index;
        if (event.key === "ArrowRight") {
          nextIndex = (index + 1) % tabs.length;
        } else if (event.key === "ArrowLeft") {
          nextIndex = (index + tabs.length - 1) % tabs.length;
        } else if (event.key === "Home") {
          nextIndex = 0;
        } else if (event.key === "End") {
          nextIndex = tabs.length - 1;
        } else {
          return;
        }
        event.preventDefault();
        switchTab(nextIndex === 0 ? "activity" : "platform", true);
      });
    });
    byId("download-csv").addEventListener("click", downloadCsv);
  }

  function showFatalError(error) {
    setMessage(error instanceof Error ? error.message : "The dashboard data could not be loaded.", "error");
    byId("updated-at").textContent = "Unavailable";
    byId("revision-link").textContent = "Unavailable";
    byId("quarter-from").disabled = true;
    byId("quarter-to").disabled = true;
    byId("download-csv").disabled = true;
    byId("select-all-vendors").disabled = true;
    byId("clear-vendors").disabled = true;
    byId("vendor-selection-count").textContent = "Unavailable";
    vendorOptions.replaceChildren(element("span", "loading-copy", "Vendor filters unavailable until data loads."));
    byId("methodology-list").replaceChildren(element("li", "", "Methodology unavailable until dashboard data loads."));
    byId("platform-coverage-note").textContent = "Historical platform classification coverage is unavailable.";
    byId("platform-range-coverage").textContent = "Selected-range platform history coverage is unavailable.";
    for (const id of ["activity-pr-coverage", "platform-pr-coverage"]) {
      byId(id).textContent = "PR counts are a lower bound; coverage data is unavailable.";
    }
    byId("activity-table-body").replaceChildren();
    const row = element("tr");
    const cell = element("td", "table-empty", "Dashboard data is unavailable.");
    cell.colSpan = 4;
    row.append(cell);
    byId("activity-table-body").append(row);
    for (const id of ["contributors", "commits", "prs", "contributor-activity"]) {
      byId(`${id}-chart`).hidden = true;
      byId(`${id}-empty`).hidden = false;
      byId(`${id}-empty`).textContent = "Dashboard data is unavailable.";
    }
    byId("platform-chart").hidden = true;
    byId("platform-empty").hidden = false;
    byId("platform-empty").textContent = "Dashboard data is unavailable.";
  }

  async function start() {
    installEvents();
    try {
      const response = await fetch("./data/dashboard.json", { cache: "no-cache" });
      if (!response.ok) {
        throw new Error(`Dashboard data could not be loaded (HTTP ${response.status}).`);
      }
      state.data = validateData(await response.json());
      renderMetadata();
      renderVendors();
      renderQuarterSelectors();
      renderMethodology();
      byId("download-csv").disabled = false;
      if (!window.Chart) {
        const existing = message.textContent;
        setMessage(`${existing ? `${existing} ` : ""}Charts are unavailable because the Chart.js CDN did not load.`, "error");
      }
      renderActivity();
      renderPlatform();
    } catch (error) {
      showFatalError(error);
    }
  }

  start();
})();
