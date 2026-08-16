// Aggregate trade-off probe: what did count-aware ranking lose vs gain, by count profile?
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const OLD_DIST = "C:/nvm4w/nodejs/node_modules/pxpipe-proxy/dist/core/factsheet.js";
const oldMod = await import(pathToFileURL(OLD_DIST).href) as any;
const newMod = await import("./tmp/factsheet-probe.ts") as any;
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
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^[0-9a-f]{16,}$/i;
let sessions = 0;
const lostByCount = new Map<number, number>();
const gainByCount = new Map<number, number>();
let lost = 0, gained = 0, lostUuidish = 0, gainUuidish = 0;
const gainSamples: string[] = [];
for (const { path } of files) {
  if (sessions >= 40) break;
  const text = transcriptText(path);
  if (text.length < 30_000) continue;
  sessions++;
  const o = oldMod.extractFactSheetEntriesAllPages(text, PAGE);
  const n = newMod.extractFactSheetEntriesAllPages(text, PAGE);
  const oldSet = new Set(o.kept.map((e: any) => e.token));
  const newSet = new Set(n.kept.map((e: any) => e.token));
  const oldT: string[] = [...oldSet] as string[];
  const newT: string[] = [...newSet] as string[];
  for (const e of o.kept) {
    const t = e.token;
    if (newSet.has(t)) continue;
    if (newT.find(k => k.length > t.length && k.includes(t))) continue;
    lost++;
    lostByCount.set(e.count, (lostByCount.get(e.count) ?? 0) + 1);
    if (UUID_RE.test(t) || HEX_RE.test(t)) lostUuidish++;
  }
  for (const e of n.kept) {
    const t = e.token;
    if (oldSet.has(t)) continue;
    if (oldT.find(k => k.length > t.length && k.includes(t))) continue;
    gained++;
    gainByCount.set(e.count, (gainByCount.get(e.count) ?? 0) + 1);
    if (UUID_RE.test(t) || HEX_RE.test(t)) gainUuidish++;
    if (gainSamples.length < 12) gainSamples.push(`GAIN ${JSON.stringify(t)} count=${e.count}`);
  }
}
const fmt = (m: Map<number, number>) =>
  [...m.entries()].sort((a, b) => a[0] - b[0]).map(([c, k]) => `${c}:${k}`).join(" ");
console.log(gainSamples.join("\n"));
console.log(`\nsessions=${sessions} lost=${lost} gained=${gained}`);
console.log(`lost by count   ${fmt(lostByCount)}`);
console.log(`gained by count ${fmt(gainByCount)}`);
console.log(`lost uuid/hex-shaped=${lostUuidish}  gained uuid/hex-shaped=${gainUuidish}`);
