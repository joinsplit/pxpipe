/** Fill/indent waste probe — quantifies the two costs observed on live sessions:
 *
 *  1. Partial-fill waste: image tokens spent on pages well below capacity
 *     (atomic per-tool_result grouping + barrier-bounded segments + frozen
 *     page boundaries all leave remainder pages).
 *  2. Indentation/width waste on the fidelity path: leading-whitespace columns
 *     rendered verbatim, and canvas width pinned by the single longest line
 *     (p95-vs-max width gap).
 *
 *  Offline, WYSIWYG: re-renders real tool_result texts from the most recent
 *  large session transcripts through the production render path
 *  (compactSlabWhitespace -> shrinkColsToContent -> renderTextToPngsWithCharLimit)
 *  at Fable geometry, and prices pages with patchTokensForTier — the same
 *  functions the proxy uses, so numbers cannot drift from production.
 *
 *  Run: npx tsx scripts/probe-fill-indent.mts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  renderTextToPngsWithCharLimit,
  densePageGeometry,
  shrinkColsToContent,
  PAD_X,
  PAD_Y,
  CELL_W,
  CELL_H,
  DENSE_RENDER_STYLE,
} from "../src/core/render.ts";
import { compactSlabWhitespace } from "../src/core/transform.ts";
import { patchTokensForTier } from "../src/core/vision-cost.ts";
import { CLAUDE_PROFILE } from "../src/core/claude-model-profiles.ts";

const TIER = CLAUDE_PROFILE.visionTier ?? "high-res";
const COLS = CLAUDE_PROFILE.stripCols;
const MAX_H = CLAUDE_PROFILE.maxHeightPx;
const GEO = densePageGeometry(TIER);

// ---- collect tool_result texts from the N most recent large transcripts ----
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

interface Unit { text: string; kind: "tool_result" | "assistant" | "user" }

function unitsOf(path: string): Unit[] {
  const out: Unit[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: any; try { obj = JSON.parse(line); } catch { continue; }
    const role = obj?.message?.role;
    const content = obj?.message?.content;
    if (typeof content === "string") {
      if (content.trim()) out.push({ text: content, kind: role === "assistant" ? "assistant" : "user" });
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type === "tool_result") {
        const t = typeof b.content === "string"
          ? b.content
          : Array.isArray(b.content)
            ? b.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n")
            : "";
        if (t.trim()) out.push({ text: t, kind: "tool_result" });
      } else if (typeof b?.text === "string" && b.text.trim()) {
        out.push({ text: b.text, kind: role === "assistant" ? "assistant" : "user" });
      }
    }
  }
  return out;
}

// take up to 2 recent sessions with substantial tool traffic
const sessions: { path: string; units: Unit[] }[] = [];
for (const f of files) {
  const u = unitsOf(f.path);
  const trChars = u.filter((x) => x.kind === "tool_result").reduce((a, x) => a + x.text.length, 0);
  if (trChars >= 100_000) sessions.push({ path: f.path, units: u });
  if (sessions.length >= 2) break;
}
if (!sessions.length) { console.error("no session with >=100k tool_result chars found"); process.exit(1); }

function pct(x: number): string { return (100 * x).toFixed(1) + "%"; }

for (const s of sessions) {
  const trUnits = s.units.filter((u) => u.kind === "tool_result");
  console.log(`\n=== session: ${s.path}`);
  console.log(`tool_result units: ${trUnits.length}, chars: ${trUnits.reduce((a, u) => a + u.text.length, 0)}`);

  let tokActual = 0;          // Σ patch tokens for pages as actually emitted
  let pages = 0;
  let charsTotal = 0;         // chars rendered (post-compact)
  let tokLowFill = 0;         // tokens on pages with <25% char fill
  let pagesLowFill = 0;
  let leadCols = 0;           // leading-whitespace columns rendered
  let allCols = 0;            // all rendered columns (Σ line lengths)
  let tokActualWidth = 0;     // same as tokActual (per-unit widths) — for width experiment
  let tokP95Width = 0;        // tokens if canvas width were set by p95 line (outliers wrapped)
  const fills: number[] = [];

  for (const u of trUnits) {
    const text = compactSlabWhitespace(u.text);
    if (!text.trim()) continue;

    // indent accounting (post-compact, pre-wrap)
    const lines = text.split("\n");
    const lens: number[] = [];
    for (const ln of lines) {
      const len = ln.length;
      if (!len) continue;
      const lead = len - ln.replace(/^[\t ]+/, "").length;
      leadCols += Math.min(lead, len);
      allCols += len;
      lens.push(len);
    }

    // actual render (production path)
    const effCols = shrinkColsToContent(text, COLS, 1, DENSE_RENDER_STYLE.font);
    const imgs = await renderTextToPngsWithCharLimit(
      text, effCols, GEO.charsPerImage, DENSE_RENDER_STYLE, MAX_H,
    );
    for (const img of imgs) {
      const t = patchTokensForTier(TIER, img.width, img.height);
      tokActual += t;
      pages++;
      charsTotal += img.charsRendered;
      const capCols = Math.max(1, Math.round((img.width - 2 * PAD_X) / CELL_W));
      const capRows = Math.max(1, Math.round((img.height - 2 * PAD_Y) / CELL_H));
      const fill = img.charsRendered / (capCols * capRows);
      fills.push(fill);
      if (fill < 0.25) { tokLowFill += t; pagesLowFill++; }
    }
    tokActualWidth += imgs.reduce((a, i) => a + patchTokensForTier(TIER, i.width, i.height), 0);

    // width experiment: cap cols at p95 line length (long outliers wrap)
    if (lens.length) {
      const sorted = [...lens].sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)))];
      const capped = Math.max(20, Math.min(effCols, p95));
      if (capped < effCols) {
        const imgs2 = await renderTextToPngsWithCharLimit(
          text, capped, GEO.charsPerImage, DENSE_RENDER_STYLE, MAX_H,
        );
        tokP95Width += imgs2.reduce((a, i) => a + patchTokensForTier(TIER, i.width, i.height), 0);
      } else {
        tokP95Width += imgs.reduce((a, i) => a + patchTokensForTier(TIER, i.width, i.height), 0);
      }
    }
  }

  // ideal global packing: all tool_result chars packed into full dense pages
  const fullPageTok = GEO.patchTokens;
  const tokPacked = Math.ceil(charsTotal / GEO.charsPerImage) * fullPageTok;

  fills.sort((a, b) => a - b);
  const q = (p: number) => fills.length ? fills[Math.min(fills.length - 1, Math.floor(p * (fills.length - 1)))] : 0;

  console.log(`geometry: tier=${TIER} cols=${COLS} maxH=${MAX_H} charsPerImage=${GEO.charsPerImage} fullPageTok=${fullPageTok}`);
  console.log(`pages emitted: ${pages}, image tokens (actual): ${tokActual}`);
  console.log(`page fill: p10=${pct(q(0.1))} p50=${pct(q(0.5))} p90=${pct(q(0.9))}`);
  console.log(`pages <25% fill: ${pagesLowFill}/${pages} holding ${tokLowFill} tok (${pct(tokLowFill / Math.max(1, tokActual))} of image tokens)`);
  console.log(`partial-fill waste vs ideal global packing: actual ${tokActual} vs packed ${tokPacked} -> overhead ${pct(tokActual / Math.max(1, tokPacked) - 1)}`);
  console.log(`leading-indent columns: ${pct(leadCols / Math.max(1, allCols))} of rendered columns`);
  console.log(`width: actual ${tokActualWidth} tok vs p95-width ${tokP95Width} tok -> saving ${pct(1 - tokP95Width / Math.max(1, tokActualWidth))}`);
}
