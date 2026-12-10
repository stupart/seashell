import { expect, test } from 'bun:test';
// Ink exports only its index; these are the files its renderer measures and wraps every Text with.
import measureText, { MAX_CACHED_TEXTS, measureTextCache } from '../node_modules/ink/build/measure-text.js';
import wrapText, { wrapTextCache } from '../node_modules/ink/build/wrap-text.js';

test('Ink keeps a bounded number of measured and wrapped texts however many the window draws (patches/ink@6.5.1.patch)', () => {
  // A recording's clock is a new text every second: a week of it, unbounded, is a text cached for every second.
  const clock = (second: number) => `● ${Math.floor(second / 60)}:${String(second % 60).padStart(2, '0')} · space stop`;
  for (let second = 0; second < MAX_CACHED_TEXTS * 3; second += 1) {
    expect(measureText(clock(second))).toEqual({ width: Bun.stringWidth(clock(second)), height: 1 });
    expect(wrapText(clock(second), 8, 'truncate-end')).toEndWith('…');
  }
  expect(measureTextCache.size).toBeLessThanOrEqual(MAX_CACHED_TEXTS);
  expect(wrapTextCache.size).toBeLessThanOrEqual(MAX_CACHED_TEXTS);
  // Still a cache: what was drawn last is there, the oldest is gone.
  expect(measureTextCache.has(clock(MAX_CACHED_TEXTS * 3 - 1))).toBe(true);
  expect(measureTextCache.has(clock(0))).toBe(false);
  expect(wrapTextCache.has(`${clock(MAX_CACHED_TEXTS * 3 - 1)}8truncate-end`)).toBe(true);
  expect(wrapText('Another call is recording', 40, 'wrap')).toBe('Another call is recording');
});
