/**
 * What changed between two published OpenAPI revisions, as the API's
 * consumers are shown it (issues #447 and #448).
 *
 * `spec-diff.ts` answers the provider's question before a publish: which
 * operations would appear, disappear or differ. This answers the consumer's
 * after it: what about the operations I call is different now, and can it
 * break me? So it goes one level down, into the parts a caller depends on:
 *
 * - operations added, removed, deprecated and no longer deprecated;
 * - parameters added and removed, and a parameter becoming required or
 *   optional;
 * - request bodies added, removed, or becoming required or optional, and
 *   their media types;
 * - response status codes and their media types;
 * - the request and response schemas under all of those: type changes,
 *   properties added and removed, `required` changes, enum values, items and
 *   `oneOf`/`anyOf`/`allOf` entries, each reported at its path in the schema
 *   (`items[].status`).
 *
 * Each change is classified from the caller's side. A schema the caller
 * *sends* (a parameter or request body) breaks it when it accepts less; one it
 * *reads* (a response) breaks it when it may contain something new. Where the
 * comparison cannot tell which way a change goes, it says `breaking`. It does
 * not compare formats, patterns, numeric bounds, examples, security
 * requirements or anything else, and it cannot see how a provider's
 * implementation behaves, so an empty result means "this comparison found
 * nothing", not "this change is safe".
 *
 * ## Bounded, whatever the documents hold
 *
 * Both documents were accepted by the upload checks (`oas.ts`), so each fits
 * `MAX_SPEC_RENDER_UNITS`. The comparison is bounded the same way the render
 * count is, and never by trusting that:
 *
 * - **A `$ref` is never expanded where it occurs.** Where both revisions use a
 *   reference at the same place, the two targets are compared once per
 *   direction, however many operations reach them, and what differs is
 *   reported once under the reference (`#/components/schemas/Order`) rather
 *   than again at every use. Each distinct reference string is read once per
 *   document.
 * - **Keywords beside a `$ref`** (OpenAPI 3.1+) are compared where they are
 *   written, and only they: the target is read there only to tell whether it
 *   already says the same, at most {@link MAX_CONTEXT_SCHEMAS} schemas of it.
 * - **Every other pair of schema objects is compared once** per direction,
 *   memoised by identity, so a YAML alias repeating a subtree costs nothing
 *   the second time.
 * - **Every step spends from one budget**, `MAX_SPEC_CHANGE_UNITS`: one unit
 *   per operation, request body, parameter, response, media type, schema pair
 *   or property, and per sixteen enum and `required` entries, at every
 *   comparison that reads them. A comparison that reaches it stops where it
 *   is and reports itself incomplete, never as finding nothing.
 * - **Provider text is keyed once.** Enum values, property and `required`
 *   names, and parameter `in` and `name` become comparison keys once per enum
 *   array, schema object or parameter object, however many pairs reach it,
 *   and that keying costs one unit per `SPEC_KEY_CODE_UNITS_PER_UNIT` code
 *   units of the comparison's running total, so a thousand short names cost
 *   what their combined length does, not a unit each. A long text becomes a
 *   short digest (`spec-keys.ts`), so comparing two keys later costs the same
 *   whatever the document spells out, and a set of long, same-length texts
 *   takes linear time to build.
 * - **Reference chains are walked from a queue**, not by recursion, so a chain
 *   of components as long as the document allows cannot exhaust the stack.
 *   Recursion follows only inline nesting, which `MAX_SPEC_DEPTH` bounds.
 * - **Output is bounded.** At most `MAX_SPEC_CHANGES_LISTED` changes are
 *   listed, breaking ones first, and every provider-written string in them is
 *   cut to `MAX_SPEC_CHANGE_TEXT`. Everything is still counted.
 *
 * ## Safe on hostile documents
 *
 * Document keys are only ever read, as own properties, and collected into
 * `Map`s and `Set`s; nothing is ever assigned to an object under a key the
 * document chose, so a key such as `__proto__` is just a name. The result
 * carries names, status codes, media types, types and enum values, which the
 * catalog already shows to whoever may read the API's documentation, and never
 * descriptions, examples, servers or extensions.
 *
 * The walk is deterministic: operations in the new document's order, then the
 * removed ones in the old document's order, then shared components in the
 * order they were first reached.
 */

import {
  MAX_OPENAPI_REF_HOPS,
  MAX_OPENAPI_REF_LENGTH,
  MAX_SPEC_CHANGE_TEXT,
  MAX_SPEC_CHANGE_UNITS,
  MAX_SPEC_CHANGES_LISTED,
  OPENAPI_OPERATION_METHODS,
  createOpenApiParameterKeyer,
  createOpenApiRefResolver,
  emptySpecChangeReport,
  keyOpenApiParameters,
  mergeOpenApiParameters,
  openApiRefSiblingsApply,
  agentPathItemMember,
  MAX_PATH_ITEM_REF_HOPS,
  PATH_ITEM_REF_BASES,
  resolveOpenApiPointer,
  type AgentPathItem,
  type KeyedOpenApiParameter,
  type OpenApiRefResolver,
  type SpecChange,
  type SpecChangeCounts,
  type SpecChangeKind,
  type SpecChangeReport,
  type SpecChangeSection,
  type SpecChangeSeverity,
  type SpecInfoChange,
  type SpecOperationRef,
} from '@ferrum-nexus/shared';

import { compactSpecKey, createKeyTextCharge } from './spec-keys.js';

const SUCCESS_STATUS = /^2/;

/**
 * The way a schema travels. `parameter` and `request` are sent by the caller,
 * `response` is read by it; see {@link sends}.
 */
type Direction = Exclude<SpecChangeSection, 'operation'>;

/** Where a change is being reported. */
interface Place {
  operation: SpecOperationRef | null;
  section: SpecChangeSection;
  location: string | null;
}

/** Work counters a test may pass in, to assert how much a comparison cost. */
export interface SpecChangeStats {
  /** Units spent against the budget. */
  units: number;
  /** Pairs of schema objects compared. */
  schemaPairs: number;
  /** Pairs of referenced components compared. */
  componentPairs: number;
  /** Entries of `type` lists read, across every schema looked at. */
  typeEntries: number;
  /**
   * UTF-16 code units of provider text made into comparison keys: enum
   * strings, property and `required` names, and parameter `in` and `name`.
   * Each enum array, schema object and parameter object is keyed once.
   */
  keyCodeUnits: number;
}

/** Limits a test may lower, to reach them with a small document. */
export interface SpecChangeOptions {
  /** Defaults to `MAX_SPEC_CHANGE_UNITS`. */
  unitLimit?: number;
  /** Defaults to `MAX_SPEC_CHANGES_LISTED`. */
  listLimit?: number;
  stats?: SpecChangeStats;
}

/** Which of the two documents a value belongs to. */
type Side = 'before' | 'after';

/** What a schema as written leads to; see `readSchema`. */
interface SchemaRead {
  /**
   * Schemas along the reference chain, the starting one included, that carry
   * compared keywords beside their `$ref`: all of them hold together with
   * `end`. Always empty where the document's version ignores such siblings.
   */
  layers: Record<string, unknown>[];
  /** What the chain ends at, or `null` when that is no schema or unreachable. */
  end: Record<string, unknown> | boolean | null;
}

/** Schemas that all hold for one value, on one side of a comparison. */
interface Conjunction {
  /** The schemas being compared. A `$ref` on one is not read. */
  own: Record<string, unknown>[];
  /**
   * Other schemas known to hold for the value: what a sibling's `$ref` names,
   * and `allOf` members. Their own changes are reported elsewhere; here they
   * only tell whether a change to `own` makes a difference.
   */
  rest: Record<string, unknown>[];
  /** Whether `own`, or `rest`, includes the schema `false`. */
  ownNever: boolean;
  restNever: boolean;
  /** Whether part of `own` could not be read. */
  unreadable: boolean;
  /** Identifies what this was built from. */
  key: string;
}

/** Types a value may have: `[]` for any, `null` for none at all. */
type TypeLimit = readonly string[] | null;

/** Most schemas read to learn what else holds for a value beside a `$ref`. */
const MAX_CONTEXT_SCHEMAS = 64;

/**
 * Deepest nesting of {@link Conjunction} comparisons. References can lead one
 * back into another, so the document's own nesting does not bound them.
 */
const MAX_CONJUNCTION_DEPTH = 32;

/** Unwinds a comparison that has spent its budget. */
class BudgetExhausted {}

/** Enum and `required` entries one unit pays for. */
const ENTRIES_PER_UNIT = 16;

/** The primitive values of one enum array, keyed; see {@link enumKey}. */
interface EnumKeys {
  /** Each primitive value with its key, in document order, repeats included. */
  entries: { value: unknown; key: string }[];
  keys: Set<string>;
}

/** A schema's declared properties and `required` names, by {@link compactSpecKey}. */
interface SchemaMembers {
  properties: Map<string, { name: string; schema: unknown }>;
  /** Each name's first spelling. */
  required: Map<string, string>;
  /** Entries of the `required` list as written, which every comparison pays for. */
  requiredEntries: number;
}

/** Enum values named in one change before the rest are counted. */
const ENUM_VALUES_NAMED = 5;

/** Longest single enum value quoted in a change. */
const ENUM_VALUE_TEXT = 60;

const INFO_FIELDS = ['title', 'version', 'description'] as const;

const COMPOSITIONS = ['oneOf', 'anyOf', 'allOf'] as const;

/** The schema keywords this comparison reads, which count beside a `$ref`. */
const COMPARED_KEYWORDS = [
  'type',
  'enum',
  'properties',
  'required',
  'items',
  ...COMPOSITIONS,
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value[key]` when `value` owns it, never an inherited property. */
function own(value: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}

/** An own member that is an object, or `null`. */
function ownRecord(value: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const member = own(value, key);
  return isRecord(member) ? member : null;
}

/** An own member that is an array, or `null`. */
function ownArray(value: Record<string, unknown>, key: string): unknown[] | null {
  const member = own(value, key);
  return Array.isArray(member) ? member : null;
}

/** The own entries of an object, as a `Map`, so no key is special. */
function entriesOf(value: Record<string, unknown> | null): Map<string, unknown> {
  const entries = new Map<string, unknown>();
  if (value === null) return entries;
  for (const key of Object.keys(value)) entries.set(key, value[key]);
  return entries;
}

/**
 * A provider-written string cut to {@link MAX_SPEC_CHANGE_TEXT}, never
 * splitting a surrogate pair.
 */
export function clipSpecText(text: string, limit = MAX_SPEC_CHANGE_TEXT): string {
  if (text.length <= limit) return text;
  let end = limit - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** A `$ref` string worth following, or `null` for a value that is not a reference. */
function refOf(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const ref = own(value, '$ref');
  return typeof ref === 'string' ? ref : null;
}

/** Whether a direction's schemas are sent by the caller rather than read by it. */
function sends(direction: Direction): boolean {
  return direction !== 'response';
}

/** The JSON Schema type names; nothing else in a `type` is a type. */
const SCHEMA_TYPES: ReadonlySet<string> = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
  'null',
]);

/**
 * Most entries of a `type` list read. A list names at most the seven
 * {@link SCHEMA_TYPES}, so a longer one is junk, and reading it whole would
 * let a document make every comparison of it as slow as the list is long.
 */
export const MAX_TYPE_ENTRIES = 32;

/**
 * The types a schema allows, sorted: `type` as written, `null` when OpenAPI
 * 3.0's `nullable` says so, and `object` or `array` when the schema declares
 * only `properties` or `items`, which is what an untyped schema with them is
 * read as. An empty list means any type. Only the {@link SCHEMA_TYPES} count,
 * and only the first {@link MAX_TYPE_ENTRIES} entries of a list are read, so
 * the result has at most seven entries whatever the document says. With
 * `infer` false, `properties` and `items` say nothing about the type.
 */
function typesOf(schema: Record<string, unknown>, stats?: SpecChangeStats, infer = true): string[] {
  const written = own(schema, 'type');
  const types = new Set<string>();
  if (typeof written === 'string') {
    if (SCHEMA_TYPES.has(written)) types.add(written);
  } else if (Array.isArray(written)) {
    const read = Math.min(written.length, MAX_TYPE_ENTRIES);
    if (stats) stats.typeEntries += read;
    for (let index = 0; index < read; index += 1) {
      const entry: unknown = written[index];
      if (typeof entry === 'string' && SCHEMA_TYPES.has(entry)) types.add(entry);
    }
  }
  if (types.size === 0 && infer) {
    if (ownRecord(schema, 'properties')) types.add('object');
    else if (own(schema, 'items') !== undefined) types.add('array');
  }
  if (types.size > 0 && own(schema, 'nullable') === true) types.add('null');
  return [...types].sort();
}

/**
 * Whether a schema may describe an array as far as its own `type` says: it has
 * none, or one that names `array`. Read from `type` as written, not inferred
 * from `properties`, since a schema with properties may still allow arrays
 * through a composition.
 */
function mayBeArray(schema: Record<string, unknown>): boolean {
  const written = own(schema, 'type');
  if (typeof written === 'string') return written === 'array';
  if (Array.isArray(written)) return written.slice(0, MAX_TYPE_ENTRIES).includes('array');
  return true;
}

/** Whether every type of `from` is allowed by `to`; an integer is a number. */
function covers(to: readonly string[], from: readonly string[]): boolean {
  if (to.length === 0) return true;
  if (from.length === 0) return false;
  return from.every((type) => to.includes(type) || (type === 'integer' && to.includes('number')));
}

/**
 * Whether two type lists differ only because one schema declares `properties`
 * and the other, just as untyped, only names members in `required`: both say
 * the value is an object as far as this comparison reads it.
 */
function sameUntypedObject(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  from: readonly string[],
  to: readonly string[],
): boolean {
  const namesMembers = (schema: Record<string, unknown>): boolean =>
    (ownArray(schema, 'required')?.length ?? 0) > 0;
  const inferred = (schema: Record<string, unknown>, types: readonly string[]): boolean =>
    types.length === 1 && types[0] === 'object' && own(schema, 'type') === undefined;
  return (
    (from.length === 0 && namesMembers(left) && inferred(right, to)) ||
    (to.length === 0 && namesMembers(right) && inferred(left, from))
  );
}

/** The types both limits allow; an integer is a number. */
function meetTypes(left: TypeLimit, right: TypeLimit): TypeLimit {
  if (left === null || right === null) return null;
  if (left.length === 0) return right;
  if (right.length === 0) return left;
  const both = new Set<string>();
  for (const type of left) if (covers(right, [type])) both.add(type);
  for (const type of right) if (covers(left, [type])) both.add(type);
  return both.size === 0 ? null : [...both].sort();
}

function sameTypeLimit(left: TypeLimit, right: TypeLimit): boolean {
  if (left === null || right === null) return left === right;
  return left.length === right.length && left.every((type, index) => type === right[index]);
}

/** Whether two enum limits (`null` for none) allow the same primitive values. */
function sameEnumKeys(left: EnumKeys | null, right: EnumKeys | null): boolean {
  if (left === null || right === null) return left === right;
  if (left.keys.size !== right.keys.size) return false;
  for (const key of left.keys) if (!right.keys.has(key)) return false;
  return true;
}

/**
 * An enum value as a comparison key, or `null` for one that is not a
 * primitive. A string is keyed through {@link compactSpecKey}, so the key is
 * short however long the value is.
 */
function enumKey(value: unknown): string | null {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return `s${compactSpecKey(value)}`;
    case 'number':
      return `n${String(value)}`;
    case 'boolean':
      return `b${String(value)}`;
    default:
      return null;
  }
}

/** One primitive enum value as a change names it, or `null` for any other value. */
function enumText(value: unknown): string | null {
  // Cut before quoting, so a long value is never serialized whole.
  if (typeof value === 'string') return JSON.stringify(clipSpecText(value, ENUM_VALUE_TEXT));
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

/** A few primitive enum values for display, then how many more. */
function enumList(values: readonly unknown[]): string {
  const named: string[] = [];
  let total = 0;
  for (const value of values) {
    const text = enumText(value);
    if (text === null) continue;
    total += 1;
    if (named.length < ENUM_VALUES_NAMED) named.push(text);
  }
  if (named.length === 0) return 'non-primitive values';
  const rest = total - named.length;
  return clipSpecText(rest > 0 ? `${named.join(', ')} and ${rest} more` : named.join(', '));
}

/** `path` extended by one property name. */
function childPath(path: string, name: string): string {
  return path === '' ? name : `${path}.${name}`;
}

/**
 * Reads a document's Path Items as the gateway does: inline, or through a
 * chain of local Path Item `$ref`s, with fields written beside a `$ref`
 * kept and the outermost one winning (the agent operations' member
 * semantics, `resolveAgentPathItem`'s rules: at most
 * {@link MAX_PATH_ITEM_REF_HOPS} hops, acyclic, into `paths`,
 * `components.pathItems` or `webhooks`). Nothing is copied: members are read
 * through the chain.
 *
 * Both outcomes are shared by node identity, so many paths that reach one
 * item walk its chain once: a resolved chain is memoised for every node on
 * it, and a chain that can never resolve (a missing or invalid target, or a
 * cycle) marks every node on it broken. A chain refused only for its length
 * is not memoised, since a shorter prefix may reach the same node legally;
 * each such walk is paid for. Every pointer followed is charged to `charge`
 * with its length. `null` means the chain cannot be followed.
 *
 * The provider review (`spec-diff.ts`) reads Path Items through this too, so
 * the two comparisons agree on which operations a document declares.
 */
export type PathItemReader = (path: string) => AgentPathItem | null;

export function createPathItemReader(
  document: Record<string, unknown>,
  charge: (pointerCodeUnits: number) => void,
): PathItemReader {
  const paths = ownRecord(document, 'paths');
  const resolved = new WeakMap<object, AgentPathItem>();
  const broken = new WeakSet<object>();
  const byPath = new Map<string, AgentPathItem | null>();

  const resolve = (raw: Record<string, unknown>): AgentPathItem | null => {
    const chain: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let node = raw;
    let tail: AgentPathItem | undefined;
    let intrinsic = false;
    for (;;) {
      tail = resolved.get(node);
      if (tail) break;
      if (broken.has(node)) {
        intrinsic = true;
        break;
      }
      if (!Object.hasOwn(node, '$ref')) {
        tail = { chain: [], target: node };
        break;
      }
      const ref = node.$ref;
      if (
        typeof ref !== 'string' ||
        !PATH_ITEM_REF_BASES.some((base) => ref.startsWith(base)) ||
        seen.has(ref)
      ) {
        chain.push(node);
        intrinsic = true;
        break;
      }
      if (seen.size >= MAX_PATH_ITEM_REF_HOPS) break;
      charge(ref.length + 1);
      seen.add(ref);
      chain.push(node);
      const target = resolveOpenApiPointer(document, ref);
      if (!isRecord(target)) {
        intrinsic = true;
        break;
      }
      node = target;
    }
    if (!tail || chain.length + tail.chain.length > MAX_PATH_ITEM_REF_HOPS) {
      if (intrinsic) for (const visited of chain) broken.add(visited);
      return null;
    }
    if (tail.chain.length === 0) resolved.set(tail.target, tail);
    let result: AgentPathItem = tail;
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const visited = chain[index] as Record<string, unknown>;
      result = { chain: [visited, ...result.chain], target: tail.target };
      resolved.set(visited, result);
    }
    return result;
  };

  return (path) => {
    if (byPath.has(path)) return byPath.get(path) ?? null;
    const raw = paths ? own(paths, path) : undefined;
    const item = isRecord(raw) ? resolve(raw) : null;
    byPath.set(path, item);
    return item;
  };
}

/** A member of a resolved Path Item that is an object, or `null`. */
function pathItemRecord(item: AgentPathItem, key: string): Record<string, unknown> | null {
  const member = agentPathItemMember(item, key);
  return isRecord(member) ? member : null;
}

/** A key of `paths` that names a path, as the agent enumerator reads them. */
function isPathKey(key: string): boolean {
  return key.startsWith('/');
}

/** What is known of one document's operations, filled in as it is read. */
interface OperationIndex {
  /** Every operation read so far, keyed `METHOD path`, in document order. */
  operations: Map<string, Record<string, unknown>>;
  /** Paths whose Path Item was read in full: what they lack, they lack. */
  resolved: Set<string>;
  /** Every path the document names, read or not. */
  named: Set<string>;
  /** False once a Path Item could not be followed. */
  complete: boolean;
}

function operationIndex(document: Record<string, unknown>): OperationIndex {
  return {
    operations: new Map(),
    resolved: new Set(),
    named: new Set([...entriesOf(ownRecord(document, 'paths')).keys()].filter(isPathKey)),
    complete: true,
  };
}

/**
 * Read every Path Item of `document` into `index`, in document order. Each
 * pointer followed is charged, so this may run out of budget part way.
 */
function enumerateOperations(
  document: Record<string, unknown>,
  read: PathItemReader,
  index: OperationIndex,
): void {
  for (const [path, raw] of entriesOf(ownRecord(document, 'paths'))) {
    // `x-` extensions beside the paths are arbitrary data, not Path Items.
    if (!isPathKey(path)) continue;
    // A path whose item is not an object, or cannot be followed, is unread:
    // the comparison is incomplete (and so sent as possibly breaking), and
    // nothing is inferred about its operations.
    const item = isRecord(raw) ? read(path) : null;
    if (item === null) {
      index.complete = false;
      continue;
    }
    index.resolved.add(path);
    for (const method of OPENAPI_OPERATION_METHODS) {
      const operation = pathItemRecord(item, method);
      if (operation) index.operations.set(`${method.toUpperCase()} ${path}`, operation);
    }
  }
}

/**
 * Whether `index` is known to lack the operation `key`: its path is absent
 * from the document, or its Path Item was read in full without it. A path
 * that is present but unread proves nothing.
 */
function knownAbsent(index: OperationIndex, key: string): boolean {
  if (index.operations.has(key)) return false;
  const path = key.slice(key.indexOf(' ') + 1);
  return index.resolved.has(path) || !index.named.has(path);
}

/** `METHOD path` back into its two halves, the path cut for display. */
function operationRef(key: string): SpecOperationRef {
  const space = key.indexOf(' ');
  return { method: key.slice(0, space), path: clipSpecText(key.slice(space + 1)) };
}

/**
 * Compare two parsed OpenAPI documents: `before` is the revision being
 * replaced, `after` the one replacing it (for a rollback, the restored one).
 */
export function compareSpecRevisions(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  options: SpecChangeOptions = {},
): SpecChangeReport {
  const unitLimit = options.unitLimit ?? MAX_SPEC_CHANGE_UNITS;
  const listLimit = options.listLimit ?? MAX_SPEC_CHANGES_LISTED;
  const stats = options.stats;

  const beforeRefs = createOpenApiRefResolver(before);
  const afterRefs = createOpenApiRefResolver(after);

  const counts: SpecChangeCounts = emptySpecChangeReport().counts;
  const breaking: SpecChange[] = [];
  const nonBreaking: SpecChange[] = [];
  const changedOperations = new Set<SpecOperationRef>();
  let units = 0;
  // Whether part of a schema was left uncompared for its depth.
  let unread = false;

  const spend = (amount: number): void => {
    units += amount;
    if (stats) stats.units = units;
    if (units > unitLimit) throw new BudgetExhausted();
  };

  const keyText = createKeyTextCharge(spend);

  /**
   * Pay for making `codeUnits` of provider text into keys. Called once per
   * enum array, schema object or parameter object, before its text is read.
   */
  const chargeKeyText = (codeUnits: number): void => {
    if (stats) stats.keyCodeUnits += codeUnits;
    keyText.charge(codeUnits);
  };

  // One keyer for both documents: it remembers each parameter object, and no
  // object belongs to both.
  const parameterKeys = createOpenApiParameterKeyer({
    onKey: chargeKeyText,
    compact: compactSpecKey,
  });

  const record = (
    place: Place,
    kind: SpecChangeKind,
    severity: SpecChangeSeverity,
    detail: { schemaPath?: string | null; from?: string | null; to?: string | null } = {},
  ): void => {
    if (severity === 'breaking') counts.breaking += 1;
    else counts.non_breaking += 1;
    if (kind === 'operation_added') counts.operations_added += 1;
    else if (kind === 'operation_removed') counts.operations_removed += 1;
    else if (place.operation) {
      if (kind === 'operation_deprecated') counts.operations_deprecated += 1;
      // By identity: one reference object per operation, so two long paths
      // that clip to the same text are still two operations.
      if (!changedOperations.has(place.operation)) {
        changedOperations.add(place.operation);
        counts.operations_changed += 1;
      }
    }
    const list = severity === 'breaking' ? breaking : nonBreaking;
    if (list.length >= listLimit) return;
    const schemaPath = detail.schemaPath ?? null;
    list.push({
      kind,
      severity,
      operation: place.operation,
      section: place.section,
      location: place.location === null ? null : clipSpecText(place.location),
      schema_path: schemaPath === null ? null : clipSpecText(schemaPath),
      from: detail.from ?? null,
      to: detail.to ?? null,
    });
  };

  /* ── Schemas ───────────────────────────────────────────────────────── */

  const documents = { before, after };
  const siblingsApply = {
    before: openApiRefSiblingsApply(versionOf(before)),
    after: openApiRefSiblingsApply(versionOf(after)),
  };
  // What each reference string names, and what its chain leads to, per side.
  const refTargets = { before: new Map<string, unknown>(), after: new Map<string, unknown>() };
  const refReads = {
    before: new Map<string, SchemaRead>(),
    after: new Map<string, SchemaRead>(),
  };
  // Reads of references with siblings, one per object, so that each is
  // recognized when it is reached again.
  const layeredReads = {
    before: new WeakMap<object, SchemaRead>(),
    after: new WeakMap<object, SchemaRead>(),
  };

  /** Whether a schema carries keywords beside its `$ref` that are compared. */
  const hasSiblings = (side: Side, schema: Record<string, unknown>): boolean =>
    siblingsApply[side] && COMPARED_KEYWORDS.some((keyword) => own(schema, keyword) !== undefined);

  const refTarget = (side: Side, ref: string): unknown => {
    const targets = refTargets[side];
    if (targets.has(ref)) return targets.get(ref);
    const target = resolveOpenApiPointer(documents[side], ref);
    targets.set(ref, target);
    return target;
  };

  /**
   * Follow a schema reference string, at most {@link MAX_OPENAPI_REF_HOPS}
   * lookups, to the schema it finally names, which may be a boolean. Not
   * charged to the budget: each distinct string is followed once per side.
   */
  const readRef = (side: Side, ref: string): SchemaRead => {
    if (ref.length > MAX_OPENAPI_REF_LENGTH) return { layers: [], end: null };
    const known = refReads[side].get(ref);
    if (known) return known;
    const read: SchemaRead = { layers: [], end: null };
    let next = ref;
    for (let hops = 0; hops < MAX_OPENAPI_REF_HOPS; hops += 1) {
      if (next.length > MAX_OPENAPI_REF_LENGTH) break;
      const target = refTarget(side, next);
      if (typeof target === 'boolean') {
        read.end = target;
        break;
      }
      if (!isRecord(target)) break;
      const onward = refOf(target);
      if (onward === null) {
        read.end = target;
        break;
      }
      if (hasSiblings(side, target)) read.layers.push(target);
      next = onward;
    }
    refReads[side].set(ref, read);
    return read;
  };

  /** Read a schema as written, through its references. */
  const readSchema = (side: Side, value: unknown): SchemaRead => {
    if (typeof value === 'boolean') return { layers: [], end: value };
    if (!isRecord(value)) return { layers: [], end: null };
    const ref = refOf(value);
    if (ref === null) return { layers: [], end: value };
    const read = readRef(side, ref);
    if (!hasSiblings(side, value)) return read;
    let layered = layeredReads[side].get(value);
    if (!layered) {
      layered = { layers: [value, ...read.layers], end: read.end };
      layeredReads[side].set(value, layered);
    }
    return layered;
  };

  // Pairs of schema objects already compared, per direction.
  const comparedPairs = new WeakMap<object, WeakMap<object, Set<Direction>>>();
  // Pairs of references already queued, keyed by direction and both strings.
  const queuedComponents = new Set<string>();
  const pendingComponents: {
    before: string;
    after: string;
    direction: Direction;
    location: string;
  }[] = [];

  /** Stand-ins for an omitted schema; see {@link withOmitted}. */
  const omittedSchemas = new WeakSet<Record<string, unknown>>();

  const standIn = (): Record<string, unknown> => {
    const omitted: Record<string, unknown> = {};
    omittedSchemas.add(omitted);
    return omitted;
  };

  /**
   * `left` and `right`, with an empty stand-in for the one that is omitted
   * when only one is: an omitted `items` or media type `schema` lets the
   * value be anything, as `{}` does. A stand-in is made for each pair, so two
   * places that gain the same schema each report it; and nothing below a
   * stand-in is compared one-sided again (see `compareResolved`), so the
   * present side's nested arrays, which may be a chain of references as long
   * as the document, are summed up by the change at this level.
   */
  const withOmitted = (left: unknown, right: unknown): [unknown, unknown] => {
    if ((left === undefined) === (right === undefined)) return [left, right];
    return [left ?? standIn(), right ?? standIn()];
  };

  // Parameter pairs whose `content` was compared, so a shared parameter costs
  // its content once and a unit at every later operation, as one written with
  // `schema` does.
  const comparedParameterContent = new WeakMap<
    Record<string, unknown>,
    WeakSet<Record<string, unknown>>
  >();

  /** Mark a pair compared, answering whether it already was. */
  const alreadyCompared = (
    left: Record<string, unknown>,
    right: Record<string, unknown>,
    direction: Direction,
  ): boolean => {
    let byRight = comparedPairs.get(left);
    if (!byRight) {
      byRight = new WeakMap();
      comparedPairs.set(left, byRight);
    }
    let directions = byRight.get(right);
    if (!directions) {
      directions = new Set();
      byRight.set(right, directions);
    }
    if (directions.has(direction)) return true;
    directions.add(direction);
    return false;
  };

  const typeChangeSeverity = (
    from: readonly string[],
    to: readonly string[],
    direction: Direction,
  ): SpecChangeSeverity => {
    const accepted = sends(direction) ? covers(to, from) : covers(from, to);
    return accepted ? 'non_breaking' : 'breaking';
  };

  const describeTypes = (types: readonly string[]): string =>
    types.length === 0 ? 'any' : clipSpecText(types.join(' | '));

  /** A schema that is not an object: an OpenAPI 3.1 boolean schema, or junk. */
  const describeValue = (value: unknown): string => {
    const ref = refOf(value);
    // Cut before it is joined, so a long reference costs no more than a short
    // one; the text is the same.
    if (ref !== null) {
      return clipSpecText(
        `$ref ${ref.length > MAX_SPEC_CHANGE_TEXT ? ref.slice(0, MAX_SPEC_CHANGE_TEXT) : ref}`,
      );
    }
    if (typeof value === 'boolean') return value ? 'any' : 'nothing';
    if (isRecord(value)) return describeTypes(typesOf(value, stats));
    return 'invalid';
  };

  // Keys of each enum array, made once however many pairs compare it.
  const enumKeyCache = new WeakMap<readonly unknown[], EnumKeys>();

  /**
   * The primitive values of one enum array with their keys. Only primitive
   * values are compared; an object or array value names nothing a caller
   * switches on, and keying it would mean serializing it.
   */
  const enumKeysOf = (values: readonly unknown[]): EnumKeys => {
    const known = enumKeyCache.get(values);
    if (known) return known;
    let codeUnits = 0;
    for (const value of values) if (typeof value === 'string') codeUnits += value.length;
    chargeKeyText(codeUnits);
    const entries: EnumKeys['entries'] = [];
    const keys = new Set<string>();
    for (const value of values) {
      const key = enumKey(value);
      if (key === null) continue;
      entries.push({ value, key });
      keys.add(key);
    }
    const keyed: EnumKeys = { entries, keys };
    enumKeyCache.set(values, keyed);
    return keyed;
  };

  /** Record the values only one of two enums lists. */
  const recordEnumChanges = (
    fromKeys: EnumKeys,
    toKeys: EnumKeys,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    const narrowing: SpecChangeSeverity = sends(direction) ? 'breaking' : 'non_breaking';
    const widening: SpecChangeSeverity = sends(direction) ? 'non_breaking' : 'breaking';
    const missing = (values: EnumKeys, present: ReadonlySet<string>): unknown[] => {
      const seen = new Set<string>();
      const result: unknown[] = [];
      for (const { value, key } of values.entries) {
        if (present.has(key) || seen.has(key)) continue;
        seen.add(key);
        result.push(value);
      }
      return result;
    };
    const removed = missing(fromKeys, toKeys.keys);
    const added = missing(toKeys, fromKeys.keys);
    if (removed.length > 0) {
      record(place, 'schema_enum_values_removed', narrowing, {
        schemaPath: path,
        from: enumList(removed),
      });
    }
    if (added.length > 0) {
      record(place, 'schema_enum_values_added', widening, {
        schemaPath: path,
        to: enumList(added),
      });
    }
  };

  const compareEnums = (
    left: Record<string, unknown>,
    right: Record<string, unknown>,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    const from = ownArray(left, 'enum');
    const to = ownArray(right, 'enum');
    if (from === null && to === null) return;
    spend(1 + Math.ceil(((from?.length ?? 0) + (to?.length ?? 0)) / ENTRIES_PER_UNIT));
    const narrowing: SpecChangeSeverity = sends(direction) ? 'breaking' : 'non_breaking';
    const widening: SpecChangeSeverity = sends(direction) ? 'non_breaking' : 'breaking';
    if (from === null && to !== null) {
      // An enum where there was none restricts the values.
      record(place, 'schema_enum_values_added', narrowing, {
        schemaPath: path,
        from: 'any value',
        to: enumList(to),
      });
      return;
    }
    if (from !== null && to === null) {
      record(place, 'schema_enum_values_removed', widening, {
        schemaPath: path,
        from: enumList(from),
        to: 'any value',
      });
      return;
    }
    recordEnumChanges(enumKeysOf(from!), enumKeysOf(to!), place, path, direction);
  };

  // Keyed properties and `required` names of each schema object, made once
  // however many pairs compare it.
  const membersCache = new WeakMap<Record<string, unknown>, SchemaMembers>();

  const membersOf = (schema: Record<string, unknown>): SchemaMembers => {
    const known = membersCache.get(schema);
    if (known) return known;
    const declared = ownRecord(schema, 'properties');
    const names = declared === null ? [] : Object.keys(declared);
    const required = ownArray(schema, 'required') ?? [];
    let codeUnits = 0;
    for (const name of names) codeUnits += name.length;
    for (const name of required) if (typeof name === 'string') codeUnits += name.length;
    chargeKeyText(codeUnits);
    const properties: SchemaMembers['properties'] = new Map();
    if (declared !== null) {
      for (const name of names) {
        properties.set(compactSpecKey(name), { name, schema: declared[name] });
      }
    }
    const requiredNames = new Map<string, string>();
    for (const name of required) {
      if (typeof name !== 'string') continue;
      const key = compactSpecKey(name);
      if (!requiredNames.has(key)) requiredNames.set(key, name);
    }
    const members: SchemaMembers = {
      properties,
      required: requiredNames,
      requiredEntries: required.length,
    };
    membersCache.set(schema, members);
    return members;
  };

  /**
   * Which way a change in the number of a composition's entries goes. A
   * keyword that is absent (or empty) constrains nothing, so introducing any
   * of the three accepts less and dropping it accepts more, whatever the
   * entry count would suggest. Between two non-empty lists, more `anyOf`
   * alternatives accept more and more `allOf` members accept less. A
   * `oneOf` can go either way: a new entry can admit new values and also
   * make a value that matched one entry match two, which `oneOf` refuses;
   * a removed one can do the reverse. So any change to its count is
   * `breaking`.
   */
  const compositionSeverity = (
    composition: (typeof COMPOSITIONS)[number],
    from: readonly unknown[],
    to: readonly unknown[],
    direction: Direction,
  ): SpecChangeSeverity => {
    const narrowing: SpecChangeSeverity = sends(direction) ? 'breaking' : 'non_breaking';
    const widening: SpecChangeSeverity = sends(direction) ? 'non_breaking' : 'breaking';
    if (from.length === 0) return narrowing;
    if (to.length === 0) return widening;
    if (composition === 'oneOf') return 'breaking';
    const accepts = composition === 'allOf' ? to.length < from.length : to.length > from.length;
    return accepts ? widening : narrowing;
  };

  /** Compare one composition keyword's entries, matched by position. */
  const compareComposition = (
    composition: (typeof COMPOSITIONS)[number],
    from: readonly unknown[],
    to: readonly unknown[],
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    if (from.length === 0 && to.length === 0) return;
    spend(1);
    if (from.length !== to.length) {
      record(
        place,
        'schema_composition_changed',
        compositionSeverity(composition, from, to, direction),
        {
          schemaPath: path,
          from: `${composition} of ${from.length}`,
          to: `${composition} of ${to.length}`,
        },
      );
    }
    const shared = Math.min(from.length, to.length);
    for (let index = 0; index < shared; index += 1) {
      compareSchema(
        from[index],
        to[index],
        place,
        childPath(path, `${composition}[${index}]`),
        direction,
      );
    }
  };

  /** Compare two schema objects that are not references. */
  const compareResolved = (
    left: Record<string, unknown>,
    right: Record<string, unknown>,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    if (alreadyCompared(left, right, direction)) return;
    if (stats) stats.schemaPairs += 1;
    // What accepting fewer values, or more, does to a caller in this direction.
    const narrowing: SpecChangeSeverity = sends(direction) ? 'breaking' : 'non_breaking';
    const widening: SpecChangeSeverity = sends(direction) ? 'non_breaking' : 'breaking';

    const fromTypes = typesOf(left, stats);
    const toTypes = typesOf(right, stats);
    const sameTypes =
      fromTypes.length === toTypes.length && fromTypes.every((type, i) => type === toTypes[i]);
    if (!sameTypes && !sameUntypedObject(left, right, fromTypes, toTypes)) {
      record(place, 'schema_type_changed', typeChangeSeverity(fromTypes, toTypes, direction), {
        schemaPath: path,
        from: describeTypes(fromTypes),
        to: describeTypes(toTypes),
      });
    }

    compareEnums(left, right, place, path, direction);

    for (const composition of COMPOSITIONS) {
      const from = ownArray(left, composition) ?? [];
      const to = ownArray(right, composition) ?? [];
      compareComposition(composition, from, to, place, path, direction);
    }

    const fromItems = own(left, 'items');
    const toItems = own(right, 'items');
    if (fromItems !== undefined && toItems !== undefined) {
      compareSchema(fromItems, toItems, place, `${path}[]`, direction);
    } else if (
      (fromItems !== undefined || toItems !== undefined) &&
      !omittedSchemas.has(left) &&
      !omittedSchemas.has(right) &&
      mayBeArray(left) &&
      mayBeArray(right)
    ) {
      // `{ type: array }` to `{ type: array, items: { type: string } }` is
      // compared as `items: {}` to `items: { type: string }`.
      const [fromSchema, toSchema] = withOmitted(fromItems, toItems);
      compareSchema(fromSchema, toSchema, place, `${path}[]`, direction);
    }

    // Read whether or not there are properties: `required` may name members
    // declared elsewhere, as `allOf: [{ $ref: Base }, { required: [id] }]` does.
    const fromMembers = membersOf(left);
    const toMembers = membersOf(right);
    spend(fromMembers.properties.size + toMembers.properties.size);
    spend(Math.ceil(fromMembers.requiredEntries / ENTRIES_PER_UNIT));
    spend(Math.ceil(toMembers.requiredEntries / ENTRIES_PER_UNIT));
    for (const [key, { name, schema }] of toMembers.properties) {
      const at = childPath(path, name);
      const previous = fromMembers.properties.get(key);
      if (previous === undefined) {
        const required = toMembers.required.has(key);
        const already = fromMembers.required.has(key);
        record(place, 'schema_property_added', required && !already ? narrowing : 'non_breaking', {
          schemaPath: at,
          to: required ? 'required' : 'optional',
        });
        // Required before it was declared, it was always there, with any
        // value: what the declaration now says of that value is a change.
        if (already) compareSchema(standIn(), schema, place, at, direction);
        continue;
      }
      const wasRequired = fromMembers.required.has(key);
      const isRequired = toMembers.required.has(key);
      if (!wasRequired && isRequired) {
        record(place, 'schema_property_required', narrowing, { schemaPath: at });
      } else if (wasRequired && !isRequired) {
        record(place, 'schema_property_optional', widening, { schemaPath: at });
      }
      compareSchema(previous.schema, schema, place, at, direction);
    }
    for (const [key, { name, schema }] of fromMembers.properties) {
      if (toMembers.properties.has(key)) continue;
      const at = childPath(path, name);
      if (toMembers.required.has(key)) {
        // Still required, so still there, but now with any value.
        record(place, 'schema_property_removed', 'non_breaking', { schemaPath: at });
        compareSchema(schema, standIn(), place, at, direction);
        continue;
      }
      // A caller that goes on sending it is at worst ignored; one that reads
      // it stops finding it.
      record(place, 'schema_property_removed', widening, { schemaPath: at });
    }
    // Requiredness of members one side does not declare. Where both declare
    // one, or it was reported above as added required or removed, that says it.
    for (const [key, name] of toMembers.required) {
      if (toMembers.properties.has(key) || fromMembers.required.has(key)) continue;
      record(place, 'schema_property_required', narrowing, { schemaPath: childPath(path, name) });
    }
    for (const [key, name] of fromMembers.required) {
      if (fromMembers.properties.has(key) || toMembers.required.has(key)) continue;
      record(place, 'schema_property_optional', widening, { schemaPath: childPath(path, name) });
    }
  };

  /** Compare two schemas as written, references and all. */
  const compareSchema = (
    left: unknown,
    right: unknown,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    if (left === undefined && right === undefined) return;
    spend(1);
    const fromRef = refOf(left);
    const toRef = refOf(right);
    if (fromRef !== null && toRef !== null) {
      // Both are references: the targets are compared once per direction, as
      // a component, never expanded here.
      const key = `${direction}\u0000${fromRef}\u0000${toRef}`;
      if (!queuedComponents.has(key)) {
        queuedComponents.add(key);
        pendingComponents.push({
          before: fromRef,
          after: toRef,
          direction,
          location: toRef,
        });
      }
      compareSiblings(left, right, fromRef, toRef, place, path, direction);
      return;
    }
    compareReads(
      readSchema('before', left),
      readSchema('after', right),
      () => describeValue(left),
      () => describeValue(right),
      place,
      path,
      direction,
    );
  };

  /**
   * Compare what two schemas lead to. The texts name each side when one of
   * them cannot be read.
   */
  const compareReads = (
    from: SchemaRead,
    to: SchemaRead,
    describeFrom: () => string,
    describeTo: () => string,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    if (from.end === null || to.end === null) {
      const fromText = describeFrom();
      const toText = describeTo();
      if (fromText !== toText) {
        record(place, 'schema_type_changed', 'breaking', {
          schemaPath: path,
          from: fromText,
          to: toText,
        });
        return;
      }
    }
    if (from.layers.length > 0 || to.layers.length > 0) {
      const left = conjunctionOf('before', from, [from.end, ...from.layers], []);
      const right = conjunctionOf('after', to, [to.end, ...to.layers], []);
      compareConjunctions(left, right, true, place, path, direction);
      return;
    }
    if (from.end === null || to.end === null) return;
    if (from.end === false || to.end === false) {
      if (from.end === to.end) return;
      recordTypeLimits(
        from.end === false ? null : limitOf(from.end),
        to.end === false ? null : limitOf(to.end),
        place,
        path,
        direction,
      );
      return;
    }
    // `true` allows any value, as an omitted schema does.
    if (from.end === true && to.end === true) return;
    compareResolved(
      from.end === true ? standIn() : from.end,
      to.end === true ? standIn() : to.end,
      place,
      path,
      direction,
    );
  };

  /** The types of a schema that is not `false`. */
  const limitOf = (schema: Record<string, unknown> | true): TypeLimit =>
    schema === true ? [] : typesOf(schema, stats);

  const recordTypeLimits = (
    from: TypeLimit,
    to: TypeLimit,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    const narrowing: SpecChangeSeverity = sends(direction) ? 'breaking' : 'non_breaking';
    const widening: SpecChangeSeverity = sends(direction) ? 'non_breaking' : 'breaking';
    const severity =
      to === null ? narrowing : from === null ? widening : typeChangeSeverity(from, to, direction);
    record(place, 'schema_type_changed', severity, {
      schemaPath: path,
      from: from === null ? 'nothing' : describeTypes(from),
      to: to === null ? 'nothing' : describeTypes(to),
    });
  };

  /* ── Schemas that hold together: keywords beside a `$ref` ──────────── */

  const schemaIds = new WeakMap<object, number>();
  let nextSchemaId = 0;
  const idOf = (value: unknown): string => {
    if (typeof value !== 'object' || value === null) return String(value);
    let id = schemaIds.get(value);
    if (id === undefined) {
      id = nextSchemaId;
      nextSchemaId += 1;
      schemaIds.set(value, id);
    }
    return `#${id}`;
  };

  /**
   * `ownValues` with what else is known to hold beside them: `restValues` and
   * every `allOf` member, read through references, up to
   * {@link MAX_CONTEXT_SCHEMAS} of them. Past that a change that makes no
   * difference may be reported, never the other way round. `source` names an
   * object standing for `ownValues` in the key, or is `null` to key them.
   */
  const conjunctionOf = (
    side: Side,
    source: object | null,
    ownValues: readonly unknown[],
    restValues: readonly unknown[],
  ): Conjunction => {
    spend(1 + ownValues.length);
    const ownSchemas = new Set<Record<string, unknown>>();
    let ownNever = false;
    let unreadable = false;
    const pending = [...restValues];
    const addOwn = (schema: Record<string, unknown>): void => {
      if (ownSchemas.has(schema)) return;
      ownSchemas.add(schema);
      for (const member of (ownArray(schema, 'allOf') ?? []).slice(0, MAX_CONTEXT_SCHEMAS)) {
        pending.push(member);
      }
    };
    if (source !== null) {
      // Already read: its layers' references are not followed again.
      for (const value of ownValues) {
        if (isRecord(value)) addOwn(value);
        else if (value === false) ownNever = true;
        else if (value === null) unreadable = true;
        else addOwn(standIn());
      }
    } else {
      for (const value of ownValues) {
        const read = readSchema(side, value);
        if (isRecord(read.end)) addOwn(read.end);
        else if (read.end === false) ownNever = true;
        else if (read.end === null) unreadable = true;
        else addOwn(standIn());
        for (const layer of read.layers) addOwn(layer);
      }
    }
    const rest = new Set<Record<string, unknown>>();
    let restNever = false;
    while (pending.length > 0 && rest.size < MAX_CONTEXT_SCHEMAS) {
      spend(1);
      const { end, layers } = readSchema(side, pending.pop());
      if (end === false) restNever = true;
      for (const schema of isRecord(end) ? [end, ...layers] : layers) {
        if (rest.has(schema) || ownSchemas.has(schema)) continue;
        rest.add(schema);
        for (const member of (ownArray(schema, 'allOf') ?? []).slice(0, MAX_CONTEXT_SCHEMAS)) {
          pending.push(member);
        }
      }
    }
    const keyed = source === null ? ownValues : [source];
    return {
      own: [...ownSchemas],
      rest: [...rest],
      ownNever,
      restNever,
      unreadable,
      key: `${keyed.map(idOf).join()}/${restValues.map(idOf).join()}`,
    };
  };

  /**
   * Compare the keywords written beside two references. The targets are
   * compared as a component; what they say here only tells whether a sibling
   * that appears, changes or goes makes any difference.
   */
  const compareSiblings = (
    left: unknown,
    right: unknown,
    fromRef: string,
    toRef: string,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    if (!isRecord(left) || !isRecord(right)) return;
    const fromSiblings = hasSiblings('before', left);
    const toSiblings = hasSiblings('after', right);
    if (!fromSiblings && !toSiblings) return;
    const beside = (side: Side, value: Record<string, unknown>, ref: string, has: boolean) => {
      const { end, layers } = readRef(side, ref);
      return conjunctionOf(side, value, has ? [value] : [], [end, ...layers]);
    };
    compareConjunctions(
      beside('before', left, fromRef, fromSiblings),
      beside('after', right, toRef, toSiblings),
      false,
      place,
      path,
      direction,
    );
  };

  const comparedConjunctions = new Set<string>();
  let conjunctionDepth = 0;

  /**
   * Compare two conjunctions keyword by keyword: a change is one to what `own`
   * says that also changes what holds with `rest`. `whole` says that `own` is
   * everything written for the value, rather than an addition to a reference
   * whose target is compared elsewhere, so that an untyped schema's type may
   * be read from its `properties` or `items`.
   */
  const compareConjunctions = (
    left: Conjunction,
    right: Conjunction,
    whole: boolean,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    const key = `${direction}|${whole}|${left.key}|${right.key}`;
    if (comparedConjunctions.has(key)) return;
    comparedConjunctions.add(key);
    if (conjunctionDepth >= MAX_CONJUNCTION_DEPTH) {
      unread = true;
      return;
    }
    // Where the target allows nothing on either side, siblings add nothing.
    if (!whole && (left.restNever || right.restNever)) return;
    if (left.ownNever || right.ownNever) {
      if (left.ownNever === right.ownNever) return;
      recordTypeLimits(
        left.ownNever ? null : typesHeld([...left.own, ...left.rest], true),
        right.ownNever ? null : typesHeld([...right.own, ...right.rest], true),
        place,
        path,
        direction,
      );
      return;
    }
    if (stats) stats.schemaPairs += 1;
    conjunctionDepth += 1;
    compareHeldTypes(left, right, whole, place, path, direction);
    compareHeldEnums(left, right, place, path, direction);
    for (const composition of COMPOSITIONS) {
      const lists = (side: Conjunction): unknown[][] =>
        side.own
          .map((schema) => ownArray(schema, composition) ?? [])
          .filter((entries) => entries.length > 0);
      // Members of several `allOf`s all hold together, so they are one list.
      const joined = (side: Conjunction): unknown[][] =>
        composition === 'allOf' ? [lists(side).flat()] : lists(side);
      const from = joined(left);
      const to = joined(right);
      for (let index = 0; index < Math.max(from.length, to.length); index += 1) {
        compareComposition(composition, from[index] ?? [], to[index] ?? [], place, path, direction);
      }
    }
    compareHeldItems(left, right, whole, place, path, direction);
    compareHeldMembers(left, right, whole, place, path, direction);
    conjunctionDepth -= 1;
  };

  /** The types every one of `schemas` allows. */
  const typesHeld = (schemas: readonly Record<string, unknown>[], infer: boolean): TypeLimit => {
    let types: TypeLimit = [];
    for (const schema of schemas) types = meetTypes(types, typesOf(schema, stats, false));
    if (!infer || types === null || types.length > 0) return types;
    const names = (schema: Record<string, unknown>): boolean =>
      ownRecord(schema, 'properties') !== null || (ownArray(schema, 'required')?.length ?? 0) > 0;
    if (schemas.some(names)) return ['object'];
    return schemas.some((schema) => own(schema, 'items') !== undefined) ? ['array'] : [];
  };

  const compareHeldTypes = (
    left: Conjunction,
    right: Conjunction,
    whole: boolean,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    if (sameTypeLimit(typesHeld(left.own, whole), typesHeld(right.own, whole))) return;
    const from = typesHeld([...left.own, ...left.rest], true);
    const to = typesHeld([...right.own, ...right.rest], true);
    if (!sameTypeLimit(from, to)) recordTypeLimits(from, to, place, path, direction);
  };

  /** The primitive values every enum of `schemas` lists, or `null` for no enum. */
  const enumHeld = (schemas: readonly Record<string, unknown>[]): EnumKeys | null => {
    let held: EnumKeys | null = null;
    for (const schema of schemas) {
      const values = ownArray(schema, 'enum');
      if (values === null) continue;
      spend(1 + Math.ceil((values.length + (held?.entries.length ?? 0)) / ENTRIES_PER_UNIT));
      const listed = enumKeysOf(values);
      if (held === null) {
        held = listed;
        continue;
      }
      const entries: EnumKeys['entries'] = held.entries.filter((entry) =>
        listed.keys.has(entry.key),
      );
      held = { entries, keys: new Set(entries.map((entry) => entry.key)) };
    }
    return held;
  };

  const compareHeldEnums = (
    left: Conjunction,
    right: Conjunction,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    if (sameEnumKeys(enumHeld(left.own), enumHeld(right.own))) return;
    const from = enumHeld([...left.own, ...left.rest]);
    const to = enumHeld([...right.own, ...right.rest]);
    if (sameEnumKeys(from, to)) return;
    const values = (held: EnumKeys): string => enumList(held.entries.map((entry) => entry.value));
    if (from === null && to !== null) {
      record(place, 'schema_enum_values_added', sends(direction) ? 'breaking' : 'non_breaking', {
        schemaPath: path,
        from: 'any value',
        to: values(to),
      });
    } else if (from !== null && to === null) {
      record(place, 'schema_enum_values_removed', sends(direction) ? 'non_breaking' : 'breaking', {
        schemaPath: path,
        from: values(from),
        to: 'any value',
      });
    } else if (from !== null && to !== null) {
      recordEnumChanges(from, to, place, path, direction);
    }
  };

  const compareHeldItems = (
    left: Conjunction,
    right: Conjunction,
    whole: boolean,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    const itemsOf = (schemas: readonly Record<string, unknown>[]): unknown[] =>
      schemas.map((schema) => own(schema, 'items')).filter((items) => items !== undefined);
    const from = itemsOf(left.own);
    const to = itemsOf(right.own);
    if (from.length === 0 && to.length === 0) return;
    const fromRest = itemsOf(left.rest);
    const toRest = itemsOf(right.rest);
    if (from.length + fromRest.length === 0 || to.length + toRest.length === 0) {
      // As `compareResolved` treats an omitted `items`.
      const omitted = (schema: Record<string, unknown>): boolean => omittedSchemas.has(schema);
      const allowsArray = (side: Conjunction): boolean => {
        const types = typesHeld([...side.own, ...side.rest], false);
        return types !== null && covers(types, ['array']);
      };
      if (left.own.some(omitted) || right.own.some(omitted)) return;
      if (!allowsArray(left) || !allowsArray(right)) return;
    }
    compareHeld(from, fromRest, to, toRest, whole, place, `${path}[]`, direction);
  };

  /** Properties and `required` names; see {@link compareResolved} for the rules. */
  const compareHeldMembers = (
    left: Conjunction,
    right: Conjunction,
    whole: boolean,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    const narrowing: SpecChangeSeverity = sends(direction) ? 'breaking' : 'non_breaking';
    const widening: SpecChangeSeverity = sends(direction) ? 'non_breaking' : 'breaking';
    const declaredBy = (schemas: readonly Record<string, unknown>[]) => {
      const declared = new Map<string, { name: string; values: unknown[] }>();
      for (const schema of schemas) {
        const members = membersOf(schema);
        spend(members.properties.size + Math.ceil(members.requiredEntries / ENTRIES_PER_UNIT));
        for (const [key, { name, schema: value }] of members.properties) {
          const known = declared.get(key);
          if (known) known.values.push(value);
          else declared.set(key, { name, values: [value] });
        }
      }
      return declared;
    };
    const requiredBy = (schemas: readonly Record<string, unknown>[]): Map<string, string> =>
      new Map(schemas.flatMap((schema) => [...membersOf(schema).required]));
    const from = declaredBy(left.own);
    const to = declaredBy(right.own);
    const fromRequired = requiredBy(left.own);
    const toRequired = requiredBy(right.own);
    // Every name below is looked up in each schema of `rest`.
    const names = from.size + to.size + fromRequired.size + toRequired.size;
    spend(Math.ceil((names * (left.rest.length + right.rest.length)) / ENTRIES_PER_UNIT));
    const requires = (side: Conjunction, required: Map<string, string>, key: string): boolean =>
      required.has(key) || side.rest.some((schema) => membersOf(schema).required.has(key));
    const restValues = (side: Conjunction, key: string): unknown[] =>
      side.rest.flatMap((schema) => {
        const member = membersOf(schema).properties.get(key);
        return member === undefined ? [] : [member.schema];
      });
    const added = new Set<string>();
    const removed = new Set<string>();
    for (const [key, { name }] of new Map([...to, ...from])) {
      const at = childPath(path, name);
      const fromValues = from.get(key)?.values ?? [];
      const toValues = to.get(key)?.values ?? [];
      const fromRest = restValues(left, key);
      const toRest = restValues(right, key);
      const wasRequired = requires(left, fromRequired, key);
      const isRequired = requires(right, toRequired, key);
      if (fromValues.length + fromRest.length === 0) {
        added.add(key);
        record(
          place,
          'schema_property_added',
          isRequired && !wasRequired ? narrowing : 'non_breaking',
          { schemaPath: at, to: isRequired ? 'required' : 'optional' },
        );
        if (!wasRequired) continue;
      } else if (toValues.length + toRest.length === 0) {
        removed.add(key);
        record(place, 'schema_property_removed', isRequired ? 'non_breaking' : widening, {
          schemaPath: at,
        });
        if (!isRequired) continue;
      }
      compareHeld(fromValues, fromRest, toValues, toRest, whole, place, at, direction);
    }
    for (const [key, name] of toRequired) {
      if (added.has(key) || requires(left, fromRequired, key)) continue;
      record(place, 'schema_property_required', narrowing, { schemaPath: childPath(path, name) });
    }
    for (const [key, name] of fromRequired) {
      if (removed.has(key) || requires(right, toRequired, key)) continue;
      record(place, 'schema_property_optional', widening, { schemaPath: childPath(path, name) });
    }
  };

  /** Compare the schemas two conjunctions give one property, or `items`. */
  const compareHeld = (
    from: readonly unknown[],
    fromRest: readonly unknown[],
    to: readonly unknown[],
    toRest: readonly unknown[],
    whole: boolean,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    if (from.length === 0 && to.length === 0) return;
    const single = from.length <= 1 && to.length <= 1;
    const references = refOf(from[0]) !== null && refOf(to[0]) !== null;
    if (single && (references || fromRest.length + toRest.length === 0)) {
      const [left, right] = withOmitted(from[0], to[0]);
      compareSchema(left, right, place, path, direction);
      return;
    }
    const left = conjunctionOf('before', null, from, fromRest);
    const right = conjunctionOf('after', null, to, toRest);
    if (left.unreadable || right.unreadable) {
      const alike =
        from.length === to.length && from.every((value, index) => sameUnreadable(value, to[index]));
      if (!alike) {
        const text = (values: readonly unknown[]): string =>
          values.length === 0 ? 'any' : clipSpecText(values.map(describeValue).join(' & '));
        record(place, 'schema_type_changed', 'breaking', {
          schemaPath: path,
          from: text(from),
          to: text(to),
        });
        return;
      }
    }
    compareConjunctions(left, right, whole, place, path, direction);
  };

  /** Drain the queue of referenced components, breadth first. */
  const compareComponents = (): void => {
    for (let index = 0; index < pendingComponents.length; index += 1) {
      const pending = pendingComponents[index]!;
      spend(1);
      if (stats) stats.componentPairs += 1;
      const place: Place = {
        operation: null,
        section: pending.direction,
        location: pending.location,
      };
      const from = readRef('before', pending.before);
      const to = readRef('after', pending.after);
      compareReads(
        from,
        to,
        () => describeValue(from.end ?? { $ref: pending.before }),
        () => describeValue(to.end ?? { $ref: pending.after }),
        place,
        '',
        pending.direction,
      );
    }
  };

  /* ── Operations ────────────────────────────────────────────────────── */

  // What each Media Type Object along a side's reference chains carries:
  // the schema read and the lookups taken to reach it, or `null` for a chain
  // that breaks or loops. Each object is read once, however many references
  // reach it.
  type MediaChain = { read: { schema: unknown }; hops: number } | null;
  const mediaChains = {
    before: new WeakMap<object, MediaChain>(),
    after: new WeakMap<object, MediaChain>(),
  };

  /**
   * The schema a Media Type Object carries: its own `schema` when it has one,
   * which is what the gateway enforces and the portal renders, and only when
   * it has none, for one that is a reference (OpenAPI 3.2), the `schema` of
   * the first object along its `$ref` chain that has one. `{ schema:
   * undefined }` when the schema is omitted; `null` when the media type is not
   * an object or its chain cannot be followed (dangling, a loop, or longer
   * than {@link MAX_OPENAPI_REF_HOPS} lookups from it).
   */
  const mediaSchemaOf = (side: Side, media: unknown): { schema: unknown } | null => {
    if (!isRecord(media)) return null;
    const chains = mediaChains[side];
    const document = documents[side];
    const path: Record<string, unknown>[] = [];
    const onPath = new Set<object>();
    let node: unknown = media;
    let tail: MediaChain;
    for (;;) {
      if (!isRecord(node) || onPath.has(node)) {
        tail = null;
        break;
      }
      const known = chains.get(node);
      if (known !== undefined) {
        tail = known;
        break;
      }
      const schema = own(node, 'schema');
      const ref = refOf(node);
      if (schema !== undefined || ref === null) {
        tail = { read: { schema }, hops: 0 };
        chains.set(node, tail);
        break;
      }
      onPath.add(node);
      path.push(node);
      // Not charged to the budget: like the shared reference resolver, each
      // object is read once per side, however many references reach it, so
      // this work grows with the document alone.
      node = resolveOpenApiPointer(document, ref);
    }
    for (let index = path.length - 1; index >= 0; index -= 1) {
      tail = tail === null ? null : { read: tail.read, hops: tail.hops + 1 };
      chains.set(path[index]!, tail);
    }
    const chain = chains.get(media) ?? null;
    return chain !== null && chain.hops <= MAX_OPENAPI_REF_HOPS ? chain.read : null;
  };

  const samePairs = new WeakMap<object, WeakMap<object, boolean>>();

  /**
   * Whether two values that cannot be read are written the same: the same
   * reference, compared whole (a description of it is cut), or the same
   * description of what they are.
   */
  const sameUnreadable = (left: unknown, right: unknown): boolean => {
    const leftRef = refOf(left);
    const rightRef = refOf(right);
    if (leftRef === null && rightRef === null) return describeValue(left) === describeValue(right);
    if (leftRef === null || rightRef === null) return false;
    // Two long references are compared once per pair of objects, however
    // many operations reach them.
    const byRight = isRecord(left) ? samePairs.get(left) : undefined;
    const known = isRecord(right) ? byRight?.get(right) : undefined;
    if (known !== undefined) return known;
    const same = leftRef === rightRef;
    if (isRecord(left) && isRecord(right)) {
      let pairs = samePairs.get(left);
      if (pairs === undefined) {
        pairs = new WeakMap();
        samePairs.set(left, pairs);
      }
      pairs.set(right, same);
    }
    return same;
  };

  /** Whether a parameter's own `schema` can be read. */
  const schemaReadable = (side: Side, schema: unknown): boolean =>
    readSchema(side, schema).end !== null;

  /**
   * Record a change where one side's schema cannot be read, or neither can:
   * `breaking`, with what each side is, as {@link compareSchema} reports a
   * reference it cannot follow. A readable side against an unreadable one is
   * always recorded, even when the two read alike; two unreadable ones only
   * when they are not written the same (`same`).
   */
  const recordUnreadable = (
    place: Place,
    fromText: () => string,
    toText: () => string,
    same: boolean,
  ): void => {
    if (same) return;
    record(place, 'schema_type_changed', 'breaking', {
      schemaPath: '',
      from: fromText(),
      to: toText(),
    });
  };

  /** What a readable schema is: its reference's target, when it has one. */
  const describeSchema = (side: Side, schema: unknown): string =>
    describeValue(readSchema(side, schema).end ?? schema);

  /** What a media type's schema is, for a change that cannot compare it. */
  const describeMedia = (side: Side, media: unknown, read: { schema: unknown } | null): string =>
    read === null ? describeValue(media) : describeSchema(side, read.schema ?? {});

  const compareContent = (
    left: Record<string, unknown> | null,
    right: Record<string, unknown> | null,
    place: Place,
    prefix: string | null,
    direction: Direction,
  ): void => {
    const from = entriesOf(left && ownRecord(left, 'content'));
    const to = entriesOf(right && ownRecord(right, 'content'));
    spend(from.size + to.size);
    const at = (media: string): string => (prefix === null ? media : `${prefix} ${media}`);
    for (const [media, value] of to) {
      const mediaPlace: Place = { ...place, location: at(media) };
      if (!from.has(media)) {
        record(mediaPlace, 'media_type_added', 'non_breaking');
        continue;
      }
      const earlier = from.get(media);
      const previous = mediaSchemaOf('before', earlier);
      const current = mediaSchemaOf('after', value);
      if (previous !== null && current !== null) {
        const [fromSchema, toSchema] = withOmitted(previous.schema, current.schema);
        compareSchema(fromSchema, toSchema, mediaPlace, '', direction);
      } else {
        recordUnreadable(
          mediaPlace,
          () => describeMedia('before', earlier, previous),
          () => describeMedia('after', value, current),
          previous === null && current === null && sameUnreadable(earlier, value),
        );
      }
    }
    for (const media of from.keys()) {
      if (!to.has(media)) {
        record({ ...place, location: at(media) }, 'media_type_removed', 'breaking');
      }
    }
  };

  /**
   * The value of one parameter both revisions have. A parameter carries its
   * schema either directly (`schema`) or as the one entry of `content`, which
   * also says how the value is serialized (`?filter={"a":1}` for
   * `application/json`). Content is compared as a request body's is, under
   * the parameter's location (`query filter application/json`). Switching
   * between the two changes the serialization a caller must use, so the
   * media type that appears or disappears is `breaking`, and the schemas on
   * either side are still compared.
   */
  const compareParameterValue = (
    previous: Record<string, unknown>,
    parameter: Record<string, unknown>,
    place: Place,
  ): void => {
    const fromContent = ownRecord(previous, 'content');
    const toContent = ownRecord(parameter, 'content');
    if (fromContent === null && toContent === null) {
      compareSchema(own(previous, 'schema'), own(parameter, 'schema'), place, '', 'parameter');
      return;
    }
    let compared = comparedParameterContent.get(previous);
    if (compared?.has(parameter)) {
      spend(1);
      return;
    }
    if (!compared) {
      compared = new WeakSet();
      comparedParameterContent.set(previous, compared);
    }
    compared.add(parameter);
    if (fromContent !== null && toContent !== null) {
      compareContent(previous, parameter, place, place.location, 'parameter');
      return;
    }
    const content = entriesOf(fromContent ?? toContent);
    const removed = fromContent !== null;
    const written = removed ? own(parameter, 'schema') : own(previous, 'schema');
    const writtenSide: Side = removed ? 'after' : 'before';
    const schemaText = (): string => describeSchema(writtenSide, written);
    const writtenReadable = schemaReadable(writtenSide, written);
    spend(content.size + 1);
    if (content.size === 0) {
      // `content` with no media type says nothing about the value: an invalid
      // document, reported as the schema it replaces or is replaced by.
      const contentText = (): string => describeValue(undefined);
      const [fromText, toText] = removed ? [contentText, schemaText] : [schemaText, contentText];
      recordUnreadable(
        place,
        fromText,
        toText,
        !writtenReadable && sameUnreadable(undefined, written),
      );
      return;
    }
    for (const [media, value] of content) {
      const mediaPlace: Place = { ...place, location: `${place.location} ${media}` };
      record(mediaPlace, removed ? 'media_type_removed' : 'media_type_added', 'breaking');
      const read = mediaSchemaOf(removed ? 'before' : 'after', value);
      if (read === null) {
        const mediaText = (): string => describeValue(value);
        const [fromText, toText] = removed ? [mediaText, schemaText] : [schemaText, mediaText];
        recordUnreadable(
          place,
          fromText,
          toText,
          !writtenReadable && sameUnreadable(value, written),
        );
        continue;
      }
      const [fromSchema, toSchema] = removed
        ? withOmitted(read.schema, written)
        : withOmitted(written, read.schema);
      compareSchema(fromSchema, toSchema, place, '', 'parameter');
    }
  };

  const compareParameters = (
    operation: SpecOperationRef,
    left: readonly KeyedOpenApiParameter[],
    right: readonly KeyedOpenApiParameter[],
  ): void => {
    // Already paid for: `parametersOf` charged every raw entry of both lists.
    // Parameters without an identity cannot be matched with anything, so they
    // are left out rather than reported as a removal and an addition.
    const byKey = (
      list: readonly KeyedOpenApiParameter[],
    ): Map<string, Record<string, unknown>> => {
      const keyed = new Map<string, Record<string, unknown>>();
      for (const entry of list) {
        const { key, resolution } = entry;
        if (key === null || keyed.has(key) || resolution === null || !resolution.ok) continue;
        keyed.set(key, resolution.value);
      }
      return keyed;
    };
    const from = byKey(left);
    const to = byKey(right);
    const placeOf = (parameter: Record<string, unknown>): Place => ({
      operation,
      section: 'parameter',
      location: `${String(own(parameter, 'in'))} ${String(own(parameter, 'name'))}`,
    });
    const requiredOf = (parameter: Record<string, unknown>): boolean =>
      own(parameter, 'required') === true || own(parameter, 'in') === 'path';
    for (const [key, parameter] of to) {
      const place = placeOf(parameter);
      const previous = from.get(key);
      if (previous === undefined) {
        const required = requiredOf(parameter);
        record(place, 'parameter_added', required ? 'breaking' : 'non_breaking', {
          to: required ? 'required' : 'optional',
        });
        continue;
      }
      const wasRequired = requiredOf(previous);
      const isRequired = requiredOf(parameter);
      if (!wasRequired && isRequired) record(place, 'parameter_required', 'breaking');
      else if (wasRequired && !isRequired) record(place, 'parameter_optional', 'non_breaking');
      compareParameterValue(previous, parameter, place);
    }
    for (const [key, parameter] of from) {
      if (!to.has(key)) record(placeOf(parameter), 'parameter_removed', 'breaking');
    }
  };

  const compareRequestBody = (
    operation: SpecOperationRef,
    left: Record<string, unknown>,
    right: Record<string, unknown>,
  ): void => {
    const from = resolveSchema(beforeRefs, own(left, 'requestBody'));
    const to = resolveSchema(afterRefs, own(right, 'requestBody'));
    if (from === null && to === null) return;
    spend(1);
    const place: Place = { operation, section: 'request', location: null };
    if (from === null) {
      const severity = own(to!, 'required') === true ? 'breaking' : 'non_breaking';
      record(place, 'request_body_added', severity);
      return;
    }
    if (to === null) {
      record(place, 'request_body_removed', 'breaking');
      return;
    }
    const wasRequired = own(from, 'required') === true;
    const isRequired = own(to, 'required') === true;
    if (!wasRequired && isRequired) record(place, 'request_body_required', 'breaking');
    else if (wasRequired && !isRequired) record(place, 'request_body_optional', 'non_breaking');
    compareContent(from, to, place, null, 'request');
  };

  const compareResponses = (
    operation: SpecOperationRef,
    left: Record<string, unknown>,
    right: Record<string, unknown>,
  ): void => {
    const from = entriesOf(ownRecord(left, 'responses'));
    const to = entriesOf(ownRecord(right, 'responses'));
    spend(from.size + to.size);
    // `x-` extensions beside the statuses are arbitrary data, not responses.
    for (const responses of [from, to]) {
      for (const status of responses.keys()) {
        if (status.startsWith('x-')) responses.delete(status);
      }
    }
    for (const [status, response] of to) {
      const place: Place = { operation, section: 'response', location: status };
      if (!from.has(status)) {
        record(place, 'response_added', 'non_breaking');
        continue;
      }
      compareContent(
        resolveSchema(beforeRefs, from.get(status)),
        resolveSchema(afterRefs, response),
        place,
        status,
        'response',
      );
    }
    for (const status of from.keys()) {
      if (to.has(status)) continue;
      // A caller handling a success it will no longer get is broken; one that
      // handled an error it will no longer get is not.
      const success = SUCCESS_STATUS.test(status);
      record(
        { operation, section: 'response', location: status },
        'response_removed',
        success ? 'breaking' : 'non_breaking',
      );
    }
  };

  const parametersOf = (
    resolver: OpenApiRefResolver,
    read: PathItemReader,
    path: string,
    operation: Record<string, unknown>,
  ): KeyedOpenApiParameter[] => {
    const item = read(path);
    const sharedMember = item === null ? undefined : agentPathItemMember(item, 'parameters');
    const shared = Array.isArray(sharedMember) ? sharedMember : [];
    const declared = ownArray(operation, 'parameters') ?? [];
    // Every raw entry, before any is keyed or merged away: a long shared list
    // that an operation overrides down to one parameter still costs its length
    // each time it is read.
    spend(shared.length + declared.length);
    return mergeOpenApiParameters(
      keyOpenApiParameters(resolver, shared, true, parameterKeys),
      keyOpenApiParameters(resolver, declared, false, parameterKeys),
    );
  };

  // A unit per reference followed, plus its pointer text at the keyed-text
  // rate, so a long pointer costs what reading it costs.
  const pointerText = createKeyTextCharge(spend);
  const chargePointer = (codeUnits: number): void => {
    spend(1);
    pointerText.charge(codeUnits);
  };
  const readBefore = createPathItemReader(before, chargePointer);
  const readAfter = createPathItemReader(after, chargePointer);
  const from = operationIndex(before);
  const to = operationIndex(after);
  const fromOperations = from.operations;
  const toOperations = to.operations;
  let complete = true;

  try {
    // Inside the budget: every Path Item reference followed is charged.
    enumerateOperations(before, readBefore, from);
    enumerateOperations(after, readAfter, to);
    complete = from.complete && to.complete;
    for (const [key, operation] of toOperations) {
      spend(1);
      const ref = operationRef(key);
      const opPlace: Place = { operation: ref, section: 'operation', location: null };
      const previous = fromOperations.get(key);
      if (previous === undefined) {
        // Added only when the earlier document is known to lack it: an
        // unreadable Path Item there is not evidence of an addition.
        if (knownAbsent(from, key)) record(opPlace, 'operation_added', 'non_breaking');
        continue;
      }
      const wasDeprecated = own(previous, 'deprecated') === true;
      const isDeprecated = own(operation, 'deprecated') === true;
      if (!wasDeprecated && isDeprecated) {
        record(opPlace, 'operation_deprecated', 'non_breaking');
      } else if (wasDeprecated && !isDeprecated) {
        record(opPlace, 'operation_undeprecated', 'non_breaking');
      }
      const path = key.slice(key.indexOf(' ') + 1);
      compareParameters(
        ref,
        parametersOf(beforeRefs, readBefore, path, previous),
        parametersOf(afterRefs, readAfter, path, operation),
      );
      compareRequestBody(ref, previous, operation);
      compareResponses(ref, previous, operation);
    }
    for (const key of fromOperations.keys()) {
      if (!knownAbsent(to, key)) continue;
      spend(1);
      record(
        { operation: operationRef(key), section: 'operation', location: null },
        'operation_removed',
        'breaking',
      );
    }
    compareComponents();
    keyText.settle();
    pointerText.settle();
    if (unread) complete = false;
  } catch (error) {
    if (!(error instanceof BudgetExhausted)) throw error;
    // Wherever the budget ran out, the result is only "incomplete": the
    // notifier sends an incomplete comparison as possibly breaking
    // (`specChangeIsNews`), so nothing here has to rescue particular changes.
    complete = false;
  }

  const fromInfo = ownRecord(before, 'info') ?? {};
  const toInfo = ownRecord(after, 'info') ?? {};
  const info: SpecInfoChange['field'][] = INFO_FIELDS.filter((field) => {
    const from = own(fromInfo, field);
    const to = own(toInfo, field);
    return (typeof from === 'string' ? from : null) !== (typeof to === 'string' ? to : null);
  });

  const listed = [...breaking, ...nonBreaking].slice(0, listLimit);
  const total = counts.breaking + counts.non_breaking;
  return {
    changed: total > 0 || info.length > 0,
    complete,
    changes: listed,
    counts,
    truncated: listed.length < total,
    info_changes: info,
  };
}

/**
 * {@link compareSpecRevisions} that never throws. A publish or a rollback
 * must not fail because the comparison it records did: any error is handed to
 * `onError` and the summary says the comparison is incomplete.
 */
export function compareSpecRevisionsSafely(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  onError: (error: unknown) => void,
  options: SpecChangeOptions = {},
): SpecChangeReport {
  try {
    return compareSpecRevisions(before, after, options);
  } catch (error) {
    onError(error);
    return emptySpecChangeReport(false);
  }
}

/** A document's `openapi` version, or `null`. */
function versionOf(document: Record<string, unknown>): string | null {
  const version = own(document, 'openapi');
  return typeof version === 'string' ? version : null;
}

/**
 * A request body or response as the object it names, or `null` when
 * it is a reference that cannot be followed (or is too long to be), or is not
 * an object at all.
 */
function resolveSchema(
  resolver: OpenApiRefResolver,
  value: unknown,
): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const ref = refOf(value);
  if (ref !== null && ref.length > MAX_OPENAPI_REF_LENGTH) return null;
  const resolution = resolver.resolve(value);
  return resolution.ok ? resolution.value : null;
}
