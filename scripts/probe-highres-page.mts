/** WYSIWYG probe for the high-res dense page shape (398×230, 1998×1848 px).
 *
 *  Stage 1 (offline, always runs): render the most recent real session
 *  transcript at standard and high-res geometry; verify emitted PNG dimensions,
 *  page counts, chars/page, and predicted patch tokens via patchTokensForTier.
 *
 *  Stage 2 (live, only when ANTHROPIC_API_KEY is set): send one full page of
 *  each geometry to /v1/messages/count_tokens on claude-fable-5 and compare
 *  billed input tokens against the prediction. count_tokens is free.
 *
 *  Run: npx tsx scripts/probe-highres-page.mts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  renderTextToPngsWithCharLimit,
  densePageGeometry,
} from "../src/core/render.ts";
import { patchTokensForTier } from "../src/core/vision-cost.ts";

// ---- pick the most recent real session transcript ----
const root = join(process.env.USERPROFILE ?? "", ".claude", "projects");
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
    }
  }
  return parts.join("\n");
}

// Need enough text to fill at least one full high-res page; walk down the
// recency list until we find a session that big.
let text = "";
let chosen = "";
for (const f of files) {
  const t = transcriptText(f.path);
  if (t.length >= 200_000) { text = t; chosen = f.path; break; }
}
if (!text) { console.error("no session with >=200k chars found"); process.exit(1); }
console.log(`session: ${chosen}`);
console.log(`transcript chars: ${text.length}`);

// ---- Stage 1: render both geometries ----
const results: Record<string, any> = {};
for (const tier of ["standard", "high-res"] as const) {
  const g = densePageGeometry(tier);
  const images = await renderTextToPngsWithCharLimit(
    text.slice(0, g.charsPerImage * 3 + 500), // ~3 pages worth
    g.cols,
    g.charsPerImage,
    {},
    g.maxHeightPx,
  );
  const first = images[0];
  const predicted = patchTokensForTier(tier, first.width, first.height);
  results[tier] = { g, images, first, predicted };
  console.log(`\n[${tier}]`);
  console.log(`  geometry: cols=${g.cols} maxHeightPx=${g.maxHeightPx} pageWidthPx=${g.pageWidthPx}`);
  console.log(`  chars/page (design): ${g.charsPerImage}`);
  console.log(`  pages rendered: ${images.length}`);
  console.log(`  first page px: ${first.width}x${first.height}`);
  console.log(`  first page bytes: ${first.png.byteLength}`);
  console.log(`  patch tokens (design): ${g.patchTokens}  (from actual px): ${predicted}`);
  console.log(`  chars/visual-token: ${(g.charsPerImage / predicted).toFixed(2)}`);
  if (first.width !== g.pageWidthPx) {
    console.log(`  !! width mismatch: rendered ${first.width}, geometry says ${g.pageWidthPx}`);
  }
}

const std = results["standard"], hi = results["high-res"];
console.log(`\ncapacity ratio (hi/std): ${(hi.g.charsPerImage / std.g.charsPerImage).toFixed(2)}x`);
console.log(`token ratio (hi/std): ${(hi.predicted / std.predicted).toFixed(2)}x`);
console.log(`boundary reduction: 1 page @hi covers ${(hi.g.charsPerImage / std.g.charsPerImage).toFixed(2)} std pages`);

// ---- Stage 2: live count_tokens (WYSIWYG) ----
const key = process.env.ANTHROPIC_API_KEY;
if (!key) {
  console.log("\n[live] ANTHROPIC_API_KEY not set - skipping count_tokens stage.");
  console.log("       Set it and re-run for the WYSIWYG confirmation.");
  process.exit(0);
}
async function countImage(png: Uint8Array): Promise<number | null> {
  const body = {
    model: "claude-fable-5",
    messages: [{
      role: "user",
      content: [{
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: Buffer.from(png).toString("base64"),
        },
      }],
    }],
  };
  const res = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key!,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) { console.error(`count_tokens ${res.status}: ${await res.text()}`); return null; }
  return (await res.json()).input_tokens as number;
}
// Baseline: empty-ish message overhead so we can isolate the image's share.
async function countText(s: string): Promise<number | null> {
  const res = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key!, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-fable-5", messages: [{ role: "user", content: s }] }),
  });
  if (!res.ok) return null;
  return (await res.json()).input_tokens as number;
}

const overhead = await countText("x");
console.log(`\n[live] request overhead (1-char text msg): ${overhead}`);
for (const tier of ["standard", "high-res"] as const) {
  const { first, predicted, g } = results[tier];
  const total = await countImage(first.png);
  if (total == null) continue;
  const imageShare = overhead != null ? total - (overhead - 1) : total;
  const delta = imageShare - predicted;
  console.log(`[live] ${tier}: count_tokens=${total} imageShare~=${imageShare} predicted=${predicted} delta=${delta} (${(100 * delta / predicted).toFixed(1)}%)`);
  console.log(`[live] ${tier}: real chars/token = ${(g.charsPerImage / imageShare).toFixed(2)}`);
}
