# Raster text store — verbatim retrieval for imaged content

**Status: DESIGN ONLY — not started.** Deferred until the cache-stable imaging work
(`feat/cache-stable-tool-results`) has been tested in real sessions.

## Problem

When pxpipe rasterises a tool result, the exact text leaves the model's context; only
the PNG plus the factsheet's exact-value list survive. Whenever verbatim content is
needed (diffs especially — see standing note "pxpipe diffs need text"), the model
re-fetches the source in sub-threshold chunks via Bash/Read. That:

- burns turns and tokens (N chunked reads under the raster threshold),
- risks transcription errors on identifiers,
- fails entirely for ephemeral output (command stdout, `git diff`, API responses)
  that never existed as a file on disk.

## Design

1. **Persist before imaging.** At the moment a block is rendered to PNG, pxpipe
   already holds the original text. Write it to a session-scoped store:
   `%LOCALAPPDATA%\pxpipe\store\<session>\<block-id>.txt`, keyed by the id/hash the
   block already carries. GC by age.

2. **Advertise the handle.** The rendered block's caption/factsheet gains one field:
   the store path (or id). The image itself tells the model where its verbatim
   source lives.

3. **Retrieval — no-MCP approach (preferred).** The model uses ordinary `Read`/`Grep`
   on the store path. One pxpipe change makes this work: an **allowlist exempting the
   store paths from re-rasterisation** (below a sanity cap; offset/range comes free
   from the existing tools). Zero protocol work, zero registration, existing
   permissions cover it.

   *MCP alternative (fallback only):* a small `pxpipe-mcp` stdio server exposing
   `get_text(id, range)` / `grep_text(id, pattern)`. Cleaner contract and enforced
   output caps, but extra machinery, and mid-session MCP additions require a client
   restart anyway. Only pursue if the store-path approach proves noisy in practice.

4. **Cache safety.** Retrieval is a fresh tool call in the current turn; it never
   rewrites history, so it composes cleanly with cache-stable imaging. The store MUST
   be exempt from imaging or the tool defeats itself.

## Implementation sketch (~1 hour)

- Store write in the imaging path (transform layer, where the PNG is produced).
- Caption/factsheet field carrying the store path.
- Rasterisation exemption allowlist for the store directory.
- Test: round-trip an imaged block byte-for-byte via the store.
- A/B harness check: captions must not bloat the image budget
  (`scripts/ab-factsheet.mts`).

## Context-bloat control (decided)

Won't retrieval just re-ingest what imaging saved? No, by construction:

- **Capped exemption.** Store reads bypass rasterisation only below a per-call size
  cap (~8-16KB). Above the cap, the result is imaged as usual — bulk re-reads buy a
  PNG, not a context blowout, so they're self-defeating.
- **Grep-first guidance in the caption.** The advertised handle should read like
  "grep this path for specific tokens; do not read it whole", steering retrieval
  toward small slices (a hunk, a function, one identifier's context).
- **Strictly cheaper than today.** Current workaround = threshold-dodging chunked
  re-reads over several turns that fetch more than needed. Targeted grep/range reads
  fetch less, once. Retrieved slices that do land in history are subject to normal
  collapse later, cache-stably. Net cost = full text price paid once, on demand.

## Open questions
- GC policy: age-based vs session-end sweep; interaction with multiple concurrent
  sessions sharing one proxy.
- Whether the factsheet's exact-value list can shrink once verbatim retrieval
  exists (identifiers could be fetched on demand instead of embedded up front).
