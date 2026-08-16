import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const OLD_DIST = "C:/nvm4w/nodejs/node_modules/pxpipe-proxy/dist/core/factsheet.js";
const PAGE_CHARS = 28_080;
const oldMod = await import(pathToFileURL(OLD_DIST).href);
const newMod = await import("../src/core/factsheet.ts");

const root = "C:/Users/andre/.claude/projects";
const files: { path: string; mtime: number }[] = [];
for (const proj of readdirSync(root)) {
  const dir = join(root, proj);
  let entries: string[] = [];
  try { entries = readdirSync(dir); } catch { continue; }
  for (const f of entries) if (f.endsWith(".jsonl")) {
    const p = join(dir, f);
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

const TARGETS = new Set(["tokenLedgerShard", "typescript@7.0.2", "CHARS_PER_TOKEN", "AppAccessUpdate"]);
let sessions = 0;
for (const { path } of files) {
  if (sessions >= 40) break;
  const text = transcriptText(path);
  if (text.length < 30_000) continue;
  sessions++;
  const o = oldMod.extractFactSheetEntriesAllPages(text, PAGE_CHARS);
  const n = newMod.extractFactSheetEntriesAllPages(text, PAGE_CHARS);
  const newT: string[] = n.kept.map((e: any) => e.token);
  const newSet = new Set(newT);
  for (const e of o.kept) {
    const t = e.token;
    if (!TARGETS.has(t) || newSet.has(t) || newT.some(k => k !== t && k.includes(t))) continue;
    const oldRank = o.kept.findIndex((x: any) => x.token === t);
    const drop = Array.isArray(n.dropped) ? n.dropped.find((d: any) => d.token === t) : (typeof n.dropped === "number" ? `dropped is a count: ${n.dropped}` : undefined);
    console.log(`--- ${JSON.stringify(t)} in ${path.split("\\").pop()}`);
    console.log(`  old: rank=${oldRank}/${o.kept.length} count=${e.count} tier=${e.tier}`);
    console.log(`  new dropped-record: ${drop ? JSON.stringify(drop) : "NOT EVEN A DROPPED CANDIDATE"}`);
  }
}
