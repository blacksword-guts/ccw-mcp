// Unit tests for src/hmi.mjs with a synthetic hmi-dump tree (shape copied from a real PanelView 800 app).
import assert from "node:assert/strict";
import { summarizeHmi, unknownScreenTags, embeddedTags, objectType, toApplySpec, checkWriteSpec, colorRef } from "../src/hmi.mjs";

const N = (props, children) => ({ key: null, props, ...(children !== undefined ? { children } : {}) });

const tree = N({}, [
  N({ PlatformType: "2711R-T10T_L", PlatformVersion: "8.12", SoftwareVersion: "12.4" }, [
    N({ protocol: "AB_MICRO800_ETHERNET" }, [N({ Device_Name: "PLC-1", Device_ModelInfo_Model: "Micro800" })]),
  ]),
  N({}, [N({}, [
    N({ "Tag Name": "Tank_Level", Controller: "PLC-1", Address: "AI_Tank_Level_Pct", "Data Type": "Real", Access: "1" }),
    N({ "Tag Name": "$SysClockHour", Access: "3" }),
  ])]),
  N({ DefaultFontSize: "14" }, [
    N({ "Display Error Alert": "True", Left: "0", Top: "4", Width: "800", Height: "100", "Focus Cursor Color": "1", Name: "Diagnostics" }, [
      N({ Text: "", Name: "Text_1", Left: "49", Top: "12", Width: "600", Height: "74" }),
      N({ "Image Name": "AlertError.png", Name: "Image_1", Left: "9", Top: "8", Width: "24", Height: "24" }),
    ]),
    N({ "Use Alarm Colors": "False", "Focus Cursor Color": "1", Name: "Alarm Banner", Width: "800", Height: "100" }, [
      N({ Text: "/*S:0 $SysAlarmMsg SPACEFILL*/", Name: "Text_2", Left: "15", Top: "8" }),
      N({ Text: "Ack", "Function Key": "F1", "Enable Touch": "True", Name: "Ack", Description: "Ack connected with $SysAlarmAck" }),
    ]),
    N({ "Screen Number": "2", "Focus Cursor Color": "1", Name: "Overview" }, [
      N({ Text: "Level /*N:5 Tank_Level NOFILL DP:1*/ %", Name: "LevelText", Left: "10", Top: "20", Width: "200", Height: "40" }),
      N({ Text: "Start", "Enable Touch": "True", "Write Tag": "Start_Btn", "Indicator Tag": "", "Visibility Tag": "", Name: "StartBtn" }, [N({ State: "0" }), N({ State: "1" })]),
    ]),
    N({ "Screen Number": "1", "Access Rights": "", "Focus Cursor Color": "1", Name: "Screen_1" }, [
      N({ Text: "Goto Config", "Enable Touch": "True", "Function Key": "", Name: "DefaultName_5", Left: "700", Top: "525", Width: "100", Height: "75" }),
    ]),
  ]),
]);

const s = summarizeHmi(tree);
assert.deepEqual(s.platform, { type: "2711R-T10T_L", version: "8.12", software: "12.4" });
assert.deepEqual(s.comms, [{ protocol: "AB_MICRO800_ETHERNET" }, { device: "PLC-1", model: "Micro800" }]);
assert.equal(s.tags.length, 2);

// screens: system screens first (no number), then user screens by number
assert.deepEqual(s.screens.map((x) => [x.name, x.kind, x.number]), [
  ["Diagnostics", "diagnostics", null], ["Alarm Banner", "alarm banner", null], ["Screen_1", "screen", 1], ["Overview", "screen", 2],
]);
const diag = s.screens[0];
assert.equal(diag.width, 800);
assert.deepEqual(diag.objects.map((o) => o.type), ["Text", "Image"]);
assert.equal(diag.objects[1].image, "AlertError.png");

const banner = s.screens[1];
assert.equal(banner.objects[0].type, "AlarmMessage");
assert.deepEqual(banner.objects[0].tags, { "Text embedded #1": "$SysAlarmMsg" });
assert.ok(banner.objects[1].type.startsWith("button (Ack|"));
assert.equal(banner.objects[1].functionKey, "F1");

const overview = s.screens[3];
const btn = overview.objects[1];
assert.equal(btn.type, "MaintainedPushButton|MultistatePushButton");
assert.deepEqual(btn.tags, { "Write Tag": "Start_Btn" }); // empty tag props dropped
assert.equal(btn.children, 2);
assert.deepEqual(overview.objects[0], { name: "LevelText", type: "Text (with embedded tags)", left: 10, top: 20, width: 200, height: 40, text: "Level /*N:5 Tank_Level NOFILL DP:1*/ %", tags: { "Text embedded #1": "Tank_Level" } });
assert.equal(s.screens[2].objects[0].functionKey, undefined);

// screen objects are not walked as tags/screens themselves
assert.equal(s.screens.length, 4);

// bindings to tags the HMI doesn't define ($Sys tags are skipped)
assert.deepEqual(unknownScreenTags(s), [{ screen: "Overview", object: "StartBtn", property: "Write Tag", tag: "Start_Btn" }]);

assert.deepEqual(embeddedTags("a /*S:0 X*/ b /*N:5 Y.Z DP:1*/"), ["X", "Y.Z"]);
assert.deepEqual(embeddedTags(undefined), []);

// depth-truncated screen
const t = summarizeHmi(N({}, [N({ "Screen Number": "3", "Focus Cursor Color": "1", Name: "Deep" }, "7 (truncated)")]));
assert.deepEqual(t.screens[0].objects, []);
assert.equal(t.screens[0].objectsTruncated, "7 (truncated)");

// CCW type names from properties that only one panel-device type has
assert.equal(objectType({ "Hold Time (msec)": "500", "Write Tag": "" }), "MomentaryPushButton");
assert.equal(objectType({ "Number of Digits": "6", "Read Tag": "X" }), "NumericDisplay");
assert.equal(objectType({ "Fill From Direction": "2" }), "BarGraph");
assert.equal(objectType({ "Animation Option": "1" }), "MultistateIndicator");
assert.equal(objectType({ "Border Style": "1", Shape: "0", "Corner Radius": "12" }), "Border");
assert.equal(objectType({ "Corner Radius": "12", "Line Color": "0" }), "RoundedRectangle");
assert.equal(objectType({ Text: "/*S:0 $SysAlertMsg SPACEFILL*/" }), "AlertMessage");

// ---- write spec ----
assert.equal(colorRef("#1E2A38"), 0x382a1e); // COLORREF = 0x00BBGGRR
assert.equal(colorRef("#F8F8F8"), 16316664);
assert.equal(colorRef(255), 255);
const spec = toApplySpec({
  tags: [{ name: "Tank_Level", address: "AI_Tank_Level_Pct" }, { name: "Start", address: "VAR_X", dataType: "bool", description: "go" }],
  memory: [{ name: "Page", dataType: "INT" }],
  screens: [{ name: "Overview", number: 2, replace: true, props: { "Background Color": "#000000" }, objects: [
    { type: "MomentaryPushButton", name: "Btn", left: 10, top: 10, width: 100, height: 50, props: { "Write Tag": "Start" }, states: [{ Text: "GO", Color: "#FF0000" }] },
    { type: "NumericDisplay", left: 750, top: 580, width: 100, height: 50, props: { "Read Tag": "Nope" } },
  ] }],
}, { plcType: (a) => (a === "AI_Tank_Level_Pct" ? "REAL" : null) });
assert.deepEqual(spec.externalTags[0].props, { "Tag Name": "Tank_Level", Controller: "PLC-1", Address: "AI_Tank_Level_Pct", "Data Type": "MvVT_R4" });
assert.equal(spec.externalTags[1].props["Data Type"], "MvVT_BOOL");
assert.equal(spec.externalTags[1].props.Description, "go");
assert.deepEqual(spec.memoryTags[0].props, { "Tag Name": "Page", "Data Type": "MvVT_I2" });
assert.deepEqual(spec.screens[0].props, { Name: "Overview", "Screen Number": 2, "Background Color": 0 });
assert.equal(spec.screens[0].replace, true);
assert.deepEqual(spec.screens[0].objects[0], { type: "MomentaryPushButton", props: { Name: "Btn", Left: 10, Top: 10, Width: 100, Height: 50, "Write Tag": "Start" }, states: [{ props: { Text: "GO", Color: 255 } }] });
assert.deepEqual(checkWriteSpec(spec), [
  "Overview/NumericDisplay: outside the 800x600 screen",
  "Overview/NumericDisplay: Read Tag 'Nope' is not an HMI tag (add it under tags)",
]);

// CCW validation 4002 (names unique across the application) and 4053 (unique state values)
{
  const obj = (name, extra = {}) => ({ type: "Text", name, left: 0, top: 0, width: 10, height: 10, ...extra });
  const s = toApplySpec({ screens: [
    { name: "A", number: 1, objects: [obj("Title"), obj("Step", { type: "MultistateIndicator", states: [{ Value: 0 }, { Value: 10 }, { Value: 10 }, { Text: "err" }] })] },
    { name: "B", number: 2, objects: [obj("title"), obj("Other")] },
  ] });
  const issues = checkWriteSpec(s);
  assert.ok(issues.some((i) => /B\/title: object name 'title' is also used on screen A .*4002/.test(i)), issues.join("\n"));
  assert.ok(issues.some((i) => /A\/Step: state value 10 is used twice .*4053/.test(i)), issues.join("\n"));
  assert.equal(issues.filter((i) => /Other|err/.test(i)).length, 0);
}

console.log("hmi tests passed");
