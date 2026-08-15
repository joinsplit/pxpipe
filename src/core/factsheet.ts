/**
 * Verbatim fact-sheet for imaged content.
 *
 * When pxpipe renders a block (system slab, history, tool_result, reminder) to a PNG,
 * the precision-critical, hard-to-OCR strings inside it — file paths, URLs, SHAs/UUIDs,
 * version numbers, CLI flags, large numbers, CONST_IDS — are exactly what a model is
 * most likely to misread off the image yet most likely to need quoted verbatim. This
 * module extracts those tokens so they ride next to the image as plain text: the model
 * quotes them without re-reading the PNG, and they stay in the cached prefix.
 *
 * Deterministic by construction (fixed pattern order, tier/count-desc/length-desc/lexical sort, no
 * Date/random) → the emitted text is byte-stable across turns and never busts the
 * Anthropic prompt cache. Empirically ~5% of source chars on production history
 * (median 4.9%, max 12.1%, N=10), which preserves the imaging token win.
 */

/** ReDoS-safe extraction patterns (each global). Ordered most- to least-specific so the
 *  longest, most-identifying tokens are kept first when the substring filter runs. */
const PATTERNS: readonly RegExp[] = [
  /\b[A-Z][A-Z0-9_]{2,}=[^\s)"'<>]+/g, // semantic LABEL=value pair (preserve association)
  // Same association-preservation for lower/mixed-case `field=value`, which is what logs,
  // CLI output and JSONL actually emit (`dur=4439`, `gold=c9c947f680ec`, `trial=0`). The
  // uppercase pattern above skips those entirely, so only the bare value survives the image
  // and the label↔value binding is lost: a reader keeps `4439` but not what `dur` meant, and
  // silently rebinds it to a plausible wrong field (elapsed time, not the search key). That
  // is a binding error, not a legibility one — the glyphs were never in doubt. Value side is
  // restricted to opaque tokens so prose (`x=y`) and code (`const a=b`) cannot flood the sheet.
  /\b[A-Za-z][A-Za-z0-9_]{2,}=[A-Za-z0-9_.:/+-]{1,64}/g,
  /\bhttps?:\/\/[^\s)"'<>]+/g, // URLs
  /\b[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+\b/g, // email address
  /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, // UUID
  /\b[A-Z]{2}\d{2}[A-Z0-9]{8,30}\b/g, // IBAN-like account string
  /(?:[$€£¥]|(?:USD|EUR|GBP|CAD|AUD|CHF|JPY))\d(?:[\d,_]*\d)?(?:\.\d{2})?\b/g, // currency amount
  /(?:[\w@~+-]+)?(?:\/[\w.@+-]+)+\.[A-Za-z]\w{0,8}\b/g, // path with a file extension (multi-dot ok: .test.ts)
  /\/[\w.@+-]+(?:\/[\w.@+-]+)+\/?/g, // dir path (>=2 segments)
  /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, // git sha / long hex (must contain a digit)
  /\bv?\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?\b/g, // version string
  /(?:^|[^\w-])(--?[A-Za-z][\w-]+)/g, // CLI flag (token in capture group 1)
  /\b\d[\d,_]{3,}\b/g, // large / separated number
  /\b\d+\.\d+\b/g, // decimal
  /\b[A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]+)+\b/g, // CONST_IDS / env var names
  // camelCase / PascalCase with ≥1 lowercase run and ≥1 internal capital
  // (tokenLedgerShard, getUserById). Rejects ALL-CAPS words so history markers
  // like CURRENT/FRONTIER do not flood the sheet.
  /\b(?:[a-z]+|[A-Z][a-z0-9]+)(?:[A-Z][a-z0-9]*)+\b/g,
  // Ticket/advisory-style codes: uppercase hyphenated with ≥1 digit (PROJ-1482,
  // CVE-2024-30078, AUDIT-ZX9). Digit lookahead is bounded → no backtracking blowup.
  /\b(?=[A-Z0-9-]{0,119}\d)[A-Z][A-Z0-9]+(?:-[A-Z0-9]+)+\b/g,
];

const MIN_LEN = 3;
const MAX_LEN = 120;
/** Budget cap: highest-priority tokens kept first. Exported so consumers can report drops. */
export const MAX_TOKENS = 96;
// At most this many URL exemplars: URLs are long, structured, low OCR-risk, and usually
// reconstructable, so they must never crowd out short zero-redundancy tokens.
const MAX_URLS = 8;
const MAX_SEEN = 2048; // defensive bound on distinct tokens entering substring-collapse
const MAX_SCAN = 262_144; // defensive input bound; tool_results are already paged
// Match render DENSE_CONTENT_CHARS_PER_IMAGE without importing render (cycle-free).
const FACTSHEET_PAGE_CHARS = 28_080;
const MAX_CHUNK = 512; // whitespace-free chunks longer than this are blobs (base64, minified) — skip
// Global bound on distinct candidates entering one selection pass (all pages of one
// sheet). MAX_SEEN bounds a single page; without a cross-page bound a multi-MB
// adversarial text could feed selection O(pages·MAX_SEEN) candidates and the
// substring rules degrade quadratically. First-seen wins → deterministic.
const MAX_ALL = 8192;
// Fixpoint bound for the selection walk. Real sheets settle in ≤3 passes; the cap
// only exists so adversarial candidate sets cannot force O(candidates) passes.
const MAX_PASSES = 16;

/** Budget priority by token SHAPE, not length — length is anti-correlated with
 *  OCR-risk×consequence: a 70-char URL is structured and reconstructable, while a 7-char
 *  hex SHA or a port has zero redundancy and fails silently when misread. So short opaque
 *  identifiers outrank long URLs when the budget is tight. Pure + total → deterministic →
 *  cache-stable. Tiers: 0 = protect always, 1 = paths/versions/misc, 2 = URLs (cap + last). */
const SHAPE_UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SHAPE_EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const SHAPE_IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/;
const SHAPE_CURRENCY = /^(?:[$€£¥]|(?:USD|EUR|GBP|CAD|AUD|CHF|JPY))\d(?:[\d,_]*\d)?(?:\.\d{2})?$/;
const SHAPE_HEX = /^(?=[0-9a-f]*\d)[0-9a-f]{7,40}$/; // git sha / opaque hex
const SHAPE_CONST = /^[A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]+)+$/; // CONST_IDS / env vars
const SHAPE_TICKET = /^(?=[A-Z0-9-]*\d)[A-Z][A-Z0-9]+(?:-[A-Z0-9]+)+$/; // PROJ-1482 / CVE-2024-30078
const SHAPE_FLAG = /^--?[A-Za-z][\w-]+$/; // CLI flag
const SHAPE_NUM = /^\d[\d,_]*$|^\d+\.\d+$/; // port / large or separated number / decimal
const SHAPE_URL = /^https?:\/\//;
const SHAPE_CAMEL = /^(?:[a-z]+|[A-Z][a-z0-9]+)(?:[A-Z][a-z0-9]*)+$/; // tokenLedgerShard / getUserById
// Tier-0 assignment is deliberately UPPERCASE-only. Lowercase `field=value` is still
// captured (see PATTERNS) so the label↔value binding survives, but it stays out of tier 0:
// log lines carry one on every row, so promoting them floods the top tier, and because the
// budget fills high-count/longest-first the `req=` prefix also inflates an 8-char hex id past a 9-char
// ticket code — evicting the rare token the sheet exists to preserve. Rarity, not shape, is
// what makes `dur=4439` worth keeping, and tier 1 is where that trade lands correctly.
const SHAPE_ASSIGNMENT = /^[A-Z][A-Z0-9_]{2,}=\S+$/; // ACTIVE_MANIFEST=/path

/** Lower tier = higher keep-priority. Pure function of the token → deterministic. */
export function priorityTier(tok: string): 0 | 1 | 2 {
  if (
    SHAPE_ASSIGNMENT.test(tok) ||
    SHAPE_HEX.test(tok) ||
    SHAPE_UUID.test(tok) ||
    SHAPE_EMAIL.test(tok) ||
    SHAPE_IBAN.test(tok) ||
    SHAPE_CURRENCY.test(tok) ||
    SHAPE_CONST.test(tok) ||
    SHAPE_TICKET.test(tok) ||
    SHAPE_FLAG.test(tok) ||
    SHAPE_NUM.test(tok) ||
    (SHAPE_CAMEL.test(tok) && tok.length >= 8)
  ) {
    return 0;
  }
  if (SHAPE_URL.test(tok)) return 2;
  return 1;
}

interface RankedCand {
  readonly t: string;
  readonly c: number;
  readonly tier: 0 | 1 | 2;
}

/** At most this many budget slots may be claimed by count rank; every other
 *  slot is contested by the original tier/length order. Pure count-desc was
 *  measured (40-session probe) to evict ~73 singletons per session — 657
 *  UUID/hex one-offs across the corpus — in favour of identifiers rendered
 *  dozens of times, which are the tokens *least* at risk from rasterization.
 *  A bounded elite keeps both populations. */
export const FREQ_SLOTS = 24;
/** A token must recur at least this often to claim an elite slot: count 1–2
 *  is noise-level and must never jump the length queue. */
export const MIN_ELITE_COUNT = 3;

/** The top FREQ_SLOTS candidates by (count, tier, length, lexical), among
 *  non-URL tokens recurring ≥ MIN_ELITE_COUNT times. Deterministic: counts
 *  are whole-document sums, and the election key is a total order. */
function electElite(cands: readonly RankedCand[]): Set<string> {
  return new Set(
    cands
      .filter((x) => x.tier !== 2 && x.c >= MIN_ELITE_COUNT)
      .sort(
        (a, b) =>
          b.c - a.c ||
          a.tier - b.tier ||
          b.t.length - a.t.length ||
          (a.t < b.t ? -1 : a.t > b.t ? 1 : 0),
      )
      .slice(0, FREQ_SLOTS)
      .map((x) => x.t),
  );
}

/** Total rank order: tier, then elite membership (count-desc among elites),
 *  then length-desc, then lexical — byte-stable and independent of Map/Set
 *  iteration or page order (counts are whole-document sums, and the elite set
 *  is a pure function of them). Frequent identifiers get a bounded fast lane
 *  (FREQ_SLOTS) so they cannot be starved by long one-off paths, while
 *  singleton ids — the tokens the sheet exists to preserve — keep the
 *  remaining slots under the original length-first order; fold-up (Rule 2)
 *  still upgrades kept fragments to their most-specific superstring when one
 *  arrives later in the walk. */
function rankCmp(a: RankedCand, b: RankedCand, elite: ReadonlySet<string>): number {
  const ae = elite.has(a.t);
  const be = elite.has(b.t);
  return (
    a.tier - b.tier ||
    Number(be) - Number(ae) ||
    (ae && be ? b.c - a.c : 0) ||
    b.t.length - a.t.length ||
    (a.t < b.t ? -1 : a.t > b.t ? 1 : 0)
  );
}

const DIGIT = /[0-9]/;
const ALPHA = /[A-Za-z]/;

/** A character-class boundary: the neighbour is absent, a separator, or of a
 *  different alphanumeric class than the fragment's edge character. */
function isBoundary(adjacent: string, edge: string): boolean {
  if (adjacent === '') return true;
  const aDigit = DIGIT.test(adjacent);
  const aAlpha = ALPHA.test(adjacent);
  if (!aDigit && !aAlpha) return true; // punctuation / separator
  return aDigit ? !DIGIT.test(edge) : !ALPHA.test(edge);
}

/** True when `frag` occurs inside `sup` at a token boundary on both sides.
 *  Raw `includes` folds genuinely distinct identifiers that collide by
 *  coincidence (`0.13.1` sits inside `10.13.11` at offset 1); requiring a
 *  boundary keeps real fragment folds (`lib/x.ts` inside `src/lib/x.ts`,
 *  `1.2` inside `v1.2.3` — class transition) and rejects the collisions. */
function covers(sup: string, frag: string): boolean {
  let idx = sup.indexOf(frag);
  while (idx !== -1) {
    const before = idx > 0 ? sup.charAt(idx - 1) : '';
    const after = idx + frag.length < sup.length ? sup.charAt(idx + frag.length) : '';
    if (isBoundary(before, frag.charAt(0)) && isBoundary(after, frag.charAt(frag.length - 1))) {
      return true;
    }
    idx = sup.indexOf(frag, idx + 1);
  }
  return false;
}

interface KeptSlot {
  token: string;
  count: number;
  tier: 0 | 1 | 2;
}

/**
 * The single selection pass shared by the per-page and merged-page extractors:
 * substrings collapse **during** budget selection, never before it, so a
 * fragment is only ever suppressed when its covering superstring actually
 * holds a kept slot.
 *
 * Walking candidates in rank order (`rankCmp`):
 *   1. Fold-down: skip a candidate covered by a kept token — info survives.
 *   2. Fold-up: if a candidate covers kept token(s) of the same or worse
 *      tier, upgrade the best-ranked covered slot in place to the candidate
 *      (most-specific form) at the max of their counts, and drop the other
 *      covered slots, freeing budget — but only when the URL cap still holds
 *      after the swap: a tier-2 candidate may not sneak past MAX_URLS via
 *      fold-up; the covered fragments stay kept instead. Covered slots of a
 *      *better* tier are never displaced (a URL must not swallow a tier-0
 *      SHA's standalone entry): they stay kept and the candidate competes for
 *      its own slot under Rule 3, so the sheet carries both forms.
 *   3. Otherwise keep the candidate if the budget and URL cap allow.
 *
 * Refusals stay pending and the walk repeats (bounded by MAX_PASSES): a later
 * fold-up can free slots, and pending candidates are re-offered in rank order
 * so freed budget always goes to the best-ranked survivors — a refusal is
 * never final while better slots can still open (no priority inversion).
 * These guarantees assume the fixpoint is reached within MAX_PASSES; every
 * realistic input converges in ≤2 passes, but a deliberately adversarial
 * candidate set could exhaust the bound, leaving late refusals in `dropped`.
 * Within one pass, once a candidate has been refused for budget (or a URL for
 * the cap), later candidates of the same resource are deferred too, so a slot
 * freed mid-pass cannot be claimed out of rank order. A pending candidate
 * covered by a later-installed superstring folds instead of dropping.
 * Terminates: a pass either resolves ≥1 pending candidate or is a fixpoint.
 *
 * `dropped` = candidates still pending at the fixpoint — genuine evictions
 * whose information survives nowhere in the kept sheet.
 */
function selectByPriority(counts: Map<string, number>): { kept: FactSheetEntry[]; dropped: number } {
  const cands: RankedCand[] = [...counts.keys()].map((t) => ({
    t,
    c: counts.get(t) ?? 1,
    tier: priorityTier(t),
  }));
  const elite = electElite(cands);
  let pending: RankedCand[] = cands.sort((a, b) => rankCmp(a, b, elite));
  const kept: KeptSlot[] = [];
  let urls = 0;
  for (let pass = 0; pass < MAX_PASSES && pending.length > 0; pass++) {
    const next: RankedCand[] = [];
    let budgetBlocked = false; // a better-ranked candidate was refused for budget this pass
    let urlBlocked = false; // a better-ranked URL was refused for the cap this pass
    for (const cand of pending) {
      // Rule 1: already covered by a kept superstring — fold, information survives.
      if (kept.some((k) => covers(k.token, cand.t))) continue;
      // Rule 2: candidate is the more specific form of kept fragment(s).
      // Tier guard: a worse-tier candidate must never displace a better-tier
      // slot (a tier-2 URL swallowing a tier-0 SHA would erase the module's
      // highest-priority fact class). Better-tier covered slots stay kept —
      // the sheet carries both forms — and the candidate competes for its own
      // slot under Rule 3.
      const coveredIdx: number[] = [];
      for (let i = 0; i < kept.length; i++) {
        const k = kept[i] as KeptSlot;
        if (covers(cand.t, k.token) && k.tier >= cand.tier) coveredIdx.push(i);
      }
      if (coveredIdx.length > 0) {
        const urlsAfter =
          urls - coveredIdx.filter((i) => (kept[i] as KeptSlot).tier === 2).length + (cand.tier === 2 ? 1 : 0);
        if (urlsAfter > MAX_URLS) {
          // Refusing the upgrade keeps the covered fragments — info preserved, cap honest.
          urlBlocked = true;
          next.push(cand);
          continue;
        }
        let best = coveredIdx[0] as number;
        // Preserve the folded facts' tally: a fragment's occurrences are
        // occurrences of the same identifier family, so the merged slot
        // carries the max of the candidate's own count and the folded slots'
        // counts (sum would double-count fragments matched inside the
        // superstring's own occurrences).
        let mergedCount = counts.get(cand.t) ?? 1;
        for (const i of coveredIdx) {
          const cur = kept[i] as KeptSlot;
          const b = kept[best] as KeptSlot;
          mergedCount = Math.max(mergedCount, cur.count);
          if (rankCmp({ t: cur.token, c: cur.count, tier: cur.tier }, { t: b.token, c: b.count, tier: b.tier }, elite) < 0) {
            best = i;
          }
        }
        kept[best] = { token: cand.t, count: mergedCount, tier: cand.tier };
        for (let j = coveredIdx.length - 1; j >= 0; j--) {
          const idx = coveredIdx[j] as number;
          if (idx !== best) kept.splice(idx, 1);
        }
        urls = urlsAfter;
        continue;
      }
      // Rule 3: genuinely new fact — subject to budget, URL cap, and rank fairness.
      if (kept.length >= MAX_TOKENS) {
        budgetBlocked = true;
        next.push(cand);
        continue;
      }
      if (cand.tier === 2 && (urls >= MAX_URLS || urlBlocked)) {
        urlBlocked = true;
        next.push(cand);
        continue;
      }
      if (budgetBlocked) {
        next.push(cand);
        continue;
      }
      if (cand.tier === 2) urls++;
      kept.push({ token: cand.t, count: counts.get(cand.t) ?? 1, tier: cand.tier });
    }
    if (next.length === pending.length) {
      pending = next;
      break; // fixpoint — no pending candidate can make progress
    }
    pending = next;
  }
  return { kept: kept.map(({ token, count }) => ({ token, count })), dropped: pending.length };
}

/**
 * Extract deduped, precision-critical tokens from `text`. Substrings of a longer kept
 * token are dropped (so `/github.com` inside the full URL, `lib/x.ts` inside
 * `src/lib/x.ts`, etc. collapse to the most specific form); the token budget is then
 * filled by priority tier (see `priorityTier`) so short, high-consequence tokens are never
 * evicted by long low-risk URLs.
 *
 * Every token class is whitespace-free, so we split on whitespace first and skip
 * blob-length chunks. That bounds each regex to a short chunk and keeps extraction
 * strictly O(n) — no quadratic backtracking on delimiter-heavy input like base64 or
 * minified bundles (which embed `/` and would otherwise make the path patterns blow up).
 */
export function extractFactSheetTokens(text: string): string[] {
  return extractFactSheetEntries(text).map((e) => e.token);
}

/** A kept fact-sheet token plus how many times it occurs in the scanned text.
 *  Counts are advisory (occurrences, not lines) but deterministic → cache-stable. */
export interface FactSheetEntry {
  readonly token: string;
  readonly count: number;
}

/**
 * Like `extractFactSheetTokens`, but each kept token carries its occurrence count.
 * Counts make the fact sheet a *quantitative* index: tally questions over imaged
 * content ("how many lines mention CODE-X?") become answerable from text instead
 * of from counting rows of 5×8 px glyphs — the one operation page images are worst
 * at. Same-token spans matched by two patterns are deduped by offset so a token
 * is never double-counted.
 */
export function extractFactSheetEntries(text: string): FactSheetEntry[] {
  return selectByPriority(collectCounts(text)).kept;
}

/** Scan `text` and return deduped token → occurrence count in first-seen order.
 *  Pure counting — no collapse, no budget. Policy lives in `selectByPriority`,
 *  applied exactly once per sheet: when the per-page extractor also collapsed
 *  and budgeted, a fragment could be absorbed into a superstring that then lost
 *  the page-local budget/URL-cap race, erasing the fact before the merge layer
 *  ever saw it. Splitting counting from selection removes that loss class at
 *  both the page and the merge level by construction. */
function collectCounts(text: string): Map<string, number> {
  const scan = text.length > MAX_SCAN ? text.slice(0, MAX_SCAN) : text;
  const counts = new Map<string, number>();
  for (const chunk of scan.split(/\s+/)) {
    if (chunk.length < MIN_LEN || chunk.length > MAX_CHUNK) continue;
    // Offset-level dedup WITHIN this chunk: two patterns matching the identical
    // token at the same position must count once. Keyed by token+start offset.
    const spanSeen = new Set<string>();
    for (const re of PATTERNS) {
      for (const m of chunk.matchAll(re)) {
        // Strip trailing sentence punctuation pulled in from prose (`pull/93.` → `pull/93`);
        // no real identifier we extract ends in these.
        const tok = (m[1] ?? m[0]).trim().replace(/[.,;:!?]+$/, '');
        if (tok.length < MIN_LEN || tok.length > MAX_LEN) continue;
        const key = `${m.index ?? 0}\x00${tok}`;
        if (spanSeen.has(key)) continue;
        spanSeen.add(key);
        counts.set(tok, (counts.get(tok) ?? 0) + 1);
      }
    }
    if (counts.size >= MAX_SEEN) break;
  }
  return counts;
}

/**
 * Page-aware variant of `extractFactSheetTokens` for large source texts.
 *
 * Splits `text` into chunks of `charsPerPage` (use `DENSE_CONTENT_CHARS_PER_IMAGE`
 * from render.ts for the export pipeline), counts raw candidates per chunk (each
 * chunk is bounded by MAX_SCAN so no truncation occurs), merges the counts across
 * all chunks (first-seen order, bounded by MAX_ALL), then runs the single global
 * `selectByPriority` pass. Collapse and budget are applied exactly once, over the
 * whole document — never page-locally — so a page-level race can never erase a
 * fact before the merge layer sees it.
 *
 * Returns `{ kept, dropped }` where `dropped` is the count of identifiers that
 * survived extraction across all pages, did not fit the MAX_TOKENS/URL budget,
 * and are not covered by any kept token.
 */
export function extractFactSheetTokensAllPages(
  text: string,
  charsPerPage: number,
): { kept: string[]; dropped: number } {
  const { kept, dropped } = extractFactSheetEntriesAllPages(text, charsPerPage);
  return { kept: kept.map((e) => e.token), dropped };
}

/** Entry-carrying variant of `extractFactSheetTokensAllPages`: same kept set and
 *  order, with per-token occurrence counts summed across all pages. */
export function extractFactSheetEntriesAllPages(
  text: string,
  charsPerPage: number,
): { kept: FactSheetEntry[]; dropped: number } {
  // Guard the page size: a dynamically computed 0/NaN/negative `charsPerPage`
  // would make pageCount Infinity and every slice() `''` — an infinite loop.
  const perPage = Number.isFinite(charsPerPage) && charsPerPage >= 1
    ? Math.min(Math.floor(charsPerPage), MAX_SCAN)
    : MAX_SCAN;

  // Walk the text in page-sized chunks, merging RAW counts — never the budgeted
  // per-page output. Budget and collapse are applied exactly once, globally, in
  // `selectByPriority`: a per-page budget race could erase a fact before the
  // merge layer ever saw it (confirmed by the transcript A/B: 82 lost
  // identifiers). Each chunk is ≤ MAX_SCAN so no truncation occurs within one.
  const counts = new Map<string, number>();
  const pageCount = Math.max(1, Math.ceil(text.length / perPage));
  for (let i = 0; i < pageCount; i++) {
    const chunk = text.slice(i * perPage, (i + 1) * perPage);
    for (const [tok, n] of collectCounts(chunk)) {
      counts.set(tok, (counts.get(tok) ?? 0) + n);
    }
    // Global candidate bound: keeps selectByPriority's pending-set (and the
    // O(candidates × kept) pass cost) bounded on adversarial many-page input.
    if (counts.size >= MAX_ALL) break;
  }
  return selectByPriority(counts);
}

const OPEN =
  '[Exact identifiers from the rendered context above (paths, ids, versions, numbers) — quote these verbatim instead of transcribing them from the image: ';
/** Variant used when at least one token repeats — explains the ×N annotation so the
 *  model can answer tally questions from the sheet instead of counting glyph rows. */
const OPEN_COUNTS =
  '[Exact identifiers from the rendered context above (paths, ids, versions, numbers) — quote these verbatim instead of transcribing them from the image; ×N marks a token that occurs N times within the imaged content: ';
const OPEN_COMPACT = '[Exact rendered identifiers—quote verbatim: ';
const OPEN_COMPACT_COUNTS = '[Exact rendered identifiers—quote verbatim; ×N=count: ';

export type FactSheetFormat = 'full' | 'compact';

/** Build the one-line fact-sheet string from a pre-extracted token list. */
export function factSheetTextFromTokens(tokens: string[]): string {
  return tokens.length > 0 ? OPEN + tokens.join(' · ') + ']' : '';
}

/** Build the one-line fact-sheet string from token+count entries. Byte-identical to
 *  `factSheetTextFromTokens` when no token repeats, so existing sheets stay cache-stable. */
export function factSheetTextFromEntries(
  entries: readonly FactSheetEntry[],
  format: FactSheetFormat = 'full',
): string {
  if (entries.length === 0) return '';
  const anyRepeat = entries.some((e) => e.count >= 2);
  const body = entries.map((e) => (e.count >= 2 ? `${e.token} ×${e.count}` : e.token)).join(' · ');
  const opener = format === 'compact'
    ? (anyRepeat ? OPEN_COMPACT_COUNTS : OPEN_COMPACT)
    : (anyRepeat ? OPEN_COUNTS : OPEN);
  return opener + body + ']';
}

/** One-line fact-sheet string for `text`, or `''` when nothing notable was found.
 *  Single path for slab, history, and tool results: page long text so early-turn
 *  ids are not dropped by MAX_SCAN. Short text is one page (same as before). */
export function factSheetText(text: string, format: FactSheetFormat = 'full'): string {
  if (!text) return '';
  if (text.length <= MAX_SCAN) {
    return factSheetTextFromEntries(extractFactSheetEntries(text), format);
  }
  const { kept } = extractFactSheetEntriesAllPages(text, FACTSHEET_PAGE_CHARS);
  return factSheetTextFromEntries(kept, format);
}
