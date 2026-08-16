import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const OLD_DIST = "C:/nvm4w/nodejs/node_modules/pxpipe-proxy/dist/core/factsheet.js";
const oldMod = await import(pathToFileURL(OLD_DIST).href) as any;
const newMod = await import("./tmp/factsheet-probe.ts") as any;
const { collectCounts } = newMod;
const root = "C:/Users/andre/.claude/projects";
const files: { path: string; mtime: number }[] = [];
for (const proj of readdirSync(root)) {
  let entries: string[] = [];
  try { entries = readdirSync(join(root, proj)); } catch { continue; }
  for (const f of entries) if (f.endsWith(".jsonl")) {
    const p = join(root, proj, f);
    try { files.push({ path: p, mtime: statSync(p).mtimeMs }); } catch {}
  }
}
files.sort((a, b) => b.mtime - a.mtime);
function transcriptText(path: string): string {
  const parts: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: any; try { obj = JSON.parse(line); } catch { continue; }
    const content = obj?.message?.content;
    if (typeof content === "string") { parts.push(content); continue; }
    if (Array.isArray(content)) for (const b of content) {
      if (typeof b?.text === "string") parts.push(b.text);
      else if (typeof b?.content === "string") parts.push(b.content);
      else if (Array.isArray(b?.content))
        for (const c of b.content) if (typeof c?.text === "string") parts.push(c.text);
    }
  }
  return parts.join("\n");
}
const PAGE = 28_080;
let sessions = 0, totLost = 0, lostCovered = 0, lostUncovered = 0;
const samples: string[] = [];
for (const { path } of files) {
  if (sessions >= 40) break;
  const text = transcriptText(path);
  if (text.length < 30_000) continue;
  sessions++;
  const o = oldMod.extractFactSheetEntriesAllPages(text, PAGE);
  const n = newMod.extractFactSheetEntriesAllPages(text, PAGE);
  const newT: string[] = n.kept.map((e: any) => e.token);
  const newSet = new Set(newT);
  // raw merged counts (what selection saw)
  const counts = new Map<string, number>();
  const pages = Math.max(1, Math.ceil(text.length / PAGE));
  for (let i = 0; i < pages; i++)
    for (const [t2, c] of collectCounts(text.slice(i * PAGE, (i + 1) * PAGE)))
      counts.set(t2, (counts.get(t2) ?? 0) + c);
  for (const e of o.kept) {
    const t = e.token;
    if (newSet.has(t)) continue;
    totLost++;
    const coveredBy = newT.find(k => k.length > t.length && k.includes(t));
    if (coveredBy) { lostCovered++; continue; }
    lostUncovered++;
    if (samples.length < 12) {
      samples.push(`LOST ${JSON.stringify(t)} oldCount=${e.count} inRawCounts=${counts.has(t)} rawCount=${counts.get(t) ?? 0} file=${path.split(/[\/]/).pop()}`);
    }
  }
}
console.log(samples.join("\n"));
console.log(`\nsessions=${sessions} totLost=${totLost} coveredByNewKept=${lostCovered} genuinelyGone=${lostUncovered}`);
