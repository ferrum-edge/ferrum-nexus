/**
 * The NUL character (U+0000) in request data (issue #857).
 */

/** The character no stored string may carry; see {@link findNulPath}. */
const NUL = '\u0000';
const NULS = /\u0000/g;

/** One object or array being walked, and where the walk is in it. */
interface Frame {
  node: object;
  /** The object's own keys, or `null` for an array (walked by index). */
  keys: string[] | null;
  length: number;
  index: number;
  /** This node's key or index in its parent (`''` for the root). */
  label: string;
}

/** A key as it appears in a reported path: U+0000 written `\u0000`. */
function pathLabel(key: string): string {
  return key.replace(NULS, '\\u0000');
}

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
 * Walks every object's own enumerable keys and every array (a parsed query
 * string is an object of Fastify's own prototype), but not binary data,
 * depth first with an explicit stack and each object once, so a deeply nested
 * value cannot reach the stack limit and a long array costs no allocation per
 * element; the path is built only for the value it reports. A string value of
 * one of the root object's `exempt` keys is not looked at. A key carrying
 * U+0000 is named with it written `\u0000`, so the path itself can be stored
 * or logged anywhere.
 */
export function findNulPath(
  value: unknown,
  exempt: ReadonlySet<string> = new Set(),
): string | null {
  if (typeof value === 'string') return value.includes(NUL) ? '' : null;
  const seen = new WeakSet<object>();
  const stack: Frame[] = [];
  const open = (node: unknown, label: string): void => {
    if (typeof node !== 'object' || node === null || seen.has(node)) return;
    if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) return;
    seen.add(node);
    const keys = Array.isArray(node) ? null : Object.keys(node);
    const length = keys === null ? (node as unknown[]).length : keys.length;
    stack.push({ node, keys, length, index: 0, label });
  };
  const pathTo = (label: string): string =>
    [...stack.slice(1).map((frame) => frame.label), label].join('.');
  open(value, '');
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.length) {
      stack.pop();
      continue;
    }
    const index = frame.index;
    frame.index += 1;
    let child: unknown;
    let key: string | null = null;
    if (frame.keys === null) {
      child = (frame.node as unknown[])[index];
    } else {
      key = frame.keys[index]!;
      if (key.includes(NUL)) return pathTo(pathLabel(key));
      child = (frame.node as Record<string, unknown>)[key];
    }
    if (typeof child === 'string') {
      if (stack.length === 1 && key !== null && exempt.has(key)) continue;
      if (child.includes(NUL)) return pathTo(key === null ? String(index) : pathLabel(key));
      continue;
    }
    if (typeof child === 'object' && child !== null) {
      open(child, key === null ? String(index) : pathLabel(key));
    }
  }
  return null;
}
