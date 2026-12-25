/**
 * Splitting a bulk insert into multi-row statements every SQL engine accepts.
 *
 * PostgreSQL and MySQL allow 65,535 bound parameters in one statement, SQLite
 * 32,766 (999 in old builds), and MySQL refuses a statement larger than its
 * `max_allowed_packet`, which an operator may have set as low as a few MiB.
 * Both bounds below stay well inside all of them. The caller runs the batches
 * in one transaction, so splitting never makes a bulk insert partial.
 */

/** Rows per statement: 900 parameters for a nine-column table. */
export const INSERT_BATCH_MAX_ROWS = 100;

/** Bytes of bound values per statement. One larger row still goes out, alone. */
export const INSERT_BATCH_MAX_BYTES = 256 * 1024;

/** What a number, boolean or null counts for; none takes more on the wire. */
const SCALAR_BYTES = 8;

function rowBytes(row: readonly unknown[]): number {
  let bytes = 0;
  for (const value of row) {
    bytes += typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : SCALAR_BYTES;
  }
  return bytes;
}

/** Split `rows` (each one row's bound values) into consecutive batches, in order. */
export function insertBatches<T extends readonly unknown[]>(rows: readonly T[]): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = rowBytes(row);
    const full = batch.length >= INSERT_BATCH_MAX_ROWS || bytes + size > INSERT_BATCH_MAX_BYTES;
    if (full && batch.length > 0) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(row);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}
