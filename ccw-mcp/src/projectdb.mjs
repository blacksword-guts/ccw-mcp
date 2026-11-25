// Read-only access to a Micro800 project database (PrjLibrary.accdb, the ISaGRAF 5 project store).
import fs from "node:fs";
import MDBReader from "mdb-reader";

const cache = new Map(); // dbPath -> { mtimeMs, db }

const VAR_KIND = { 1: "variable", 2: "fb_instance", 3: "system", 4: "io" };
const DIRECTION = { 1: "input", 2: "output", 3: "internal" };
const ATTRIBUTE = { 1: "Read", 2: "Write", 3: "ReadWrite" };
const DATA_CLASS = { 1: "elementary", 2: "generic", 3: "derived", 4: "array", 5: "structure", 6: "enum" };

export function openDb(dbPath) {
  const st = fs.statSync(dbPath);
  const hit = cache.get(dbPath);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.db;
  // CCW keeps the .accdb open while a solution is loaded; mdb-reader only needs a byte copy.
  const reader = new MDBReader(fs.readFileSync(dbPath));
  const t = (name) => (reader.getTableNames().includes(name) ? reader.getTable(name).getData() : []);
  const db = build(t);
  cache.set(dbPath, { mtimeMs: st.mtimeMs, db });
  return db;
}

function build(t) {
  const pouTypes = new Map(t("POUs type").map((r) => [r.RefPOUType, r.Name]));
  const langs = new Map(t("Languages").map((r) => [r.RefLanguage, r.Name]));
  const defTypes = new Map(t("Definition type").map((r) => [r.RefDefType, r]));
  const allPous = t("POUs");
  const pouById = new Map(allPous.map((r) => [r.RefPOUs, r]));
  const resources = t("Resources");
  const configurations = t("Configurations");
  const ioSyms = new Map(t("I/O Symbols").map((r) => [r.RefSymbols, r]));
  const devices = new Map(t("I/O device").map((r) => [r.RefDevice, r]));
  const deviceInst = new Map(t("Instance of device").map((r) => [r.RefInstance, r]));
  const dims = t("Dimension");
  const arrDims = t("Array type dimension");

  const typeName = (id) => defTypes.get(id)?.Name ?? pouById.get(id)?.Name ?? `#${id}`;

  // User POUs belong to the resource; library/firmware POUs have RefResource 0/null.
  const pous = allPous
    .filter((p) => p.RefResource)
    .sort((a, b) => (a.RefPOUtype - b.RefPOUtype) || (a.Order - b.Order))
    .map((p) => ({
      id: p.RefPOUs,
      name: p.Name,
      type: { 1: "program", 2: "function", 3: "function_block" }[p.RefPOUtype] ?? pouTypes.get(p.RefPOUtype),
      language: langs.get(p.RefLanguage) ?? String(p.RefLanguage),
      order: p.Order,
      comment: p.Comment || p.SingleTextLine || null,
      encrypted: !!p.Encrypted,
      readOnly: !!p.ReadOnly,
      guid: p.GUID,
    }));

  const variables = t("Symbols").map((s) => {
    const kind = VAR_KIND[s.RefVarInstance] ?? String(s.RefVarInstance);
    const global = s.RefScope === 1;
    const v = {
      name: s.Name,
      alias: s.Alias || null,
      type: kind === "fb_instance" ? (pouById.get(s.RefDefType)?.Name ?? typeName(s.RefDefType)) : typeName(s.RefDefType),
      kind,
      scope: global ? "global" : "local",
      pou: global ? null : (pouById.get(s.RefResourcePOU)?.Name ?? null),
      direction: DIRECTION[s.RefDirection] ?? null,
      access: ATTRIBUTE[s.RefAttribute] ?? null,
      initialValue: s.InitialValue ?? null,
      retain: !!s.IsRetain,
      comment: s.SingleTextLine || null,
      stringSize: s.StringSize || undefined,
      wiring: s.Wiring || null,
    };
    if (s.HasDimension) {
      v.dimensions = dims.filter((d) => d.RefSymbols === s.RefSymbols).sort((a, b) => a.Order - b.Order).map((d) => [d.Start, d.End]);
    }
    const io = ioSyms.get(s.RefSymbols);
    if (io) {
      const inst = deviceInst.get(io.RefInstance);
      v.ioDevice = devices.get(io.RefDevice)?.Name ?? null;
      v.ioSlot = inst?.Index ?? null; // 0 = embedded, 1xx = plug-in, 2xx = expansion
      v.ioChannel = io.PhysicalOrder;
    }
    for (const k of Object.keys(v)) if (v[k] === undefined) delete v[k];
    return v;
  });

  const dataTypes = [...defTypes.values()]
    .filter((d) => d.RefDataType >= 3)
    .map((d) => {
      const out = { name: d.Name, class: DATA_CLASS[d.RefDataType], user: d.RefLibrary == null, comment: d.SingleTextLine || null };
      if (d.RefDataType === 4) {
        out.elementType = typeName(d.RefDefType1);
        out.dimensions = arrDims.filter((x) => x.RefDefType === d.RefDefType).sort((a, b) => a.Order - b.Order).map((x) => [x.Start, x.End]);
      }
      if (d.RefDataType === 5) {
        out.fields = t("Fields").filter((f) => f.RefDefType === d.RefDefType).sort((a, b) => a.Order - b.Order)
          .map((f) => ({ name: f.Name, type: typeName(f.RefDefType1), comment: f.SingleTextLine || null }));
      }
      if (d.RefDataType === 3) out.baseType = typeName(d.RefDefType1);
      return out;
    });

  // Parameters of user function blocks / functions (local symbols with input/output direction) and library blocks.
  const libParams = t("Functions and FB Parameters");
  const parDir = new Map(t("Parameter direction").map((r) => [r.RefParDirection, r.Name]));
  const blockSignature = (name) => {
    const p = allPous.find((x) => x.Name.toLowerCase() === name.toLowerCase());
    if (!p) return null;
    const params = libParams.filter((x) => x.RefPOUs === p.RefPOUs).sort((a, b) => a.Order - b.Order)
      // RefParamInstance 2 = FB instance: RefDefType is then a POU id (ids overlap with data types, e.g. 3 = R_TRIG / DINT).
      .map((x) => ({ name: x.Name, type: x.RefParamInstance === 2 ? (pouById.get(x.RefDefType)?.Name ?? typeName(x.RefDefType)) : typeName(x.RefDefType), direction: parDir.get(x.RefParDirection) ?? x.RefParDirection, initialValue: x.InitValue ?? null, comment: x.SingleTextLine || null }));
    return { name: p.Name, kind: pouTypes.get(p.RefPOUtype), user: !!p.RefResource, comment: p.Comment || p.SingleTextLine || null, params };
  };

  const project = t("Project")[0] || {};
  return {
    project: { name: project.Name, dbVersion: project.DBVersion, isBuildDone: project.IsBuildDone, guid: project.GUID },
    configuration: configurations[0]?.Name ?? null,
    resource: resources[0] ? { name: resources[0].Name, compileVersion: resources[0].NumVersionCompil, lastModified: resources[0].LastModifDate ? new Date(resources[0].LastModifDate * 1000).toISOString() : null } : null,
    pous,
    variables,
    dataTypes,
    defines: t("Defines").map((d) => ({ name: d.Name, value: d.Define, comment: d.SingleTextLine || null })),
    blockSignature,
    libraryBlocks: () => allPous.filter((p) => !p.RefResource && [2, 3].includes(p.RefPOUtype)).map((p) => ({ name: p.Name, kind: pouTypes.get(p.RefPOUtype), comment: p.SingleTextLine || p.Comment || null })),
  };
}
