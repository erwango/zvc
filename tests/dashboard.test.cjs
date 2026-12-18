// SPDX-FileCopyrightText: 2026 Erwan Gouriou
// SPDX-License-Identifier: Apache-2.0

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function dashboard(viewportWidth = 1000) {
  const nodes = new Map();
  function node(tag) {
    return {
      tag, children: [], style: {}, handlers: {}, parentElement: { style: {} },
      set id(value) { nodes.set(value, this); },
      setAttribute() {},
      addEventListener(type, handler) { this.handlers[type] = handler; },
      click() {},
      remove() {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      getBoundingClientRect() { return { width: 320, height: 180 }; },
    };
  }
  const html = readFileSync(join(__dirname, "../index.html"), "utf8");
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    nodes.set(id, node("div"));
  }
  const controls = {
    metric: Object.assign(node("input"), { value: "commits" }),
    series: Object.assign(node("input"), { value: "both" }),
  };
  const document = {
    getElementById: (id) => nodes.get(id),
    createElement: node,
    createTextNode: (text) => ({ textContent: text }),
    body: node("body"),
    documentElement: { clientWidth: viewportWidth, clientHeight: 700 },
    addEventListener() {},
    querySelector(selector) {
      return selector.includes("platform-series") ? controls.series : controls.metric;
    },
    querySelectorAll(selector) {
      return [
        ...(selector.includes("platform-metric") ? [controls.metric] : []),
        ...(selector.includes("platform-series") ? [controls.series] : []),
      ];
    },
  };
  nodes.get("vendor-options").querySelectorAll = () => vendors.map(({ id }) => ({ value: id }));
  class Chart {
    constructor(canvas, config) { Object.assign(this, config); }
    update() {}
  }
  const source = readFileSync(join(__dirname, "../assets/dashboard.js"), "utf8")
    .replace("  start();",
      "  globalThis.api = {state, groupedTooltipOptions, renderAreaMapping, renderPlatform, renderContributorActivity, installEvents, downloadCsv};");
  const downloads = [];
  const context = vm.createContext({
    document, Intl, Blob, window: { Chart, addEventListener() {} },
    URL: {
      createObjectURL(blob) { downloads.push(blob); return "blob:test"; },
      revokeObjectURL() {},
    },
  });
  vm.runInContext(source, context);
  return { ...context.api, nodes, node, controls, downloads };
}

const vendors = [
  { id: "st", name: "ST", color: "#087e8b" },
  { id: "nxp", name: "NXP", color: "#db9c12" },
];

function hover(api, categories, counts, x = 200) {
  const below = [];
  const handler = api.groupedTooltipOptions(
    ["2026-Q3"], vendors, categories, (_, vendor) => counts[vendor],
  );
  const chart = {
    width: 1000, height: 440,
    canvas: {
      getBoundingClientRect: () => ({ left: 0, top: 100, width: 1000, height: 440 }),
      closest: () => ({ after: (popup) => below.push(popup) }),
    },
    getDatasetMeta: (index) => ({ data: [{ x: x + index * 10, width: 8 }] }),
  };
  const tooltip = {
    opacity: 1, caretY: 200,
    dataPoints: [1, 2, 0, 3].map((datasetIndex) => ({ datasetIndex, dataIndex: 0 })),
  };
  handler.external({ chart, tooltip });
  return { popup: api.nodes.get("grouped-chart-tooltip"), handler, chart, tooltip, below };
}

test("both stacked charts sort by vendor totals and keep category counts together", () => {
  for (const [first, second] of [["active", "seldom"], ["vendor", "external"]]) {
    const api = dashboard();
    const categories = [[first, first], [second, second]];
    const counts = {
      st: { [first]: 11, [second]: 10 },
      nxp: { [first]: 2, [second]: 30 },
    };
    const { popup } = hover(api, categories, counts);
    const rows = popup.children[1].children[1].children;
    assert.deepEqual(rows.map((row) => row.children.map((cell) => cell.textContent)),
      [["NXP", "2", "30", "32"], ["ST", "11", "10", "21"]]);
  }
});

test("tooltips stay beside the quarter or below the chart when neither side fits", () => {
  const categories = [["active", "Active"], ["seldom", "Seldom"]];
  const counts = { st: { active: 11, seldom: 10 }, nxp: { active: 2, seldom: 30 } };
  const right = hover(dashboard(), categories, counts);
  assert.ok(parseFloat(right.popup.style.left) > 234);
  const left = hover(dashboard(), categories, counts, 800);
  assert.ok(parseFloat(left.popup.style.left) + 320 < 796);
  const narrow = hover(dashboard(340), categories, counts, 150);
  assert.equal(narrow.popup.style.position, "static");
  assert.equal(narrow.below[0], narrow.popup);
  right.handler.external({ chart: right.chart, tooltip: { opacity: 0 } });
  assert.equal(right.popup.hidden, true);
});

test("area mapping includes MPU areas by default", () => {
  const api = dashboard();
  const container = api.node("div");
  api.nodes.set("area-mapping", container);
  api.state.data = { platform_areas: { st: [
    { name: "STM32 MCU", mpu: false }, { name: "STM32 MPU", mpu: true },
  ] } };
  api.renderAreaMapping([vendors[0]]);
  assert.deepEqual(container.children.map((child) => child.textContent),
    ["ST: STM32 MCU", "ST: STM32 MPU · MPU"]);
});

test("platform chart defaults to both series and can show either series alone", () => {
  const api = dashboard();
  api.nodes.get("quarter-from").value = "2026-Q3";
  api.nodes.get("quarter-to").value = "2026-Q3";
  api.state.data = {
    quarters: ["2026-Q3"], vendors, coverage: { pr_complete_quarters: ["2026-Q3"] },
    platform_areas: Object.fromEntries(vendors.map(({ id }) => [id, [
      { name: "MCU", mpu: false }, { name: "MPU", mpu: true },
    ]])),
    rows: vendors.map(({ id }) => ({
      quarter: "2026-Q3", vendor: id,
      platform: Object.fromEntries([["mcu", 1], ["all", 4]].map(([scope, count]) => [scope, {
        covered_history_commits: 1, total_history_commits: 1,
        commits: { vendor: count, external: 2, unknown: 3 },
      }])),
    })),
  };
  api.installEvents();
  api.renderPlatform();
  let datasets = api.state.charts["platform-chart"].data.datasets;
  assert.deepEqual(Array.from(datasets, ({ hidden }) => Boolean(hidden)),
    [false, false, false, false]);
  assert.equal(datasets[0].data[0], 4);
  assert.equal(api.nodes.get("area-mapping").children.length, 4);

  const tooltipHeadings = (indices) => {
    const tooltip = api.state.charts["platform-chart"].options.plugins.tooltip;
    tooltip.external({
      chart: {
        width: 1000, height: 440,
        canvas: {
          getBoundingClientRect: () => ({ left: 0, top: 100, width: 1000, height: 440 }),
          closest: () => ({ after() {} }),
        },
        getDatasetMeta: (index) => ({ data: [{ x: 200 + index * 10, width: 8 }] }),
      },
      tooltip: {
        opacity: 1, caretY: 200,
        dataPoints: indices.map((datasetIndex) => ({ datasetIndex, dataIndex: 0 })),
      },
    });
    return api.nodes.get("grouped-chart-tooltip").children[1].children[0].children[0].children
      .map((cell) => cell.textContent);
  };
  assert.deepEqual(tooltipHeadings([0, 1, 2, 3]),
    ["Vendor", "Own vendor", "External", "Total"]);

  api.controls.series.value = "own";
  api.controls.series.handlers.change();
  datasets = api.state.charts["platform-chart"].data.datasets;
  assert.deepEqual(Array.from(datasets, ({ hidden }) => Boolean(hidden)),
    [false, true, false, true]);
  assert.deepEqual(tooltipHeadings([0, 2]), ["Vendor", "Own vendor", "Total"]);

  api.controls.series.value = "external";
  api.controls.series.handlers.change();
  datasets = api.state.charts["platform-chart"].data.datasets;
  assert.deepEqual(Array.from(datasets, ({ hidden }) => Boolean(hidden)),
    [true, false, true, false]);
  assert.deepEqual(tooltipHeadings([1, 3]), ["Vendor", "External", "Total"]);
});

test("platform scope selector is removed and area mapping is collapsible", () => {
  const html = readFileSync(join(__dirname, "../index.html"), "utf8");
  assert.doesNotMatch(html, /name="platform-scope"/);
  assert.match(html, /<details class="area-mapping-card card">/);
  assert.match(html, /name="platform-series" value="both" checked/);
});

test("contributor chart labels use frequent and occasional with unchanged counts", () => {
  const api = dashboard();
  api.nodes.get("contributor-activity-chart").parentElement = { style: {} };
  api.state.data = {
    rows: vendors.map(({ id }) => ({
      quarter: "2026-Q3", vendor: id, contributors: 3,
      contributor_activity: { active: 1, seldom: 2 },
    })),
  };
  api.renderContributorActivity(["2026-Q3"], vendors);
  const datasets = api.state.charts["contributor-activity-chart"].data.datasets;
  assert.deepEqual(Array.from(datasets, ({ label, data }) => [label, ...data]),
    [["ST · Frequent", 1], ["ST · Occasional", 2],
      ["NXP · Frequent", 1], ["NXP · Occasional", 2]]);
});

test("activity CSV uses renamed categories and preserves pending PRs as empty", async () => {
  const api = dashboard();
  api.nodes.get("quarter-from").value = "2026-Q3";
  api.nodes.get("quarter-to").value = "2026-Q3";
  api.state.data = {
    quarters: ["2026-Q3"], vendors, coverage: { pr_complete_quarters: [] },
    rows: vendors.map(({ id }) => ({
      quarter: "2026-Q3", vendor: id, contributors: 3, commits: 12, prs: 4,
      contributor_activity: { active: 1, seldom: 2 },
    })),
  };
  api.downloadCsv();
  const lines = (await api.downloads[0].text()).trim().split("\r\n");
  assert.ok(lines[0].endsWith('"frequent_contributors","occasional_contributors"'));
  assert.equal(lines[1], '"2026-Q3","st","ST","quarterly","count","3","12","","1","2"');
});
