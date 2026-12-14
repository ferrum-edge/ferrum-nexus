/**
 * Structural comparison of two OpenAPI revisions — the "what am I about to
 * change?" a provider gets before replacing a specification or rolling one
 * back (issue #290).
 *
 * ## What it compares, and what it deliberately does not
 *
 * Paths, methods, and the shape of each operation: which operations appear,
 * which disappear, and which of a fixed set of operation members differ. That
 * is the layer the portal can speak about accurately from the documents alone,
 * and it is the layer `routes` enforcement acts on — Edge generates its
 * validator from exactly this path/method table, so a removed operation is a
 * `400` the moment the revision lands.
 *
 * A path that is a Path Item `$ref` is read through its reference chain, as
 * Edge and the upload parser read it (`createPathItemReader`, shared with the
 * consumer comparison in `spec-changes.ts`): replacing an inline Path Item
 * with an equivalent reference is no change, and removing a referencing path
 * removes the operations it carried. A chain that cannot be followed, or that
 * the budget below could not pay for, leaves that path's operations unknown,
 * and the comparison says it is incomplete rather than calling them added or
 * removed.
 *
 * Beyond Path Items it does **not** resolve `$ref`s, walk schemas, or reason
 * about semantics. A response schema can drop a required field and a parameter can narrow its
 * type with every path, method and member name identical, and this comparison
 * will report nothing. So the result never claims compatibility: it names
 * removed operations as `potentially_breaking`, and an empty list means "this
 * comparison found nothing", not "this change is safe". The UI carries the
 * same caveat in words.
 *
 * ## Operation members
 *
 * The labels are the OpenAPI 3.x Operation Object's own members, compared
 * structurally (as `isDeepStrictEqual` would, but paying for an object shared
 * by many paths once) after the path item's shared `parameters` have been
 * folded in — a parameter moved from the path item onto the operation, or the
 * other way, is not a change and should not read as one. Folding follows
 * OpenAPI's inheritance rule (`mergeOpenApiParameters`, shared with the
 * documentation renderer): an operation parameter replaces a path-item one with
 * the same `(in, name)`, so removing an overridden, ineffective path-level
 * definition is not a change either. Parameters are compared as written — a
 * `$ref` is followed only to learn the parameter's identity, never to compare
 * its content — and one whose identity cannot be determined is kept as is,
 * never equated with another. Anything outside the known member list that
 * differs collapses to a single `other` label rather than leaking vendor
 * extension names into the UI.
 *
 * ## Bounded, whatever the documents hold
 *
 * Folding parameters is the one part of this comparison whose work a document
 * can multiply: a path item's parameters are merged under every operation
 * beneath it, and one component parameter may be referenced from every
 * operation. So each parameter object's identity is read once per document
 * however many lists reach it, a long name becomes a short digest
 * (`spec-keys.ts`) so merging and sorting by it costs the same whatever its
 * length, and the folding spends from a fixed budget,
 * {@link MAX_SPEC_DIFF_UNITS}. A comparison that runs out reports itself
 * incomplete (`complete: false`): it still lists the operations added and
 * removed, which cost nothing to find, but no changed ones, and it says
 * `changed`, since it could not rule a change out.
 */

import { isDeepStrictEqual } from 'node:util';

import {
  MAX_SPEC_EXPANDED_BYTES,
  MAX_SPEC_RENDER_UNITS,
  OPENAPI_OPERATION_METHODS,
  agentPathItemMember,
  createOpenApiParameterKeyer,
  createOpenApiRefResolver,
  keyOpenApiParameters,
  mergeOpenApiParameters,
  type AgentPathItem,
  type ApiSpecSummary,
  type KeyedOpenApiParameter,
  type OpenApiResolveStats,
  type SpecDiff,
  type SpecInfoChange,
  type SpecOperationChange,
  type SpecOperationRef,
} from '@ferrum-nexus/shared';

import { createPathItemReader } from './spec-changes.js';
import { compactSpecKey, createKeyTextCharge, type KeyTextCharge } from './spec-keys.js';

/** HTTP methods an OpenAPI Path Item Object may carry, lowercase as written. */
const OPERATION_KEYS = OPENAPI_OPERATION_METHODS;

/**
 * Operation Object members worth naming in a review, in the order they are
 * reported. Everything else that differs is reported once, as `other`.
 */
const OPERATION_MEMBERS = [
  'summary',
  'description',
  'operationId',
  'tags',
  'parameters',
  'requestBody',
  'responses',
  'callbacks',
  'deprecated',
  'security',
  'servers',
] as const;

type Operation = Record<string, unknown>;

const NAMED_MEMBERS: ReadonlySet<string> = new Set<string>(OPERATION_MEMBERS);

/**
 * One operation as compared: the Operation Object as written, never copied —
 * a Path Item that many paths reference shares one object among all of them —
 * and its effective `parameters` beside it.
 */
interface ComparedOperation {
  /**
   * Usually an Operation Object. A method key whose value is not an object
   * (`get: null`) still declares the method — the upload parser counts it and
   * Edge's importer routes it — so it is kept, as written.
   */
  operation: unknown;
  /**
   * The effective parameter list in comparison order; `undefined` when there is
   * none, so `parameters: []` and no `parameters` compare equal; a
   * `parameters` member that is not a list at all, as written.
   */
  parameters: unknown;
}

/**
 * Structural equality for one comparison, as `isDeepStrictEqual` judges parsed
 * JSON and YAML, but paying for each object once rather than once per path.
 *
 * A Path Item, operation or parameter that many paths reference is one object
 * reached from all of them, and a generic deep comparison re-reads it at every
 * path: an upload-accepted document can make that thousands of times its size
 * (extension members cost no render units). So every object's own keys are
 * listed once, every pair of objects is compared once, and an object is
 * walked only after its key count matches the other side's: a large shared
 * object compared against many small distinct ones costs each pair the small
 * side, not the large one.
 */
interface StructuralEqual {
  equal(before: unknown, after: unknown): boolean;
  /** An object's own enumerable keys, listed once per comparison. */
  keys(value: object): readonly string[];
}

function createStructuralEqual(step: (count: number) => void): StructuralEqual {
  const keyLists = new WeakMap<object, readonly string[]>();
  const pairs = new WeakMap<object, WeakMap<object, boolean>>();
  const keys = (value: object): readonly string[] => {
    let list = keyLists.get(value);
    if (list === undefined) {
      list = Object.keys(value);
      step(list.length);
      keyLists.set(value, list);
    }
    return list;
  };
  const equal = (before: unknown, after: unknown): boolean => {
    if (Object.is(before, after)) return true;
    if (typeof before !== 'object' || before === null) return false;
    if (typeof after !== 'object' || after === null) return false;
    if (Array.isArray(before) !== Array.isArray(after)) return false;
    let byAfter = pairs.get(before);
    const known = byAfter?.get(after);
    if (known !== undefined) return known;
    if (!byAfter) {
      byAfter = new WeakMap();
      pairs.set(before, byAfter);
    }
    const left = keys(before);
    const right = keys(after);
    if (left.length !== right.length) {
      byAfter.set(after, false);
      return false;
    }
    // Assumed equal while it is being walked, so a cycle ends.
    byAfter.set(after, true);
    const from = before as Record<string, unknown>;
    const to = after as Record<string, unknown>;
    let result = true;
    for (const key of left) {
      step(1);
      if (!Object.hasOwn(to, key) || !equal(from[key], to[key])) {
        result = false;
        break;
      }
    }
    byAfter.set(after, result);
    return result;
  };
  return { equal, keys };
}

/**
 * Which members other than `parameters` differ between two Operation Objects,
 * memoised by the pair: an operation shared by many paths is compared once,
 * however many paths reach it.
 */
type OperationPairMemo = WeakMap<Operation, WeakMap<Operation, ReadonlySet<string>>>;

/** What one comparison remembers across the operations it compares. */
interface MemberComparison {
  structural: StructuralEqual;
  pairs: OperationPairMemo;
  /** How many members outside {@link OPERATION_MEMBERS} an operation has. */
  unnamed: WeakMap<Operation, number>;
  step: (count: number) => void;
}

/**
 * Most work units one comparison may spend folding parameters: one per
 * operation, one per parameter entry keyed, one per entry merged into an
 * operation's effective list, and one per `SPEC_KEY_CODE_UNITS_PER_UNIT` code
 * units of parameter `in` and `name` keyed, each parameter object once and
 * charged on the comparison's running total.
 *
 * An accepted document fits {@link MAX_SPEC_RENDER_UNITS}, which charges a
 * path-item parameter under every operation beneath it. Its keying (each
 * operation's own list, and each path item's list once) and its merging (both
 * lists under every operation) therefore cost at most that ceiling each. Add
 * one unit per operation, at most `MAX_SPEC_OPERATIONS`, and its keyed text,
 * at most `MAX_SPEC_KEY_UNITS`: a pair of accepted documents costs
 * at most 2 × (3 000 + 2 × 100 000 + 16 384) = 438 768 units, whatever their
 * shape. Five times the ceiling, 500 000, covers that, so only a document that
 * was never checked can run out.
 *
 * Following Path Item references spends from a second budget of the same size:
 * a unit per reference node followed, each once per document however many
 * paths reach it, plus its pointer text at the keyed-text rate. An accepted
 * document follows at most `MAX_SPEC_PATHS` × 32 = 64 000 references, whose
 * text is part of the document, so a pair costs at most
 * 2 × (64 000 + 16 384) = 160 768 units there.
 */
export const MAX_SPEC_DIFF_UNITS = 5 * MAX_SPEC_RENDER_UNITS;

/**
 * Most keys the operation comparison may list or walk (see
 * {@link SpecDiffStats.compareSteps}). Each object's keys are listed once and
 * each distinct pair of objects is walked once, so a pair of documents that
 * share nothing between paths costs about three steps per key, a few million
 * at most. Regrouping paths among shared Path Items between revisions makes
 * distinct pairs of large shared objects, which no per-pair memo bounds; past
 * this ceiling the comparison stops naming changed operations and reports
 * itself incomplete, as one that ran out of {@link MAX_SPEC_DIFF_UNITS} does.
 */
export const MAX_SPEC_DIFF_COMPARE_STEPS = MAX_SPEC_EXPANDED_BYTES;

/** Work counters a test may pass in, to assert how much a comparison cost. */
export interface SpecDiffStats {
  /** Units spent against {@link MAX_SPEC_DIFF_UNITS}. */
  units: number;
  /**
   * Units spent following Path Item references, against a budget of their own
   * of the same size; see {@link readPathItems}.
   */
  refUnits?: number;
  /**
   * Keys the operation comparison listed or walked: each object's keys once,
   * and each key of every distinct pair of objects it compared.
   */
  compareSteps?: number;
}

/** Limits and counters a caller may pass to {@link diffSpecDocuments}. */
export interface SpecDiffOptions {
  /** Counts the reference-following work both documents cost. */
  resolveStats?: OpenApiResolveStats;
  /** Defaults to {@link MAX_SPEC_DIFF_UNITS}; a test lowers it to reach it. */
  unitLimit?: number;
  /** Defaults to {@link MAX_SPEC_DIFF_COMPARE_STEPS}; a test lowers it to reach it. */
  compareStepLimit?: number;
  stats?: SpecDiffStats;
  /**
   * A document no longer passes the upload checks (a revision stored before a
   * limit it breaks), so its parameters are not bounded by them. Nothing is
   * folded: the result lists the operations each document declares and is
   * `complete: false`, as one that ran out of budget is.
   */
  unchecked?: boolean;
}

/** Unwinds a comparison that has spent its budget. */
class BudgetExhausted {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * A document's `paths`, each read through its Path Item references.
 *
 * `items` holds every object-valued entry in document order: a path template
 * (a key starting with `/`) resolved as Edge and the upload parser resolve it
 * (`createPathItemReader`, shared with the consumer comparison), any other key
 * — a specification extension whose `$ref` is data — read as written.
 * `unknown` names the paths whose reference chain could not be followed, or
 * was not, because the reference budget ran out: what operations they declare
 * is not known, so they are neither listed nor counted as absent.
 */
interface PathItems {
  items: [string, AgentPathItem][];
  unknown: Set<string>;
}

/**
 * Read every Path Item of `document`. Each reference followed is charged
 * through `charge`, which throws {@link BudgetExhausted} once the budget is
 * gone; a path whose chain could not be paid for is `unknown`, as is one whose
 * chain cannot be followed at all (a revision stored before the upload check
 * that now refuses it).
 */
function readPathItems(
  document: Record<string, unknown>,
  charge: (pointerCodeUnits: number) => void,
): PathItems {
  const items: [string, AgentPathItem][] = [];
  const unknown = new Set<string>();
  const paths = document.paths;
  if (!isRecord(paths)) return { items, unknown };
  const read = createPathItemReader(document, charge);
  for (const [path, value] of Object.entries(paths)) {
    if (!isRecord(value)) continue;
    if (!path.startsWith('/')) {
      items.push([path, { chain: [], target: value }]);
      continue;
    }
    let item: AgentPathItem | null;
    try {
      item = read(path);
    } catch (error) {
      if (!(error instanceof BudgetExhausted)) throw error;
      item = null;
    }
    if (item === null) unknown.add(path);
    else items.push([path, item]);
  }
  return { items, unknown };
}

/**
 * The method `key` of a resolved Path Item, or `undefined` when it declares
 * none. Like the upload parser (`countOperations`, `readPaths`), a method key
 * that is present declares the method whatever its value.
 */
function operationOf(item: AgentPathItem, key: string): unknown {
  return agentPathItemMember(item, key);
}

/**
 * Every operation of a document, keyed `METHOD path`.
 *
 * Each operation's `parameters` become its effective list — the path item's
 * parameters it does not override plus its own — in a canonical order, which is
 * what makes "the provider moved a shared `{id}` parameter down onto the
 * operation" read as no change at all. An empty effective list is dropped, so
 * `parameters: []` and no `parameters` at all compare equal. A non-object path
 * item, or one with no method key, contributes nothing — the same
 * permissiveness the publishing parser applies. A path that is a `$ref`
 * carries the operations and shared `parameters` of the Path Item it resolves
 * to, members written beside a reference winning, as Edge reads it.
 *
 * One resolver serves the whole document, so each distinct `$ref` is followed
 * once however many parameters use it, and one keyer, so each parameter object
 * is keyed once. The work is charged through `spend` and `keyText`, which throw
 * once the budget is gone.
 */
function operationsOf(
  document: Record<string, unknown>,
  items: readonly [string, AgentPathItem][],
  stats: OpenApiResolveStats | undefined,
  spend: (units: number) => void,
  keyText: KeyTextCharge,
): Map<string, ComparedOperation> {
  const operations = new Map<string, ComparedOperation>();
  if (items.length === 0) return operations;
  const resolver = createOpenApiRefResolver(document, { stats });
  const keyer = createOpenApiParameterKeyer({
    onKey: (codeUnits) => keyText.charge(codeUnits),
    compact: compactSpecKey,
  });
  const keyed = (parameters: unknown, inherited: boolean): KeyedOpenApiParameter[] => {
    const list = Array.isArray(parameters) ? parameters : [];
    spend(list.length);
    return keyOpenApiParameters(resolver, list, inherited, keyer);
  };
  for (const [path, item] of items) {
    // Keyed at the first operation, so a path item without one costs nothing.
    let shared: KeyedOpenApiParameter[] | null = null;
    for (const key of OPERATION_KEYS) {
      const operation = operationOf(item, key);
      if (operation === undefined) continue;
      spend(1);
      if (!isRecord(operation)) {
        operations.set(`${key.toUpperCase()} ${path}`, { operation, parameters: undefined });
        continue;
      }
      shared ??= keyed(agentPathItemMember(item, 'parameters'), true);
      const written = Object.hasOwn(operation, 'parameters') ? operation.parameters : undefined;
      const own = keyed(written, false);
      spend(shared.length + own.length);
      const effective = canonicalParameters(mergeOpenApiParameters(shared, own));
      // A `parameters` member that is not a list at all is compared as written.
      const parameters =
        effective.length > 0
          ? effective
          : written === undefined || Array.isArray(written)
            ? undefined
            : written;
      operations.set(`${key.toUpperCase()} ${path}`, { operation, parameters });
    }
  }
  return operations;
}

/**
 * Every operation of a document, keyed `METHOD path`, as its resolved Path
 * Items declare it: what a comparison that ran out of budget can still afford
 * to list.
 */
function operationKeysOf(
  items: readonly [string, AgentPathItem][],
): Map<string, ComparedOperation> {
  const operations = new Map<string, ComparedOperation>();
  for (const [path, item] of items) {
    for (const key of OPERATION_KEYS) {
      const operation = operationOf(item, key);
      if (operation !== undefined) {
        operations.set(`${key.toUpperCase()} ${path}`, { operation, parameters: undefined });
      }
    }
  }
  return operations;
}

/**
 * An effective parameter list in comparison order: parameters with an identity
 * sorted by it — OpenAPI gives their order no meaning — then those without one,
 * in declaration order, since nothing says which of them is which.
 */
function canonicalParameters(parameters: readonly KeyedOpenApiParameter[]): unknown[] {
  const keyed = parameters
    .filter((entry): entry is typeof entry & { key: string } => entry.key !== null)
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const unkeyed = parameters.filter((entry) => entry.key === null);
  return [...keyed, ...unkeyed].map((entry) => entry.parameter);
}

/** Path templates that carry at least one operation, in document order. */
function pathsOf(items: readonly [string, AgentPathItem][]): string[] {
  return items
    .filter(([, item]) => OPERATION_KEYS.some((key) => operationOf(item, key) !== undefined))
    .map(([path]) => path);
}

/** The path half of a `METHOD path` key. */
function pathOf(key: string): string {
  return key.slice(key.indexOf(' ') + 1);
}

/** `METHOD path` back into its two halves. */
function refOf(key: string): SpecOperationRef {
  const space = key.indexOf(' ');
  return { method: key.slice(0, space), path: key.slice(space + 1) };
}

/** Which named members of two operations differ. */
function memberChanges(
  before: ComparedOperation,
  after: ComparedOperation,
  memo: MemberComparison,
): string[] {
  if (!isRecord(before.operation) || !isRecord(after.operation)) {
    // A method declared without an Operation Object has no members to name.
    return memo.structural.equal(before.operation, after.operation) ? [] : ['other'];
  }
  const written = writtenMemberChanges(before.operation, after.operation, memo);
  const changes: string[] = [];
  for (const member of OPERATION_MEMBERS) {
    const differs =
      member === 'parameters'
        ? !memo.structural.equal(before.parameters, after.parameters)
        : written.has(member);
    if (differs) changes.push(member);
  }
  if (written.has('other')) changes.push('other');
  return changes;
}

/**
 * The members other than `parameters` that differ between two Operation
 * Objects as written, with `other` standing for any unnamed one. See
 * {@link OperationPairMemo}.
 */
function writtenMemberChanges(
  before: Operation,
  after: Operation,
  memo: MemberComparison,
): ReadonlySet<string> {
  const { structural, pairs, unnamed } = memo;
  let byAfter = pairs.get(before);
  const known = byAfter?.get(after);
  if (known) return known;
  const changes = new Set<string>();
  const read = (operation: Operation, key: string): unknown =>
    Object.hasOwn(operation, key) ? operation[key] : undefined;
  for (const member of OPERATION_MEMBERS) {
    if (member === 'parameters') continue;
    if (!structural.equal(read(before, member), read(after, member))) changes.add(member);
  }
  const unnamedCount = (operation: Operation): number => {
    let count = unnamed.get(operation);
    if (count === undefined) {
      count = structural.keys(operation).filter((key) => !NAMED_MEMBERS.has(key)).length;
      unnamed.set(operation, count);
    }
    return count;
  };
  // Parsed documents hold no `undefined`, so equal counts and every unnamed
  // member of one present and equal in the other mean the same members; the
  // walk stops at the first one that is not, so it costs the smaller side.
  if (unnamedCount(before) !== unnamedCount(after)) {
    changes.add('other');
  } else {
    for (const key of structural.keys(before)) {
      memo.step(1);
      if (NAMED_MEMBERS.has(key)) continue;
      if (!Object.hasOwn(after, key) || !structural.equal(before[key], after[key])) {
        changes.add('other');
        break;
      }
    }
  }
  if (!byAfter) {
    byAfter = new WeakMap();
    pairs.set(before, byAfter);
  }
  byAfter.set(after, changes);
  return changes;
}

/** `info` fields that differ between two documents. */
function infoChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): SpecInfoChange[] {
  const left = isRecord(before.info) ? before.info : {};
  const right = isRecord(after.info) ? after.info : {};
  const changes: SpecInfoChange[] = [];
  for (const field of ['title', 'version', 'description'] as const) {
    const from = stringOrNull(left[field]);
    const to = stringOrNull(right[field]);
    if (from !== to) changes.push({ field, from, to });
  }
  return changes;
}

/**
 * Compare two parsed OpenAPI documents.
 *
 * `from` is what the API is serving today and `to` is what it would serve —
 * so for a rollback, `from` is the current revision and `to` is the retained
 * one being restored, not the other way round. See {@link SpecDiffOptions}.
 */
export function diffSpecDocuments(
  from: { document: Record<string, unknown>; summary: ApiSpecSummary | null },
  to: { document: Record<string, unknown>; summary: ApiSpecSummary | null },
  {
    resolveStats,
    unitLimit = MAX_SPEC_DIFF_UNITS,
    compareStepLimit = MAX_SPEC_DIFF_COMPARE_STEPS,
    stats,
    unchecked = false,
  }: SpecDiffOptions = {},
): SpecDiff {
  let units = 0;
  const spend = (amount: number): void => {
    units += amount;
    if (stats) stats.units = units;
    if (units > unitLimit) throw new BudgetExhausted();
  };

  // Path Item references spend from a budget of their own, so a comparison
  // that runs out folding parameters can still list operations by the paths
  // that actually declare them: a unit per reference followed, plus its
  // pointer text at the keyed-text rate.
  let refUnits = 0;
  const spendOnRefs = (amount: number): void => {
    refUnits += amount;
    if (stats) stats.refUnits = refUnits;
    if (refUnits > unitLimit) throw new BudgetExhausted();
  };
  const pointerText = createKeyTextCharge(spendOnRefs);
  const chargePointer = (codeUnits: number): void => {
    spendOnRefs(1);
    pointerText.charge(codeUnits);
  };
  const fromItems = readPathItems(from.document, chargePointer);
  const toItems = readPathItems(to.document, chargePointer);
  try {
    pointerText.settle();
  } catch (error) {
    if (!(error instanceof BudgetExhausted)) throw error;
  }

  // One running total for both documents; see `MAX_SPEC_DIFF_UNITS`.
  const keyText = createKeyTextCharge(spend);
  // A path whose operations are unknown leaves the comparison unable to say
  // what it gained or lost.
  let complete = !unchecked && fromItems.unknown.size === 0 && toItems.unknown.size === 0;
  let before: Map<string, ComparedOperation> | null = null;
  let after: Map<string, ComparedOperation> | null = null;
  if (complete) {
    try {
      before = operationsOf(from.document, fromItems.items, resolveStats, spend, keyText);
      after = operationsOf(to.document, toItems.items, resolveStats, spend, keyText);
      keyText.settle();
    } catch (error) {
      if (!(error instanceof BudgetExhausted)) throw error;
      complete = false;
    }
  }
  if (before === null || after === null) {
    before = operationKeysOf(fromItems.items);
    after = operationKeysOf(toItems.items);
  }

  const added: SpecOperationRef[] = [];
  const removed: SpecOperationRef[] = [];
  const changed: SpecOperationChange[] = [];
  let compareSteps = 0;
  const step = (count: number): void => {
    compareSteps += count;
    if (stats) stats.compareSteps = compareSteps;
    if (compareSteps > compareStepLimit) throw new BudgetExhausted();
  };
  const members: MemberComparison = {
    structural: createStructuralEqual(step),
    pairs: new WeakMap(),
    unnamed: new WeakMap(),
    step,
  };

  // Document order of the *target* for additions and changes, of the source
  // for removals: each list then reads in the order of the document it is
  // describing, which is the order the provider wrote.
  for (const [key, operation] of after) {
    const previous = before.get(key);
    if (previous === undefined) {
      // Added only when the current document is known to lack it.
      if (!fromItems.unknown.has(pathOf(key))) added.push(refOf(key));
      continue;
    }
    // Unfolded operations cannot be compared: a moved parameter would read as
    // a change.
    if (!complete) continue;
    try {
      const changes = memberChanges(previous, operation, members);
      if (changes.length > 0) changed.push({ ...refOf(key), changes });
    } catch (error) {
      if (!(error instanceof BudgetExhausted)) throw error;
      // As with any incomplete comparison, no changed operation is listed.
      complete = false;
      changed.length = 0;
    }
  }
  for (const key of before.keys()) {
    if (!after.has(key) && !toItems.unknown.has(pathOf(key))) removed.push(refOf(key));
  }

  const beforePaths = pathsOf(fromItems.items);
  const afterPaths = pathsOf(toItems.items);
  const beforePathSet = new Set(beforePaths);
  const afterPathSet = new Set(afterPaths);
  const addedPaths = afterPaths.filter(
    (path) => !beforePathSet.has(path) && !fromItems.unknown.has(path),
  );
  const removedPaths = beforePaths.filter(
    (path) => !afterPathSet.has(path) && !toItems.unknown.has(path),
  );

  const info = infoChanges(from.document, to.document);
  const serversChanged = !isDeepStrictEqual(from.document.servers, to.document.servers);

  return {
    from: from.summary,
    to: to.summary,
    added_operations: added,
    removed_operations: removed,
    changed_operations: changed,
    added_paths: addedPaths,
    removed_paths: removedPaths,
    info_changes: info,
    servers_changed: serversChanged,
    // Removals only. A *changed* operation may well break a caller too, but
    // this comparison cannot tell a widened response from a narrowed one, and
    // a list that guessed would be worse than one that is honest about its
    // scope — see the module docstring.
    potentially_breaking: removed,
    complete,
    // An incomplete comparison could not rule a change out.
    changed:
      !complete ||
      added.length > 0 ||
      removed.length > 0 ||
      changed.length > 0 ||
      info.length > 0 ||
      serversChanged,
  };
}
