import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { INSERT_BATCH_MAX_BYTES, INSERT_BATCH_MAX_ROWS, insertBatches } from './insert-batches.js';

const sizes = (rows: (string | null)[][]): number[] =>
  insertBatches(rows).map((batch) => batch.length);

describe('insertBatches', () => {
  it('splits on the row limit and keeps the order', () => {
    const rows = Array.from({ length: INSERT_BATCH_MAX_ROWS * 2 + 1 }, (_, index) => [`${index}`]);
    assert.deepEqual(sizes(rows), [INSERT_BATCH_MAX_ROWS, INSERT_BATCH_MAX_ROWS, 1]);
    assert.deepEqual(insertBatches(rows).flat(), rows);
    assert.deepEqual(sizes(rows.slice(0, INSERT_BATCH_MAX_ROWS)), [INSERT_BATCH_MAX_ROWS]);
    assert.deepEqual(insertBatches([]), []);
  });

  it('splits on encoded bytes, not characters', () => {
    // Two bytes each in UTF-8: two rows fill a batch exactly.
    const half = 'é'.repeat(INSERT_BATCH_MAX_BYTES / 4);
    assert.deepEqual(sizes([[half], [half], [half]]), [2, 1]);
  });

  it('sends a row larger than the limit alone rather than refusing it', () => {
    const huge = 'x'.repeat(INSERT_BATCH_MAX_BYTES + 1);
    assert.deepEqual(sizes([['a'], [huge], ['b', null]]), [1, 1, 1]);
    assert.deepEqual(sizes([[huge], ['a']]), [1, 1]);
  });
});
