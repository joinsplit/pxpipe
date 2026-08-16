/**
 * A/B harness: old (installed pxpipe-proxy@0.13.1 dist) vs new (patched src)
 * extractFactSheetEntriesAllPages, replayed over real Claude Code session
 * transcripts from this machine.
 *
 * For each transcript we reconstruct the text the proxy would rasterise
 * (message content + tool_result text, concatenated in order) and run both
 * implementations at FACTSHEET_PAGE_CHARS. We then classify the delta:
 *
 *  - folded:   token kept by OLD, absent in NEW, but a strict substring of a
 *              token NEW kept  -> the fix working as intended (slot freed,
 *              information preserved in the superstring)
 *  - gained:   token kept by NEW only, not a substring of any OLD kept token
 *              -> new fact admitted with the freed budget
 *  - LOST:     token kept by OLD, absent in NEW, and NOT covered by any NEW
 *              kept token -> would be a regression; expected 0
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const OLD_DIST = "C:/nvm4w/nodejs/node_modules/pxpipe-proxy/dist/core/factsheet.js";
const PAGE_CHARS = 28_080; // FACTSHEET_PAGE_CHARS (= DENSE_CONTENT_CHARS_PER_IMAGE)
const CORPUS_MAX = 40;
const MIN_TEXT = 30_000; // skip trivial sessions that never paginate

const oldMod = await import(pathToFileURL(OLD_DIST).href);
const newMod = await import("../src/core/factsheet.ts");

// ---- corpus: most-recent transcripts across all projects ----
const root = "C:/Users/andre/.claude/projects";
const files: { path: string; mtime: number }[] = [];
for (const proj of readdirSync(root)) {
  const dir = join(root, proj);
  let entries: string[];
  try { entries = readdirSync(dir); } catch { continue; }
  for (const f of entries) {
    if (!f.endsWith(".jsonl")) continue;
    const p = join(dir, f);
    try { files.push({ path: p, mtime: statSync(p).mtimeMs }); } catch {}
  }
}
files.sort((a, b) => b.mtime - a.mtime);

function transcriptText(path: string): string {
  const parts: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    const content = obj?.message?.content;
    if (typeof content === "string") { parts.push(content); continue; }
    if (Array.isArray(content)) {
      for (const b of content) {
        if (typeof b?.text === "string") parts.push(b.text);
        else if (typeof b?.content === "string") parts.push(b.content);
        else if (Array.isArray(b?.content))
          for (const c of b.content) if (typeof c?.text === "string") parts.push(c.text);
      }
    }
  }
  return parts.join("\n");
}

let sessions = 0, multiPage = 0, identicalSets = 0;
let totFolded = 0, totGained = 0, totLost = 0;
let oldSlots = 0, newSlots = 0;
const lostExamples: string[] = [];
const foldedExamples: string[] = [];

for (const { path } of files) {
  if (sessions >= CORPUS_MAX) break;
  const text = transcriptText(path);
  if (text.length < MIN_TEXT) continue;
  sessions++;
  const pages = Math.ceil(text.length / PAGE_CHARS);
  if (pages > 1) multiPage++;

  const o = oldMod.extractFactSheetEntriesAllPages(text, PAGE_CHARS);
  const n = newMod.extractFactSheetEntriesAllPages(text, PAGE_CHARS);
  const oldTokens: string[] = o.kept.map((e: any) => e.token);
  const newTokens: string[] = n.kept.map((e: any) => e.token);
  oldSlots += oldTokens.length;
  newSlots += newTokens.length;

  const newSet = new Set(newTokens);
  const oldSet = new Set(oldTokens);
  let folded = 0, lost = 0;
  for (const t of oldTokens) {
    if (newSet.has(t)) continue;
    if (newTokens.some((k) => k !== t && k.includes(t))) {
      folded++;
      if (foldedExamples.length < 8) {
        const sup = newTokens.find((k) => k !== t && k.includes(t))!;
        foldedExamples.push(`${JSON.stringify(t)} -> ${JSON.stringify(sup)}`);
      }
    } else {
      lost++;
      if (lostExamples.length < 8) lostExamples.push(JSON.stringify(t));
    }
  }
  const gained = newTokens.filter(
    (t) => !oldSet.has(t) && !oldTokens.some((k) => k !== t && k.includes(t)),
  ).length;
  if (folded === 0 && lost === 0 && gained === 0 &&
      oldTokens.length === newTokens.length) identicalSets++;
  totFolded += folded; totGained += gained; totLost += lost;
}

console.log(`sessions analysed:        ${sessions} (${multiPage} multi-page)`);
console.log(`identical factsheets:     ${identicalSets}`);
console.log(`old kept slots (total):   ${oldSlots}`);
console.log(`new kept slots (total):   ${newSlots}`);
console.log(`fragments folded:         ${totFolded}`);
console.log(`new facts admitted:       ${totGained}`);
console.log(`LOST (regressions):       ${totLost}`);
if (foldedExamples.length) {
  console.log(`\nsample folds:`);
  for (const e of foldedExamples) console.log(`  ${e}`);
}
if (lostExamples.length) {
  console.log(`\nLOST examples:`);
  for (const e of lostExamples) console.log(`  ${e}`);
}
