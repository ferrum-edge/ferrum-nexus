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
 * nothing", not "this change is safe". A difference it does read but cannot judge
 * locally, such as a composition beside a `$ref`, makes the result incomplete.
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
 *   than again at every use. Each document has one memoised resolver, so each
 *   distinct reference string is followed once.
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
  MAX_SPEC_DEPTH,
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

/** Which of the two documents a value belongs to. */
type Side = 'before' | 'after';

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

/** Schema keywords that never restrict a value, like every `x-` extension. */
const ANNOTATIONS: ReadonlySet<string> = new Set([
  '$ref',
  '$comment',
  '$defs',
  'title',
  'summary',
  'description',
  'default',
  'example',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
  'externalDocs',
  'xml',
]);

/** The keywords the comparison reads that hold other schemas. */
const HOLDS_SCHEMAS: ReadonlySet<string> = new Set(['properties', 'items', ...COMPOSITIONS]);

/** Every keyword the comparison of two schemas reads. */
const READ_KEYWORDS = new Set(['type', 'nullable', 'enum', 'required', ...HOLDS_SCHEMAS]);

/** How `sameValue` reads a value, and what it finds under a key of it. */
type ValueKind = 'value' | 'schema' | 'members';
function kindOf(parent: ValueKind, key: string): ValueKind {
  if (parent === 'members') return 'schema';
  if (parent === 'value' || !HOLDS_SCHEMAS.has(key)) return 'value';
  return key === 'properties' ? 'members' : 'schema';
}

/** Whether an untyped schema speaks of an object's members. */
function untypedWithMembers(schema: Record<string, unknown>): boolean {
  if (own(schema, 'type') !== undefined) return false;
  return ownRecord(schema, 'properties') !== null || !!ownArray(schema, 'required')?.length;
}

/** Whether a schema may restrict a member it does not declare in `properties`. */
function mayLimitUndeclared(schema: Record<string, unknown>): boolean {
  const additional = own(schema, 'additionalProperties');
  return (
    !!ownArray(schema, 'allOf')?.length ||
    own(schema, 'patternProperties') !== undefined ||
    (additional !== undefined && additional !== true)
  );
}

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
 * the result has at most seven entries whatever the document says.
 */
function typesOf(schema: Record<string, unknown>, stats?: SpecChangeStats): string[] {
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
  if (types.size === 0) {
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
  // Whether a difference was met that this comparison cannot judge.
  let unjudged = false;
  let schemaDepth = 0;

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

  const siblingsApply = {
    before: openApiRefSiblingsApply(versionOf(before)),
    after: openApiRefSiblingsApply(versionOf(after)),
  };
  const assertionKeys = new WeakMap<object, readonly string[]>();

  /** The keywords of a schema that may restrict its value. */
  const assertionsIn = (schema: unknown): readonly string[] => {
    if (!isRecord(schema)) return [];
    let keys = assertionKeys.get(schema);
    if (!keys) {
      const all = Object.keys(schema);
      spend(Math.ceil(all.length / ENTRIES_PER_UNIT));
      keys = all.filter((key) => !ANNOTATIONS.has(key) && !key.startsWith('x-'));
      assertionKeys.set(schema, keys);
    }
    return keys;
  };

  /** Those beside its `$ref`, where the document's version lets them count. */
  const assertionsOf = (side: Side, schema: unknown): readonly string[] =>
    siblingsApply[side] ? assertionsIn(schema) : [];

  /** For a schema compared with one that allows any value: every keyword counts. */
  const requireAllRead = (schema: unknown): void => {
    if (assertionsIn(schema).some((key) => !READ_KEYWORDS.has(key))) unjudged = true;
  };

  /** Where a reference leads, and the first link on the way with assertions beside it. */
  interface Followed {
    link: Record<string, unknown> | null;
    end: unknown;
    /** Lookups it takes to get there. */
    hops: number;
  }
  const followed = { before: new Map<string, Followed>(), after: new Map<string, Followed>() };

  const followRef = (side: Side, ref: string): Followed => {
    const visited: [string, Followed['link']][] = [];
    let found: Followed | undefined;
    for (let next = ref; !found && visited.length < MAX_OPENAPI_REF_HOPS;) {
      found = followed[side].get(next);
      if (found) break;
      spend(1);
      const target = resolveOpenApiPointer(side === 'before' ? before : after, next);
      const onward = refOf(target);
      const asserts = onward !== null && assertionsOf(side, target).length > 0;
      visited.push([next, asserts && isRecord(target) ? target : null]);
      if (onward === null) found = { link: null, end: target, hops: 0 };
      else next = onward;
    }
    // Only what is within the hop limit from a reference is kept for it, so the
    // answer does not depend on which one was followed first.
    if (found) {
      let { link, hops } = found;
      const { end } = found;
      for (const [at, asserting] of visited.reverse()) {
        hops += 1;
        link = asserting ?? link;
        if (hops <= MAX_OPENAPI_REF_HOPS) followed[side].set(at, { link, end, hops });
      }
    }
    const read = followed[side].get(ref);
    if (!read) unjudged = true;
    return read ?? { link: null, end: undefined, hops: 0 };
  };

  /**
   * Whether two values are written the same, bar the annotations of a schema and
   * of those it holds; every part looked at is charged. `members` is the value
   * of `properties`, whose keys are names.
   */
  const sameValue = (left: unknown, right: unknown, as: ValueKind = 'value'): boolean => {
    spend(1);
    if (typeof left === 'string' && typeof right === 'string') {
      if (left.length !== right.length) return false;
      chargeKeyText(left.length);
      return left === right;
    }
    if (left === right) return true;
    if (Array.isArray(left) && Array.isArray(right)) {
      return left.length === right.length && left.every((v, i) => sameValue(v, right[i], as));
    }
    if (!isRecord(left) || !isRecord(right)) return false;
    if (as === 'schema' && !sameValue(refOf(left), refOf(right))) return false;
    const keysOf = (value: Record<string, unknown>): readonly string[] =>
      as === 'schema' ? assertionsIn(value) : Object.keys(value);
    const keys = keysOf(left);
    const others = keysOf(right).length;
    spend(Math.ceil((keys.length + others) / ENTRIES_PER_UNIT));
    return (
      keys.length === others &&
      keys.every(
        (key) => Object.hasOwn(right, key) && sameValue(left[key], right[key], kindOf(as, key)),
      )
    );
  };

  // Pairs of schema objects already compared, per direction.
  const comparedPairs = new WeakMap<object, WeakMap<object, Set<Direction>>>();
  // Pairs of references already queued, keyed by direction and both strings.
  const queuedComponents = new Set<string>();
  const pendingComponents: {
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    direction: Direction;
    location: string;
  }[] = [];

  /** Stand-ins for an omitted schema; see {@link withOmitted}. */
  const omittedSchemas = new WeakSet<Record<string, unknown>>();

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
    const omitted: Record<string, unknown> = {};
    omittedSchemas.add(omitted);
    return [left ?? omitted, right ?? omitted];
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
    const fromKeys = enumKeysOf(from!);
    const toKeys = enumKeysOf(to!);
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
    // An untyped schema is read as an object once it has `properties`; one that
    // so far only named members in `required` did not change its type by that.
    const declaresMembers =
      [...fromTypes, ...toTypes].join() === 'object' &&
      untypedWithMembers(left) &&
      untypedWithMembers(right);
    if (!sameTypes && !declaresMembers) {
      record(place, 'schema_type_changed', typeChangeSeverity(fromTypes, toTypes, direction), {
        schemaPath: path,
        from: describeTypes(fromTypes),
        to: describeTypes(toTypes),
      });
    }

    compareEnums(left, right, place, path, direction);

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
    ): SpecChangeSeverity => {
      if (from.length === 0) return narrowing;
      if (to.length === 0) return widening;
      if (composition === 'oneOf') return 'breaking';
      const accepts = composition === 'allOf' ? to.length < from.length : to.length > from.length;
      return accepts ? widening : narrowing;
    };

    for (const composition of COMPOSITIONS) {
      const from = ownArray(left, composition) ?? [];
      const to = ownArray(right, composition) ?? [];
      if (from.length === 0 && to.length === 0) continue;
      spend(1);
      if (from.length !== to.length) {
        record(place, 'schema_composition_changed', compositionSeverity(composition, from, to), {
          schemaPath: path,
          from: `${composition} of ${from.length}`,
          to: `${composition} of ${to.length}`,
        });
      }
      const shared = Math.min(from.length, to.length);
      for (let index = 0; index < shared; index += 1) {
        // An entry that starts or stops matching everything can go either way.
        if (composition === 'oneOf' && booleanTargetChanged(from[index], to[index])) {
          unjudged = true;
        }
        compareSchema(
          from[index],
          to[index],
          place,
          childPath(path, `${composition}[${index}]`),
          direction,
        );
      }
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
        // Required before it was declared, it was there with any value, unless
        // another keyword limited it.
        if (already && mayLimitUndeclared(left)) unjudged = true;
        else if (already) {
          compareSchema(...withOmitted(undefined, schema), place, at, direction);
        }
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
      if (toMembers.required.has(key)) {
        // Still required, so still there, now with any value the rest allows.
        const at = childPath(path, name);
        record(place, 'schema_property_removed', 'non_breaking', { schemaPath: at });
        if (mayLimitUndeclared(right)) unjudged = true;
        else compareSchema(...withOmitted(schema, undefined), place, at, direction);
        continue;
      }
      // A caller that goes on sending it is at worst ignored; one that reads
      // it stops finding it.
      record(place, 'schema_property_removed', widening, { schemaPath: childPath(path, name) });
    }
    // Requiredness of members one side does not declare. The others were
    // compared above, with the property.
    for (const [key, name] of toMembers.required) {
      if (toMembers.properties.has(key) || fromMembers.required.has(key)) continue;
      record(place, 'schema_property_required', narrowing, { schemaPath: childPath(path, name) });
    }
    for (const [key, name] of fromMembers.required) {
      if (fromMembers.properties.has(key) || toMembers.required.has(key)) continue;
      if (toMembers.properties.has(key) && ownArray(right, 'allOf')?.length) {
        // A member of `allOf` may still require it.
        unjudged = true;
        continue;
      }
      record(place, 'schema_property_optional', widening, { schemaPath: childPath(path, name) });
    }
  };

  /** Whether two schemas, at least one a reference, differ and one leads to a boolean. */
  const booleanTargetChanged = (left: unknown, right: unknown): boolean => {
    const fromRef = refOf(left);
    const toRef = refOf(right);
    if (fromRef === null && toRef === null) return false;
    const from = fromRef === null ? left : followRef('before', fromRef).end;
    const to = toRef === null ? right : followRef('after', toRef).end;
    return from !== to && (typeof from === 'boolean' || typeof to === 'boolean');
  };

  /**
   * Compare what is written beside two references, whose targets are compared
   * as a component. Both hold together, so a sibling that accepts less can
   * only make the whole accept less. `type`, `enum` and `required` are judged
   * alone, bar what a target already says; a member or item schema that
   * differs may interact with the target's, and other assertions are not read,
   * so those make the comparison incomplete.
   */
  const compareSiblings = (
    left: Record<string, unknown>,
    right: Record<string, unknown>,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    const leftKeys = assertionsOf('before', left);
    const rightKeys = assertionsOf('after', right);
    if (leftKeys.length + rightKeys.length === 0) return;
    if (alreadyCompared(left, right, direction)) return;
    spend(Math.ceil((leftKeys.length + rightKeys.length) / ENTRIES_PER_UNIT));
    const keys = new Set([...leftKeys, ...rightKeys]);
    const targets = [resolveSchema(beforeRefs, left), resolveSchema(afterRefs, right)];
    const requiredBeyondTargets = (schema: Record<string, unknown>): string[] => {
      const members = membersOf(schema);
      spend(Math.ceil(members.requiredEntries / ENTRIES_PER_UNIT));
      return [...members.required]
        .filter(([key]) => !targets.some((target) => target && membersOf(target).required.has(key)))
        .map(([, name]) => name);
    };
    const from: Record<string, unknown> = {};
    const to: Record<string, unknown> = {};
    // Written the same, but a reference inside may lead to something else.
    const sameFrom: Record<string, unknown> = {};
    const sameTo: Record<string, unknown> = {};
    const composed = targets.some(
      (target) => target && COMPOSITIONS.some((key) => own(target, key) !== undefined),
    );
    for (const key of keys) {
      const earlier = siblingsApply.before ? own(left, key) : undefined;
      const later = siblingsApply.after ? own(right, key) : undefined;
      if (sameValue(earlier, later, kindOf('schema', key))) {
        if (HOLDS_SCHEMAS.has(key)) {
          sameFrom[key] = earlier;
          sameTo[key] = later;
        }
        continue;
      }
      const oneSided = earlier === undefined || later === undefined;
      if (key === 'required') {
        if (earlier !== undefined) from.required = requiredBeyondTargets(left);
        if (later !== undefined) to.required = requiredBeyondTargets(right);
      } else if (key === 'type') {
        const types = typesOf({ type: earlier ?? later }, stats);
        const said = targets.every(
          (target) => target && own(target, 'type') !== undefined && covers(types, typesOf(target)),
        );
        if (oneSided && said) continue;
        if (composed) {
          // The composition may already say it.
          unjudged = true;
          continue;
        }
        from.type = earlier;
        to.type = later;
      } else if (key === 'enum') {
        from.enum = earlier;
        to.enum = later;
      } else {
        unjudged = true;
        if (oneSided || (key !== 'properties' && key !== 'items')) continue;
        from[key] = earlier;
        to[key] = later;
      }
    }
    compareResolved(from, to, place, path, direction);
    compareResolved(sameFrom, sameTo, place, path, direction);
  };

  /** What a schema is once its references are followed: also a boolean behind one. */
  const targetOf = (side: Side, schema: unknown): Record<string, unknown> | boolean | null => {
    const resolved = resolveSchema(side === 'before' ? beforeRefs : afterRefs, schema);
    const ref = refOf(schema);
    if (resolved || ref === null) return resolved;
    const { end } = followRef(side, ref);
    return typeof end === 'boolean' ? end : null;
  };

  /** Compare what two schemas lead to, not what stands beside a reference. */
  const compareTargets = (
    left: unknown,
    right: unknown,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    const from = targetOf('before', left);
    const to = targetOf('after', right);
    if (from === null || to === null || from === false || to === false) {
      const fromText = describeValue(from ?? left);
      const toText = describeValue(to ?? right);
      if (fromText !== toText) {
        const widened = from !== null && to !== null && (from === false) === sends(direction);
        record(place, 'schema_type_changed', widened ? 'non_breaking' : 'breaking', {
          schemaPath: path,
          from: fromText,
          to: toText,
        });
      } else if (assertionsOf('before', from).length + assertionsOf('after', to).length > 0) {
        // `true` against an untyped schema that may still restrict the value.
        unjudged = true;
      }
      return;
    }
    // `true` accepts what `{}` does.
    if (from === true || omittedSchemas.has(from)) requireAllRead(to);
    if (to === true || omittedSchemas.has(to)) requireAllRead(from);
    compareResolved(from === true ? {} : from, to === true ? {} : to, place, path, direction);
  };

  /** Compare two schemas as written, to a bounded depth across references. */
  const compareSchema = (
    left: unknown,
    right: unknown,
    place: Place,
    path: string,
    direction: Direction,
  ): void => {
    schemaDepth += 1;
    if (schemaDepth > MAX_SPEC_DEPTH) {
      spend(1);
      unjudged = true;
    } else compareWritten(left, right, place, path, direction);
    schemaDepth -= 1;
  };

  /** Compare two schemas as written, references and all. */
  const compareWritten = (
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
    if (Math.max(fromRef?.length ?? 0, toRef?.length ?? 0) > MAX_OPENAPI_REF_LENGTH) {
      // Too long to follow, or to make a key of. The upload does not read all
      // that stands beside a reference, so one can get here.
      unjudged = true;
      return;
    }
    if (fromRef !== null && toRef !== null) {
      // Both are references: the targets are compared once per direction, as
      // a component, never expanded here.
      const key = `${direction}\u0000${fromRef}\u0000${toRef}`;
      if (!queuedComponents.has(key)) {
        queuedComponents.add(key);
        pendingComponents.push({
          before: left as Record<string, unknown>,
          after: right as Record<string, unknown>,
          direction,
          location: toRef,
        });
      }
      if (isRecord(left) && isRecord(right)) compareSiblings(left, right, place, path, direction);
      return;
    }
    // Only the target of a lone reference is compared, not what stands beside it.
    const beside = (side: Side, schema: unknown, ref: string | null): boolean =>
      ref !== null && (assertionsOf(side, schema).length > 0 || followRef(side, ref).link !== null);
    if (beside('before', left, fromRef) || beside('after', right, toRef)) unjudged = true;
    compareTargets(left, right, place, path, direction);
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
      const fromRead = followRef('before', refOf(pending.before)!);
      const toRead = followRef('after', refOf(pending.after)!);
      if (fromRead.link && toRead.link) {
        compareSchema(fromRead.link, toRead.link, place, '', pending.direction);
        continue;
      }
      if (fromRead.link || toRead.link) unjudged = true;
      compareTargets(pending.before, pending.after, place, '', pending.direction);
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
  const mediaSchemaOf = (side: 'before' | 'after', media: unknown): { schema: unknown } | null => {
    if (!isRecord(media)) return null;
    const chains = mediaChains[side];
    const document = side === 'before' ? before : after;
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
  const schemaReadable = (refs: OpenApiRefResolver, schema: unknown): boolean =>
    typeof schema === 'boolean' || (isRecord(schema) && resolveSchema(refs, schema) !== null);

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
  const describeSchema = (refs: OpenApiRefResolver, schema: unknown): string =>
    describeValue(resolveSchema(refs, schema) ?? schema);

  /** What a media type's schema is, for a change that cannot compare it. */
  const describeMedia = (
    refs: OpenApiRefResolver,
    media: unknown,
    read: { schema: unknown } | null,
  ): string => (read === null ? describeValue(media) : describeSchema(refs, read.schema ?? {}));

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
          () => describeMedia(beforeRefs, earlier, previous),
          () => describeMedia(afterRefs, value, current),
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
    const writtenRefs = removed ? afterRefs : beforeRefs;
    const schemaText = (): string => describeSchema(writtenRefs, written);
    const writtenReadable = schemaReadable(writtenRefs, written);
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
    if (unjudged) complete = false;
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
 * A schema, request body or response as the object it names, or `null` when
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
