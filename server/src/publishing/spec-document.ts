/**
 * Turning an uploaded OpenAPI document into the one Nexus submits to Edge's
 * API-spec importer.
 *
 * A pure module: a document object in, a document object out. It never touches
 * the store, the Edge client or the network, so the exact bytes the gateway
 * will receive can be asserted without either.
 *
 * ## Why a spec, and not a plugin config
 *
 * `routes` enforcement is an Edge `openapi_validator`, and Edge's admission
 * refuses one on a proxy that has no `api_spec` attached:
 *
 * ```text
 * openapi_validator requires a proxy with an attached api_spec
 * ```
 *
 * (`validate_openapi_validator_precondition`, `src/admin/crud.rs`.) The stamp it
 * looks for — `Proxy.api_spec_id` — is set by exactly one thing, the spec
 * importer. So a portal cannot compose the validator itself and attach it: it
 * has to hand Edge the *document* and let the gateway generate the operation
 * table. That is what this module builds, and it is why a `routes` API's proxy
 * is created through `POST /api-specs` rather than `POST /proxies`
 * (issue #49; the inline-config approach was accepted by the mock and refused
 * by every real gateway).
 *
 * The trade is a good one. Edge's own extractor resolves `$ref`s, path-item
 * references, server bases and Swagger/3.0/3.1 draft differences — a portal
 * re-implementing that would be a second, subtly different linter rejecting
 * traffic the gateway itself would have accepted.
 *
 * ## What `routes` enforces, and what it deliberately does not
 *
 * {@link ROUTES_VALIDATE_EXTENSION} answers exactly one question: *is this path
 * and method in the document?* A request matching no generated operation is
 * rejected with `400` and an `application/problem+json` body. Request and
 * response body validation are switched off explicitly — a portal cannot ask a
 * provider whether their `$ref`ed schemas are meant to be enforcement or
 * documentation, and turning a documentation error into a production outage is
 * not a decision it gets to make on their behalf.
 *
 * ## The path the generated regexes have to match
 *
 * Edge matches operations against the **canonical policy path** — the full
 * client request path, which still carries the proxy's listen path
 * (`strip_listen_path` governs what goes *upstream*, not what policy sees). Its
 * extractor mounts each matcher beneath `x-ferrum-proxy.listen_path`, followed
 * by the effective server pathname and the Paths key (Edge #5470 and #5491).
 * A document declaring `/invoices` and published at `/nexus/billing` therefore
 * needs `servers: [{ url: "/" }]` to generate `^/nexus/billing/invoices$`.
 * Repeating the listen path in `servers` would double the prefix (issue #249).
 *
 * That is why {@link routesSpecDocument} **replaces** `servers`. The provider's
 * own `servers[0]` is their upstream — it is where `backend_scheme`,
 * `backend_host`, `backend_port` and `backend_path` come from, and it stays
 * authoritative for those on the `apis` row. The copy submitted to Edge is
 * normalized to a root server base so only the proxy supplies the mount. The
 * catalog separately uses {@link rewriteSpecServers} with the externally
 * callable invoke URL to hide provider servers without changing examples.
 *
 * Replacing the root is not enough on its own. OpenAPI resolves `servers` at
 * three levels — root, Path Item, Operation — and the **nearest one wins**, so
 * a document that overrides `servers` on a path or an operation keeps that
 * override through the rewrite and Edge builds the matcher from it. The result
 * is a matcher with an unwanted extra base (`/nexus/relserver/other/one` for
 * an API published at `/nexus/relserver`), and with
 * `fail_on_unknown_operation: true` that is a `400` on every declared
 * operation of an API the portal just reported as published. So every nested
 * `servers` is **stripped** as well — see {@link routesSpecDocument} for the
 * exact reach of that walk.
 *
 * A `$ref` is the same override wearing a disguise. Edge resolves a Path Item
 * reference as an *unrestricted* same-document JSON pointer and reads `servers`
 * off whatever it lands on, so `paths./invoices: { $ref: '#/webhooks/Invoices' }`
 * with a `servers` under that webhook produces the unreachable matcher just as
 * directly as writing it on the path would. The strip therefore covers every
 * container a submitted document may point into, and
 * {@link assertRoutesSubmittable} **refuses** a `routes` document that points
 * anywhere else — a rewrite that can be side-stepped by one indirection is not
 * a guarantee.
 *
 * ## CORS preflights need nothing here
 *
 * `cors` runs at priority 100 and `openapi_validator` at 2960
 * (`docs/plugin_execution_order.md`), and `preflight_continue` defaults to
 * `false`, so the `cors` plugin answers a browser preflight with `204` and
 * short-circuits it long before the validator's unknown-operation check. No
 * synthetic `OPTIONS` operation and no method-wide bypass is needed — both were
 * written for the inline-config shape, and a bypass would have opened
 * *undeclared* paths to `OPTIONS` as well. Verified against a live gateway.
 *
 * @see docs/api_specs.md, docs/openapi_validator.md and
 * docs/plugin_execution_order.md in the Ferrum Edge repository.
 */

import {
  MAX_PATH_ITEM_REF_HOPS,
  OPENAPI_OPERATION_METHODS,
  type SpecEnforcementLevel,
} from '@ferrum-nexus/shared';

import type { EdgeApiSpecDocument, EdgePluginConfig, EdgeProxy } from '../ferrum-admin/types.js';
import { specInvalid } from '../lib/errors.js';
import { stampAgentDocument, type AgentDeployment } from './agents.js';

/** Name of the Edge plugin that enforces the operation table. */
export const OPENAPI_VALIDATOR_PLUGIN = 'openapi_validator';

/**
 * The plugin configs a proxy rebuild has to carry over by hand.
 *
 * Two kinds are dropped. Anything carrying an `api_spec_id` is **spec-owned**:
 * the importer generated it and regenerates it, so recreating a copy would
 * leave two. And `openapi_validator` is dropped whatever its tag says — in
 * `routes` mode the new spec brings its own, and in `docs_only` mode there must
 * not be one at all, which is the whole point of the conversion.
 */
export function handOwnedPlugins(configs: EdgePluginConfig[]): EdgePluginConfig[] {
  return configs.filter(
    (config) => config.api_spec_id == null && config.plugin_name !== OPENAPI_VALIDATOR_PLUGIN,
  );
}

/**
 * `x-ferrum-validate` for routes-only enforcement.
 *
 * A **closed** fixed-field object on Edge's side: a misspelled key is a `400`
 * with a spelling suggestion rather than a silently weaker policy. Only the
 * four settings the portal actually decides are sent; every omitted key keeps
 * the gateway's own default, which is what a portal that cannot let the
 * provider change it should do.
 *
 * `request.enabled` / `response.enabled` are the boundary of the feature — see
 * the module docblock — and `fail_on_unknown_operation` is what makes an
 * undeclared path a `400` instead of a pass-through.
 */
export const ROUTES_VALIDATE_EXTENSION: Readonly<Record<string, unknown>> = Object.freeze({
  mode: 'block',
  request: { enabled: false },
  response: { enabled: false },
  fail_on_unknown_operation: true,
});

/**
 * Fields a `GET /proxies/{id}` returns that must not be echoed into
 * `x-ferrum-proxy`.
 *
 * `namespace` comes from `X-Ferrum-Namespace` and the timestamps from the
 * server, exactly as on a `PUT /proxies/{id}`. `api_spec_id` is different in
 * kind: it is a server-managed ownership tag, and Edge answers a document that
 * copies one back with a `422` rather than ignoring it. `plugins` is dropped
 * because the importer rebuilds the association list itself — it re-associates
 * the regenerated validator and leaves every hand-owned association in place,
 * so sending a stale list could only fight it.
 */
const NON_SUBMITTABLE_PROXY_FIELDS = [
  'namespace',
  'created_at',
  'updated_at',
  'api_spec_id',
  'plugins',
] as const;

/**
 * The `x-ferrum-proxy` body for a proxy that already exists on the gateway.
 *
 * `PUT /api-specs/{id}` **re-inserts** the proxy from the submitted document
 * rather than merging into it, so anything missing here reverts to its serde
 * default — an operator's `hosts`, backend TLS, pooling or `upstream_id`, and
 * the timeouts and method list Nexus itself wrote. The only safe body is
 * therefore the document a fresh `GET` just returned, minus
 * {@link NON_SUBMITTABLE_PROXY_FIELDS}, with the handful of fields that are
 * actually changing overwritten by the caller. The index signature is
 * deliberate: unmodelled keys come straight off the wire and are never
 * interpreted.
 */
export function submittableProxyBody(proxy: EdgeProxy): Record<string, unknown> {
  const body: Record<string, unknown> = { ...(proxy as unknown as Record<string, unknown>) };
  for (const field of NON_SUBMITTABLE_PROXY_FIELDS) delete body[field];
  return body;
}

/**
 * The Path Item keys that hold an Operation Object.
 *
 * OpenAPI's fixed set, and the only place below a Path Item where `servers` can
 * appear. Everything else under a path item (`parameters`, `summary`, `$ref`,
 * vendor extensions) is left exactly as uploaded.
 */
const OPENAPI_OPERATION_KEYS = OPENAPI_OPERATION_METHODS;

const TILDE_ONE = /~1/g;
const TILDE_ZERO = /~0/g;

/** An own member of an object or array, never an inherited one. */
function ownMember(node: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(node, key)
    ? (node as Record<string, unknown>)[key]
    : undefined;
}

/** A plain object, i.e. something that could be an OpenAPI node. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A Path Item with `servers` gone from itself and from every operation under
 * it, or the node itself when it declared none.
 *
 * Returns the input by identity when nothing changed, which is what lets the
 * callers leave an untouched document byte-for-byte identical to today's
 * output rather than deep-copying the whole `paths` tree on every publish.
 */
function pathItemWithoutServers(item: unknown): unknown {
  if (!isRecord(item)) return item;
  let copy: Record<string, unknown> | null = null;
  const edited = (): Record<string, unknown> => (copy ??= { ...item });
  if ('servers' in item) delete edited().servers;
  for (const method of OPENAPI_OPERATION_KEYS) {
    const operation = item[method];
    if (!isRecord(operation) || !('servers' in operation)) continue;
    const withoutServers = { ...operation };
    delete withoutServers.servers;
    edited()[method] = withoutServers;
  }
  return copy ?? item;
}

/**
 * Every Path Item in a container, with nested `servers` stripped.
 *
 * `holdsPathItem` is what keeps the walk explicit: a Paths Object mixes path
 * templates with `^x-` specification extensions, and only the templates are
 * Path Items. The other containers walked below — `components.pathItems`, a
 * `webhooks` map and a Callback Object — are keyed by name or by runtime
 * expression rather than by path template, with nothing to tell apart, so they
 * pass `() => true`.
 */
function pathItemsWithoutServers(
  container: unknown,
  holdsPathItem: (key: string) => boolean,
): unknown {
  if (!isRecord(container)) return container;
  let copy: Record<string, unknown> | null = null;
  for (const [key, item] of Object.entries(container)) {
    if (!holdsPathItem(key)) continue;
    const rewritten = pathItemWithoutServers(item);
    if (rewritten === item) continue;
    (copy ??= { ...container })[key] = rewritten;
  }
  return copy ?? container;
}

/**
 * Every Callback Object in a `components.callbacks` map, with nested `servers`
 * stripped from the Path Items inside it.
 *
 * A callback's `servers` normally describes a request the *provider's* service
 * makes outbound, which is why the `callbacks` hanging off an operation are
 * left exactly as uploaded. A `components.callbacks` entry is different in one
 * respect that matters: it is a named container of Path Items addressable by
 * JSON pointer, so Edge's resolver would read `servers` off one exactly as it
 * does off a `components.pathItems` entry. {@link assertRoutesSubmittable}
 * refuses the pointer that would do it; the strip is the second lock on the
 * same door, and it costs a document nothing an operation table can observe.
 */
function callbacksWithoutServers(container: unknown): unknown {
  if (!isRecord(container)) return container;
  let copy: Record<string, unknown> | null = null;
  for (const [name, callback] of Object.entries(container)) {
    const rewritten = pathItemsWithoutServers(callback, () => true);
    if (rewritten === callback) continue;
    (copy ??= { ...container })[name] = rewritten;
  }
  return copy ?? container;
}

/**
 * The containers a submitted document's `paths` may reference a Path Item in.
 *
 * Edge resolves a Path Item `$ref` as an **unrestricted** same-document JSON
 * pointer (`resolve_reference`, `src/admin/api_specs/extractor.rs`) and builds
 * the operation's matcher from the `servers` of whatever it lands on — Path
 * Items under `paths`, under `components.pathItems` and under `webhooks` are
 * all indexed for that. Those three are exactly the containers
 * {@link routesSpecDocument} strips, which is why they are exactly the three a
 * `routes` document is allowed to point into.
 */
const RESOLVABLE_PATH_ITEM_POINTERS = [
  '#/paths/',
  '#/components/pathItems/',
  '#/webhooks/',
] as const;

/**
 * Refuse a `routes` document whose `paths` reference a Path Item this module
 * does not rewrite.
 *
 * The `servers` strip is only a guarantee if it cannot be side-stepped, and one
 * `$ref` side-steps it: Edge resolves the pointer, reads `servers` off the
 * resolved item and generates `/nexus/billing/other/invoices` for an API
 * published at `/nexus/billing` — a matcher no client can hit, and with
 * `fail_on_unknown_operation: true` a `400` on every declared operation of an
 * API the portal just reported as published. Nexus could chase an arbitrary
 * pointer and rewrite whatever it finds, but that is a second implementation of
 * Edge's resolver, and the whole reason `routes` hands Edge the document is not
 * to have one of those.
 *
 * So the pointers that stay inside {@link RESOLVABLE_PATH_ITEM_POINTERS} are
 * accepted — the strip walk has already been over all three — and anything
 * else, an external document included, is refused with a message naming the
 * path and the ways out. Refusing is the same trade
 * {@link assertRoutesEnforceable} makes in `publishing/service.ts`: a `400` on
 * upload the provider can act on, rather than a `201` and an API that rejects
 * every request.
 *
 * A no-op for `docs_only`, whose document Edge never generates matchers from,
 * so callers can pass the level straight through.
 *
 * @throws NexusError `SPEC_INVALID`
 */
export function assertRoutesSubmittable(
  enforcement: SpecEnforcementLevel,
  document: Record<string, unknown>,
): void {
  if (enforcement !== 'routes') return;
  const paths = document.paths;
  if (!isRecord(paths)) return;
  for (const [template, item] of Object.entries(paths)) {
    if (!template.startsWith('/') || !isRecord(item)) continue;
    if (!('$ref' in item)) continue;
    // A non-string `$ref` is not a reference at all; it matches no pointer
    // below and is refused with the same message rather than submitted.
    const reference = typeof item.$ref === 'string' ? item.$ref : '';
    if (RESOLVABLE_PATH_ITEM_POINTERS.some((pointer) => reference.startsWith(pointer))) continue;
    throw specInvalid(
      `The path '${template}' is a $ref the gateway would resolve outside the part of the ` +
        "document 'routes' enforcement can rewrite, so it could reintroduce a server base no " +
        'client can reach; write the path item inline, or reference one under ' +
        "'#/components/pathItems/', '#/webhooks/' or '#/paths/', or set the enforcement level " +
        "back to 'docs_only'",
      { field: 'spec', path: template, reason: 'unresolvable_path_item_ref' },
    );
  }
}

/** The URI the document's own same-document references resolve against. */
const DOCUMENT_URI = 'https://document.nexus.invalid/openapi';

/** Header parameters Edge's importer leaves out, and so never expands. */
const UNEXPANDED_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'content-type',
  'authorization',
]);

/** The longest of {@link UNEXPANDED_HEADERS}: a longer name is none of them. */
const LONGEST_UNEXPANDED_HEADER = Math.max(...[...UNEXPANDED_HEADERS].map((name) => name.length));

/** Schema keywords whose value is a map of schemas. */
const SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  '$defs',
  'definitions',
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
]);

/** Schema keywords whose value is a list of schemas. */
const SCHEMA_LIST_KEYWORDS: ReadonlySet<string> = new Set([
  'allOf',
  'anyOf',
  'oneOf',
  'prefixItems',
]);

/** Schema keywords whose value is one schema (`items` may also be a list). */
const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'items',
  'additionalProperties',
  'unevaluatedProperties',
  'additionalItems',
  'unevaluatedItems',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'propertyNames',
  'contentSchema',
]);

/**
 * The subschemas a schema's own keywords hold (not its `$ref` target).
 * `charge` is called once per keyword read.
 */
function schemaMembers(
  schema: Record<string, unknown>,
  charge: (steps?: number) => void,
): unknown[] {
  const members: unknown[] = [];
  for (const [keyword, value] of Object.entries(schema)) {
    charge();
    if (SCHEMA_MAP_KEYWORDS.has(keyword) && isRecord(value)) {
      for (const child of Object.values(value)) members.push(child);
    } else if ((SCHEMA_LIST_KEYWORDS.has(keyword) || keyword === 'items') && Array.isArray(value)) {
      for (const child of value) members.push(child);
    } else if (SCHEMA_KEYWORDS.has(keyword)) {
      members.push(value);
    }
  }
  return members;
}

/** A percent escape, whatever the case of its hex digits. */
const PERCENT_ESCAPE = /%[0-9a-f]{2}/gi;

/**
 * A URI without its fragment, its percent escapes upper-cased, as Edge keys a
 * schema resource (`%2f` and `%2F` name the same one).
 */
function withoutFragment(uri: URL): string {
  const copy = new URL(uri.href);
  copy.hash = '';
  return copy.href.replace(PERCENT_ESCAPE, (escape) => escape.toUpperCase());
}

/** Steps charged for reading `length` code units of a URI or a key. */
function textSteps(length: number): number {
  return 1 + (length >> 5);
}

/**
 * Keys under which the importer's indexing finds a map of names (component
 * names, status codes, media types, expressions), not an object's fixed
 * fields. A name there, `example` or `schema` included, is only a name.
 */
const NAME_MAP_KEYS: ReadonlySet<string> = new Set([
  'paths',
  'webhooks',
  'pathItems',
  'responses',
  'parameters',
  'requestBodies',
  'headers',
  'content',
  'mediaTypes',
  'encoding',
  'callbacks',
  'links',
  'securitySchemes',
]);

/**
 * The members the cycle detector reads from a Reference Object (a Path Item,
 * a parameter, a request body, a response, an encoding header) once its
 * `$ref` chain is followed. Nothing else is carried through the chain.
 */
const DEREFERENCED_MEMBERS: readonly string[] = [
  ...OPENAPI_OPERATION_KEYS,
  'parameters',
  'name',
  'in',
  'content',
  'style',
  'explode',
  'schema',
];

/**
 * Steps one {@link hasOperationReferenceCycle} call may take: node and
 * keyword visits, reference hops, parameter merges. Far above what any
 * document within the upload limit needs when it is not built to multiply
 * work, so it only ever stops a hostile shape.
 */
export const REFERENCE_CYCLE_STEP_BUDGET = 4_000_000;

/** Counts the work of one {@link hasOperationReferenceCycle} call. */
export interface ReferenceCycleMeter {
  /** Steps taken so far; the call adds to it. */
  steps: number;
  /** Steps allowed; {@link REFERENCE_CYCLE_STEP_BUDGET} when omitted. */
  readonly budget?: number;
}

/**
 * The longest URI, anchor, reference or parameter name or location the
 * detector keys a map by. V8 hashes a string longer than 16,383 code units by
 * its length alone, so many such keys of one length would make every lookup
 * compare them all; a document with a longer one is not checked (as when the
 * budget runs out). No real document comes near it.
 */
const MAX_KEY_TEXT = 4_096;

/** Thrown inside the detector when it stops: its budget ran out, or a key was too long. */
const GIVE_UP: unique symbol = Symbol('give up');

/**
 * Whether Edge's importer would re-enter a schema reference it is expanding:
 * a recursive schema (`Category.children.items` → `Category`), a chain of
 * components that loops, or a reference chain of request bodies, responses or
 * parameters that loops. Edge refuses exactly that (`SchemaReferenceCycle`,
 * `extract_operation_schemas` in its `admin/api_specs/extractor.rs`),
 * whatever the enforcement level.
 *
 * It follows what the importer expands and nothing else, so a document Edge
 * has accepted (and Nexus has deployed) is never reported, and is submitted
 * exactly as before:
 *
 * - for each `paths` entry, through its Path Item `$ref`s: the parameters
 *   left once the operation's override the Path Item's (same `name` and
 *   `in`), except `Accept`, `Content-Type` and `Authorization` headers and
 *   any written with `content` or with a `style` that is not a string or an
 *   `explode` that is not a boolean, and each one's `schema`; the request
 *   body's and each response's media type `schema`s, through their `$ref`s,
 *   and the request body's multipart encoding header schemas;
 * - within a schema, only the keywords that hold schemas (`properties`,
 *   `items`, `allOf`, `not`, …), never `example`, `enum` or `default`;
 * - a `$ref` resolved as Edge resolves one: against the base URI any `$id`
 *   (in an OpenAPI 3.0 document, `id` when there is no `$id`) sets, a target
 *   inside a nested resource keeping that resource's base; the fragment taken
 *   from the reference as written and percent-decoded before it is split into
 *   a JSON pointer; a plain-name fragment an `$anchor` (OpenAPI 3.1 and
 *   later) or a fragment-only `$id`/`id` (OpenAPI 3.0); resources compared
 *   with their percent escapes upper-cased; identifiers counted only where
 *   they sit in a schema, never in an example (a component named `example`
 *   is still a component).
 *
 * Iterative, so no nesting depth reaches the stack. Each node is indexed
 * once, each schema walked once, each Reference Object's chain resolved once
 * (memoised, reading only {@link DEREFERENCED_MEMBERS} through it, outermost
 * first), and each operation, response map and media map expanded once, so
 * the work grows with the document, not with how often its parts are
 * referenced. A Path Item's parameters are merged once per operation they
 * reach, which a document can multiply; every step is charged against
 * `meter.budget` ({@link REFERENCE_CYCLE_STEP_BUDGET}), and a call that runs
 * out, or meets a URI, anchor, reference or parameter name longer than
 * {@link MAX_KEY_TEXT}, answers `false`: the document is submitted whole, as it was before
 * this check existed, so the gateway decides, the selected enforcement is
 * unchanged, and the answer for a given document never changes.
 */
export function hasOperationReferenceCycle(
  document: Record<string, unknown>,
  meter: ReferenceCycleMeter = { steps: 0 },
): boolean {
  const budget = meter.budget ?? REFERENCE_CYCLE_STEP_BUDGET;
  const charge = (steps = 1): void => {
    meter.steps += steps;
    if (meter.steps > budget) throw GIVE_UP;
  };
  try {
    return findOperationReferenceCycle(document, charge);
  } catch (error) {
    if (error === GIVE_UP) return false;
    throw error;
  }
}

function findOperationReferenceCycle(
  document: Record<string, unknown>,
  charge: (steps?: number) => void,
): boolean {
  /** `text`, to be used as a map key, or the end of the check when it is too long for one. */
  const key = (text: string): string => {
    if (text.length > MAX_KEY_TEXT) throw GIVE_UP;
    return text;
  };
  // Edge reads `id` as an identifier and ignores `$anchor` in an OpenAPI 3.0
  // document (JSON Schema draft 4 to 7), and the reverse in 3.1 and later.
  const openapi = ownMember(document, 'openapi');
  const legacy = typeof openapi === 'string' && openapi.startsWith('3.0.');
  const identifier = (schema: Record<string, unknown>): string | undefined => {
    const dollarId = ownMember(schema, '$id');
    const value = dollarId === undefined && legacy ? ownMember(schema, 'id') : dollarId;
    return typeof value === 'string' ? value : undefined;
  };

  // Every `$id` resource and `$anchor`, by absolute URI, indexed as Edge
  // indexes them: only in schemas (a `schema`, a `schemas` or `definitions`
  // map, and what their schema keywords hold), never in an `example`, so an
  // identifier inside example data binds nothing. `enclosing` is the base each
  // schema sits in, before its own `$id`: the base a `$ref` into it, through
  // any enclosing resource, carries on with.
  const resources = new Map<string, object>([[DOCUMENT_URI, document]]);
  const anchors = new Map<string, object>();
  const enclosing = new Map<object, string>();
  const entries: { node: unknown; base: string }[] = [];
  // `names`: the node is a map of names (see NAME_MAP_KEYS), each of whose
  // values has fixed fields; every member of `components` is one.
  const components = ownMember(document, 'components');
  const structural: { node: unknown; names: boolean }[] = [{ node: document, names: false }];
  const walked = new Set<object>();
  while (structural.length > 0) {
    charge();
    const { node, names } = structural.pop()!;
    if (typeof node !== 'object' || node === null || walked.has(node)) continue;
    walked.add(node);
    if (Array.isArray(node)) {
      for (const child of node) structural.push({ node: child, names: false });
      continue;
    }
    for (const [key, value] of Object.entries(node)) {
      charge();
      if (names) {
        structural.push({ node: value, names: false });
      } else if (key === 'example' || key === 'examples') {
        continue;
      } else if (key === 'schema') {
        entries.push({ node: value, base: DOCUMENT_URI });
      } else if ((key === 'schemas' || key === 'definitions') && isRecord(value)) {
        for (const schema of Object.values(value))
          entries.push({ node: schema, base: DOCUMENT_URI });
      } else {
        structural.push({ node: value, names: node === components || NAME_MAP_KEYS.has(key) });
      }
    }
  }
  // Indexed once per base it is reached with: a YAML alias may place one
  // schema in two resources, where Edge sees two copies.
  const indexed = new Map<object, Set<string>>();
  while (entries.length > 0) {
    charge();
    const { node, base } = entries.pop()!;
    if (!isRecord(node)) continue;
    let bases = indexed.get(node);
    if (bases === undefined) {
      bases = new Set();
      indexed.set(node, bases);
    }
    if (bases.has(base)) continue;
    bases.add(base);
    if (!enclosing.has(node)) enclosing.set(node, base);
    let own = base;
    const id = identifier(node);
    if (id !== undefined) {
      charge(textSteps(id.length + base.length));
      let uri: URL | undefined;
      key(id);
      try {
        uri = new URL(id, base);
      } catch {
        // Not a URI: Edge refuses the document for it anyway.
      }
      if (uri !== undefined) {
        own = key(withoutFragment(uri));
        if (!resources.has(own)) resources.set(own, node);
        // A fragment-only `$id` (`id`) names a plain-name anchor (OpenAPI
        // 3.0; a later document carrying one is refused by Edge anyway).
        let name = '';
        try {
          name = key(decodeURIComponent(uri.hash.slice(1)));
        } catch (error) {
          if (error === GIVE_UP) throw error;
        }
        if (name !== '' && !anchors.has(`${own}#${name}`)) anchors.set(`${own}#${name}`, node);
      }
    }
    const anchor = legacy ? undefined : ownMember(node, '$anchor');
    if (typeof anchor === 'string') {
      charge(textSteps(own.length + anchor.length));
      if (!anchors.has(`${own}#${key(anchor)}`)) anchors.set(`${own}#${anchor}`, node);
    }
    for (const child of schemaMembers(node, charge)) entries.push({ node: child, base: own });
  }

  /** A `$ref` target and the base its own references resolve against. */
  const resolve = (ref: string, base: string): { target: unknown; base: string } | null => {
    // Split as Edge splits a reference: the fragment is what follows the
    // first `#` as written, so URL parsing never trims or drops a character
    // of it (tab, newline, a trailing space). Only a reference that starts
    // with `#` is the base itself; any other, the empty one included, is
    // resolved against it.
    charge(textSteps(ref.length + base.length));
    key(ref);
    const hash = ref.indexOf('#');
    const location = hash === -1 ? ref : ref.slice(0, hash);
    let resource: string;
    let fragment: string;
    try {
      resource = hash === 0 ? base : key(withoutFragment(new URL(location, base)));
      fragment = hash === -1 ? '' : decodeURIComponent(ref.slice(hash + 1));
    } catch (error) {
      if (error === GIVE_UP) throw error;
      return null;
    }
    const root = resources.get(resource);
    if (root === undefined) return null;
    let target: unknown = root;
    if (fragment !== '' && !fragment.startsWith('/')) {
      target = anchors.get(`${resource}#${fragment}`);
      if (target === undefined) return null;
    } else if (fragment !== '') {
      for (const token of fragment.slice(1).split('/')) {
        charge();
        if (typeof target !== 'object' || target === null) return null;
        target = ownMember(target, token.replace(TILDE_ONE, '/').replace(TILDE_ZERO, '~'));
      }
    }
    const within =
      typeof target === 'object' && target !== null ? enclosing.get(target) : undefined;
    return { target, base: within ?? resource };
  };

  // A Reference Object (`requestBody`, a response, a parameter, a Path Item)
  // through its `$ref` chain, siblings laid over the target as Edge does
  // (outermost first), `cycle` when the chain comes back on itself within the
  // hop limit, `null` when it breaks or runs past it. Each chain node is
  // resolved once: its outcome, the hops to it and the members read through
  // it are memoised, so many references into one chain cost one walk of it.
  const CYCLE = Symbol('cycle');
  type Chain =
    | { kind: 'end'; hops: number; view: Record<string, unknown> }
    | { kind: 'cycle'; hops: number }
    | { kind: 'broken' };
  const BROKEN: Chain = { kind: 'broken' };
  const chains = new Map<object, Chain>();
  const ownMembers = (node: Record<string, unknown>): [string, unknown][] => {
    charge(DEREFERENCED_MEMBERS.length);
    const members: [string, unknown][] = [];
    for (const key of DEREFERENCED_MEMBERS) {
      const value = ownMember(node, key);
      if (value !== undefined) members.push([key, value]);
    }
    return members;
  };
  const chainOf = (start: Record<string, unknown>): Chain => {
    const path: Record<string, unknown>[] = [];
    const onPath = new Map<object, number>();
    let current: unknown = start;
    let tail: Chain;
    for (;;) {
      charge();
      if (!isRecord(current)) {
        tail = BROKEN;
        break;
      }
      const known = chains.get(current);
      if (known !== undefined) {
        tail = known;
        break;
      }
      const index = onPath.get(current);
      if (index !== undefined) {
        // `current` is where the loop closes: from any node on it the walk
        // is back where it started after the loop's length in hops.
        const loop: Chain = { kind: 'cycle', hops: path.length - index };
        for (const node of path.slice(index)) chains.set(node, loop);
        path.length = index;
        tail = loop;
        break;
      }
      const ref = ownMember(current, '$ref');
      if (typeof ref !== 'string') {
        tail = { kind: 'end', hops: 0, view: Object.fromEntries(ownMembers(current)) };
        chains.set(current, tail);
        break;
      }
      onPath.set(current, path.length);
      path.push(current);
      current = resolve(ref, DOCUMENT_URI)?.target;
    }
    for (let index = path.length - 1; index >= 0; index -= 1) {
      const node = path[index]!;
      if (tail.kind === 'end') {
        tail = {
          kind: 'end',
          hops: tail.hops + 1,
          view: Object.fromEntries([...Object.entries(tail.view), ...ownMembers(node)]),
        };
      } else if (tail.kind === 'cycle') {
        tail = { kind: 'cycle', hops: tail.hops + 1 };
      }
      chains.set(node, tail);
    }
    return chains.get(start) ?? tail;
  };
  const dereference = (value: unknown): Record<string, unknown> | null | typeof CYCLE => {
    charge();
    if (!isRecord(value)) return null;
    const chain = chainOf(value);
    if (chain.kind === 'broken' || chain.hops > MAX_PATH_ITEM_REF_HOPS) return null;
    return chain.kind === 'cycle' ? CYCLE : chain.view;
  };

  const roots: unknown[] = [];
  // A media map, a response map and an operation expand the same way
  // wherever they are reached from, so each is expanded once.
  const expandedContent = new Set<object>();
  const mediaSchemas = (holder: Record<string, unknown>): void => {
    const content = ownMember(holder, 'content');
    if (!isRecord(content) || expandedContent.has(content)) return;
    expandedContent.add(content);
    for (const media of Object.values(content)) {
      charge();
      if (isRecord(media)) roots.push(ownMember(media, 'schema'));
    }
  };
  // A request body's media types also expand their multipart encoding
  // headers (`encoding.<property>.headers`): each header's `schema`, or the
  // `schema` of its one `content` media type. `cycle` as above.
  const expandedEncodings = new Set<object>();
  const encodingHeaderSchemas = (body: Record<string, unknown>): boolean => {
    const content = ownMember(body, 'content');
    if (!isRecord(content) || expandedEncodings.has(content)) return false;
    expandedEncodings.add(content);
    for (const media of Object.values(content)) {
      charge();
      if (!isRecord(media) || ownMember(media, 'schema') === undefined) continue;
      const encoding = ownMember(media, 'encoding');
      for (const property of isRecord(encoding) ? Object.values(encoding) : []) {
        charge();
        const headers = isRecord(property) ? ownMember(property, 'headers') : undefined;
        for (const header of isRecord(headers) ? Object.values(headers) : []) {
          const resolved = dereference(header);
          if (resolved === CYCLE) return true;
          if (resolved === null) continue;
          roots.push(ownMember(resolved, 'schema'));
          mediaSchemas(resolved);
        }
      }
    }
    return false;
  };
  const expandedResponses = new Set<object>();
  const expandedOperations = new Set<object>();
  // The Path Item parameter lists each operation was already merged with.
  const mergedParameters = new Map<object, Set<unknown>>();
  const paths = ownMember(document, 'paths');
  // Edge walks every `paths` key, `x-` ones included.
  for (const entry of isRecord(paths) ? Object.values(paths) : []) {
    const item = dereference(entry);
    if (item === CYCLE) return true;
    if (item === null) continue;
    const itemParameters = ownMember(item, 'parameters');
    for (const method of OPENAPI_OPERATION_KEYS) {
      charge();
      const operation = ownMember(item, method);
      if (!isRecord(operation)) continue;
      let merged = mergedParameters.get(operation);
      if (merged === undefined) {
        merged = new Set();
        mergedParameters.set(operation, merged);
      }
      if (!merged.has(itemParameters)) {
        merged.add(itemParameters);
        // By `name`, then `in`, keyed as Edge keys them: a non-string one is
        // no name. Map keys, not a serialized pair, so a long name shared by
        // many references is never copied per reference.
        const parameters = new Map<string | null, Map<string | null, Record<string, unknown>>>();
        for (const list of [itemParameters, ownMember(operation, 'parameters')]) {
          for (const listed of Array.isArray(list) ? list : []) {
            const parameter = dereference(listed);
            if (parameter === CYCLE) return true;
            if (parameter === null) continue;
            const name = ownMember(parameter, 'name');
            const location = ownMember(parameter, 'in');
            const byName = typeof name === 'string' ? key(name) : null;
            let byLocation = parameters.get(byName);
            if (byLocation === undefined) {
              byLocation = new Map();
              parameters.set(byName, byLocation);
            }
            byLocation.set(typeof location === 'string' ? key(location) : null, parameter);
          }
        }
        for (const parameter of [...parameters.values()].flatMap((byLocation) => [
          ...byLocation.values(),
        ])) {
          charge();
          const name = ownMember(parameter, 'name');
          if (
            ownMember(parameter, 'in') === 'header' &&
            typeof name === 'string' &&
            name.length <= LONGEST_UNEXPANDED_HEADER &&
            UNEXPANDED_HEADERS.has(name.toLowerCase())
          ) {
            continue;
          }
          if (ownMember(parameter, 'content') !== undefined) continue;
          // Edge leaves a parameter whose `style` is not a string, or whose
          // `explode` is not a boolean, unvalidated before it reads the schema.
          const style = ownMember(parameter, 'style');
          const explode = ownMember(parameter, 'explode');
          if (style !== undefined && typeof style !== 'string') continue;
          if (explode !== undefined && typeof explode !== 'boolean') continue;
          roots.push(ownMember(parameter, 'schema'));
        }
      }
      if (expandedOperations.has(operation)) continue;
      expandedOperations.add(operation);
      const body = dereference(ownMember(operation, 'requestBody'));
      if (body === CYCLE) return true;
      if (body !== null) {
        mediaSchemas(body);
        if (encodingHeaderSchemas(body)) return true;
      }
      const responses = ownMember(operation, 'responses');
      if (!isRecord(responses) || expandedResponses.has(responses)) continue;
      expandedResponses.add(responses);
      for (const response of Object.values(responses)) {
        const resolved = dereference(response);
        if (resolved === CYCLE) return true;
        if (resolved !== null) mediaSchemas(resolved);
      }
    }
  }

  // Depth-first over schemas: a schema's subschemas, and its `$ref` target.
  // Members alone never loop (a YAML alias cycle is refused on upload), so a
  // loop is a reference re-entering a schema still open on the walk.
  const subschemas = (
    schema: Record<string, unknown>,
    base: string,
  ): { node: unknown; base: string }[] => {
    if (Array.isArray(schema)) return [];
    let own = base;
    const id = identifier(schema);
    if (id !== undefined) {
      charge(textSteps(id.length + base.length));
      try {
        own = key(withoutFragment(new URL(key(id), base)));
      } catch (error) {
        // As above.
        if (error === GIVE_UP) throw error;
      }
    }
    const next = schemaMembers(schema, charge).map((node) => ({ node, base: own }));
    const ref = ownMember(schema, '$ref');
    if (typeof ref === 'string') {
      const resolved = resolve(ref, own);
      if (resolved !== null) next.push({ node: resolved.target, base: resolved.base });
    }
    return next;
  };
  // By schema and the base it is read against: a YAML alias may place one
  // schema in two resources, where Edge expands two copies.
  const OPEN = 1;
  const DONE = 2;
  const state = new Map<object, Map<string, typeof OPEN | typeof DONE>>();
  const stateOf = (node: object, base: string): typeof OPEN | typeof DONE | undefined =>
    state.get(node)?.get(base);
  const mark = (node: object, base: string, value: typeof OPEN | typeof DONE): void => {
    let byBase = state.get(node);
    if (byBase === undefined) {
      byBase = new Map();
      state.set(node, byBase);
    }
    byBase.set(base, value);
  };
  const stack: {
    node: object;
    base: string;
    next: { node: unknown; base: string }[];
    index: number;
  }[] = [];
  for (const root of roots) {
    charge();
    if (!isRecord(root)) continue;
    const rootBase = enclosing.get(root) ?? DOCUMENT_URI;
    if (stateOf(root, rootBase) !== undefined) continue;
    mark(root, rootBase, OPEN);
    stack.push({ node: root, base: rootBase, next: subschemas(root, rootBase), index: 0 });
    while (stack.length > 0) {
      charge();
      const frame = stack[stack.length - 1]!;
      if (frame.index >= frame.next.length) {
        mark(frame.node, frame.base, DONE);
        stack.pop();
        continue;
      }
      const { node: child, base } = frame.next[frame.index]!;
      frame.index += 1;
      if (!isRecord(child)) continue;
      const seen = stateOf(child, base);
      if (seen === OPEN) return true;
      if (seen === DONE) continue;
      mark(child, base, OPEN);
      stack.push({ node: child, base, next: subschemas(child, base), index: 0 });
    }
  }
  return false;
}

/**
 * The provider's document reduced to what `routes` enforcement reads: which
 * methods each path template has. Every operation becomes a stub with one
 * `default` response, keeping only its `callbacks` (stubbed the same way,
 * since a path may be a `$ref` to a callback's Path Item); Path Item
 * parameter lists go (every `paths` entry, an `x-` one included, is read as a
 * Path Item), and so does every `components` member but `pathItems` and
 * `callbacks` (stubbed). No schema is left for the gateway to expand, and
 * every Path Item a `$ref` may name is still there. The root keys and
 * everything else on a Path Item stay, so the same templates, methods and
 * references reach the importer.
 *
 * Used only for a document {@link hasOperationReferenceCycle} finds a loop
 * in, and never for an agent deployment, whose tools are built from the
 * operation schemas. The stored revision and the catalog document are not
 * built from this copy.
 */
export function routeSkeleton(document: Record<string, unknown>): Record<string, unknown> {
  const operations: ReadonlySet<string> = new Set(OPENAPI_OPERATION_KEYS);
  // Every copy is built with `Object.fromEntries`, never by assignment, so a
  // key such as `__proto__` stays a name.
  const mapValues = (value: unknown, child: (key: string, member: unknown) => unknown): unknown =>
    isRecord(value)
      ? Object.fromEntries(Object.entries(value).map(([key, member]) => [key, child(key, member)]))
      : value;
  // A Callback Object: runtime expressions to Path Items, or a `$ref`.
  const stubCallback = (callback: unknown): unknown =>
    mapValues(callback, (key, member) =>
      key === '$ref' || key.startsWith('x-') ? member : stubItem(member),
    );
  const stubOperation = (operation: Record<string, unknown>): Record<string, unknown> => {
    const callbacks = ownMember(operation, 'callbacks');
    return {
      responses: { default: { description: 'Route only' } },
      ...(isRecord(callbacks)
        ? { callbacks: mapValues(callbacks, (_name, callback) => stubCallback(callback)) }
        : {}),
    };
  };
  const stubItem = (item: unknown): unknown =>
    isRecord(item)
      ? Object.fromEntries(
          // A parameter list goes; anything else under `parameters` is no
          // parameter list (Edge refuses one beside an operation) and may be
          // what another path's `$ref` points into, so it stays.
          Object.entries(item)
            .filter(([key, value]) => key !== 'parameters' || !Array.isArray(value))
            .map(([key, value]) => [
              key,
              operations.has(key) && isRecord(value) ? stubOperation(value) : value,
            ]),
        )
      : item;
  // Edge's importer reads every `paths` entry as a Path Item, an `x-` one
  // included, so each is stubbed (one with no operations comes out equal).
  const stubItems = (items: unknown): unknown => mapValues(items, (_name, item) => stubItem(item));
  const components = ownMember(document, 'components');
  const kept: [string, unknown][] = [];
  if (isRecord(components)) {
    const pathItems = ownMember(components, 'pathItems');
    const callbacks = ownMember(components, 'callbacks');
    if (pathItems !== undefined) kept.push(['pathItems', stubItems(pathItems)]);
    if (callbacks !== undefined) {
      kept.push(['callbacks', mapValues(callbacks, (_name, callback) => stubCallback(callback))]);
    }
  }
  return Object.fromEntries(
    Object.entries(document).flatMap(([key, value]): [string, unknown][] => {
      if (key === 'paths') return [[key, stubItems(value)]];
      if (key === 'webhooks') return [[key, stubItems(value)]];
      if (key !== 'components') return [[key, value]];
      return kept.length === 0 ? [] : [[key, Object.fromEntries(kept)]];
    }),
  );
}

/** Inputs beyond the provider's document. */
export interface RoutesSpecDocumentOptions {
  /**
   * The `x-ferrum-proxy` body, including the listen path and backend fields:
   * a create body carrying an `id` for a new proxy, or
   * {@link submittableProxyBody} of an existing one for a replace.
   */
  proxy: Record<string, unknown>;
  agentDeployment?: AgentDeployment;
}

/**
 * The document Nexus submits to `POST` / `PUT /api-specs`.
 *
 * Three edits to the provider's own document, and one reduction:
 *
 * 1. every root `x-ferrum-*` key is **stripped**. A provider's document is
 *    input, not configuration: one that shipped its own `x-ferrum-proxy` would
 *    otherwise repoint the backend, and `x-ferrum-consumers` — which Edge
 *    rejects outright — would make the upload fail for a reason no provider
 *    could act on;
 * 2. `servers` is replaced with `/`, so Edge adds the proxy's listen path
 *    exactly once to the operation matchers (see the module docblock),
 *    and every **nested** `servers` is stripped so nothing can override that
 *    replacement back to a path no client can reach;
 * 3. `x-ferrum-proxy` and `x-ferrum-validate` are stamped on;
 * 4. a document with a schema reference cycle ({@link hasOperationReferenceCycle}),
 *    which Edge's importer refuses even though `routes` validates no schema,
 *    is submitted as its {@link routeSkeleton} when no agent deployment needs
 *    the schemas. Every other document is submitted whole, as before.
 *
 * ## What the `servers` strip reaches, and what it deliberately does not
 *
 * An explicit shallow walk, not an arbitrary recursion — the point is that the
 * set of nodes Nexus rewrites is knowable by reading this function:
 *
 * - **`paths.<template>`** and **`paths.<template>.<method>`**, the two nested
 *   levels OpenAPI resolves `servers` at. Only keys that are path templates are
 *   walked; a Paths Object's `^x-` extensions are data, not Path Items;
 * - **`components.pathItems.<name>`**, **`webhooks.<name>`** and
 *   **`components.callbacks.<name>.<expression>`**, with their operations. Each
 *   is a Path Item addressable by JSON pointer, and Edge resolves a path
 *   template that is a `$ref` to one as an unrestricted same-document pointer —
 *   producing exactly the same operation-table entry, and therefore exactly the
 *   same unreachable matcher, as writing the override on the path would;
 * - **not** the callbacks hanging off an operation
 *   (`paths.*.<method>.callbacks.*`). A callback describes a request the
 *   *provider's* service makes to the client's URL. It is not served by this
 *   proxy, Edge's extractor builds no listen-path matcher from it, and a
 *   `servers` there is genuinely the provider's own — rewriting it would
 *   corrupt documentation to no enforcement benefit. Nothing can `$ref` its way
 *   into one either: {@link assertRoutesSubmittable}, called first, refuses a
 *   `paths` entry pointing outside the three containers above.
 *
 * Only nodes that actually carried a `servers` key are copied; everything else
 * is passed through by identity, so a document with no nested `servers` is
 * submitted exactly as it was uploaded.
 *
 * @throws NexusError `SPEC_INVALID` for a `paths` entry that references a Path
 * Item outside the containers above
 */
export function routesSpecDocument(
  document: Record<string, unknown>,
  options: RoutesSpecDocumentOptions,
): EdgeApiSpecDocument {
  assertRoutesSubmittable('routes', document);
  const submitted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(document)) {
    if (key.startsWith('x-ferrum-')) continue;
    submitted[key] = value;
  }
  // Edge expands every operation schema however little it enforces, and
  // refuses a recursive one. `routes` reads only paths and methods, so a
  // document with a reference cycle is submitted as its route skeleton
  // (issue #856). Agents build their tools from the schemas and need it whole.
  const routable =
    !options.agentDeployment && hasOperationReferenceCycle(submitted)
      ? routeSkeleton(submitted)
      : submitted;
  const rewritten = rewriteSpecServers(routable, '/');
  rewritten['x-ferrum-proxy'] = options.proxy;
  rewritten['x-ferrum-validate'] = { ...ROUTES_VALIDATE_EXTENSION };
  if (options.agentDeployment) {
    stampAgentDocument(rewritten, options.proxy, options.agentDeployment);
  }
  return rewritten;
}

/**
 * Share the gateway server rule between enforcement and catalog documents.
 * Enforcement strips overrides in the containers Edge resolves. The catalog
 * replaces servers only at OpenAPI structural positions, including callbacks
 * and links. Schema properties, examples and extensions remain untouched.
 * Callers must validate document depth and reject cycles before this walk.
 */
export function rewriteSpecServers(
  document: Record<string, unknown>,
  serverUrl: string,
  scope: 'routes' | 'catalog' = 'routes',
): Record<string, unknown> {
  const servers = [{ url: serverUrl }];
  if (scope === 'catalog') {
    const map = (value: unknown, rewrite: (child: unknown) => unknown): unknown => {
      if (!isRecord(value)) return value;
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
          key,
          key.startsWith('x-') ? child : rewrite(child),
        ]),
      );
    };
    const registry = (value: unknown, rewrite: (child: unknown) => unknown): unknown =>
      isRecord(value)
        ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, rewrite(child)]))
        : value;
    const link = (value: unknown): unknown =>
      isRecord(value) && 'server' in value ? { ...value, server: { url: serverUrl } } : value;
    const response = (value: unknown): unknown =>
      isRecord(value) && 'links' in value
        ? { ...value, links: registry(value.links, link) }
        : value;
    const callback = (value: unknown): unknown => map(value, pathItem);
    const operation = (value: unknown): unknown => {
      if (!isRecord(value)) return value;
      const copy = { ...value };
      if ('servers' in copy) copy.servers = servers;
      if ('callbacks' in copy) copy.callbacks = map(copy.callbacks, callback);
      if ('responses' in copy) copy.responses = map(copy.responses, response);
      return copy;
    };
    const pathItem = (value: unknown): unknown => {
      if (!isRecord(value)) return value;
      const copy = { ...value };
      if ('servers' in copy) copy.servers = servers;
      for (const method of OPENAPI_OPERATION_KEYS) {
        if (method in copy) copy[method] = operation(copy[method]);
      }
      return copy;
    };
    const copy: Record<string, unknown> = { ...document, servers };
    if (isRecord(document.paths)) {
      copy.paths = Object.fromEntries(
        Object.entries(document.paths).map(([key, value]) => [
          key,
          key.startsWith('/') ? pathItem(value) : value,
        ]),
      );
    }
    if ('webhooks' in document) copy.webhooks = map(document.webhooks, pathItem);
    if (isRecord(document.components)) {
      const components = { ...document.components };
      if ('pathItems' in components)
        components.pathItems = registry(components.pathItems, pathItem);
      if ('callbacks' in components)
        components.callbacks = registry(components.callbacks, callback);
      if ('links' in components) components.links = registry(components.links, link);
      if ('responses' in components)
        components.responses = registry(components.responses, response);
      copy.components = components;
    }
    return copy;
  }
  const submitted: Record<string, unknown> = { ...document, servers };
  const paths = pathItemsWithoutServers(submitted.paths, (key) => key.startsWith('/'));
  if (paths !== submitted.paths) submitted.paths = paths;
  const webhooks = pathItemsWithoutServers(submitted.webhooks, () => true);
  if (webhooks !== submitted.webhooks) submitted.webhooks = webhooks;
  const components = submitted.components;
  if (isRecord(components)) {
    let rewritten: Record<string, unknown> | null = null;
    const edited = (): Record<string, unknown> => (rewritten ??= { ...components });
    const pathItems = pathItemsWithoutServers(components.pathItems, () => true);
    if (pathItems !== components.pathItems) edited().pathItems = pathItems;
    const callbacks = callbacksWithoutServers(components.callbacks);
    if (callbacks !== components.callbacks) edited().callbacks = callbacks;
    if (rewritten !== null) submitted.components = rewritten;
  }
  return submitted;
}
