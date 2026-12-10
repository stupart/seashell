import { randomFillSync } from 'crypto';
import { memoryFootprint } from '../../src/window-update.ts';

// A process of its own. In a test runner that has been going for minutes, memory earlier tests freed is already
// counted, and a fill reuses it instead of growing the footprint. Random bytes: macOS compresses a page of one
// repeated byte almost to nothing under memory pressure.
const before = memoryFootprint();
const held = randomFillSync(Buffer.alloc(96 * 1024 ** 2));
const after = memoryFootprint();
console.log(JSON.stringify({ before, after, held: held.length }));
