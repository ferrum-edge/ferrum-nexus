/**
 * Splitting a bulk insert into multi-row statements every SQL engine accepts.
 *
 * PostgreSQL and MySQL allow 65,535 bound parameters in one statement, SQLite
 * 32,766 (999 in old builds). MySQL also refuses a packet larger than its
 * `max_allowed_packet`: 64 MiB by default, but an operator may set it as low as
 * 1 KiB. The byte bound is fixed rather than read from the server, so it fits
 * any limit of 128 KiB or more; below that, a batch can be refused where its
 * rows one by one would not be. The caller runs the batches in one transaction,
 * so splitting never makes a bulk insert partial.
 */

/** Rows per statement: 900 parameters for a nine-column table. */
export const INSERT_BATCH_MAX_ROWS = 100;

/** Bytes of bound values per statement. One larger row still goes out, alone. */
export const INSERT_BATCH_MAX_BYTES = 64 * 1024;

/**
 * Counted for every bound value, whatever its type: a number, boolean or null
 * takes no more on the wire, nor do a string's type and length prefix.
 */
const VALUE_BYTES = 8;

function rowBytes(row: readonly unknown[]): number {
  let bytes = 0;
  for (const value of row) {
    bytes += VALUE_BYTES;
    if (typeof value === 'string') bytes += Buffer.byteLength(value, 'utf8');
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
