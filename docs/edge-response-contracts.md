# Edge client response contracts

The Admin API client (`server/src/ferrum-admin/client.ts`) checks the status
code and JSON shape of every Ferrum Edge response before returning data. This
page lists what each call accepts. Error classification in general is in
[`architecture.md` §5.1](architecture.md#51-the-admin-jwt-contract).

## General rules

- **Protocol failures** throw `NexusError` with code `EDGE_PROTOCOL_ERROR`,
  HTTP 502 and `details.kind: "protocol_error"`. Diagnostics hold only the
  upstream status and a fixed reason; never response bytes, redirect locations
  or parser messages.
- **UTF-8.** Successful JSON bodies must be valid UTF-8; decoding fails closed
  rather than replacing malformed bytes inside identities or credentials. Legal
  JSON Unicode escapes keep their normal meaning. Allowed-absence (`404`) and
  tolerated-status checks run before decoding. Prometheus text keeps its own
  decoding.
- **Limits.** JSON responses are capped at 16 MiB, except the egress policy at
  4 MiB. Redirects are not followed.
- **Authoritative reads.** The `200` consumer verification, deployment-snapshot
  and egress-policy responses must carry `Cache-Control: no-store`. An `Age` other
  than `0`, or an `X-Data-Source` other than `database`, is refused too. The
  reason is `non_authoritative_read`.
- **No write retries.** A failed acknowledgement does not show whether a write
  was applied, so writes are never retried.

The contracts were checked against Ferrum Edge commit
`46782aa7d585357297a20cd63bbce5687fed81cb`: the resource handlers in
`src/admin/crud.rs`, the credential/namespace/probe handlers in
`src/admin/mod.rs`, `src/admin/api_specs/handlers.rs`, `src/admin/metrics.rs`,
and the response projections in `src/config/types.rs`. That commit has no
consumer verification, deployment-snapshot or egress-policy endpoint; the rows
for those calls and for the conditional deployment writes describe what the
client checks.

## Per-call contracts

`health`, `live`, `version`, `listNamespaces` and the `consumers`, `proxies` and
`pluginConfigs` `list` reads have no production caller: the portal reads Edge's
health and version through the combined probe, and finds resources by id. They
are kept on purpose as the client's read-only test surface. The connection,
HTTP/1 and protocol suites (`client.connection.test.ts`, `client.http1.test.ts`,
`client.protocol.test.ts`) drive the shared transport, authentication and
response validation through them, and their contracts below stay pinned against
Edge.

| Call                                                | Accepts                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `consumers.get`, `proxies.get`, `pluginConfigs.get` | `200` with a resource of the expected shape, id and namespace. Only `404` returns `null`, and with `confirmedAbsence` only one with Edge's own not-found body; `204`, empty or invalid JSON, JSON `null` and other shapes throw.                                                                                                                     |
| `consumers.getTagged`                               | As `consumers.get`, and `200` needs a strong `ETag` row tag. Without one the read throws `EDGE_ERROR` with `kind: "consumer_tag_missing"`.                                                                                                                                                                                                           |
| `consumers.verification`                            | `200` with a consumer of the expected id and namespace, and a strong `ETag` row tag. A `[REDACTED]` `keyauth` key or `jwt` or `hmac_auth` secret is refused, and so is any `basicauth` `password` field. `404` returns `null` only with Edge's own not-found body.                                                                                   |
| Resource lists, `listNamespaces`                    | `200` with typed `data` entries and consistent `pagination` counters. Only a valid empty page is empty.                                                                                                                                                                                                                                              |
| `consumers.ensure`                                  | `GET` by the derived UUID, then create on `404`. A create `409` reads the derived UUID again and adopts it only for the same username; other errors propagate with no retry. An existing id must match the username.                                                                                                                                 |
| `pluginConfigs.listByProxy`                         | Valid pages of `GET /plugins/config?proxy_id=` (Edge v0.9.7+, which pages and totals the filtered set). Every page is read, up to the 50-page cap.                                                                                                                                                                                                   |
| `apiSpecs.findByProxy`                              | `200` with typed `items` (not `data`), consistent flat counters and matching `proxy_id`. Only a valid empty page returns `null`.                                                                                                                                                                                                                     |
| `apiSpecs.documentByProxy`                          | `200` with a document that has a string `openapi` and an object `paths`. `404` returns `null`.                                                                                                                                                                                                                                                       |
| Resource, spec and namespace create                 | `201` with the resource or spec reference. Empty bodies are invalid. Namespace setup alone tolerates `409`/`501`.                                                                                                                                                                                                                                    |
| Resource and spec replace                           | `200` with the resource or spec reference. Empty bodies are invalid.                                                                                                                                                                                                                                                                                 |
| Credential append, delete by index                  | `200` with a consumer. Delete by index also requires a body.                                                                                                                                                                                                                                                                                         |
| Resource delete, whole credential-type delete       | `204` with no content. Proxy, plugin and spec deletes accept `404` only with Edge's own not-found body; consumer and credential deletes treat `404` as an error.                                                                                                                                                                                     |
| `deployments.snapshot`                              | `200` with a complete snapshot of the portal's namespace: `profile: "deployment-v1"`, with `api_spec_contents`. Its `ETag` must equal the body's `namespace_etag`.                                                                                                                                                                                   |
| `deployments.remove`, `deployments.replace`         | Conditional proxy delete and API-spec replace: `200` for the same `id` with `profile: "deployment-v1"`, `durable: "committed"`, `live: "applied"` and `recovery_cleanup_authorized: true`, an `X-Ferrum-Config-Cursor` of the form `digits:digits` and no `X-Ferrum-Namespace-Unserved: true`. Anything else throws.                                 |
| `health`                                            | `200` or `503` with a health object. A health-shaped `503` means reachable but not ready; anything malformed throws.                                                                                                                                                                                                                                 |
| `live`                                              | `200` with `{"status":"ok"}` or an empty body. `404` is `false`; other bodies and statuses throw.                                                                                                                                                                                                                                                    |
| `version`                                           | `200` with a non-empty `version` string. `404`/`405` return `null` (Edge has no version endpoint), and so does `403`: Edge v0.9.17 answers an unknown global path that way to a token with an `ns` claim. A `403` is logged once per transition, since it can also be a refused credential.                                                          |
| `ensureNamespace` lookup                            | `200` with a namespace object. Only `404` starts creation. Failures are logged and swallowed, because resource writes create namespaces implicitly.                                                                                                                                                                                                  |
| `GET /backend-egress-policy`                        | `200` with a schema 2 policy for the portal's namespace. Any other schema version throws with `reason: "unsupported_egress_policy_schema"`. A malformed data-plane attestation is set aside, not refused.                                                                                                                                            |
| Metrics, combined probe                             | A valid telemetry or health response. Failures become unavailable telemetry or an unreachable probe, never "resource absent". A `401`/`403` on either metrics read is reported as refused, with a generic reason; the operator's detail is logged once per change. A health answer in the minimal tier leaves mode, write state and routing unknown. |

Edge's OpenAPI exposes only `offset`/`limit` on `GET /consumers` and ignores
unknown query keys. The mock Edge (`server/src/test/mock-ferrum-edge.ts`)
rejects unknown filters on both `GET /consumers` and `GET /plugins/config`, so
tests catch accidental reliance on filtering.

## Proxy and plugin bodies

Resource validation keeps unmodelled fields, because Nexus writes whole
resources back with `PUT`.

**Proxy `plugins` must be present.** A proxy response must include a valid
`plugins` association array (`[]` when empty). A missing, `null` or malformed
array fails before the binder builds a replacement body that would drop
existing security associations. Edge always serializes it. Nullable
`listen_path` on non-HTTP proxies and unrelated fields are accepted. On the
write side, Edge's `PUT` preserves associations when `plugins` is omitted and
clears them when it is an explicit `[]`.

**Plugin `config` may be `null`** on Edge for plugins without settings;
response and write types accept it. Binder attach, proxy-rebuild restore and
rollback preserve an operator's `null` config. Composed `EdgePluginSettings`
stay object-only: optional-plugin reconciliation uses a separate `null`
argument to mean removal, while restores write the saved config directly. The
palette reads its settings from Nexus storage, and the publishing spec filter
passes Edge configs through unchanged.

Consumer credential types that Edge's response projection hides need not
appear in the `credentials` map.

## API-spec errors

API-spec error bodies follow Edge's `ApiSpecParseError` shape: `error` is the
category, string `details` the explanation, and `code` the machine-readable
discriminant. Validation failures carry `failures[]` with `resource_type` and
`errors[]` instead.

For `POST`/`PUT` API-spec writes other than the conditional
`deployments.replace`, a 4xx `Spec parse failed` or `Spec validation failed`
(other than `401`/`403`) becomes
`400 EDGE_REJECTED_SPEC`. The public message includes the string `details` and
each resource's first error, within 500 characters. When Edge supplies a `code`,
`gateway_code` returns it, bounded separately. The full parsed body goes to the
server log only (bounded by the 16 MiB response limit).

## Error content in the log and the answer

`classify()` in `server/src/ferrum-admin/client.ts` decides which error a refused
JSON call throws and, unless the calling code logs it, what is logged. The
Prometheus scrape (`GET /metrics`) is not a JSON call: when it is refused, its
telemetry is unavailable, and no text from Edge is logged or returned.

An ordinary refused call logs its method, path and status, and Edge's `error` and
`reason`; an API-spec write also logs the parsed body. The caller gets a fixed
message and the status. Text from Edge, when it sends any, is added in these cases:

- `400`, `409` or `422`: the `error`, in `details.gateway_message`, trimmed to 500
  characters. It judges the body built from the caller's own request.
- A refused API spec: the fields [above](#api-spec-errors).
- An ordinary write answered `503` with `applied: false`: the `reason`, in
  `details.reason`. The write is stored but not live yet.

A `403` from `GET /version` and a refused metrics read are logged by the code that
made the call, once per change.

These calls log only the method, path and status, and return no text from Edge:

- non-GET `/consumers` writes, which can carry show-once credential material;
- the consumer verification read;
- `GET /deployment-snapshot` and `GET /backend-egress-policy`;
- the conditional deployment writes `deployments.remove` and
  `deployments.replace`.

The client returns fixed classifications and safe status details, including a
fixed kind for the `applied: false` and uncertain-503 cases. A refused
conditional replace is one of these fixed errors, never `EDGE_REJECTED_SPEC`.

## Upload limits

The upload validator applies the 2,000-character upstream URL limit to
expanded server URLs as well, leaving headroom below Edge's 2,048-character
backend path limit. Specs are limited to 200 levels of object/array nesting,
checked iteratively for both JSON and YAML before anything is stored or sent to
the gateway. Request serialization failures map to `INTERNAL`, outside the
transport error handling.

## Tests

- `server/src/ferrum-admin/client.protocol.test.ts` — the socket-level response
  matrix.
- `server/src/ferrum-admin/client.test.ts` — binder restore and rollback of
  `null` configs over HTTP, and a relay that drops `plugins` from a stored proxy
  to prove association fails before any proxy `PUT` and succeeds on a complete
  read.
- `server/src/test/gateway-protocol-teardown.test.ts` — pending work and
  recovery through the teardown service and worker.
