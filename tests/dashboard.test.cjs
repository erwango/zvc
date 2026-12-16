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
      tag, children: [], style: {},
      set id(value) { nodes.set(value, this); },
      setAttribute() {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      getBoundingClientRect() { return { width: 320, height: 180 }; },
    };
  }
  const document = {
    getElementById: (id) => nodes.get(id),
    createElement: node,
    createTextNode: (text) => ({ textContent: text }),
    body: node("body"),
    documentElement: { clientWidth: viewportWidth, clientHeight: 700 },
  };
  const source = readFileSync(join(__dirname, "../assets/dashboard.js"), "utf8")
    .replace("  start();",
      "  globalThis.api = {state, groupedTooltipOptions, renderAreaMapping};");
  const context = vm.createContext({ document, Intl });
  vm.runInContext(source, context);
  return { ...context.api, nodes, node };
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

test("area mapping excludes MPU areas only in MCU-focused scope", () => {
  const api = dashboard();
  const container = api.node("div");
  api.nodes.set("area-mapping", container);
  api.state.data = { platform_areas: { st: [
    { name: "STM32 MCU", mpu: false }, { name: "STM32 MPU", mpu: true },
  ] } };
  api.renderAreaMapping([vendors[0]], "mcu");
  assert.deepEqual(container.children.map((child) => child.textContent), ["ST: STM32 MCU"]);
  api.renderAreaMapping([vendors[0]], "all");
  assert.deepEqual(container.children.map((child) => child.textContent),
    ["ST: STM32 MCU", "ST: STM32 MPU · MPU"]);
});
