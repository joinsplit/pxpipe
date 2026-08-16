/**
 * Measure prompt-cache health from the live pxpipe event log.
 *
 * Two headline numbers:
 *   1. HIT RATIO   — token-weighted: Σcache_read / Σ(input + cache_read + cache_create),
 *                    straight from upstream usage. This is the number that moves the bill.
 *   2. STABILITY   — % of consecutive same-session turns whose pinned prefix digests
 *                    did NOT move (cache_prefix_head/marked/tools/system + history image).
 *                    A pxpipe-side bust shows here BEFORE it shows in the hit ratio.
 *
 * When a pair DOES bust, the per-layer digests attribute the cause (tools vs system vs
 * head/collapse-boundary vs marker position), mirroring the tracker.ts doc comments.
 *
 * Usage:
 *   npx tsx scripts/measure-cache-stability.mts                          # whole log
 *   npx tsx scripts/measure-cache-stability.mts --since 2026-08-10
 *   npx tsx scripts/measure-cache-stability.mts --split 2026-08-15T12:00 # before/after A-B
 *   npx tsx scripts/measure-cache-stability.mts --model fable --log path/to/events.jsonl
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';

interface Ev {
  ts: string;
  path?: string;
  status?: number;
  model?: string;
  compressed?: boolean;
  input_tokens?: number;
  output_tokens?: number;
  cache_create_tokens?: number;
  cache_read_tokens?: number;
  cached_tokens?: number; // OpenAI
  first_user_sha8?: string;
  system_sha8?: string;
  history_image_sha8?: string;
  cache_prefix_sha8?: string;
  cache_prefix_bytes?: number;
  cache_prefix_tools_sha8?: string;
  cache_prefix_system_sha8?: string;
  cache_prefix_head_sha8?: string;
  cache_prefix_marked_sha8?: string;
  cache_prefix_marked_bytes?: number;
  cache_prefix_marker_pos?: string;
  history_pack_fill?: boolean;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const LOG = arg('log') ?? join(homedir(), '.pxpipe', 'events.jsonl');
const SINCE = arg('since') ? Date.parse(arg('since')!) : -Infinity;
const UNTIL = arg('until') ? Date.parse(arg('until')!) : Infinity;
const SPLIT = arg('split') ? Date.parse(arg('split')!) : undefined;
const MODEL = arg('model')?.toLowerCase();
/** Session pairs further apart than the 1h cache tier can't hit regardless of
 *  what we send; count them separately so upstream TTL doesn't smear our number. */
const MAX_PAIR_GAP_MS = 60 * 60 * 1000;

class Epoch {
  label: string;
  requests = 0;
  sessions = new Set<string>();
  inputTok = 0;
  readTok = 0;
  createTok = 0;
  cachedTok = 0; // OpenAI subset-style
  pairs = 0;
  pairsExpired = 0; // gap > cache TTL, excluded from stability
  stableMarked = 0;
  stableHead = 0;
  stableHistoryImg = 0;
  historyImgPairs = 0;
  bustBy = { tools: 0, system: 0, head: 0, marker: 0, other: 0 };
  packFills = 0;
  markedBytesSum = 0;
  markedBytesN = 0;
  constructor(label: string) {
    this.label = label;
  }
}

function pct(a: number, b: number): string {
  return b === 0 ? '   n/a' : ((100 * a) / b).toFixed(1).padStart(5) + '%';
}
function m(n: number): string {
  return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
}

async function main(): Promise<void> {
  const epochs: Epoch[] = SPLIT
    ? [new Epoch(`before ${new Date(SPLIT).toISOString()}`), new Epoch('after')]
    : [new Epoch('all')];
  // last event seen per session key, per epoch (sessions shouldn't straddle the split)
  const lastBySession: Map<string, { ev: Ev; t: number; epoch: number }> = new Map();

  const rl = createInterface({ input: createReadStream(LOG), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let ev: Ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.status !== 200 || ev.input_tokens === undefined) continue;
    const t = Date.parse(ev.ts);
    if (!(t >= SINCE && t <= UNTIL)) continue;
    if (MODEL && !(ev.model ?? '').toLowerCase().includes(MODEL)) continue;

    const ei = SPLIT !== undefined && t >= SPLIT ? 1 : 0;
    const e = epochs[Math.min(ei, epochs.length - 1)];
    e.requests++;
    e.inputTok += ev.input_tokens ?? 0;
    e.readTok += ev.cache_read_tokens ?? 0;
    e.createTok += ev.cache_create_tokens ?? 0;
    e.cachedTok += ev.cached_tokens ?? 0;
    if (ev.history_pack_fill) e.packFills++;
    if (ev.cache_prefix_marked_bytes !== undefined) {
      e.markedBytesSum += ev.cache_prefix_marked_bytes;
      e.markedBytesN++;
    }

    const key = `${ev.first_user_sha8 ?? '?'}|${ev.model ?? '?'}`;
    if (ev.first_user_sha8) e.sessions.add(key);

    const prev = lastBySession.get(key);
    lastBySession.set(key, { ev, t, epoch: ei });
    if (!prev || !ev.first_user_sha8 || prev.epoch !== ei) continue;
    const p = prev.ev;
    if (t - prev.t > MAX_PAIR_GAP_MS) {
      e.pairsExpired++;
      continue;
    }
    // Only score pairs where both sides carry digests (i.e. both were compressed turns).
    if (!p.cache_prefix_marked_sha8 || !ev.cache_prefix_marked_sha8) continue;
    e.pairs++;
    const headStable = p.cache_prefix_head_sha8 === ev.cache_prefix_head_sha8;
    // The marked span GROWS turn-over-turn (marker advances); "stable" for caching
    // means the marker did not move BACKWARD and the head layer held.
    const markerHeld =
      p.cache_prefix_marked_bytes !== undefined &&
      ev.cache_prefix_marked_bytes !== undefined &&
      ev.cache_prefix_marked_bytes >= p.cache_prefix_marked_bytes;
    if (headStable) e.stableHead++;
    if (headStable && markerHeld) e.stableMarked++;
    else {
      // Attribute the bust to the first layer that moved (tracker.ts ordering).
      if (p.cache_prefix_tools_sha8 !== ev.cache_prefix_tools_sha8) e.bustBy.tools++;
      else if (p.cache_prefix_system_sha8 !== ev.cache_prefix_system_sha8) e.bustBy.system++;
      else if (!headStable) e.bustBy.head++;
      else if (!markerHeld) e.bustBy.marker++;
      else e.bustBy.other++;
    }
    if (p.history_image_sha8 && ev.history_image_sha8) {
      e.historyImgPairs++;
      if (p.history_image_sha8 === ev.history_image_sha8) e.stableHistoryImg++;
    }
  }

  for (const e of epochs) {
    const denom = e.inputTok + e.readTok + e.createTok;
    console.log(`\n=== ${e.label} ===`);
    console.log(`requests ${e.requests}  sessions ${e.sessions.size}  scored pairs ${e.pairs} (expired-gap ${e.pairsExpired})`);
    console.log(
      `tokens: input ${m(e.inputTok)}  cache_read ${m(e.readTok)}  cache_create ${m(e.createTok)}` +
        (e.cachedTok ? `  openai_cached ${m(e.cachedTok)}` : ''),
    );
    console.log(`HIT RATIO (token-weighted): ${pct(e.readTok, denom)}   cache_create share: ${pct(e.createTok, denom)}`);
    console.log(
      `STABILITY: marked-prefix ${pct(e.stableMarked, e.pairs)}  head ${pct(e.stableHead, e.pairs)}  history-image ${pct(e.stableHistoryImg, e.historyImgPairs)}`,
    );
    const busts = e.pairs - e.stableMarked;
    if (busts > 0) {
      const b = e.bustBy;
      console.log(
        `bust attribution (${busts}): tools ${b.tools}  system ${b.system}  head/collapse ${b.head}  marker-retreat ${b.marker}  other ${b.other}`,
      );
    }
    if (e.markedBytesN) console.log(`avg marked-prefix bytes: ${m(Math.round(e.markedBytesSum / e.markedBytesN))}`);
    if (e.packFills) console.log(`pack-fill repacks (declared-dead cache): ${e.packFills}`);
  }
  console.log();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
