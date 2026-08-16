import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
const newMod = await import("./tmp/factsheet-probe.ts") as any;
const { collectCounts, MAX_ALL } = newMod;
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
let sessions = 0, truncated = 0;
for (const { path } of files) {
  if (sessions >= 40) break;
  const text = transcriptText(path);
  if (text.length < 30_000) continue;
  sessions++;
  const counts = new Map<string, number>();
  const pages = Math.max(1, Math.ceil(text.length / PAGE));
  let stoppedAt = pages;
  for (let i = 0; i < pages; i++) {
    for (const [t, n] of collectCounts(text.slice(i * PAGE, (i + 1) * PAGE)))
      counts.set(t, (counts.get(t) ?? 0) + n);
    if (counts.size >= MAX_ALL) { stoppedAt = i + 1; break; }
  }
  if (stoppedAt < pages) {
    truncated++;
    console.log(`TRUNCATED ${path.split(/[\/]/).pop()}: scanned ${stoppedAt}/${pages} pages (${Math.round(100*stoppedAt/pages)}%), candidates=${counts.size}, MAX_ALL=${MAX_ALL}`);
  }
}
console.log(`\n${truncated}/${sessions} sessions truncated by MAX_ALL early-exit`);
