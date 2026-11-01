// Unit tests for src/kb.mjs and src/logbook.mjs (no CCW project needed).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ingestFile, search, listSources, extractText } from "../src/kb.mjs";
import { addEntry, listEntries, updateEntry, parseFrontmatter } from "../src/logbook.mjs";
import { buildVault, linkIndex, GEN_END } from "../src/vault.mjs";

/** Builds a minimal valid PDF with one text line per page (correct xref offsets). */
function makePdf(pageTexts) {
  const objs = [];
  const n = pageTexts.length;
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Kids [${pageTexts.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${n} >>`);
  pageTexts.forEach((t, i) => {
    const stream = `BT /F1 12 Tf 72 720 Td (${t.replace(/[()\\]/g, "\\$&")}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${3 + n * 2} 0 R >> >> >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ccw-kb-"));
const vault = path.join(tmp, "Vault");
const pdf = path.join(tmp, "Micro800 manual.pdf");
fs.writeFileSync(pdf, makePdf([
  "Chapter 1 Introduction to Micro800 controllers",
  "CIP general status 0x0F means privilege violation - controller is locked",
  "SCALER block converts Input range to Output range",
]));
const md = path.join(tmp, "Dryer spec.md");
fs.writeFileSync(md, "---\nname: spec\n---\n# Dryer\n\n## Burner\n\nThe burner must stay off unless VAR_Burner_Enable_Output is set.\n");

// --- extraction + ingest ---
const ex = await extractText(pdf);
assert.equal(ex.format, "pdf");
assert.equal(ex.pages.length, 3);
assert.match(ex.pages[1], /privilege violation/);

const known = new Map([["var_burner_enable_output", "VAR_Burner_Enable_Output"]]);
let r = await ingestFile(vault, pdf, { kind: "manual", known });
assert.equal(r.page, "Sources/Micro800 manual");
assert.equal(r.status, "created");
assert.equal(r.pages, 3);
const pdfPage = fs.readFileSync(path.join(vault, "Sources", "Micro800 manual.md"), "utf8");
assert.match(pdfPage, /## Page 2\n\nCIP general status 0x0F/);
assert.equal(parseFrontmatter(pdfPage).kind, "manual");
assert.equal(fs.readdirSync(path.join(vault, "Sources", "_raw")).length, 1, "original kept untouched");

r = await ingestFile(vault, md, { known });
const mdPage = fs.readFileSync(path.join(vault, "Sources", "Dryer spec.md"), "utf8");
assert.match(mdPage, /Mentions project items:\*\* \[\[VAR_Burner_Enable_Output\]\]/);
assert.match(mdPage, /^### Dryer$/m, "document headings are demoted below ## Content");
assert.ok(!mdPage.includes("name: spec"), "source front matter stripped");

// re-ingest keeps notes and reports unchanged
fs.appendFileSync(path.join(vault, "Sources", "Micro800 manual.md"), "My note about the manual.\n");
r = await ingestFile(vault, pdf, { kind: "manual", known });
assert.equal(r.status, "unchanged");
assert.ok(fs.readFileSync(path.join(vault, "Sources", "Micro800 manual.md"), "utf8").includes("My note about the manual."));
assert.equal(listSources(vault).length, 2);

// --- search ---
let hits = search(vault, "what does CIP error 0x0F mean");
assert.equal(hits[0].cite, "[[Micro800 manual#Page 2]]");
assert.match(hits[0].snippet, /privilege violation/);
hits = search(vault, "burner enable", { scope: "sources" });
assert.equal(hits[0].cite, "[[Dryer spec#Burner]]");
assert.equal(search(vault, "zzzz nothing").length, 0);

// --- logbook ---
const e1 = addEntry(vault, { title: "Bay 3 jog does nothing", kind: "diagnosis", summary: "Rung 3 duplicates rung 1.", related: ["Manual_Controls", "VAR_Burner_Enable_Output", "Not_A_Tag"], author: "Tech", date: "2026-11-01T14:05:00" },
  new Map([["manual_controls", "Manual_Controls"], ["var_burner_enable_output", "VAR_Burner_Enable_Output"]]));
assert.equal(e1.page, "Log/2026-11-01 1405 Bay 3 jog does nothing");
const e1text = fs.readFileSync(e1.file, "utf8");
assert.match(e1text, /\*\*Related:\*\* \[\[Manual_Controls\]\] · \[\[VAR_Burner_Enable_Output\]\] · `Not_A_Tag`/);
assert.equal(parseFrontmatter(e1text).status, "open");
const e2 = addEntry(vault, { title: "Bay 3 jog does nothing", kind: "change", summary: "Fixed rung 3.", related: ["Manual_Controls"], date: "2026-11-01T14:05:00" });
assert.match(e2.page, /\(2\)$/, "same minute + title gets a unique name");

assert.equal(listEntries(vault).length, 2);
assert.equal(listEntries(vault, { kind: "diagnosis" }).length, 1);
assert.equal(listEntries(vault, { related: "manual_controls" }).length, 2);
assert.equal(listEntries(vault, { status: "open" }).length, 1);

updateEntry(vault, e1.page, { status: "resolved", followUp: "Rung 3 corrected and tested.", author: "Tech" });
const upd = fs.readFileSync(e1.file, "utf8");
assert.equal(parseFrontmatter(upd).status, "resolved");
assert.match(upd, /## Follow-up\n\n- \*\*\d{4}-\d\d-\d\d \d\d:\d\d\*\* \(Tech\) \[resolved\]: Rung 3 corrected/);
const logIndex = fs.readFileSync(path.join(vault, "Log.md"), "utf8");
assert.match(logIndex, /2 entries · 0 open/);
assert.ok(logIndex.includes(GEN_END));

// --- logbook back-links in generated pages ---
const pages = buildVault({
  solution: { name: "Demo", path: "x" }, controller: {},
  pous: [{ name: "Manual_Controls", type: "program", language: "ST", parsed: { format: "ST", body: "x := 1;" }, locals: [] }],
  globals: [{ name: "VAR_Burner_Enable_Output", type: "BOOL", kind: "variable" }],
  logEntries: listEntries(vault), sources: listSources(vault),
});
assert.match(pages.get("POUs/Manual_Controls").body, /## Logbook\n\n- 2026-11-01 14:05 · /);
assert.equal(pages.get("POUs/Manual_Controls").frontmatter.log_entries, 2);
assert.match(pages.get("Index").body, /\[\[Log\]\] - 2 logbook entries \(0 open\)/);
assert.match(pages.get("Index").body, /Knowledge base: .*\[\[Micro800 manual\]\]/);
assert.equal(linkIndex(pages).get("var_burner_enable_output"), "VAR_Burner_Enable_Output");

fs.rmSync(tmp, { recursive: true, force: true });
console.log("kb + logbook tests: all ok");
