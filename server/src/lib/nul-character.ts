/**
 * The NUL character (U+0000) in request data (issue #857).
 */

/** The character no stored string may carry; see {@link findNulPath}. */
const NUL = '\u0000';
const NULS = /\u0000/g;

/**
 * The path (`display_name`, `items.0.name`) of the first string or object key
 * in a request value or an uploaded document that contains U+0000, or `null`
 * when none does.
 *
 * PostgreSQL cannot store or compare the NUL character in `TEXT`, and
 * MongoDB refuses it in a `$regex`, so a request carrying one would fail
 * deep in the store with a `500` on those backends while SQLite and MySQL
 * stored it. Refusing it at the boundary (`parseOrThrow`, the spec upload)
 * keeps every store and every route the same: a `400` naming the field.
 *
 * Walks plain objects and arrays only, iteratively, so a deeply nested
 * value (a service manifest) cannot reach the stack limit. The value of a key
 * in `exempt` is not looked at. A key carrying U+0000 is named with it
 * written `\u0000`, so the path itself can be stored or logged anywhere.
 */
export function findNulPath(
  value: unknown,
  exempt: ReadonlySet<string> = new Set(),
): string | null {
  const pending: { value: unknown; path: string }[] = [{ value, path: '' }];
  while (pending.length > 0) {
    const { value: current, path } = pending.pop()!;
    if (typeof current === 'string') {
      if (current.includes(NUL)) return path;
      continue;
    }
    if (typeof current !== 'object' || current === null) continue;
    const at = (key: string): string => {
      const name = key.replace(NULS, '\\u0000');
      return path === '' ? name : `${path}.${name}`;
    };
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        pending.push({ value: current[index], path: at(String(index)) });
      }
      continue;
    }
    const prototype: unknown = Object.getPrototypeOf(current);
    if (prototype !== Object.prototype && prototype !== null) continue;
    const keys = Object.keys(current);
    for (const key of keys) if (key.includes(NUL)) return at(key);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index]!;
      if (exempt.has(key)) continue;
      pending.push({ value: (current as Record<string, unknown>)[key], path: at(key) });
    }
  }
  return null;
}
