import { describe, expect, it } from 'vitest';
import {
  shrinkColsToContent,
  measureContentCols,
  wrapLines,
  renderTextToPngsWithCharLimit,
  WIDTH_CAP_MIN_COLS,
  DENSE_RENDER_STYLE,
} from '../src/core/render.js';

// p95 width cap (shrinkColsToContent): cap the canvas near the p95 line width and
// wrap the outlier lines, when — and only when — the renderer's own cost model
// (rows × row-width px) says the narrower canvas is cheaper.
describe('shrinkColsToContent p95 width cap', () => {
  it('caps at ~p95 when a few outlier lines force a wide canvas', () => {
    // 100 lines of 60 cols + 2 outliers at 300 cols. Widest-line choice pays
    // 300-col width on every row; the cap pays 60 cols and wraps 2 lines.
    const lines: string[] = [];
    for (let i = 0; i < 100; i++) lines.push('x'.repeat(60));
    lines.push('y'.repeat(300));
    lines.push('y'.repeat(300));
    const text = lines.join('\n');
    const chosen = shrinkColsToContent(text, 384);
    expect(chosen).toBe(60);
    expect(measureContentCols(text, 384)).toBe(300); // leaf measurement unchanged
  });

  it('keeps the widest line when widths are uniform (reflowed slabs)', () => {
    const text = Array.from({ length: 50 }, () => 'z'.repeat(120)).join('\n');
    expect(shrinkColsToContent(text, 384)).toBe(120);
  });

  it('never narrows below WIDTH_CAP_MIN_COLS', () => {
    // One word per line with a handful of long lines — quantile is tiny, floor holds.
    const lines: string[] = [];
    for (let i = 0; i < 200; i++) lines.push('ab');
    for (let i = 0; i < 5; i++) lines.push('q'.repeat(200));
    const chosen = shrinkColsToContent(lines.join('\n'), 384);
    expect(chosen === 200 || chosen >= WIDTH_CAP_MIN_COLS).toBe(true);
    expect(chosen).toBeGreaterThanOrEqual(WIDTH_CAP_MIN_COLS);
  });

  it('too few lines for a stable quantile → widest-line behavior', () => {
    const text = ['short', 'a'.repeat(250)].join('\n');
    expect(shrinkColsToContent(text, 384)).toBe(250);
  });

  it('capped width still renders every char (outliers wrap, nothing drops)', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 60; i++) lines.push(`log entry ${i} ok`);
    lines.push('L'.repeat(280));
    const text = lines.join('\n');
    const cols = shrinkColsToContent(text, 312);
    expect(cols).toBeLessThan(280);
    const rows = wrapLines(text, cols);
    expect(rows.join('').replace(/ /g, '')).toContain('L'.repeat(cols > 280 ? 280 : cols));
    const imgs = await renderTextToPngsWithCharLimit(text, cols, 30_000, DENSE_RENDER_STYLE, 2000);
    let dropped = 0;
    for (const im of imgs) dropped += im.droppedChars;
    expect(dropped).toBe(0);
  });

  it('deterministic: same text → same choice (cache-prefix safety)', () => {
    const lines: string[] = [];
    for (let i = 0; i < 80; i++) lines.push('x'.repeat(30 + (i % 40)));
    lines.push('w'.repeat(311));
    const text = lines.join('\n');
    expect(shrinkColsToContent(text, 312)).toBe(shrinkColsToContent(text, 312));
  });
});
