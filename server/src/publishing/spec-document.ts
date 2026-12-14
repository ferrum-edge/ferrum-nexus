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

import { OPENAPI_OPERATION_METHODS, type SpecEnforcementLevel } from '@ferrum-nexus/shared';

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

/** Most Path Item `$ref` hops followed from one `paths` entry. */
const MAX_PATH_ITEM_HOPS = 16;

/**
 * Whether Edge's importer would re-enter a reference it is expanding: a
 * recursive schema (`Category.children.items` → `Category`), a chain of
 * components that loops, or a reference to an ancestor of itself, reachable
 * from what the importer expands. Edge refuses exactly that
 * (`SchemaReferenceCycle`), whatever the enforcement level.
 *
 * The importer expands, for each Path Item under `paths` (through its
 * `$ref`s), the Path Item's `parameters` and each operation's `parameters`,
 * `requestBody` and `responses`. The walk starts there and nowhere else, so a
 * loop in a component no operation reaches (which Edge has always accepted)
 * leaves the answer `false`, and a document deployed before this check is
 * submitted exactly as it was. From those roots it follows every member and
 * every same-document `$ref`, resolved as Edge resolves one: the fragment
 * percent-decoded before it is split into a JSON pointer, `#` the document,
 * and `#name` an OpenAPI 3.1 `$anchor`.
 *
 * One iterative depth-first walk, each node visited once: linear in the
 * document, and no nesting depth reaches the stack. Members alone never loop
 * (a YAML alias cycle is refused on upload), so a loop is a reference
 * re-entering a node still open on the walk.
 */
export function hasOperationReferenceCycle(document: Record<string, unknown>): boolean {
  let anchors: Map<string, object> | null = null;
  const anchorTargets = (): Map<string, object> => {
    if (anchors) return anchors;
    const found = new Map<string, object>();
    const seen = new Set<object>();
    const pending: unknown[] = [document];
    while (pending.length > 0) {
      const node = pending.pop();
      if (typeof node !== 'object' || node === null || seen.has(node)) continue;
      seen.add(node);
      if (!Array.isArray(node)) {
        const anchor = ownMember(node, '$anchor');
        if (typeof anchor === 'string' && !found.has(anchor)) found.set(anchor, node);
      }
      pending.push(...(Array.isArray(node) ? node : Object.values(node)));
    }
    anchors = found;
    return found;
  };
  const resolve = (ref: string): unknown => {
    if (!ref.startsWith('#')) return undefined;
    let fragment: string;
    try {
      fragment = decodeURIComponent(ref.slice(1));
    } catch {
      return undefined;
    }
    if (fragment === '') return document;
    if (!fragment.startsWith('/')) return anchorTargets().get(fragment);
    let node: unknown = document;
    for (const token of fragment.slice(1).split('/')) {
      if (typeof node !== 'object' || node === null) return undefined;
      node = ownMember(node, token.replace(TILDE_ONE, '/').replace(TILDE_ZERO, '~'));
    }
    return node;
  };
  const successors = (node: object): unknown[] => {
    if (Array.isArray(node)) return node;
    const members = Object.values(node);
    const ref = ownMember(node, '$ref');
    if (typeof ref !== 'string') return members;
    const target = resolve(ref);
    return typeof target === 'object' && target !== null ? [...members, target] : members;
  };

  // What the importer expands, through each path's Path Item references.
  const roots: unknown[] = [];
  const paths = ownMember(document, 'paths');
  if (isRecord(paths)) {
    for (const [template, entry] of Object.entries(paths)) {
      if (template.startsWith('x-')) continue;
      let item: unknown = entry;
      const visited = new Set<unknown>();
      for (
        let hop = 0;
        isRecord(item) && !visited.has(item) && hop < MAX_PATH_ITEM_HOPS;
        hop += 1
      ) {
        visited.add(item);
        roots.push(ownMember(item, 'parameters'));
        for (const method of OPENAPI_OPERATION_KEYS) {
          const operation = ownMember(item, method);
          if (!isRecord(operation)) continue;
          roots.push(
            ownMember(operation, 'parameters'),
            ownMember(operation, 'requestBody'),
            ownMember(operation, 'responses'),
          );
        }
        const ref = ownMember(item, '$ref');
        item = typeof ref === 'string' ? resolve(ref) : undefined;
      }
    }
  }

  const OPEN = 1;
  const DONE = 2;
  const state = new Map<object, typeof OPEN | typeof DONE>();
  const stack: { node: object; next: unknown[]; index: number }[] = [];
  for (const root of roots) {
    if (typeof root !== 'object' || root === null || state.has(root)) continue;
    state.set(root, OPEN);
    stack.push({ node: root, next: successors(root), index: 0 });
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.index >= frame.next.length) {
        state.set(frame.node, DONE);
        stack.pop();
        continue;
      }
      const child = frame.next[frame.index];
      frame.index += 1;
      if (typeof child !== 'object' || child === null) continue;
      const seen = state.get(child);
      if (seen === OPEN) return true;
      if (seen === DONE) continue;
      state.set(child, OPEN);
      stack.push({ node: child, next: successors(child), index: 0 });
    }
  }
  return false;
}

/**
 * The provider's document reduced to what `routes` enforcement reads: which
 * methods each path template has. Every operation becomes a stub with one
 * `default` response, keeping only its `callbacks` (stubbed the same way,
 * since a path may be a `$ref` to a callback's Path Item); Path Item
 * `parameters` go, and so does every `components` member but `pathItems` and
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
          Object.entries(item)
            .filter(([key]) => key !== 'parameters')
            .map(([key, value]) => [
              key,
              operations.has(key) && isRecord(value) ? stubOperation(value) : value,
            ]),
        )
      : item;
  // Only the Paths Object has `x-` extensions among its entries; a webhook or
  // a component may be named `x-anything`.
  const stubPaths = (paths: unknown): unknown =>
    mapValues(paths, (key, item) => (key.startsWith('x-') ? item : stubItem(item)));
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
      if (key === 'paths') return [[key, stubPaths(value)]];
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
