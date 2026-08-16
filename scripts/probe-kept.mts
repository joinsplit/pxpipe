import { readFileSync } from "node:fs";
const newMod = await import("./tmp/factsheet-probe.ts") as any;
const path = "C:/Users/andre/.claude/projects/C--Claude/faa38556-f137-4076-8433-58641dba0f0b.jsonl";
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
const n = newMod.extractFactSheetEntriesAllPages(text, 28_080);
console.log(`kept=${n.kept.length} dropped=${n.dropped}`);
const byTier: Record<number, number> = {0:0,1:0,2:0};
for (const e of n.kept) byTier[e.tier ?? newMod.priorityTier?.(e.token)] = (byTier[e.tier] ?? 0) + 1;
console.log("byTier:", JSON.stringify(byTier));
n.kept.forEach((e: any, i: number) => console.log(`${i}\tt${e.tier}\tlen=${e.token.length}\tc=${e.count}\t${e.token.slice(0,90)}`));
