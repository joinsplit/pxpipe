import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const OLD_DIST = "C:/nvm4w/nodejs/node_modules/pxpipe-proxy/dist/core/factsheet.js";
const oldMod = await import(pathToFileURL(OLD_DIST).href);
const newMod = await import("../src/core/factsheet.ts");
const path = "C:/Users/andre/.claude/projects/C--Claude/2e6f4a2b-2f8b-4211-ae64-0347a4dab0a5.jsonl";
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
const text = parts.join("\n");
const o = oldMod.extractFactSheetEntriesAllPages(text, 28_080);
const n = newMod.extractFactSheetEntriesAllPages(text, 28_080);
const oldT: string[] = o.kept.map((e: any) => e.token);
const oldSet = new Set(oldT);
const gained = n.kept.filter((e: any) => !oldSet.has(e.token) && !oldT.some(k => k !== e.token && k.includes(e.token)));
console.log(`gained this session: ${gained.length}`);
for (const g of gained.slice(0, 12)) {
  // was this token raw-substring-collapsed by old (i.e. old lost it inside a longer candidate)?
  const rawCover = oldT.find(k => k !== g.token && k.includes(g.token));
  console.log(`  + ${JSON.stringify(g.token)} (count=${g.count}) rawCoveredByOldKept=${!!rawCover}`);
}
