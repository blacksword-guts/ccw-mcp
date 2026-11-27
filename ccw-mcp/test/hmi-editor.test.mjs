// Unit tests for hmi-editor/model.mjs (no CCW needed): dump -> model -> save spec round trip.
import assert from "node:assert/strict";
import { colorToCss, cssToColor, screenSize, resolveType, dumpToModel, parsePropType, enumName, reduceSchema, defaultObject, writableProps, toSaveSpec, checkModel } from "../hmi-editor/model.mjs";

const N = (props, children) => ({ key: null, props, ...(children !== undefined ? { children } : {}) });

// colors: COLORREF 0x00BBGGRR
assert.equal(colorToCss(16252928), "#0000f8");
assert.equal(colorToCss("248"), "#f80000");
assert.equal(cssToColor("#1e2a38"), 0x382a1e);
assert.equal(cssToColor(colorToCss(16316664)), 16316664);

assert.deepEqual(screenSize("2711R-T10T_L"), { width: 800, height: 600 });
assert.deepEqual(screenSize("2711R-T7T"), { width: 800, height: 480 });
assert.deepEqual(screenSize("2711R-T4T"), { width: 480, height: 272 });

// type resolution, including groups split by child count / default text / default name
assert.deepEqual(resolveType({ "Number of Digits": "6" }), { type: "NumericDisplay", exact: true });
assert.deepEqual(resolveType({ "Write Tag": "", "Indicator Tag": "" }, 3), { type: "MaintainedPushButton", exact: true });
assert.deepEqual(resolveType({ "Write Tag": "", "Indicator Tag": "" }, 5), { type: "MultistatePushButton", exact: true });
assert.deepEqual(resolveType({ Text: "Goto Config", "Enable Touch": "True" }), { type: "GotoConfig", exact: true });
assert.deepEqual(resolveType({ Text: "Next", "Function Key": "" }), { type: "NextScreen", exact: true });
assert.deepEqual(resolveType({ Text: "Go!", "Function Key": "" }), { type: "GotoConfig", exact: false });
assert.deepEqual(resolveType({ Name: "Ellipse_3", "Line Color": "0" }), { type: "Ellipse", exact: true });
assert.deepEqual(resolveType({ Name: "Pump", "Line Color": "0" }), { type: "Rectangle", exact: false });
assert.deepEqual(resolveType({ "Border Style": "1", Shape: "0", "Corner Radius": "12" }, 1), { type: "AnalogGauge", exact: true });
assert.deepEqual(resolveType({ Text: "/*N:5 X NOFILL DP:1*/" }), { type: "Text", exact: true });

// dump -> model
const dump = N({}, [
  N({ PlatformType: "2711R-T10T_L" }, [N({ protocol: "AB_MICRO800_ETHERNET" }, [N({ Device_Name: "PLC-1" })])]),
  N({}, [
    N({}, [N({ "Tag Name": "Tank_Level", Controller: "PLC-1", Address: "AI_Tank_Level_Pct", "Data Type": "4", Access: "3" })]),
    N({}, [N({ "Tag Name": "Page", "Data Type": "2" })]),
    N({}, [N({ "Tag Name": "$SysClockHour" })]),
  ]),
  N({}, [
    N({ "Use Alarm Colors": "False", "Focus Cursor Color": "1", Name: "Alarm Banner", Width: "800", Height: "100" }, [N({ Text: "/*S:0 $SysAlarmMsg SPACEFILL*/", Name: "Text_2" })]),
    N({ "Screen Number": "2", "Focus Cursor Color": "1", Name: "Overview", "Background Color": "0" }, [
      N({ "Number of Digits": "5", "Read Tag": "Tank_Level", Name: "Lvl", Left: "10", Top: "10", Width: "100", Height: "40", "Font Bold": "0", Alignment: "4" }),
      N({ "Hold Time (msec)": "500", "Write Tag": "Go", "Indicator Tag": "", Name: "GoBtn", Left: "700", Top: "560", Width: "200", Height: "80" }, [N({ Value: "0", Text: "GO", Color: "255" }), N({ Value: "1", Text: "ON" }), N({ Text: "Error" })]),
    ]),
    N({ "Screen Number": "1", "Focus Cursor Color": "1", Name: "Screen_1" }, []),
  ]),
]);
const m = dumpToModel(dump);
assert.deepEqual(m.platform, { type: "2711R-T10T_L", width: 800, height: 600 });
assert.deepEqual(m.controllers, ["PLC-1"]);
assert.deepEqual(m.tags.map((t) => [t.name, t.kind]), [["Tank_Level", "external"], ["Page", "memory"]]);
assert.deepEqual(m.screens.map((s) => [s.name, s.kind, s.editable]), [["Alarm Banner", "alarm banner", false], ["Screen_1", "screen", true], ["Overview", "screen", true]]);
const ov = m.screens.find((s) => s.name === "Overview");
assert.deepEqual(ov.objects.map((o) => o.type), ["NumericDisplay", "MomentaryPushButton"]);
assert.equal(ov.objects[1].states.length, 3);
assert.equal(ov.origName, "Overview");

// schema
assert.deepEqual(parsePropType("enum EnumShape {RECTANGLE,ROUNDED_RECTANGLE}"), { kind: "enum", name: "EnumShape", options: ["RECTANGLE", "ROUNDED_RECTANGLE"], values: [0, 1] });
assert.deepEqual(parsePropType("enum EnumBorderStyle {BORDER_NONE=0,BORDER_LINE=4}").values, [0, 4]);
assert.equal(enumName("4", parsePropType("enum EnumBorderStyle {BORDER_NONE=0,BORDER_LINE=4}")), "BORDER_LINE");
assert.equal(enumName("border_none", parsePropType("enum EnumBorderStyle {BORDER_NONE=0,BORDER_LINE=4}")), "BORDER_NONE");
assert.equal(parsePropType("UInt32").kind, "int");
assert.equal(parsePropType("Boolean").kind, "bool");
assert.equal(parsePropType("Nullable`1").kind, "nullable");
assert.equal(parsePropType("States").kind, "complex");
const P = (name, type, write = true, value = null) => ({ name, type, write, value });
const schema = reduceSchema({
  scratchScreen: { props: [P("Screen Number", "Int32", true, 3), P("Name", "String", true, "Screen_3"), P("Background Color", "UInt32", true, 16316664)] },
  devices: {
    NumericDisplay: { props: [P("Name", "String"), P("Left", "Int32", true, 100), P("Top", "Int32", true, 100), P("Width", "Int32", true, 100), P("Height", "Int32", true, 100), P("Read Tag", "String", true, ""), P("Number of Digits", "UInt32", true, 6), P("Font Bold", "Boolean", true, false), P("Alignment", "enum EnumAlignment {A,B}", true, 4)], children: [] },
    MomentaryPushButton: { props: [P("Name", "String"), P("Left", "Int32"), P("Top", "Int32"), P("Width", "Int32"), P("Height", "Int32"), P("Write Tag", "String"), P("Indicator Tag", "String"), P("States", "States", true), P("Current Displayed State", "UInt32", false, 1)],
      children: [{ props: [P("Value", "Nullable`1", true, 0), P("Text", "String", true, ""), P("Color", "UInt32", true, 16252928)] }, { props: [P("Value", "Nullable`1"), P("Text", "String"), P("Color", "UInt32")] }, { props: [P("Value", "Nullable`1"), P("Text", "String", true, "Error"), P("Color", "UInt32")] }] },
    Ack: "<error: NullReferenceException>",
  },
  systemImages: ["VesselLarge.bmp"],
});
assert.deepEqual(schema.unavailable, ["Ack"]);
assert.equal(schema.devices.MomentaryPushButton.childCount, 3);
assert.deepEqual(schema.systemImages, ["VesselLarge.bmp"]);

const d = defaultObject(schema, "NumericDisplay", { Name: "N1", Left: "40" });
assert.equal(d.props.Left, "40");
assert.equal(d.props["Number of Digits"], "6");
assert.equal(d.isNew, true);
assert.throws(() => defaultObject(schema, "Nope"));
const b = defaultObject(schema, "MomentaryPushButton");
assert.equal(b.states.length, 3);
assert.equal(b.states[0].Color, "16252928");
assert.ok(!("States" in b.props)); // complex props are never copied

// writable filter: unknown, read-only, complex and empty non-string values are dropped
assert.deepEqual(writableProps(schema.devices.MomentaryPushButton.props, { Name: "B", "Write Tag": "", "Current Displayed State": "1", States: "x", Bogus: "1", Left: "" }), { Name: "B", "Write Tag": "" });

// save spec: renamed screen deletes its old name; system screens are never written
ov.name = "Main";
const { spec, warnings } = toSaveSpec(m, schema, { screens: [ov.id, m.screens[0].id], tags: ["Tank_Level"], deleteTags: ["Old"] });
assert.deepEqual(spec.deleteScreens, ["Overview"]);
assert.deepEqual(spec.deleteTags, ["Old"]);
assert.equal(spec.screens.length, 1);
assert.equal(spec.screens[0].replace, true);
assert.equal(spec.screens[0].props.Name, "Main");
assert.equal(spec.screens[0].props["Screen Number"], "2");
assert.equal(spec.screens[0].objects[0].type, "NumericDisplay");
assert.equal(spec.screens[0].objects[0].props["Read Tag"], "Tank_Level");
assert.equal(spec.screens[0].objects[1].states.length, 3);
assert.deepEqual(spec.screens[0].objects[1].states[0].props, { Value: "0", Text: "GO", Color: "255" });
assert.deepEqual(spec.externalTags, [{ props: { "Tag Name": "Tank_Level", Controller: "PLC-1", Address: "AI_Tank_Level_Pct", "Data Type": "4", Access: "3" } }]);
assert.deepEqual(warnings, []);

// checks: off-screen and missing tag
const issues = checkModel(m).map((i) => i.msg);
assert.ok(issues.some((x) => /GoBtn: outside the 800x600/.test(x)));
assert.ok(issues.some((x) => /Write Tag 'Go' is not an HMI tag/.test(x)));
assert.ok(!issues.some((x) => /Lvl/.test(x)));

console.log("hmi-editor model tests passed");
