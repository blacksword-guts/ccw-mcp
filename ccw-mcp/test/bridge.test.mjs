// Unit tests for the pure parts of src/bridge.mjs: the PanelView dump cache (truncate, merge, touched parts).
// No CCW needed. (The long-lived bridge processes themselves are covered by test/smoke.mjs --bridge.)
import assert from "node:assert/strict";
import { truncateDump, mergeDumpParts, touchedParts } from "../src/bridge.mjs";

const leaf = (props) => ({ key: null, props });
const screen = (name, objs) => ({ key: null, props: { Name: name, "Screen Number": "1" }, children: objs.map((o) => leaf({ Name: o })) });
const ORDER = ["GraphicTerminalSettingManager", "GraphicTerminalTagManager", "GraphicTerminalAlarmManager", "GraphicTerminalRecipeManager", "GraphicTerminalScreenManager"];
const dump = {
  ChaFilePath: "C:/x/PV800_App1.cha",
  Order: ORDER,
  Data: {
    key: null, props: {},
    children: [
      { key: null, props: { a: "1" } },
      { key: null, props: {}, children: [{ key: null, props: {}, children: [leaf({ "Tag Name": "T1" })] }] },
      { key: null, props: { n: "0" } },
      { key: null, props: {} },
      { key: null, props: { DefaultFontSize: "14" }, children: [screen("Overview", ["OV_A", "OV_B"]), screen("Tank", ["TK_A"])] },
    ],
  },
};

// truncateDump mirrors the bridge's DumpData cut: children at depth >= max become "N (truncated)"
{
  const t = truncateDump(dump.Data, 2);
  assert.equal(t.children[4].children[0].children, "2 (truncated)");
  assert.equal(t.children[1].children[0].children, "1 (truncated)");
  assert.equal(t.children[0].children, undefined);
  assert.deepEqual(truncateDump(dump.Data, 12), dump.Data);
  assert.ok(Array.isArray(dump.Data.children[4].children[0].children), "input not modified");
}

// touchedParts: what an hmi-apply spec can change
{
  assert.deepEqual(touchedParts({ screens: [{ props: { Name: "Tank" } }, { props: { Name: "Tank" } }] }), { managers: [], screens: ["Tank"] });
  assert.deepEqual(touchedParts({ externalTags: [{}], alarms: [{}] }).managers, ["GraphicTerminalTagManager", "GraphicTerminalAlarmManager"]);
  assert.deepEqual(touchedParts({ deleteTags: ["x"], replaceAlarms: true }).managers, ["GraphicTerminalTagManager", "GraphicTerminalAlarmManager"]);
  assert.deepEqual(touchedParts({ dryRun: true }), { managers: [], screens: [] });
}

// mergeDumpParts: replaced screen, new screen, deleted screen, replaced manager
{
  const parts = {
    ChaFilePath: "C:/x/PV800_App1.cha", Order: ORDER,
    Managers: { GraphicTerminalTagManager: { key: null, props: {}, children: [{ key: null, props: {}, children: [leaf({ "Tag Name": "T1" }), leaf({ "Tag Name": "T2" })] }] } },
    ScreenOrder: ["Overview", "Manual"],
    Screens: { Manual: screen("Manual", ["MN_A"]) },
  };
  const m = mergeDumpParts(dump, parts);
  assert.deepEqual(m.Data.children[4].children.map((s) => s.props.Name), ["Overview", "Manual"], "Tank deleted, Manual added, order from the bridge");
  assert.equal(m.Data.children[4].children[0], m.Data.children[4].children[0]);
  assert.deepEqual(m.Data.children[4].children[0], dump.Data.children[4].children[0], "untouched screen kept");
  assert.equal(m.Data.children[1].children[0].children.length, 2, "tag manager replaced");
  assert.deepEqual(m.Data.children[4].props, { DefaultFontSize: "14" }, "screen manager props kept");
  assert.equal(dump.Data.children[4].children.length, 2, "cached dump not modified");

  // a screen the bridge lists but neither the cache nor the parts have -> can't patch
  assert.equal(mergeDumpParts(dump, { ...parts, ScreenOrder: ["Overview", "Ghost"] }), null);
  // manager layout changed -> can't patch
  assert.equal(mergeDumpParts(dump, { ...parts, Order: ORDER.slice(1) }), null);
  // old cache without Order -> can't patch
  assert.equal(mergeDumpParts({ ...dump, Order: undefined }, parts), null);
  // all screens deleted -> no children key, like the bridge's DumpData
  assert.equal(mergeDumpParts(dump, { ...parts, ScreenOrder: [], Screens: {} }).Data.children[4].children, undefined);
}

console.log("bridge cache tests passed");
