// Unit tests for src/hmi.mjs with a synthetic hmi-dump tree (shape copied from a real PanelView 800 app).
import assert from "node:assert/strict";
import { summarizeHmi, unknownScreenTags, embeddedTags } from "../src/hmi.mjs";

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
assert.deepEqual(diag.objects.map((o) => o.type), ["text", "image"]);
assert.equal(diag.objects[1].image, "AlertError.png");

const banner = s.screens[1];
assert.equal(banner.objects[0].type, "text (with embedded tags)");
assert.deepEqual(banner.objects[0].tags, { "Text embedded #1": "$SysAlarmMsg" });
assert.equal(banner.objects[1].type, "button");
assert.equal(banner.objects[1].functionKey, "F1");

const overview = s.screens[3];
const btn = overview.objects[1];
assert.deepEqual(btn.tags, { "Write Tag": "Start_Btn" }); // empty tag props dropped
assert.equal(btn.children, 2);
assert.deepEqual(overview.objects[0], { name: "LevelText", type: "text (with embedded tags)", left: 10, top: 20, width: 200, height: 40, text: "Level /*N:5 Tank_Level NOFILL DP:1*/ %", tags: { "Text embedded #1": "Tank_Level" } });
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

console.log("hmi tests passed");
