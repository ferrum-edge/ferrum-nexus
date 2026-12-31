# Operations

Deployment reference for Ferrum Nexus (current release: `v1.7.0`): configuration, databases and upgrades, containers,
TLS, backup and restore, key rotation, the email outbox, scaling limits, health
checks, metrics and gateway recovery.

- Architecture background: [`architecture.md`](architecture.md)
- Security posture: [`security.md`](security.md)
- First-run walkthrough: [`getting-started.md`](getting-started.md)

---

## 1. Environment variables

[`server/src/config/index.ts`](../server/src/config/index.ts) is the only reader
of the server's environment. It validates everything with zod at startup; on any
invalid value the process prints every problem and exits non-zero. The repo-root
[`.env.example`](../.env.example) lists the same variables with the same
defaults.

General rules:

- Booleans accept `1`/`true`/`yes`/`on` and `0`/`false`/`no`/`off`.
- An empty value means "unset", so `FOO=` in an env file gives you the default.
- Integers must be plain decimal digits within the stated range.

**Where the environment comes from.** The server and the CLIs (`npm run dev`,
`npm run migrate`, `npm run rotate-secret-key`) read a `.env` file from the
working directory or its parent. Workspace scripts run from `server/`, so the
repo-root `.env` is found either way. The real process environment is layered
**over** the file: an exported variable, or one set by a container runtime,
always wins. The path of the file is logged at startup; its contents never are.
A relative `NEXUS_SQLITE_PATH` resolves from `server/`.

**Environment overriding `.env`.** If `FERRUM_NAMESPACE` or `FERRUM_ADMIN_URL`
is set in the process environment to a different value than `.env`, startup
prints a banner naming the variable, both values and which one won:

```
============================================================================
ENVIRONMENT OVERRIDES .env: the exported value wins, not the file.

    FERRUM_NAMESPACE
        /srv/nexus/.env: nexus
        environment:  ferrum-foundry-demo   <-- wins
…
```

Outside production (`NEXUS_ENV` other than `production`) the server then
**refuses to start**, because a leftover `export` silently redirects every
publish. Fix it by `unset`ting the variable, by editing `.env` to agree, or, if
the override is deliberate, by setting `NEXUS_ALLOW_ENV_OVERRIDE=true`. In
production it only warns: the orchestrator's environment is the configuration
there.

**Vite dev server only.** The SPA half of `npm run dev` also reads the repo-root
`.env`. These variables are not part of the server schema and do nothing in a
production image:

| Variable                 | Default                   | Notes                                                                                                                                                                                       |
| ------------------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXUS_WEB_PORT`         | `5173`                    | Vite listen port, 1–65535. Alias `VITE_DEV_PORT` (ignored when `NEXUS_WEB_PORT` is set). A taken port fails startup (`strictPort`).                                                         |
| `NEXUS_API_PROXY_TARGET` | derived from `NEXUS_PORT` | Absolute `http(s)` origin for the `/api` proxy (no path, query, credentials or fragment). Default `http://<NEXUS_HOST>:<NEXUS_PORT>`, with wildcard binds (`0.0.0.0`, `::`) as `127.0.0.1`. |

See the README for a two-stack example.

### Required

| Variable                  | Notes                                                                                                                                                                                                                                               |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXUS_SECRET_KEY`        | At least 32 characters. Master secret: the settings-encryption key and the session-token HMAC key are HKDF-derived from it. Generate with `openssl rand -hex 32`. Change it only with the rotation procedure in [§7](#7-rotating-nexus_secret_key). |
| `FERRUM_ADMIN_JWT_SECRET` | At least 32 characters. Must equal the gateway's `FERRUM_ADMIN_JWT_SECRET`.                                                                                                                                                                         |

### Server

| Variable                                     | Default                               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXUS_ENV`                                  | from `NODE_ENV`, else `development`   | `development` \| `test` \| `production`. `test` turns rate limiting off and quietens the logger.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `NODE_ENV`                                   | —                                     | Read only when `NEXUS_ENV` is unset; only `production` and `test` are honoured.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `NEXUS_HOST`                                 | `127.0.0.1`                           | Bind address. Use `0.0.0.0` in a container.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `NEXUS_PORT`                                 | `8787`                                | 0–65535.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `NEXUS_PUBLIC_URL`                           | `http://127.0.0.1:5173`               | Public origin of the portal, used for links in email. Absolute `http(s)` URL with no credentials, query or fragment; a trailing slash is stripped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `NEXUS_TRUSTED_PROXIES`                      | _(unset)_                             | Which proxies may set `X-Forwarded-For`. Unset trusts none, so `request.ip` is the socket address. Either a hop count `1`–`32` counted from the right of the header, or a comma-separated list of IPs/CIDRs (IPv4 prefix 1–32, IPv6 prefix 1–128) and the keywords `loopback`, `linklocal`, `uniquelocal`. Invalid entries fail startup. See [§4](#4-running-behind-tls-and-a-reverse-proxy).                                                                                                                                                                                                                                                                                                                                                                                                     |
| `NEXUS_TRUST_PROXY`                          | `false`                               | Deprecated. `true` means `NEXUS_TRUSTED_PROXIES=1`. Does not affect cookies or HSTS.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `NEXUS_COOKIE_SECURE`                        | `true` unless `NEXUS_ENV=development` | Marks `nexus_session` and `nexus_csrf` `Secure` and enables HSTS. Set `false` only when serving plain `http://`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `NEXUS_LOG_LEVEL`                            | `info`                                | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `NEXUS_SESSION_TTL`                          | `43200` (12 h)                        | Sliding session idle lifetime in seconds, 60 – 2 592 000.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `NEXUS_SESSION_MAX_AGE`                      | `0` (7 d, or the TTL if longer)       | Absolute session lifetime in seconds, measured from sign-in, 0 - 31536000. Sliding expiry never extends a session past it, so activity cannot keep a session alive forever. `0` or unset means 604800 (7 days), or `NEXUS_SESSION_TTL` when that is longer; an explicit value below `NEXUS_SESSION_TTL` is refused at startup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `NEXUS_CAPTCHA_ENFORCEMENT`                  | `enforced`                            | `enforced` \| `disabled`. The CAPTCHA break-glass switch; not settable through the API, and `0`/`false` are rejected. See [Recovering a portal locked out by CAPTCHA](#recovering-a-portal-locked-out-by-captcha).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `NEXUS_RATE_LIMIT_ENABLED`                   | `true`                                | Installs the per-route rate limiters listed under [Abuse controls](#abuse-controls). Forced off when `NEXUS_ENV=test`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `NEXUS_HEALTH_CACHE_MS`                      | `5000`                                | How long `/api/health` and `/api/health/edge` reuse a dependency probe, 0–60000. `0` disables the cache. See [§9](#9-health-checks).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `NEXUS_HEALTH_PROBE_TIMEOUT_MS`              | `1500`                                | Deadline for the health route's Edge calls and its database probe, 100–5000, independent of `FERRUM_ADMIN_TIMEOUT_MS`. A database that does not answer in time reads `down` (`503`). Capped so it fits inside the image's 10-second healthcheck; if you override the orchestrator's probe timeout, keep it well above this.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `NEXUS_BRANDING_CACHE_MS`                    | `5000`                                | How long `GET /api/branding` reuses its payload, and email templates their `portal_name`, 0–60000. `0` disables the cache. See [Branding](#branding).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `NEXUS_MAX_APIS_PER_OWNER`                   | `50`                                  | APIs one account may own, 0–100 000; `0` disables. See [Abuse controls](#abuse-controls).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `NEXUS_MAX_APPLICATIONS_PER_OWNER`           | `20`                                  | Application identities (each one a gateway consumer) one account may own, 0–100 000; `0` disables. Exceeding it is `429 QUOTA_EXCEEDED`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `NEXUS_SPEC_HISTORY_LIMIT`                   | `10`                                  | Historical spec revisions kept per API on top of the current one, 1–10 000.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `NEXUS_MAX_MESSAGES_PER_USER_PER_DAY`        | `200`                                 | Messages per account per rolling 24 h, 0–1 000 000; `0` disables. See [Messaging](#messaging).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `NEXUS_MAX_ACCESS_REQUESTS_PER_USER_PER_DAY` | `20`                                  | Access requests per account per rolling 24 h, 0–1 000 000; `0` disables. See [Access requests](#access-requests).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `NEXUS_MAX_BROADCAST_RECIPIENTS`             | `5000`                                | Recipients per god-mode broadcast, 0–1 000 000; `0` disables.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `NEXUS_MAX_BROADCASTS_PER_DAY`               | `20`                                  | Broadcasts per administrator per rolling 24 h, 0–100 000; `0` disables.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `NEXUS_MAX_MASS_EMAIL_RECIPIENTS`            | `5000`                                | Recipients per mass-email campaign, 0–1 000 000; `0` disables. See [A mass-email campaign is recorded, then queued in chunks](#a-mass-email-campaign-is-recorded-then-queued-in-chunks).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `NEXUS_MAX_MASS_EMAIL_BYTES`                 | `67108864`                            | Rendered bytes per mass-email campaign (an upper bound on one message, HTML escaping included, × recipients), 0–17 179 869 184; `0` disables. Default 64 MiB.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `NEXUS_MAX_MASS_EMAILS_PER_DAY`              | `5`                                   | Mass-email campaigns per administrator per rolling 24 h, 0–100 000; `0` disables. A retry with the same `idempotency_key`, content and audience is not counted again; the same key with anything else is `409 CONFLICT`. Security mail has claim priority; this cap still bounds campaign storage.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `NEXUS_ALLOW_PRIVATE_UPSTREAMS`              | `false`                               | Whether an API upstream may be loopback, private (RFC 1918, CGNAT, link-local) or a `.local`/`.internal`/`.localhost`/`.home.arpa` name. At `false` Nexus also resolves every other upstream hostname and refuses it if any answer is private or the name does not resolve, so **the Nexus process needs public DNS**. Refusals are `400 SPEC_INVALID`. Set `true` for internal-only portals and local development. See [`security.md`](security.md#1-threat-model).                                                                                                                                                                                                                                                                                                                              |
| `NEXUS_EXPECTED_DATA_PLANES`                 | _(unset)_                             | Control-plane/data-plane pairings only: the number of running data-plane processes (replicas or pods) for the namespace across every control plane, a positive integer up to 1 000 000 (anything else refuses startup). Each Edge data-plane process reports its own random `node_id` for its lifetime, even when replicas share one CP/DP secret. A control plane's data-plane attestation proves public-only egress only while at least this many distinct `node_id`s are connected to the control plane Nexus reads and every one attests it, counting a `node_id` only once it has been listed long enough that a restarted data plane cannot count twice. Unset, an attestation never proves it. See [CP/DP pairings and data-plane attestation](#cpdp-pairings-and-data-plane-attestation). |
| `NEXUS_ALLOW_ENV_OVERRIDE`                   | `false`                               | Allow the process environment to override `.env` for `FERRUM_NAMESPACE`/`FERRUM_ADMIN_URL` outside production (see above). No effect in production.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `NEXUS_WEB_DIST`                             | _(unset)_                             | Directory of the built SPA. Nexus uses the first of this, `../../web/dist` relative to the server, and `./web/dist` under the working directory that contains an `index.html`; with none, only the API is served.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `NEXUS_BOOTSTRAP_TOKEN`                      | _(unset)_                             | Token the founding registration must present. At least 16 characters. When unset, each process generates one. Set it for any multi-instance deployment. See [First run](#first-run-and-the-bootstrap-token).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `NEXUS_GATEWAY_RECONCILE_INTERVAL_MS`        | `900000` (15 min)                     | How often Nexus checks that the gateway still holds the consumer and proxy ids it stored, 0 – 86 400 000. A positive interval also runs a pass at startup. `0` disables both the startup pass and the timer: `edge.reconciliation.status` then stays `unknown` until an on-demand pass (`POST /api/admin/gateway/reconcile`, or `POST /api/admin/gateway/repair`, which scans first). See [§13](#13-retargeting-or-rebuilding-ferrum-edge).                                                                                                                                                                                                                                                                                                                                                       |
| `NEXUS_GATEWAY_RECONCILE_SAMPLE`             | `200`                                 | Most stored references of each kind one pass checks, newest first, 1–100 000. A pass that leaves references unchecked reports `complete: false`. The gateway repair ignores the bound and checks every reference ([§13](#13-retargeting-or-rebuilding-ferrum-edge)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### Database

| Variable                    | Default               | Notes                                                                         |
| --------------------------- | --------------------- | ----------------------------------------------------------------------------- |
| `NEXUS_DB_DRIVER`           | `sqlite`              | `sqlite` \| `postgres` \| `mysql` \| `mongodb`.                               |
| `NEXUS_DB_URL`              | _(empty)_             | Required for every driver except `sqlite`.                                    |
| `NEXUS_SQLITE_PATH`         | `./data/nexus.sqlite` | SQLite only. `:memory:` is honoured (tests). The parent directory is created. |
| `NEXUS_DB_ALLOW_STANDALONE` | `false`               | MongoDB only. Not for production; see [MongoDB](#mongodb).                    |

### Ferrum Edge integration

| Variable                             | Default                 | Notes                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FERRUM_ADMIN_URL`                   | `http://127.0.0.1:9000` | Base URL of the gateway's **Admin** API. `http://` to a non-loopback host is refused unless `FERRUM_ADMIN_ALLOW_INSECURE_HTTP=true`.                                                                                                                                                    |
| `FERRUM_ADMIN_JWT_TTL`               | `60`                    | Admin JWT lifetime in seconds, 5–3600.                                                                                                                                                                                                                                                  |
| `FERRUM_ADMIN_JWT_ISSUER`            | `ferrum-edge`           | The `iss` claim. Must equal the gateway's configured issuer.                                                                                                                                                                                                                            |
| `FERRUM_ADMIN_JWT_AUDIENCE`          | _(unset)_               | Set only if the gateway configures an audience; otherwise `aud` is omitted.                                                                                                                                                                                                             |
| `FERRUM_METRICS_BEARER_TOKEN`        | _(unset)_               | The gateway's own `FERRUM_METRICS_BEARER_TOKEN` (at least 32 characters). Presented on `GET /metrics` instead of the admin JWT, which Edge v0.9.17 and later refuse there. See [Namespace-bounded admin tokens](#namespace-bounded-admin-tokens-ferrum-edge-v0917).                     |
| `FERRUM_ADMIN_FLEET_READ_JWT_SECRET` | _(unset)_               | Optional separate key for `GET /admin/metrics` only: `viewer` tokens without an `ns` claim. Set it to the gateway's `FERRUM_ADMIN_JWT_VIEWER_SECRET`; never `FERRUM_ADMIN_JWT_SECRET` (refused). **A fleet-wide read credential**; see the trade-off below.                             |
| `FERRUM_NAMESPACE`                   | `nexus`                 | Namespace Nexus manages, sent as `X-Ferrum-Namespace` and as the `ns` claim. Must match `^[a-zA-Z0-9][a-zA-Z0-9._-]*$`, at most 128 characters. Also the first segment of every listen path (`/<namespace>/<slug>`). See [Namespace routability](#namespace-routability).               |
| `FERRUM_GATEWAY_PUBLIC_URL`          | _(unset)_               | Public origin of the gateway's **proxy listener**, used for each API's `invoke_url`. The `gateway.public_url` admin setting overrides it; with neither, `invoke_url` is `null`.                                                                                                         |
| `FERRUM_ADMIN_CA_FILE`               | _(unset)_               | PEM CA bundle for a TLS Admin API. An unreadable file fails startup.                                                                                                                                                                                                                    |
| `FERRUM_ADMIN_ALLOW_INSECURE_HTTP`   | `false`                 | Allows plaintext `http://` to a non-loopback Admin API. For container-network-only traffic.                                                                                                                                                                                             |
| `FERRUM_ADMIN_TIMEOUT_MS`            | `5000`                  | Per-request deadline for Admin API calls, 250–60000.                                                                                                                                                                                                                                    |
| `FERRUM_MAX_CREDENTIALS_PER_TYPE`    | `2`                     | 1–10. Set it to the gateway's own value. Above 1, a rotation with room below the cap appends the new credential before deleting the old one in the same operation: the consumer is never without one, but the old value stops working at once. At the cap it deletes the old one first. |
| `FERRUM_RATE_LIMIT_SYNC_MODE`        | `local`                 | `local` \| `redis`. Where Edge keeps consumer-quota counters (see below).                                                                                                                                                                                                               |
| `FERRUM_RATE_LIMIT_REDIS_URL`        | _(unset)_               | Required when the mode is `redis`. Whenever it is set, even in `local` mode where it is not used, it must be a `redis://` or `rediss://` URL, or startup is refused.                                                                                                                    |
| `FERRUM_RATE_LIMIT_REDIS_TLS`        | `false`                 | Use TLS for a `redis://` endpoint (`rediss://` already implies it). Edge verifies it with its own `FERRUM_TLS_CA_BUNDLE_PATH`.                                                                                                                                                          |

> **Consumer quotas are enforced per gateway process by default.** Edge's
> `rate_limiting` plugin keeps counters in process memory unless its config
> names a Redis endpoint, so **N** data-plane replicas allow **N ×** the quota a
> provider set. With `FERRUM_RATE_LIMIT_SYNC_MODE=redis`, Nexus writes
> `sync_mode`, `redis_url` and `redis_tls` into every `rate_limiting` config so
> all replicas share one counter.
>
> Changing these variables does not touch existing configs. Re-saving an
> unchanged rate limit does not migrate them either; follow
> [Changing the quota sync mode on a live portal](#changing-the-quota-sync-mode-on-a-live-portal).

#### Changing the quota sync mode on a live portal

Three kinds of gateway config carry the sync settings in `redis` mode, and none
of them is rewritten just because the variables changed:

| Config                                                                | Redis keys Nexus writes                                                                                            | When Nexus rewrites it                                                                                                                     |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| The API's quota (`rate_limiting`, role `rate_limit`)                  | `sync_mode`, `redis_url`, `redis_tls`                                                                              | Only when the quota **changes**. It writes its keys over the live config and keeps every other key, so it never removes Redis keys (#150). |
| The MCP tool budget (`rate_limiting`, `<proxy_id>-nexus-tool-budget`) | `sync_mode`, `redis_url`, `redis_tls`, `redis_failure_policy: fail_closed`, `redis_key_prefix: nexus:<api_id>:mcp` | When the API's agent plugins are rewritten. The config is replaced whole, so it then matches the current mode.                             |
| `request_deduplication` palette configs                               | `sync_mode`, `redis_url`, `redis_tls`                                                                              | When the provider saves that plugin. The config is replaced whole, so it then matches the current mode.                                    |

A `PATCH /api/apis/:id` (or a Settings-tab save) whose `rate_limit` equals the
stored one is deliberately a no-op on the gateway. For `local` → `redis` or a
new Redis URL or TLS setting, a provider can migrate a quota by changing it and
setting it back (it runs briefly at the intermediate limit). Nothing a provider
saves removes Redis keys from a quota, so `redis` → `local` always needs the
edit below for quotas. Tool budgets and deduplication configs can instead wait
for the next rewrite in the table, but keep their old mode until then.

**Edit each config on Edge.** Read it, change only the Redis keys in `config`,
and `PUT` the whole resource back, keeping `enabled`, `trigger`,
`priority_override` and every other key as they were:

- **To `redis`, or to a new endpoint:** set the keys in the table to the values
  of the new variables. Separate `redis_username` and `redis_password` keys
  override credentials in `redis_url`, so update or remove any that an operator
  set for the old server.
- **To `local`:** remove `sync_mode` and **every** `redis_*` key, including ones
  an operator added (`redis_key_prefix`, pool, timeout and credential settings),
  and on `request_deduplication` also `on_redis_unavailable`. Edge refuses those
  keys outside Redis mode.

```sql
-- Quotas Nexus owns (MongoDB: the api_gateway_plugins collection).
SELECT api_id, ferrum_plugin_config_id
  FROM api_gateway_plugins
  WHERE role = 'rate_limit' AND ferrum_plugin_config_id IS NOT NULL;
-- Deduplication configs (MongoDB: the api_plugins collection).
SELECT api_id, ferrum_plugin_config_id
  FROM api_plugins
  WHERE plugin_name = 'request_deduplication' AND ferrum_plugin_config_id IS NOT NULL;
-- Tool budgets: the config id is <ferrum_proxy_id>-nexus-tool-budget; a 404
-- means the API has no agent tools.
SELECT id, ferrum_proxy_id FROM apis WHERE ferrum_proxy_id IS NOT NULL;
```

```bash
# The config can hold Redis credentials: keep the copy private and remove it.
CONFIG_JSON=$(umask 077 && mktemp) CONFIG_OUT=$(umask 077 && mktemp)
# Keep the config's ETag: the write below is refused if anyone changed it since.
ETAG=$(curl -sS -D - -o "$CONFIG_JSON" -H "Authorization: Bearer $ADMIN_JWT" \
  -H "X-Ferrum-Namespace: $FERRUM_NAMESPACE" "$FERRUM_ADMIN_URL/plugins/config/$CONFIG_ID" |
  awk 'tolower($1)=="etag:"{print $2}' | tr -d '\r')
[ -n "$ETAG" ] || echo 'No ETag: check the GET and the token before writing.'
# Edit "$CONFIG_JSON", then write it back. PROXY_ID: the API's ferrum_proxy_id
# (for a tool budget, the prefix of the config id). The response echoes the
# config, credentials included, so it goes to a private file as well.
curl -sS -X PUT -H "Authorization: Bearer $ADMIN_JWT" -H "X-Ferrum-Namespace: $FERRUM_NAMESPACE" \
  -H "If-Match: $ETAG" -H 'content-type: application/json' --data @"$CONFIG_JSON" -o "$CONFIG_OUT" \
  -w '%{http_code}\n' "$FERRUM_ADMIN_URL/plugins/config/$CONFIG_ID?expected_proxy_ids=$PROXY_ID"
# Not 200? The error is in "$CONFIG_OUT".
rm -f "$CONFIG_JSON" "$CONFIG_OUT"
```

The `PUT` replaces the whole config with your copy. The `If-Match` header makes
Edge refuse it with `412` and write nothing if the config changed after your
`GET` (for example, a provider saved the API), so a concurrent save is never
overwritten: read the config again, reapply your edit and retry. The admin token
must be a writing token, since Edge issues no `ETag` to a viewer token; an
empty `$ETAG` means the `GET` failed or gave none, so stop rather than send the
`PUT` without it.

Edge requires `expected_proxy_ids` on every `PUT` or `DELETE` of a plugin
config, and refuses the write without it (`400`, "expected_proxy_ids query
parameter is required"). List every proxy that references the config,
comma-separated: normally just the API's proxy. A `412` whose error names a
referencing proxy you did not list is this check, not the `If-Match` one. Find out why that proxy uses the config before retrying
with it listed: listing a proxy accepts what the write does to that proxy's use
of the config, and on a `DELETE` every listed proxy loses the plugin. The same
applies whenever this guide asks you to fix or delete a plugin config on Edge by
hand.

**Verify** by reading each config again: in `redis` mode `config.sync_mode` is
`redis` with the intended `redis_url` and `redis_tls` (and, on a tool budget,
`redis_failure_policy: fail_closed`); after moving to `local`, no `sync_mode`
or `redis_*` key is left. Check that `enabled`, `trigger` and
`priority_override` did not change. A readable config does not prove Redis
accepts the connection: after a Redis change, confirm that the quota's keys
appear on the new server, or that requests through two replicas draw on one
budget.

#### Connection pooling and the gateway's idle bound

Nexus reuses keep-alive connections to the Admin API. Edge closes idle admin
connections after `FERRUM_HTTP_HEADER_READ_TIMEOUT_SECONDS` (10 s by default),
so the client gives up on idle sockets first. These constants live in
[`server/src/ferrum-admin/client.ts`](../server/src/ferrum-admin/client.ts) and
are not configurable:

| Setting                     | Value | Meaning                                                              |
| --------------------------- | ----- | -------------------------------------------------------------------- |
| `keepAliveTimeout`          | 4 s   | Idle lifetime of a pooled socket.                                    |
| `keepAliveMaxTimeout`       | 8 s   | Ceiling on a longer lifetime the gateway advertises in `Keep-Alive`. |
| `keepAliveTimeoutThreshold` | 2 s   | Subtracted from such a hint before it is used.                       |

If a proxy in front of Edge, or a lower gateway timeout, still closes a socket
as it is reused, a **read** is retried once on a fresh connection:

- only `GET`/`HEAD`, and only if no response byte had arrived. Writes are never
  replayed.
- only for a socket-level close (`UND_ERR_SOCKET`, `ECONNRESET`, `EPIPE`).
  Refused connections, DNS or TLS failures and timeouts fail at once as
  `EDGE_UNAVAILABLE`.
- within the original deadline (`FERRUM_ADMIN_TIMEOUT_MS`, or
  `NEXUS_HEALTH_PROBE_TIMEOUT_MS` for the health probe).

Each recovered reset still logs `Ferrum Edge Admin API closed a pooled
connection; retrying the read on a fresh one` at `warn`.

#### Set on the gateway, not on Nexus

| Variable (on Ferrum Edge)       | Notes                                                                                                                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FERRUM_ADMIN_JWT_SECRET`       | Must equal Nexus's value. A mismatch makes every Admin API call fail (`502 EDGE_ERROR`, "The gateway rejected the Nexus admin credentials"), and admin health says so.           |
| `FERRUM_BASIC_AUTH_HMAC_SECRET` | At least 32 bytes. **Required before any `basic_auth` API is published**; without it the publish fails with `EDGE_ERROR` and the gateway's message in `details.gateway_message`. |

#### Multi-tenant gateways (`FERRUM_ADMIN_REQUIRE_NAMESPACE_CLAIM`)

Every admin JWT Nexus mints carries `ns` set to `FERRUM_NAMESPACE`. A gateway
started with `FERRUM_ADMIN_REQUIRE_NAMESPACE_CLAIM=true` (the right setting for a
control plane shared by several tenants) only accepts tokens whose `ns` covers
the requested namespace. Nexus works with or without the flag; make sure the
gateway grants this portal its `FERRUM_NAMESPACE`.

#### Namespace-bounded admin tokens (Ferrum Edge v0.9.17)

From Ferrum Edge v0.9.17
([ferrum-edge#6095](https://github.com/ferrum-edge/ferrum-edge/issues/6095)),
an admin JWT that carries an `ns` claim is a tenant credential whether or not
`FERRUM_ADMIN_REQUIRE_NAMESPACE_CLAIM` is set. It reaches the namespace-scoped
routes and a short allowlist: `/health`, `/status`, `/live`, `/overload`,
`GET /plugins`, the namespace registry and the diagnostic reference lookup.
Every other global route answers `403`. Nexus keeps the claim, because a
claim-less token signed with `FERRUM_ADMIN_JWT_SECRET` has authority over the
whole fleet. Everything the portal writes is namespace-scoped and keeps working.
The fleet-global reads are affected like this:

| Read                         | Used for                                     | On Edge v0.9.17 and later, with no extra setting                                                                                                           | To restore it                                                                                                        |
| ---------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `GET /metrics`               | Usage card request counts and latency        | `403`. The card shows "Gateway metrics are unavailable" with the reason; `unavailable_code` is `refused`.                                                  | `FERRUM_METRICS_BEARER_TOKEN`, equal to the gateway's own value. Allowlisting the portal's IP does not help (below). |
| `GET /admin/metrics`         | Usage card circuit breakers, ejected targets | `403`. `backend.status` is `unavailable` with the reason; it never reads as "no circuit breaker".                                                          | Optional `FERRUM_ADMIN_FLEET_READ_JWT_SECRET` (see below).                                                           |
| `GET /health`                | `/api/health`, namespace routability         | The bounded tenant tier: `mode`, `admin_writes_enabled` and the `namespace` block, with `active: null` when the claim does not cover the active namespace. | Nothing to set.                                                                                                      |
| `GET /namespaces`            | Not used by the portal                       | Lists only `FERRUM_NAMESPACE`.                                                                                                                             | Nothing to set.                                                                                                      |
| `GET /version` (not on Edge) | Best-effort version probe                    | `403` instead of `404`; still reads as no version.                                                                                                         | Nothing to set.                                                                                                      |

Neither setting was needed against Ferrum Edge v0.9.15, where the admin JWT
still read both metrics endpoints; each is used as soon as it is set. On Edge
v0.9.17 and later — including Edge `v1.7.0`,
which `v1.7.0` pins in [`release/compatibility.env`](../release/compatibility.env) —
set `FERRUM_METRICS_BEARER_TOKEN` or the Usage card reports its counts
unavailable.

Adding the portal's IP to the gateway's `FERRUM_METRICS_ALLOWED_CIDRS` does not
restore `GET /metrics`. Nexus always presents a credential on the scrape, its
namespace-scoped admin JWT when no bearer token is set, and Edge v0.9.17 and
later refuse that JWT from an allowlisted address too. Set the bearer token
instead.

**The metrics bearer token is a fleet-wide observability credential; treat it
as one.** It is the gateway's own `FERRUM_METRICS_BEARER_TOKEN` (at least 32
characters, distinct from `FERRUM_ADMIN_JWT_SECRET`). Nexus sends it as
`Authorization: Bearer <token>` on `GET /metrics` and on nothing else. On Edge
it reaches no Admin API route and cannot write, but it is not bounded by the
portal's namespace: it reads **every namespace's** metric series, and the
detailed `/health` and `/overload` tiers, which describe the whole gateway. That
is the access any Prometheus scraper holding the token has. Once it is set,
anyone who obtains the portal's environment gets that read access too, so store
it with the portal's other secrets and rotate it on the gateway and the portal
together.

**The fleet-read key is a privilege trade-off; leave it unset unless you need
backend state on the Usage card.** Nexus signs `GET /admin/metrics`, and
nothing else, with it: `role: viewer`, no `ns` claim. Set it to the gateway's
`FERRUM_ADMIN_JWT_VIEWER_SECRET`. Edge caps a token verified by that key at
`viewer`, so it cannot write, but without
`FERRUM_ADMIN_JWT_VIEWER_NAMESPACES` the key **reads every namespace on the
gateway**: consumers, proxies and plugin configs of every tenant, as well as
the runtime metrics. Anyone who obtains the portal's environment gets that read
access. With a `FERRUM_ADMIN_JWT_VIEWER_NAMESPACES` ceiling, Edge refuses
`/admin/metrics` to the key anyway, so the setting is useful only on a gateway
whose viewer key is fleet-wide. Nexus refuses to start if the value equals
`FERRUM_ADMIN_JWT_SECRET`, so it never signs a claim-less token with the key
that can mint `admin`.

**Health tiers.** The tenant tier keeps everything `/api/health` reads, so no
fleet-privileged token is needed for it. When the token's claim does not cover
the gateway's active namespace, the tier still sends the `namespace` block but
with `active: null`, naming no other namespace; Nexus reads that as unserved
(see [Namespace routability](#namespace-routability)). A gateway that answers only the
minimal tier (`status` and `ready`) leaves the gateway mode, the write state
and the namespace routing unknown (`null`). Nexus logs
`Ferrum Edge answered GET /health with its minimal tier` once, and never
reports the namespace as served on that evidence. The per-write `X-Ferrum-Namespace-Unserved` header
still degrades the portal.

### Namespace routability

**`FERRUM_NAMESPACE` on the portal must equal the active namespace of the
gateway process that serves your traffic.** The Admin API accepts writes in any
namespace, but one gateway data plane serves only its own `FERRUM_NAMESPACE`
(default `ferrum`). A route written into any other namespace is accepted by the
Admin API but never routed: its URL answers `404`. Nexus refuses to publish
once it detects that mismatch (below).

Nexus detects this from the `namespace` block of the gateway's authenticated
`GET /health` (read at startup and on every health probe) and from the
`X-Ferrum-Namespace-Unserved: true` header Edge sets on a write it will not
route. While the namespace is unrouted:

- `GET /api/health` reports `edge.status: "degraded"`,
  `edge.reason: "namespace_unserved"` and `edge.namespace_routing`. The overall
  status is `degraded` on HTTP `200`.
- Publishing (`POST /api/apis`), spec uploads (`PUT /api/apis/:id/spec`),
  revision rollbacks and `POST /api/apis/:id/restore-gateway` are refused with
  `409 EDGE_NAMESPACE_UNSERVED` before any gateway write. Reads, runtime
  `PATCH`es and deletes still work, so you can clean up.
- The startup check logs `MISCONFIGURED NAMESPACE: …` at `error`.

To see the gateway's side (on Ferrum Edge v0.9.17 and later, with an admin JWT that
carries no `ns` claim; the portal's own token sees `active: null` whenever its
claim does not cover the active namespace, unless the gateway also grants it
detailed health, for example through an allowlisted source address):

```bash
curl -s "$FERRUM_ADMIN_URL/health" -H "Authorization: Bearer $ADMIN_JWT" | jq .namespace
```

```json
{
  "active": "ferrum",
  "serving_scope": "single-namespace-data-plane",
  "data_plane_single_namespace": true
}
```

The released namespace-routing policy accepts a control plane with
`data_plane_single_namespace: false` and `active: null`; a missing namespace
block is unknown, not a mismatch. A block that stops appearing ends an earlier
"served" verdict; it becomes unknown. An earlier "unserved" verdict stays until
the gateway reports the namespace as served. On Ferrum Edge v0.9.17 and later, the
portal's namespace-scoped token gets the block with `active` withheld (`null`)
whenever its claim does not cover the gateway's active namespace, unless the
gateway grants the portal's requests its detailed health by other means, in
which case `active` is named (see
[Namespace-bounded admin tokens](#namespace-bounded-admin-tokens-ferrum-edge-v0917)).
A single-namespace data plane that withholds its `active` name serves a
namespace the claim does not cover, which is `unserved`: health degrades and
publishing is refused, exactly as for a named mismatch. **Backend egress admission below narrows that
accepted CP pairing; see its topology decision.**

### Backend egress admission and the public-only guarantee

Unless an opt-out below is set, every backend-writing Admin boundary
requires fresh authenticated, namespace-matched, no-store process metadata from
`GET /backend-egress-policy`, schema 2 (Edge v0.9.13 and later). Only `local-data-plane` with
`public_only_guaranteed=true` passes, or a control plane whose data-plane attestation
proves every connected data plane public-only with at least
`NEXUS_EXPECTED_DATA_PLANES` distinct data planes (`node_id`) connected, counting
only those that did not just start (see
[CP/DP pairings and data-plane attestation](#cpdp-pairings-and-data-plane-attestation)).
Nexus validates the complete closed vocabulary,
exact allowed/blocked class arrays, evaluation order and cross-field consistency.
Unknown/missing/malformed metadata, auth/network/timeout failures, cached answers,
a control plane without a qualifying attestation, unserved/no data plane, mode `both`
and any allow-CIDR overlay refuse writes. Preflight precedes destructive conversions, staging and ACL building;
compensation repeats admission and records repair-required failures. A conversion's
recovery state is kept in [gateway recovery journals](#gateway-recovery-journals).

One opt-out relaxes these checks. `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true` keeps its
existing meaning: Nexus skips its own upstream screening, so internal and
unresolvable names are permitted, and Edge alone decides reachability. A portal
that publishes private upstreams on purpose cannot also run a public-only gateway,
so recognized consistent weaker metadata is accepted too, including CP, `both`,
`private` and overlays.

Under the opt-out, missing, malformed or unsupported-schema metadata is still
refused. Nexus reports the public-only guarantee only when the gateway itself
provides it (the first two rows of the table below); the opt-out never
creates it, and does not hide it either. Startup logs a
`BACKEND EGRESS NOT GUARANTEED` warning naming the variable, because Nexus's own
upstream screening is off whatever the gateway reports, and every publish,
update and restore records the admitting `egress_profile` (`public-guaranteed` or
`private-upstreams-opt-in`) and the policy's
`enforcement_scope` in its audit row. Private plugin dependencies may require allow
CIDRs; any such override removes public-only certification even when an operator
considers the override harmless. Edge's `rediss://` hostname rebinding limitation
remains unchanged (see the security guide).

A direct singleton requires operator-established identity of its Admin and traffic
process. Process metadata has no process identity or fleet inventory; on its own it
cannot attest a remote DP, other process, load-balanced Admin endpoint or future
replacement (a control plane's data-plane attestation covers only the data planes
connected to it, checked against `NEXUS_EXPECTED_DATA_PLANES`; see below). Check
both endpoints and configuration on replacement/reconfiguration, and enforce policy
for existing traffic outside Nexus. Startup and cached health successes authorize no
mutation. Health keeps HTTP 200 for degraded liveness and retains probe
caching/coalescing. A caller below `admin` reads only `edge.reason: "unspecified"`
and `public_egress_guaranteed: null`; an admin reads `backend_egress_unverified`,
the boolean verdict and a fixed bounded diagnostic, never policy bodies, CIDRs or
secrets.

**Topology decision.** Nexus grants the verified public-only egress guarantee in two
cases only:

- Edge reports `public_only_guaranteed=true` with `enforcement_scope=local-data-plane`,
  that is, a single gateway process that both answers the Admin API and serves the
  traffic.
- Edge is a control plane (`enforcement_scope=admission-only`) whose
  `data_plane_attestation` proves that every data plane connected for the namespace
  enforces public-only egress, and at least `NEXUS_EXPECTED_DATA_PLANES` distinct
  data-plane processes (`node_id`) that did not just start are connected (Edge
  `v0.9.14` and later; see
  [CP/DP pairings and data-plane attestation](#cpdp-pairings-and-data-plane-attestation)).

`GET /api/health/edge` reports that verdict as `public_egress_guaranteed`. Every other
pairing reads `public_egress_guaranteed: false`. That includes a control plane that
reports `public_only_guaranteed=true` for its own process: its own policy describes
admission, not the remote data planes that connect to backends.

| Pairing (schema 2)                                                                                                                                | Public profile (default)                          | `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true`              |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------- |
| Local data plane, public mode, no allow overrides                                                                                                 | Writes admitted; health `ok`; guaranteed          | Writes admitted; health `ok`; guaranteed          |
| Control plane; every connected data plane attests public-only and at least `NEXUS_EXPECTED_DATA_PLANES` have settled (v0.9.14+)                   | Writes admitted; health `ok`; guaranteed          | Writes admitted; health `ok`; guaranteed          |
| Any other control plane (v0.9.13; count unset or short; too few settled data planes; attestation unreadable; none, unknown or weaker data planes) | Writes refused; health `degraded`; not guaranteed | Writes admitted; health `ok`; not guaranteed      |
| Any other recognized policy                                                                                                                       | Writes refused; health `degraded`; not guaranteed | Writes admitted; health `ok`; not guaranteed      |
| Missing, malformed, unsupported-schema or unreachable policy                                                                                      | Writes refused; health `degraded`; not guaranteed | Writes refused; health `degraded`; not guaranteed |

Nexus upstream screening runs under the public profile and is skipped only under
`NEXUS_ALLOW_PRIVATE_UPSTREAMS=true`. Without the attestation Nexus never describes
a CP/DP pairing as public-only, and the operator enforces public-only egress on
every data plane (see the
[security guide](security.md#1-threat-model)).

#### CP/DP pairings and data-plane attestation

From Edge `v0.9.14`, a control plane's `GET /backend-egress-policy` answer carries an
additive `data_plane_attestation` object within schema 2: the egress policy each data
plane connected for the namespace reported when it subscribed to the control plane,
one entry per live stream, plus Edge's aggregate over them. The control plane's own
fields keep their admission-only meaning, and its own `public_only_guaranteed` stays
`false`. Nexus grants the guarantee from the attestation only when all of these hold:

- `NEXUS_EXPECTED_DATA_PLANES` is set, and the number of distinct `node_id` values
  among the listed streams is at least that value. Edge lists one entry per Subscribe
  stream, so a reconnect overlap can list one data-plane process twice; Nexus counts
  distinct `node_id`s so that this duplicate never stands in for a missing data plane;
- a `node_id` counts only once it has existed long enough that a restarted data plane
  cannot count twice (see "Restarts and stale streams" below), and at least
  `NEXUS_EXPECTED_DATA_PLANES` of them have;
- at least one data plane is connected for the namespace;
- every connected data plane sent a recognised report (none is `unknown`), so the
  aggregate is complete;
- every report is `public` mode without allow CIDRs (deny CIDRs and the
  dangerous-range baseline do not matter, as for a local data plane);
- the aggregate (`weakest_policy`, `weakest_policy_complete`,
  `all_connected_public_only_guaranteed` and the three counts) is exactly what the
  listed streams produce. Nexus recomputes it from the entries and never trusts the
  summary flag alone.

Anything else fails closed. `NEXUS_EXPECTED_DATA_PLANES` unset, fewer distinct data
planes connected than it says, too few of them connected long enough to count, a
`connected_at` that contradicts the clocks, no connected data plane, an unknown or
weaker data plane, an allow overlay, or a control plane without the object (Edge
`v0.9.13`) reads "not
guaranteed": writes are refused unless an opt-out admits them, and health is
`degraded`. An admin's `edge.error` and the write refusal name which condition
failed.

The attestation can only add the guarantee, so a problem inside it degrades rather
than refuses. An attestation that is malformed, carries a missing or unknown key,
disagrees with its own entries, or appears on anything but a control plane is set
aside: that answer reads "not guaranteed" (even a local data plane's), Nexus logs a
warning with a bounded `reason` (`malformed`, `inconsistent` or `out_of_scope`), and
the opt-outs still admit writes by their own rules. The rest of
the answer stays as strict as before: a missing, unknown or malformed top-level
field, another schema, or an answer for another namespace is still unreadable
(`invalid_egress_policy`) and refused in every profile.

Answers are read up to 4 MiB. An entry takes about 400 bytes with realistic node
ids, so that is roughly 10,000 data-plane streams per namespace, above Edge's
default `FERRUM_XDS_MAX_TOTAL_STREAMS` (8192). A larger answer cannot be parsed, so
it is refused like any other unreadable policy, in every profile. Admission audit
rows record `egress_profile: public-guaranteed` with
`enforcement_scope: admission-only` for a write admitted on attestation.

**Setting `NEXUS_EXPECTED_DATA_PLANES`.** A control plane lists only the data planes
streaming from that control plane process; one using another control plane is never
seen. So the value is the namespace's whole data-plane inventory across every
control plane: the number of running data-plane processes (replicas or pods) serving
the namespace. Each Edge data-plane process subscribes under its own random `node_id`,
generated when the process starts, whatever CP/DP credential it uses: replicas that
share one CP/DP secret still report distinct `node_id`s and each counts. Nexus reads
only the control plane at `FERRUM_ADMIN_URL`, so the guarantee is available only when
that control plane sees every data plane:

- **One control plane.** Set the value to the fleet size. A data plane that has not
  connected yet keeps the count short and the guarantee withheld.
- **Several control plane replicas, a load balancer in front of them, or data planes
  that fail over between control planes** (`FERRUM_DP_CP_GRPC_URLS`). Any control
  plane that does not hold every stream reports a short count, so the guarantee is
  withheld; behind a load balancer, writes and health then follow whichever replica
  answered. Nexus cannot combine answers from several control planes. Such a fleet
  publishes only under an opt-out, or by pointing `FERRUM_ADMIN_URL` at a control
  plane every data plane uses.

Never set the value lower than the real inventory: the count is the only check
that the connected set is the whole fleet, and a value below it lets a data plane
on another control plane, or one not yet connected, go unchecked. Raise the value
when you add data planes, before they connect. More connected data planes than the
value never refuse a write: during a scale-up, or a rolling update that starts
replacements before stopping old data planes, the guarantee holds as long as the data
planes that have counted long enough still reach the value, and every connected one,
new or not, must still attest public-only.

**Restarts and stale streams.** When a data-plane process reconnects, it keeps its
`node_id`, so an overlap of its old and new streams still counts once. A data-plane
process that restarts gets a new `node_id`. If it stopped without closing its stream
(a crash, a killed pod, a network cut), the control plane keeps listing the old stream
until Edge detects that it is dead, and the restarted process adds a second, distinct
`node_id`. That data plane would count twice, and the count could cover one data plane
that is missing or connected to another control plane. Edge's stream liveness
detection bounds the window: in Edge v0.9.14, the ConfigSync HTTP/2 keepalive sends a
ping every 30 seconds with a 10-second timeout. So Nexus counts a `node_id` only once
it has existed for 60 seconds, by which time Edge has dropped the stream of any process
it replaced, so a stale stream and its replacement do not count together. Both numbers
are Edge v0.9.14 constants, and the bound assumes the control plane terminates each
data plane's HTTP/2 connection itself, directly or through an L4 (TCP) pass-through. A
proxy that terminates HTTP/2 between them, such as an L7 gRPC ingress, answers the
control plane's pings on the data plane's behalf, so a dead data plane's stream can stay
listed until the proxy notices, which can take minutes; in that topology a restarted
data plane can still count twice. A `node_id` qualifies in either of two ways:

- this Nexus process saw it listed at least 60 seconds before the read. Nexus measures
  this on its own monotonic clock, so no clock skew affects it, and it remembers a
  `node_id` for 15 minutes after it stops being listed. A data plane renews its stream
  about every hour under the same `node_id`, so this keeps a routine reconnect counted;
- the answer carries an HTTP `Date` header, and the earliest stream listed under the
  `node_id` has a `connected_at` at least 90 seconds old (60 seconds plus a 30-second
  clock-skew allowance) on both Nexus's clock and that `Date`. Without a `Date`, a
  control-plane clock behind Nexus's would go unseen, so only the first way applies.
  Edge always sends the header; it must reach Nexus as the control plane wrote it, not
  replaced by a reverse proxy's own clock.

While enough `node_id`s are listed but fewer than `NEXUS_EXPECTED_DATA_PLANES` qualify,
the verdict is `data_plane_recently_connected`: writes are refused and health is
`degraded`. After a restart this lasts up to about a minute and a half after the data
plane starts, unless enough other data planes already qualify; it also applies after
Nexus itself starts while data planes are that new, or, when the answers carry no
`Date` header, for the first minute after Nexus starts. Once Edge drops the stale
stream, the short count reads `fewer_data_planes_than_expected` until the fleet is
whole again. Alert on transitions of the health check's egress verdict, and treat a
data-plane crash as a reason to confirm the inventory with Edge's `GET /cluster`.

**Clock skew.** `connected_at` is the control plane's clock. A `connected_at` more than
30 seconds later than Nexus's clock or the gateway's `Date`, or older than any live
stream can be (Edge ends every stream within
`FERRUM_CP_GRPC_MAX_STREAM_LIFETIME_SECONDS`, at most a day), proves nothing. Only
the data planes that this Nexus process has itself seen listed for 60 seconds then
count, and when they fall short the verdict is `data_plane_clock_skew` and the
guarantee is withheld. Keep Nexus and the control plane on synchronized time. When
the gateway sends no `Date` header, Nexus cannot see a control-plane clock running
behind its own, so it never reads stream age from `connected_at` alone: only data
planes it has itself seen listed for 60 seconds count. Slew the control plane's clock
rather than stepping it forward: a clock that was behind when a stream connected and
is corrected before Nexus reads it overstates that stream's age.

**What the stream age does not cover.** Edge v0.9.14 reports no stream liveness, so a
stale stream that has not yet been dropped is indistinguishable from a live one. If a
data plane restarts and its new process subscribes to a different control plane, its
old stream on the control plane Nexus reads still counts for up to Edge's liveness
window, while the new process is not attested.

**Freshness and flapping.** The attestation describes the data planes connected at
the moment of the read, and Nexus does not cache or smooth it. The only state Nexus
keeps across reads is when it first saw each `node_id`, which can settle a data plane
but never adds one to the count. Every backend write
reads a fresh, no-store answer at its boundary, and every health probe evaluates its
own sample. There is no grace period or hysteresis: a single read that does not
prove the guarantee refuses that write and degrades health, and the next read that
proves it restores both. A data plane's report is not aged out, because Edge's
policy is fixed for the life of a process: a reconfigured data plane restarts and
subscribes again with a new report. During a rolling restart that briefly leaves no
data plane connected, writes are refused; retry once a data plane has reconnected.

**What the attestation does not cover.** Reports are self-described by
authenticated data planes running the control plane's build, not a cryptographic
attestation of the data-plane host. A data plane that has disconnected but keeps
serving cached configuration is not listed, and one that connects after a write was
admitted is not covered by that admission. A data plane on a control plane Nexus
does not read is covered only by `NEXUS_EXPECTED_DATA_PLANES`: keep it equal to the
real inventory (Edge's `GET /cluster` helps to check it), keep
`FERRUM_BACKEND_ALLOW_IPS=public` without allow CIDRs on every data plane, and
requalify when a data plane is added, replaced or reconfigured.

**CP/DP pairings on Edge v0.9.13.** Against Edge v0.9.12, a public-mode control plane
reported `public_only_guaranteed=true` for its own policy. Edge v0.9.13 withdrew
that reading: a control plane now reports `false`, and Nexus does not reinterpret
the field from `mode` and the overlay flags. Edge v0.9.13 sends no
data-plane attestation, so such a pairing publishes only with
`NEXUS_ALLOW_PRIVATE_UPSTREAMS=true`, which also skips Nexus's upstream screening;
enforce `FERRUM_BACKEND_ALLOW_IPS=public` without allow CIDRs on every data plane.
With Edge v0.9.14 a fully attested pairing publishes under the default public
profile instead.

**Compatibility.** Nexus reads egress policy schema 2 only, which the pinned
Edge `v1.7.0` release publishes. Any other schema version is refused under the protocol reason
`unsupported_egress_policy_schema` rather than reinterpreted, health reads
`degraded`, and an admin's `edge.error` names the unsupported schema.
Every backend write is then refused in every profile. Nexus also requires the
v2 deployment snapshot (`api_spec_contents`). Each Nexus release's Edge pairing
is listed under [Compatible versions](#compatible-versions). The guarantee
still requires `enforcement_scope=local-data-plane` explicitly, not schema 2's
narrowed `public_only_guaranteed` alone.

[`release/compatibility.env`](../release/compatibility.env) pins the Edge image and
`contracts/ferrum-contracts/PIN` the vendored contracts. See the separate
[packaged public-only fixture](../e2e/public-only/README.md).

**Fixing a mismatch.** Set the portal's `FERRUM_NAMESPACE` to the gateway's
`active` value, or restart the gateway with the portal's value, then restart
the portal. Changing the portal's namespace changes every listen path, so APIs
published under the old one must be republished.

### Gateway recovery journals

Before teardown, a conversion atomically seals its original baseline, retains
its proxy reference, sets `gateway_state=repair_required` and records an intent
audit. The condition survives staging, cutover and catalog commit refusal. Only
a deployment matching the catalog clears it: recovery checks it on staging
before cutover, then again before the lease-fenced transaction that clears the
journal with the catalog, ownership and audit. Successful rollback also clears
repair state and the journal atomically. `POST /api/apis/:id/restore-gateway`
repeats admission, takes the API and proxy leases, and verifies resources
against the journal before rebuilding an absent identity. Reconciliation takes
the same proxy lease and retains conversion-owned references through
missing-resource gaps, so repair cannot release those identities.

The journal is the encrypted `gateway_recovery:<namespace>:<api_id>` setting:
original operator fields, plugin ids and partial rebuild paths/spec ownership.
The `gateway_restore_cleanup:<namespace>:<api_id>` cutover/cleanup journal uses
the same format and custody rules. Both use the existing settings repository on
all four stores; no schema migration is needed.

- **One journal, several rows.** A large journal is an encrypted manifest at
  that key plus individually encrypted `gateway_recovery_chunk:<generation>:<index>`
  rows. Each chunk stays below 1 MiB, including encryption and encoding
  overhead, so growing namespace evidence cannot cross
  [MongoDB's 16 MiB document limit](https://www.mongodb.com/docs/manual/reference/limits/#bson-document-size).
  Treat the rows as one journal in paired backups and writer-drain procedures;
  never manually trim or remove chunks. Normal encrypted-setting key rotation
  includes each manifest and chunk, and existing single-row journals remain
  readable.
- **Atomic custody.** The complete generation, manifest and old chunk
  retirement commit in one atomic transaction, so MongoDB requires a replica
  set. Existing inline legacy journals require the same atomic admission.
  Updating or deleting an API with a journal, enforcement conversion and restore
  rebuilds refuse opted-in standalone MongoDB before catalog, audit or gateway
  effects; ordinary catalog revisions, live reconciliation and deletion without
  a journal keep their standalone behavior. A failed publication retains the
  previous generation, including every original credential, raw row, spec and
  token.
- **Verified reads.** Reads authenticate identity, order and complete content
  in a coherent transaction; missing or substituted chunks refuse replay and
  completion.
- **Authority format.** Journals write `authorityFormat: 2`: every deployment
  snapshot they hold uses snapshot v2 and `deployment_snapshot.v2` tokens.
  Unmarked legacy journals remain readable for inspection, while journals
  carrying any other `authorityFormat` value are refused before any gateway
  mutation (note that `restore-gateway` still checks Edge's egress policy
  before reading the journal), and replay requires v2 snapshot authority.

Replay and cleanup use only Edge's conditional deployment API with the journal's
complete encrypted original snapshot and its strong `deployment-v1` token: no
fresh-token retry, unconditional cleanup or namespace replacement. The
acknowledgement rules and replay limits are in the
[released protocol and qualification limits](conversion-recovery-protocol.md);
resolve an unconfirmed outcome with the runbook below.

### Resolving an unconfirmed gateway deployment mutation

A conditional deployment removal or replacement that Edge did not confirm (a lost
reply, a timeout, a `503` with `durable: "unknown"`, a CP/unserved durable-only
result) may still settle after Nexus gave up on it. A definite refusal is kept the
same way: a `412` (the original token no longer matches, including every token Edge
v0.9.12 issued), a `507` past the snapshot bound, or a store failure that Edge
v0.9.14 reports as `durable` `not_started` or `not_committed` changed nothing, but
Nexus never replaces the journal's original
authority with a fresh token, so the journal and its pending operation stay until an
operator resolves them. Nexus never guesses the outcome, so the API stays
`gateway_state: repair_required` with its encrypted journal, and every portal path
that would act on it refuses with `409 CONFLICT`:

- `POST /api/apis/:id/restore-gateway` and `DELETE /api/apis/:id` answer
  "A gateway deployment mutation is unconfirmed", "The conditional restore
  application remains unconfirmed" or "A failed restore has unconfirmed deployment
  cleanup".
- The audit trail has an `api.gateway_repair_required` row with
  `recovery_retained: true`, or an `api.gateway_restore_failed` row with
  `cleanup_refused: "deployment_cleanup_unconfirmed"`. Both name the `proxy_id`.

A request refused before anything was sent (for example by egress admission, or
because the journal holds Edge v0.9.12 authority) is never journaled as unconfirmed,
so this state always means a request reached the gateway. There is no portal
endpoint that marks it confirmed. Resolve it by observation:

1. **Do not retry around it.** Do not repeat the PATCH, recreate the proxy, or edit
   the API through the portal. A second operation could overlap the one that may
   still settle.
2. **Wait for the gateway to settle.** Confirm Edge is `ready`, then read
   `GET /deployment-snapshot` for the namespace twice, at least one config poll
   interval apart. The same `ETag` both times means no deployment is still in
   flight.
3. **Observe the outcome** for the audited `proxy_id` through the Edge Admin API,
   and record the proxy's plugin configs before changing anything (the audit row's
   `plugin_names` lists the hand-owned ones):
   - after a teardown or cleanup removal, the proxy is either still present,
     unchanged on its original listen path (not applied), or absent (applied);
   - after a `routes` cutover, the proxy is either still on its
     `/<namespace>/.staging/<id>` path (not applied) or on the API's real listen
     path with the submitted specification (applied).
4. **Release the journal**, break-glass, with every Nexus instance stopped as in
   the [paired-backup writer drain](#ordering-and-consistency) and a fresh paired
   backup taken. In `app_settings` (a table, or a collection on MongoDB), delete
   the journal's manifest row, whose key is
   `gateway_recovery:<namespace>:<api_id>` or
   `gateway_restore_cleanup:<namespace>:<api_id>`. Delete only that row: the
   `gateway_recovery_chunk:*` rows it referenced become unreferenced and inert,
   and a later journal uses a new generation.
5. **Bring the gateway back to the catalog.** Start Nexus and run
   `POST /api/apis/:id/restore-gateway`. A present proxy that still matches the
   catalog clears `repair_required` without a rebuild; an absent one is rebuilt
   from the catalog under a new id. A present proxy that matches neither is refused
   as needing operator reconciliation: remove it through the Edge Admin API, run
   the restore again, then re-add any hand-owned plugin configs recorded in step 3.

Never release a journal while the outcome is still unsettled, and never edit or
remove individual chunk rows of a journal that is kept.

**Refusals Edge reports.** The audit and error details name the cause:

- `details.kind: "deployment_precondition_failed"` (`412`): the held token no longer
  matches. Step 3 normally finds the operation not applied. A token issued by Edge
  v0.9.12 or earlier always lands here after the Edge upgrade.
- `details.kind: "namespace_snapshot_too_large"` (`507`): the namespace's canonical
  representation exceeds Edge's 64 MiB conditional bound (spec bytes excluded), or its
  stored spec documents exceed 256 MiB of base64. No authority was issued and nothing
  was applied; the refusal repeats until the namespace shrinks, so Nexus never
  retries it. Reduce the namespace (remove unused resources or split tenants across
  namespaces), then resolve any kept journal as above.
- `details.kind: "deployment_not_committed"` (`502 EDGE_ERROR`): Edge answered with
  an acknowledgement whose `durable` is `not_started` or `not_committed`, which Edge
  v0.9.14 also reports for a store failure (`503`) before or inside the rolled-back
  mutation transaction. Nothing was committed, so step 3 finds the operation not
  applied, but the outcome authorizes neither cleanup nor replay: the journal is kept
  and Nexus never sends the operation again. Restore the gateway's store, then
  resolve the journal as above. `durable: "unknown"` (a failed commit or commit
  acknowledgement) stays `deployment_acknowledgement_uncertain`.
- `details.kind: "deployment_authority_invalid"` (`409`, nothing sent): the journal
  holds authority that is not a complete `admin-deployment-snapshot` v2 body.
  Resolve it by observation as above.

### Upgrading to Edge v1.7.0

`v1.7.0` pins Edge `v1.7.0` and `contracts-edge-1.7.0` in
[`release/compatibility.env`](../release/compatibility.env) and
[`contracts/ferrum-contracts/PIN`](../contracts/ferrum-contracts/PIN), and `v1.7.0`
is the only Edge release its acceptance suite tests. It is the only Edge release
this release supports. From Nexus `v1.6.0` on Edge `v1.6.0` both halves upgrade in
place, and **neither changes its database**: a `v1.6.0` database is used as is. **From
`v1.5.0` or earlier, the Nexus database needs a migration**, and going back then needs
the backup. [From an older 1.x release](#from-an-older-1x-release-to-v170) lists what
each release needs.

**An email that runs out of attempts is now `failed`.** This is the one change in Nexus
to know before you upgrade. If the server crashes or the database fails during the last
of the five attempts to send an email, no outcome is recorded. Nexus now marks such an
email `failed`, and does not send it again until you re-queue it by hand. `v1.6.0`
retried it without limit, which could send it many times. Attempts that ran out of time
while they waited for the database (`handoff-expired`) now have the same limit.

Emails that `v1.6.0` left queued after five attempts become `failed` too, but not all at
the first start: each one is marked when its next attempt is due, which can take about
an hour, and only while SMTP is configured. This query shows the marked ones and those
still to come. Repeat it until none is `pending` or `sending`:

```sql
SELECT id, to_email, status, attempts, last_error, updated_at
  FROM email_outbox
 WHERE (status = 'failed' AND last_error LIKE 'attempts-exhausted:%')
    OR (status IN ('pending', 'sending') AND attempts >= 5);
```

On MongoDB, in `mongosh`:

```js
db.email_outbox.find(
  {
    $or: [
      { status: 'failed', last_error: /^attempts-exhausted:/ },
      { status: { $in: ['pending', 'sending'] }, attempts: { $gte: 5 } },
    ],
  },
  { to_email: 1, status: 1, attempts: 1, last_error: 1, updated_at: 1 },
);
```

An attempt may have delivered the message, so check the relay's logs before you send
one again. [The email outbox](#6-the-email-outbox) explains the states and how to
re-queue an email.

Edge `v1.7.0` **changes only AI plugins**. They read more of AI requests and answers, so
the rules of an AI plugin that you added on the gateway yourself can match more, and
`ai_semantic_firewall` sends more text to its embedding provider. Edge `v1.7.0` also
fixes [GHSA-7qw3-mh9h-85g8](https://github.com/ferrum-edge/ferrum-edge/security/advisories/GHSA-7qw3-mh9h-85g8):
in earlier releases, one AI request can use up the memory of the gateway on a route with
`ai_semantic_cache`, or with `ai_semantic_firewall` that inspects requests. Nexus
configures neither of the two. Before the upgrade, go through the table in
[Upgrading to 1.7.0](https://github.com/ferrum-edge/ferrum-edge/blob/v1.7.0/docs/upgrade_guide.md#upgrading-to-170)
in the Edge upgrade guide. There are no new `FERRUM_*` settings.

The ConfigSync revision stays `12`, but the build identity is now
`1.7.0+configsync.r12`. Control and data planes must match it exactly, so upgrade the
control plane and then every data plane in one maintenance window. The wire shapes
Nexus reads are unchanged: egress policy schema 2 and its data-plane attestation,
deployment snapshot v2 and its `deployment_snapshot.v2` tokens, the acknowledgement
shape and the backup's `namespace_registry` section. The plugin configs Nexus writes
are unchanged too. Two of them, `ai_tool_governor` and `ai_prompt_shield` on agent
APIs, are AI plugins, but Nexus uses them only for MCP tool calls, which Edge `v1.7.0`
handles as before.

#### Procedure for v1.7.0

It follows [upgrading Nexus](#upgrading-nexus):

1. With the old release still running, do the preflight. Run the new Edge binary's
   `ferrum-edge validate` with the gateway's production settings, and
   `ferrum-edge validate -m database --backup <file>` (`-m cp` on a control plane) on
   a recent `GET /backup` export of every namespace. Fix what either refuses. If you
   added AI plugins, also try their rules as the Edge guide describes: `validate`
   cannot see these changes.
2. **Stop every Nexus instance and take the paired Nexus and Edge backup**
   following steps 1–3 of [Ordering and consistency](#ordering-and-consistency).
3. **Upgrade Edge to `v1.7.0`** in place on the same database, the control
   plane first and then every data plane immediately afterwards.
4. **Move Nexus to `v1.7.0`** (on the Compose stack, build its image first;
   steps 3 and 4 are then the block in
   [Upgrading the Compose stack](#upgrading-the-compose-stack)): run the migrate
   command of the **new** release (`node server/dist/db/migrate-cli.js`; on a `v1.6.0`
   database it changes nothing and prints `Schema ready (driver: …).`), start Nexus on
   every instance, and check `GET /api/health/edge` as an admin.

#### From an older 1.x release to v1.7.0

You can move straight to this pair. The migrate command applies every migration that
the database lacks, and the server does not start before that. In step 1, also do the
preflights in the last column, with the Edge `v1.7.0` binary, and read their lists of
changes:

| You run                         | Nexus migrations       | Also do the preflight of                                   |
| ------------------------------- | ---------------------- | ---------------------------------------------------------- |
| Nexus `v1.6.0` on Edge `v1.6.0` | none                   | nothing more                                               |
| Nexus `v1.5.0` on Edge `v1.5.0` | `018`                  | [Edge v1.6.0](#upgrading-to-edge-v160)                     |
| Nexus `v1.4.0` on Edge `v1.4.0` | `016`, `017` and `018` | the row above, and [Edge v1.5.0](#upgrading-to-edge-v150)  |
| Nexus `v1.2.0` on Edge `v1.2.0` | the same               | the rows above, and [Edge v1.4.0](#upgrading-to-edge-v140) |
| Nexus `v1.1.0` on Edge `v1.1.0` | the same               | the rows above, and [Edge v1.2.0](#upgrading-to-edge-v120) |
| Nexus `v1.0.0` on Edge `v1.0.1` | the same               | the rows above, and [Edge v1.1.0](#upgrading-to-edge-v110) |

Check that the Nexus database has the disk space that the new indexes need, and after
the migrate command that the ledger lists the migrations as `applied`
([v1.6.0](#migrations-in-v160), [v1.5.0](#migrations-in-v150)).

From Edge `v1.4.0` or earlier, Edge changes its database too, and those releases do not
start on the changed one. So in step 2, back up **Edge's database itself**, not only
its `GET /backup` export.

#### Rolling back from v1.7.0

**To `v1.6.0`, it works without a restore**, because neither product changed its
database. You keep what was written since the upgrade:

1. Stop every Nexus instance.
2. Put Edge back on `v1.6.0`, the control plane and every data plane together. If you
   added the path `$.candidates[*].groundingMetadata` to an `ai_semantic_firewall`,
   remove it first: Edge `v1.6.0` refuses it.
3. Start Nexus `v1.6.0` with the same secrets.

Downgrades are not supported, this one included. If `v1.6.0` does not work as before,
restore the paired backup ([Restoring](#restoring)).

**To `v1.5.0` or earlier, restore the paired backup** into the releases that wrote it.
Those Nexus releases refuse a database with the migration of `v1.6.0`. Everything
written after the backup is lost.

Always move both products. Nexus `v1.7.0` does not support Edge `v1.6.0`, and Nexus
`v1.6.0` does not support Edge `v1.7.0`.

### Upgrading to Edge v1.6.0

This is the move from Nexus `v1.5.0` on Edge `v1.5.0` to Nexus `v1.6.0` on
Edge `v1.6.0`. To move on from there, or to go straight from an older 1.x
release to the current release, follow
[Upgrading to Edge v1.7.0](#upgrading-to-edge-v170).

**`v1.6.0` changes the Nexus database.** The `v1.6.0` server does not start on an
existing database until the `v1.6.0` migrate command has run. Nexus `v1.5.0` and
earlier do not open a migrated database, so **the backup is the only way back**. Stop
every Nexus instance, back up Nexus and Edge together, upgrade Edge, run the migrate
command, then start Nexus. The details are under
[Procedure for v1.6.0](#procedure-for-v160) and
[Rolling back from v1.6.0](#rolling-back-from-v160).

`v1.6.0` pins Edge `v1.6.0` and `contracts-edge-1.6.0`, and `v1.6.0`
is the only Edge release its acceptance suite tests. It is the only Edge release
Nexus `v1.6.0` supports. From Nexus `v1.5.0` on Edge `v1.5.0` both halves upgrade in
place:

- **Nexus** adds the migration `018_consumers_namespace_created`, an index on
  `consumers` ([Migrations in v1.6.0](#migrations-in-v160)). No row changes.
- **Edge** uses a `v1.5.0` database as is. On the database of an older Edge release,
  the first `v1.6.0` gateway also adds the index of
  [Edge `v1.5.0`](#upgrading-to-edge-v150).

Edge `v1.6.0` **refuses more than `v1.5.0` did**: some mesh policies, Istio resources
and HTTPRoutes, plugin settings in FIPS mode, and AI and gRPC-Web requests. Nexus
configures none of these, so only what you added on the gateway yourself can be
affected. Before the upgrade, go through the table in
[Upgrading to 1.6.0](https://github.com/ferrum-edge/ferrum-edge/blob/v1.6.0/docs/upgrade_guide.md#upgrading-to-160)
in the Edge upgrade guide. It says how to find each case. There are no new
`FERRUM_*` settings.

The ConfigSync revision stays `12`, but the build identity is
`1.6.0+configsync.r12`. Control and data planes must match it exactly, so upgrade the
control plane and then every data plane in one maintenance window. The wire shapes
Nexus reads are unchanged: egress policy schema 2 and its data-plane attestation,
deployment snapshot v2 and its `deployment_snapshot.v2` tokens, the acknowledgement
shape and the backup's `namespace_registry` section. The plugin configs Nexus writes
are unchanged too.

#### Procedure for v1.6.0

It follows [upgrading Nexus](#upgrading-nexus):

1. With Nexus `v1.5.0` still running on Edge `v1.5.0`, do the preflight. Run the new
   Edge binary's `ferrum-edge validate` with the gateway's production settings, and
   `ferrum-edge validate -m database --backup <file>` (`-m cp` on a control plane) on
   a recent `GET /backup` export of every namespace. Fix what either refuses, and
   what the table in the Edge guide names. Check that the Nexus database has the
   [disk space](#migrations-in-v160) that the new index needs.
2. **Stop every Nexus instance and take the paired Nexus and Edge backup**
   following steps 1–3 of [Ordering and consistency](#ordering-and-consistency).
3. **Upgrade Edge to `v1.6.0`** in place on the same database, the control
   plane first and then every data plane immediately afterwards.
4. **Move Nexus to `v1.6.0`** (on the Compose stack, build its image first;
   steps 3 and 4 are then the block in
   [Upgrading the Compose stack](#upgrading-the-compose-stack)): run the migrate
   command of the **new** release (`node server/dist/db/migrate-cli.js`), check that
   the ledger lists `018_consumers_namespace_created` as `applied`
   ([Migrations in v1.6.0](#migrations-in-v160)), start Nexus on every instance, and
   check `GET /api/health/edge` as an admin.

**From an older 1.x release** you can move straight to this pair. The migrate command
applies every migration that the database lacks. Do these preflights as well in step
1, with the Edge `v1.6.0` binary, and read their lists of changes:

| You run                         | Also do the preflight of                                   |
| ------------------------------- | ---------------------------------------------------------- |
| Nexus `v1.4.0` on Edge `v1.4.0` | [Edge v1.5.0](#upgrading-to-edge-v150)                     |
| Nexus `v1.2.0` on Edge `v1.2.0` | the row above, and [Edge v1.4.0](#upgrading-to-edge-v140)  |
| Nexus `v1.1.0` on Edge `v1.1.0` | the rows above, and [Edge v1.2.0](#upgrading-to-edge-v120) |
| Nexus `v1.0.0` on Edge `v1.0.1` | the rows above, and [Edge v1.1.0](#upgrading-to-edge-v110) |

In all these cases Edge changes its database too, and Edge `v1.4.0` and earlier do not
start on the changed one. So in step 2, back up **Edge's database itself**, not only
its `GET /backup` export.

#### Rolling back from v1.6.0

Restore the paired backup into the releases that wrote it:

1. Stop every Nexus instance.
2. Put Edge back on its old release, the control plane and every data plane together,
   and restore the Edge half of the backup. Edge `v1.5.0` also starts on the database
   that `v1.6.0` used, but that database has every later change, and the Nexus backup
   does not.
3. Restore the Nexus half into an **empty** database, and start the old Nexus release
   with the same secrets ([Restoring](#restoring)).

Everything written after the backup is lost. Dropping the index or editing
`schema_migrations` is not a supported way back. Nexus `v1.6.0` does not support Edge
`v1.5.0`, and Nexus `v1.5.0` does not support Edge `v1.6.0`.

#### What changes on the gateway in v1.6.0

For a portal that moves from `v1.5.0`:

- **Shared plugin configs that you keep on the gateway.** A change to a proxy, also
  one by Nexus, made Edge delete every `proxy_group` plugin config of the namespace
  that no proxy listed. Edge now deletes only one that loses its last proxy in that
  change.
- **AI plugins that you added.** Several read more of a request and an answer, or
  refuse more. The Edge guide lists them. The tool policy, argument shield and tool
  budget of an agent API work as before.
- **Clients of a `jwks_auth` plugin that you added.** If every provider that could
  accept the token requires a DPoP proof, an expired or malformed bearer token is now
  answered with a `DPoP` challenge instead of a `Bearer` one. Nexus does not configure
  this plugin.
- **Scripts that write to Edge.** When another writer keeps a namespace busy for two
  minutes, Edge answers `503` with `Retry-After: 1` and
  `Namespace mutation is temporarily unavailable; retry later`. Before, it looked like
  a database failure. Nexus never waits that long: it stops after
  `FERRUM_ADMIN_TIMEOUT_MS` (60 seconds at most) and answers
  `502 EDGE_UNAVAILABLE`, as before.

### Upgrading to Edge v1.5.0

This is the move from Nexus `v1.4.0` on Edge `v1.4.0` to Nexus `v1.5.0` on
Edge `v1.5.0`. `v1.5.0` pins Edge `v1.5.0` and `contracts-edge-1.5.0`, and `v1.5.0`
is the only Edge release its acceptance suite tests. It is the only Edge release
Nexus `v1.5.0` supports. To move on from there, or to go straight from an older 1.x
release to the current release, follow
[Upgrading to Edge v1.7.0](#upgrading-to-edge-v170). From Nexus `v1.4.0` on Edge
`v1.4.0` both halves upgrade in place, and **both change their database**. These are
the first schema migrations of the 1.x line in either product, and they only add
indexes:

- **Edge** adds an index to its `config_changes` table (SQL migration `V002`,
  MongoDB index plan version 2). The first Edge `v1.5.0` gateway that starts in
  `database` or `cp` mode applies it.
- **Nexus** adds the migrations `016_access_requests_latest` and
  `017_api_specs_rolled_back_from_index`. Only the migrate command applies them, and
  the new server refuses to start until it has run
  ([Migrations in v1.5.0](#migrations-in-v150)).

**The backup is the only way back.** Nexus `v1.4.0` and Edge `v1.4.0` both refuse to
start on a database that `v1.5.0` has migrated.

For the gateway-wide changes, read
[Upgrading to 1.5.0](https://github.com/ferrum-edge/ferrum-edge/blob/v1.5.0/docs/upgrade_guide.md#upgrading-to-150)
in the Edge upgrade guide. Edge `v1.5.0` has no new settings and no changed
defaults, and it refuses no configuration or backup that `v1.4.0` accepted. The
ConfigSync revision stays `12`, but the build identity is
`1.5.0+configsync.r12`. Control and data planes must match it exactly, so upgrade the
control plane and then every data plane in one maintenance window. The wire shapes
Nexus reads are unchanged: egress policy schema 2 and its data-plane attestation,
deployment snapshot v2 and its `deployment_snapshot.v2` tokens, the acknowledgement
shape and the backup's `namespace_registry` section. The plugin configs Nexus writes
are unchanged too.

What changes on the gateway for a portal that moves from `v1.4.0`:

- **The index build.** On PostgreSQL and SQLite, configuration writes wait while Edge
  builds its index. In Edge's own test that took less than a second. Proxy traffic
  does not wait. On PostgreSQL with very many namespaces or a slow disk, run Edge
  once with `FERRUM_MODE=migrate` and `FERRUM_MIGRATE_ACTION=up` before you start the
  new gateways: a gateway stops its own index build after
  `FERRUM_DB_POOL_STATEMENT_TIMEOUT_SECONDS` (30 by default) and does not start.
- **Idempotency keys.** Without Redis, a gateway that held close to its maximum number
  of stored responses could drop one that it should have kept. It now keeps it, so a
  retry gets the stored response more reliably. There is nothing to do.
- **Scripts that call `POST /restore`.** When Edge stops an unconditional restore
  because it cannot decode a stored resource, its `500` answer now names the resource
  in the new field `restore_error_details`. On SQL databases a stored gateway trust
  bundle that cannot be decoded also gets this `500`
  (`failure_class: "data_integrity"`); before, it got `503`. Do not retry it: repair
  the resource. Nexus itself never calls `POST /restore`.

Procedure, following [upgrading Nexus](#upgrading-nexus):

1. With Nexus `v1.4.0` still running on Edge `v1.4.0`, do the preflight. Run the new
   Edge binary's `ferrum-edge validate` with the gateway's production settings, and
   fix what it refuses. Check that the Nexus database has the
   [disk space](#migrations-in-v150) that the new indexes need.
2. **Stop every Nexus instance and take the paired Nexus and Edge backup**
   following steps 1–3 of [Ordering and consistency](#ordering-and-consistency).
   Back up **Edge's database itself** this time, not only its `GET /backup` export:
   to go back, Edge `v1.4.0` needs a database without the new index. On the Compose
   stack that is the SQLite database in the `ferrumdata` volume; stop `ferrum-edge`
   before you copy it. Keep the `GET /backup` export of every namespace as well.
3. **Upgrade Edge to `v1.5.0`** in place on the same database, the control
   plane first and then every data plane immediately afterwards.
4. **Move Nexus to `v1.5.0`** (on the Compose stack, build its image first;
   steps 3 and 4 are then the block in
   [Upgrading the Compose stack](#upgrading-the-compose-stack)): run the migrate
   command of the **new** release (`node server/dist/db/migrate-cli.js`), check that
   the ledger lists both migrations ([Migrations in v1.5.0](#migrations-in-v150)),
   start Nexus on every instance, and check `GET /api/health/edge` as an admin.

From Nexus `v1.2.0` on Edge `v1.2.0`, do the preflight of
[Upgrading to Edge v1.4.0](#upgrading-to-edge-v140) as well in step 1, with the Edge
`v1.5.0` binary, and read its list of changes. From Nexus `v1.1.0` on Edge `v1.1.0`,
also do the preflight of [Upgrading to Edge v1.2.0](#upgrading-to-edge-v120), and from
Nexus `v1.0.0` on Edge `v1.0.1` also that of
[Upgrading to Edge v1.1.0](#upgrading-to-edge-v110). Then move straight to this pair
with steps 2 to 4: the Nexus migrate command applies both migrations to a database of
any 1.x release. **Rolling back** means restoring the paired backup into the releases
that wrote it, for example Nexus `v1.4.0` and Edge `v1.4.0`. Nexus `v1.5.0` does not
support Edge `v1.4.0`.

### Upgrading to Edge v1.4.0

This is the move from Nexus `v1.2.0` on Edge `v1.2.0` to Nexus `v1.4.0` on
Edge `v1.4.0`. `v1.4.0` pins Edge `v1.4.0` and `contracts-edge-1.4.0`, and `v1.4.0`
is the only Edge release its acceptance suite tests. It is the only Edge release
Nexus `v1.4.0` supports. To move on from there, or to go straight from an older 1.x
release to the current release, follow
[Upgrading to Edge v1.7.0](#upgrading-to-edge-v170). There is no Nexus `v1.3.0`: the
number was skipped so that
all Ferrum products share one version. From Nexus `v1.2.0` on Edge `v1.2.0` both
halves upgrade in place. Edge `v1.4.0` uses a `v1.2.0` database as is (its frozen
`V001` schema is unchanged and it adds no migrations), and Nexus `v1.4.0` adds no
schema migrations.

This move covers three Edge releases. For the gateway-wide changes, read
[Upgrading to 1.2.1](https://github.com/ferrum-edge/ferrum-edge/blob/v1.4.0/docs/upgrade_guide.md#upgrading-to-121),
[Upgrading to 1.3.0](https://github.com/ferrum-edge/ferrum-edge/blob/v1.4.0/docs/upgrade_guide.md#upgrading-to-130)
and
[Upgrading to 1.4.0](https://github.com/ferrum-edge/ferrum-edge/blob/v1.4.0/docs/upgrade_guide.md#upgrading-to-140)
in the Edge upgrade guide. The ConfigSync revision stays `12`, but the build
identity is `1.4.0+configsync.r12`. Control and data planes must match it
exactly, so upgrade the control plane and then every data plane in one
maintenance window. The wire shapes Nexus reads are unchanged: egress policy
schema 2 and its data-plane attestation, deployment snapshot v2 and its
`deployment_snapshot.v2` tokens, the acknowledgement shape and the backup's
`namespace_registry` section. The plugin configs Nexus writes are unchanged too.

What changes on the gateway for a portal that moves from `v1.2.0`:

- **Changes reach data planes sooner.** A control plane now normally sends an
  Admin API write to its data planes within a few seconds. Before, it waited for
  its next poll (`FERRUM_DB_POLL_INTERVAL`, 30 seconds by default). A gateway on a
  standalone MongoDB still waits for the poll. Publishing stays safe: Nexus moves
  an API to its public path only after its plugins are stored
  ([the listen path is written last](architecture.md#the-listen-path-is-written-last)).
  Check your own scripts that create a route in one request and secure it in the
  next.
- **Incomplete backend responses fail.** An HTTP/2 backend that cuts a response
  short with `RST_STREAM(NO_ERROR)`, or an HTTP/3 backend whose body does not
  match its `Content-Length` (for HTTP/3 clients), no longer passes as complete.
  Fix the backend.
- **More malformed or oversized HTTP/1.1 messages are refused.** This covers a
  bare LF in the trailers of a chunked body, and a backend response head above
  408 KiB. A request head above `FERRUM_MAX_HEADER_SIZE_BYTES` gets `431` more
  often, possibly without a body.
- **Monitoring.** Some failures have another `error_class`. A backend connection
  that closed before the request was sent is now `connection_pool_error`, not
  `connection_closed` or `connection_reset`. A gRPC response that the gateway
  buffers and the backend cuts off is now `protocol_error`, not
  `connection_reset`. Add both to alerts that use the old values.
- **Restoring an Edge backup.** Edge refuses with `400` a backup in which a
  proxy-scoped plugin belongs to a proxy that does not support it, for example
  `tcp_connection_throttle` on a UDP proxy. Nexus writes no such plugin, so only
  resources written by hand need checking.
- **Edge on MySQL.** Edge now uses strict mode for its own sessions. If your
  server does not set it, a value that is too long for its column is refused
  instead of being cut.
- **Plugins that you added on the gateway yourself.** `jwks_auth` now keeps the
  verified claims of repeated tokens in memory, `ai_semantic_cache` does not use
  its older Redis entries again, and `openapi_validator` checks uploaded files
  more strictly. Nexus does not configure the first two, and the validators it
  requests do not check bodies. The Edge guide has the details.

What changes in Nexus itself:

- **Upstream URLs near the length limit.** The limit of 2,000 characters now also
  applies to the normalized URL. A stored API keeps working, but an update that
  sends a longer URL is refused. The [changelog](../CHANGELOG.md) has the rule.
- **MongoDB.** On a sharded cluster, keep the Nexus collections unsharded
  ([MongoDB](#mongodb)).

Procedure, following [upgrading Nexus](#upgrading-nexus):

1. With Nexus `v1.2.0` still running on Edge `v1.2.0`, do the preflight. Run the
   new Edge binary's `ferrum-edge validate` with the gateway's production
   settings, and `ferrum-edge validate -m database --backup <file>` (`-m cp` on a
   control plane) on a recent `GET /backup` export of every namespace. Fix what
   either refuses. Then check the points above that depend on your traffic,
   scripts and alerts: `validate` cannot see them.
2. **Stop every Nexus instance and take the paired Nexus and Edge backup**
   following steps 1–3 of [Ordering and consistency](#ordering-and-consistency).
   It is also the Edge `GET /backup` export the Edge guide asks for before every
   upgrade.
3. **Upgrade Edge to `v1.4.0`** in place on the same database, the control
   plane first and then every data plane immediately afterwards.
4. **Move Nexus to `v1.4.0`** (on the Compose stack, build its image first;
   steps 3 and 4 are then the block in
   [Upgrading the Compose stack](#upgrading-the-compose-stack)): run its migrate command
   (`node server/dist/db/migrate-cli.js`; it adds no migrations and prints
   `Schema ready (driver: …).`), start Nexus on every instance, and check
   `GET /api/health/edge` as an admin.

From Nexus `v1.1.0` on Edge `v1.1.0`, do the preflight of
[Upgrading to Edge v1.2.0](#upgrading-to-edge-v120) as well in step 1, with the
Edge `v1.4.0` binary, and read its list of changes. From Nexus `v1.0.0` on Edge
`v1.0.1`, also do the preflight of
[Upgrading to Edge v1.1.0](#upgrading-to-edge-v110). Then move straight to this
pair with steps 2 to 4. **Rolling back** to Edge `v1.2.0` is not supported by
Nexus `v1.4.0`: restore the paired backup into Nexus `v1.2.0` and Edge `v1.2.0`
instead.

### Upgrading to Edge v1.2.0

This is the move from Nexus `v1.1.0` on Edge `v1.1.0` to Nexus `v1.2.0` on
Edge `v1.2.0`. `v1.2.0` pins Edge `v1.2.0` and `contracts-edge-1.2.0`, and `v1.2.0`
is the only Edge release its acceptance suite tests. It is the only Edge release
Nexus `v1.2.0` supports. To move on from there, or to go straight from `v1.1.0`
or `v1.0.0` to the current release, follow
[Upgrading to Edge v1.7.0](#upgrading-to-edge-v170). From Nexus `v1.1.0` on Edge `v1.1.0` both halves upgrade in
place: Edge `v1.2.0` uses a `v1.1.0` database as is (its frozen `V001` schema is
unchanged and it adds no migrations), and Nexus `v1.2.0` adds no schema
migrations. Read
[Upgrading to 1.2.0](https://github.com/ferrum-edge/ferrum-edge/blob/v1.2.0/docs/upgrade_guide.md#upgrading-to-120)
and
[Upgrading to 1.1.1](https://github.com/ferrum-edge/ferrum-edge/blob/v1.2.0/docs/upgrade_guide.md#upgrading-to-111)
in the Edge upgrade guide for the gateway-wide changes: Edge `v1.2.0` refuses more
configurations and requests than `v1.1.0` did. The ConfigSync revision moves from
`10` to `12` and the build identity is `1.2.0+configsync.r12`. Control and data
planes must match it exactly, so upgrade the control plane and then every data
plane in one maintenance window. The wire shapes Nexus reads are unchanged:
egress policy schema 2 and its data-plane attestation, deployment snapshot v2
and its `deployment_snapshot.v2` tokens, the acknowledgement shape and the
backup's `namespace_registry` section. What changes for Nexus when moving from
`v1.1.0` (Edge `v1.1.0`):

- **`168.63.129.16` is not a public upstream.** Edge now counts this Azure
  platform address as private under `FERRUM_BACKEND_ALLOW_IPS=public`, and Nexus
  refuses it like any other private upstream
  ([Upstream destinations](security.md#upstream-destinations)). With
  `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true` Nexus still publishes it, but Edge's
  `FERRUM_BACKEND_BLOCK_DANGEROUS_RANGES` (on by default) also refuses it, and
  more IPv6 metadata addresses of cloud providers, for every backend. If a
  published API needs one of them, add its exact address to
  `FERRUM_BACKEND_ALLOW_CIDRS` on the gateway.
- **Credentialed wildcard CORS origins.** Edge `v1.2.0` ships `psl` `2.1.275`
  (`v1.1.0` shipped `2.1.265`), so a `"*.suffix"` origin with
  `allow_credentials: true` is refused for the public suffixes added since. The
  rule and the way to list and change stored policies are the same as in
  [Upgrading to Edge v1.0.1](#upgrading-to-edge-v101).
- **Size limits for regular expressions.** Edge limits the compiled size of
  configured regular expressions, including each `pattern` in a JSON Schema it
  validates with. For Nexus that is mainly the input schema of an agent tool.
  Ordinary patterns are far below the limits. A specification above them is
  refused with the gateway's message (`400 EDGE_REJECTED_SPEC` or
  `502 EDGE_ERROR`).
- **Agent clients.** The tool policy, argument shield and tool budget of an
  agent-enabled API now read a `POST` body by its content, whatever
  `Content-Type` it declares. The gateway also refuses a JSON-RPC message with a
  member name in another letter case (`Method` for `method`); the MCP gateway
  answers `-32600`. MCP SDKs send the exact names, so only a client that builds
  its messages by hand needs checking.
- **Request headers with underscores.** `Content_Type`, `Content_Encoding` and
  other underscore spellings of a header the gateway owns or removes no longer
  reach the upstream. That includes the credential: `X_Api_Key` is removed
  together with `X-API-Key`. Other underscore headers are forwarded as before.
- **Monitoring.** `X-Gateway-Error` on a refused backend address is now
  `connection_failure` (it was `backend_error`). `error_class` has two more
  values, `request_header_too_large` and `backend_protocol_mismatch`. A gRPC call
  to a backend known not to speak HTTP/2 ends with status `12` instead of `14`,
  and an upload that the client stalls is answered `408`.
- **Edge backups on standalone MongoDB.** An unconditional `POST /restore` into a
  standalone MongoDB is refused with `409` unless it also carries
  `confirm_non_atomic=true`; see [What to back up](#what-to-back-up).
- **Gateway environment.** Edge refuses to start with a PostgreSQL or MySQL
  database URL whose TLS parameters its driver would not use. A `dp` process no
  longer needs `FERRUM_ADMIN_JWT_SECRET`. If your data planes hold the control
  plane's value, remove it there after the upgrade, then rotate it on every
  control plane and on Nexus
  ([Rotating `FERRUM_ADMIN_JWT_SECRET`](#rotating-ferrum_admin_jwt_secret)).

Edge `v1.2.0` also refuses a proxy `backend_path` with a query, a fragment or
whitespace. Nexus writes none, so only resources written by hand need checking. A
stored proxy with such a path keeps serving as before, but Edge answers `400` to
the next write to it until the path is corrected, and refuses to restore a backup
that holds it. Edge's OpenAPI document now requires `config` for ten more
plugins; the gateway already refused to enable them without it.

Procedure, following [upgrading Nexus](#upgrading-nexus):

1. With Nexus `v1.1.0` still running on Edge `v1.1.0`, do the preflight:
   - Run the new Edge binary's `ferrum-edge validate` with the gateway's
     production settings, and `ferrum-edge validate -m database --backup <file>`
     (`-m cp` on a control plane) on a recent `GET /backup` export. Fix what
     either refuses. The command does not print the id of a refused proxy or
     upstream. This lists the stored ones whose path has a query, a fragment or
     whitespace:

     ```bash
     jq -r '(.proxies[] | select((.backend_path // "") | test("[?#\\s]"))),
            (.upstreams[] | select(any(.targets[]; (.path // "") | test("[?#\\s]"))))
            | .id' ferrum-backup.json
     ```

     `validate` also refuses such a path in the `x-ferrum-proxy` or
     `x-ferrum-upstream` of a stored API spec, which can keep the old path after
     its proxy was corrected directly. This command does not look there. Correct
     the document with `PUT /api-specs/{id}`, take a new export and validate it
     again.

   - Check every API with a wildcard CORS policy and `allow_credentials: true`,
     as described above.
   - Check that `NEXUS_EMAIL_FROM` and the stored From address do not use a
     spelling `v1.2.0` refuses ([Email](#email)).
   - Have a `super_admin` review stored email templates against
     [the HTML you can use](guides/admin-guide.md#html-you-can-use). A template
     outside it is not sent; the built-in one is sent instead.
   - Check YAML specifications for repeated keys such as `200` and `"200"`, and
     API clients of `POST /api/admin/mass-email` and
     `POST /api/admin/god/broadcast` for audience fields outside the chosen
     scope. The [changelog](../CHANGELOG.md) has the exact rules.
2. **Stop every Nexus instance and take the paired Nexus and Edge backup**
   following steps 1–3 of [Ordering and consistency](#ordering-and-consistency).
   It is also the Edge `GET /backup` export the Edge guide asks for before every
   upgrade.
3. **Upgrade Edge to `v1.2.0`** in place on the same database, the control
   plane first and then every data plane immediately afterwards.
4. **Move Nexus to `v1.2.0`** (on the Compose stack, build its image first;
   steps 3 and 4 are then the block in
   [Upgrading the Compose stack](#upgrading-the-compose-stack)): run its migrate command
   (`node server/dist/db/migrate-cli.js`; it adds no migrations and prints
   `Schema ready (driver: …).`), start Nexus on every instance, and check
   `GET /api/health/edge` as an admin.

From Nexus `v1.0.0` on Edge `v1.0.1`, do the preflight of
[Upgrading to Edge v1.1.0](#upgrading-to-edge-v110) as well in step 1, then move
straight to this pair with steps 2 to 4. **Rolling back** to Edge `v1.1.0` is not
supported by Nexus `v1.2.0`: restore the paired backup into Nexus `v1.1.0` and
Edge `v1.1.0` instead.

### Upgrading to Edge v1.1.0

This is the move from Nexus `v1.0.0` on Edge `v1.0.1` to Nexus `v1.1.0` on
Edge `v1.1.0`. `v1.1.0` pins Edge `v1.1.0` and `contracts-edge-1.1.0`, and `v1.1.0`
is the only Edge release its acceptance suite tests. It is the only Edge release
Nexus `v1.1.0` supports. To move on from there, or to go straight from `v1.0.0`
to the current release, follow
[Upgrading to Edge v1.7.0](#upgrading-to-edge-v170). From Nexus `v1.0.0` on Edge `v1.0.1` both halves upgrade in
place: Edge `v1.1.0` uses a `v1.0.1` database as is (its frozen `V001` schema is
unchanged and it adds no migrations), and Nexus `v1.1.0` adds no schema
migrations. Read
[Upgrading to 1.1.0](https://github.com/ferrum-edge/ferrum-edge/blob/v1.1.0/docs/upgrade_guide.md#upgrading-to-110)
in the Edge upgrade guide for the gateway-wide changes. ConfigSync revision `10`
is unchanged, but the build identity is `1.1.0+configsync.r10` and control
and data planes must match it exactly, so upgrade the control plane and then
every data plane in one maintenance window. Edge's Admin API source is unchanged
from `v1.0.1`, so the wire shapes Nexus reads are unchanged: egress policy
schema 2 and its data-plane attestation, deployment snapshot v2 and its
`deployment_snapshot.v2` tokens, the acknowledgement shape and the backup's
`namespace_registry` section. What changes for Nexus when moving from `v1.0.0`
(Edge `v1.0.1`):

- **Repeated query credentials are refused.** `key_auth` with
  `key_location: query:<name>`, `jwt_auth` with `token_lookup: query:<name>`,
  `jwks_auth` and `oauth2_introspection` (`from_params`) refuse with `401` a
  request whose configured query credential name occurs more than once, and
  `oidc_relying_party` refuses a callback that repeats `state`, `code` or
  `error` with `400`. The `key_auth` and `jwt_auth` configs Nexus writes read
  the credential from a header (`header:X-API-Key` and
  `header:Authorization`), so the APIs it publishes are unaffected. Clients of
  a config written by hand with a query location must send the credential once.
- **Trailing `/` on `backend_path`** (Edge #7567). Edge now joins a
  `backend_path` that ends in `/` to the forwarded path with exactly one `/`.
  Nexus strips trailing slashes from an upstream's base path before it writes
  `backend_path`, so the proxies it writes forward as before; check any proxy
  written by hand whose backend answers `/base//x` and `/base/x` differently.
- **Other gateway behavior.** `ai_rate_limiter` (which Nexus does not
  configure) answers a request larger than its whole budget with a terminal
  `400` instead of a `429`, HTTP/3 requests bridged to HTTP/1.1 and HTTP/2
  backends send the target's authority as `Host`, and a bare
  `docker-compose up` of Edge's own sample Compose file no longer starts
  `ferrum-sqlite` and `postgres`. See the Edge guide.

Procedure, following [upgrading Nexus](#upgrading-nexus):

1. With Nexus `v1.0.0` still running on Edge `v1.0.1`, check your gateway
   configuration against the changes above and the Edge guide, and check that
   `NEXUS_EMAIL_FROM` and the stored From address are each exactly one mailbox
   ([Email](#email)): `v1.1.0` refuses to start with an invalid
   `NEXUS_EMAIL_FROM` and holds mail while the stored one is invalid.
2. **Stop every Nexus instance and take the paired Nexus and Edge backup**
   following steps 1–3 of [Ordering and consistency](#ordering-and-consistency).
   It is also the Edge `GET /backup` export the Edge guide asks for before every
   upgrade.
3. **Upgrade Edge to `v1.1.0`** in place on the same database, the control
   plane first and then every data plane immediately afterwards.
4. **Move Nexus to `v1.1.0`**: run its migrate command
   (`node server/dist/db/migrate-cli.js`; it adds no migrations and prints
   `Schema ready (driver: …).`), start Nexus on every instance, and check
   `GET /api/health/edge` as an admin.

A `v0.6.0` portal on Edge `v0.9.20` first moves to Nexus `v1.0.0` on Edge
`v1.0.1` with [Upgrading to Edge v1.0.1](#upgrading-to-edge-v101). **Rolling back** to Edge `v1.0.1` is not supported by
Nexus `v1.1.0`: restore the paired backup into Nexus `v1.0.0` and Edge
`v1.0.1` instead.

### Upgrading to Edge v1.0.1

This is the move from Nexus `v0.6.0` on Edge `v0.9.20` to Nexus `v1.0.0` on
Edge `v1.0.1`. Once there, continue with
[Upgrading to Edge v1.7.0](#upgrading-to-edge-v170).

`v1.0.0` pins Edge `v1.0.1` and `contracts-edge-1.0.1`, and `v1.0.1`
is the only Edge release its acceptance suite tests. It is the only Edge release
`v1.0.0` supports. Read
[Upgrading to 1.0.1](https://github.com/ferrum-edge/ferrum-edge/blob/v1.0.1/docs/upgrade_guide.md#upgrading-to-101)
and
[Upgrading to 1.0.0](https://github.com/ferrum-edge/ferrum-edge/blob/v1.0.1/docs/upgrade_guide.md#upgrading-to-100)
in the Edge upgrade guide for the gateway-wide changes: every `0.9.x` Edge
database (PostgreSQL, MySQL, SQLite and MongoDB) is rebuilt from a validated
logical backup, closed nested resource objects refuse unknown keys and removed
passive-health fields (`gateway_error_codes`,
`split_external_local_origin_errors`), duplicate JSON member names are refused
in config files and backups, and the ConfigSync protocol revision is now `10`
(`1.0.1+configsync.r10`), so the control plane and every data plane move
together (control plane first). The wire shapes Nexus reads are unchanged:
egress policy schema 2 and its data-plane attestation, deployment snapshot v2
and its `deployment_snapshot.v2` tokens, and the acknowledgement shape. What
changes for Nexus when moving from `v0.6.0` (Edge `v0.9.20`):

- **Conditional credential changes** (ferrum-edge#7393). Edge evaluates
  `If-Match` on `POST`/`DELETE /consumers/{id}/credentials/{type}` and
  `DELETE .../{type}/{index}` against the consumer's own `ETag`, and refuses a
  consumer that changed since the read with `412`, writing nothing. Nexus
  sends a tag with every revoke and rotation delete and reports a `412` as
  `409 CONFLICT` when nothing else changed; a rotation's append is never
  conditioned. Below the credential cap a rotation appends first, re-reads the
  consumer and conditions the delete of the previous entry on that read; at the
  cap it deletes first, conditioned on the read it decided from, then appends.
  Upgrade Edge before (or together with) Nexus.
- **Palette keys Edge removed.** Edge `v0.9.21` and `v1.0.1` refuse
  `ip_restriction` `mode` and `response_caching` `cache_key_include_query` /
  `cache_key_include_consumer` as unknown keys. Nexus `v0.6.0` and later never
  write them; remove them from any config written by hand (see
  [palette keys Edge removes](#palette-keys-edge-removes)).
- **Closed resource schemas and removed passive-health fields** (Edge #7520,
  #7524). Edge `v1.0.1` rejects unknown keys inside nested proxy, upstream,
  trust-bundle and plugin-config objects and removes `gateway_error_codes` and
  `split_external_local_origin_errors` from `PassiveHealthCheck`. Nexus never
  emits those fields; clean up any hand-written Edge resources before restoring
  into Edge `v1.0.1`.
- **Agent APIs.** `mcp_gateway` confines OpenAPI bridge calls to the matched
  proxy's literal listen prefix, refuses every bridged call on exact (`=`) and
  regex (`~`) routes, rejects an operation path that can fall inside the MCP
  endpoint's subtree, and refuses an embedded `x-ferrum-plugins` `mcp_gateway`
  whose `endpoint.path` differs from `x-ferrum-mcp.endpoint.path`. Nexus already
  publishes agent APIs on literal-prefix listen paths, writes the same endpoint
  in both places, and refuses an operation that collides with `/mcp`, so its
  agent APIs publish and serve as before. `ai_prompt_shield` (which Nexus runs
  on `mcp_arguments`) refuses a tool call whose JSON body repeats an object
  member name (`400`, `ambiguous_json`).
- **Entity tags.** Edge omits row `ETag`s for tokens verified by
  `FERRUM_ADMIN_JWT_VIEWER_SECRET`. Nexus decides every conditional write from
  reads made with its admin token (`FERRUM_ADMIN_JWT_SECRET`), so it is
  unaffected; the optional fleet-read key reads only `GET /admin/metrics`.
- **Credentialed wildcard CORS origins.** Edge refuses a `cors` config with
  `allow_credentials: true` and a `"*.suffix"` origin whose suffix is a single
  label, a public suffix, or has a Public Suffix List rule beneath it. Edge
  `v1.0.1` ships `psl` `2.1.265` (refreshed from `v0.9.20`), adding suffixes
  such as `amba.host`, `grok.bot` and `devs.ai` to that set, so credentialed
  wildcards against them (which `v0.9.20` accepted) are refused. Nexus stores an
  API's CORS policy as the provider entered it and writes it to Edge unchanged,
  so any stored policy violating the rule fails Edge's validation: an Edge
  restore that carries it is refused, and Nexus's own rebuilds (a gateway
  restore, a conversion, a CORS edit) are refused when they write it. A new
  policy violating the rule is refused by the gateway when it is saved. List
  every API with a stored wildcard CORS policy —
  `SELECT id, slug, cors_json FROM apis WHERE cors_json LIKE '%*%'` on SQL
  backends, or
  `db.apis.find({ 'cors.allow_credentials': true, 'cors.allowed_origins': /\*/ }, { slug: 1, cors: 1 })`
  on MongoDB — and check **every** `allow_credentials: true` candidate against
  Edge `v1.0.1`'s full credentialed-wildcard rule using Edge's hostname
  normalization (case folding, IDNA/Punycode, and Unicode dot separators such as
  `。`/`．`/`｡`, so variants like `*.AMBA.HOST`, `*.amba。host`,
  `*.grok.bot` and `*.devs.ai` are caught). On the old pairing, change each
  affected API through Nexus to exact origins or `allow_credentials: false` (see
  [`CorsConfig`](api.md)). Because a CORS edit in Nexus requires a live gateway
  deployment, if an affected API's Edge proxy is missing (including one removed
  outside Nexus before reconciliation), reconcile and restore its deployment on
  Edge `v0.9.20` first (`POST /api/admin/gateway/reconcile` followed by
  `POST /api/apis/:id/restore-gateway`), edit the CORS policy through Nexus on
  `v0.9.20`, and then take the Edge export for step 3. The offline
  `ferrum-edge validate -m database --backup` (or `-m cp`) check and scratch
  Edge `v1.0.1` restore in step 3 validate every policy carried in that Edge
  export.
- **Clients.** Every JWT verifier (`jwt_auth` included) refuses a token whose
  header declares a `crit` extension other than `b64`, and a request that sends
  `Content-Type` twice or lists two media types is refused with `400`.
- **Service-manifest preview.** `contracts-edge-1.0.1` carries the shared v1
  schema with Edge's field limits, control-character and reserved path-character
  rules, loopback-only cleartext telemetry and released Alloy `v0.1.0`
  provenance, which the preview applies as published
  ([service-manifest preview](service-manifest-preview.md)).

Procedure:

> **Breaking SQL database change from `v0.6.0`:** Nexus `v1.0.0` drops pre-1.0
> SQL database compatibility, including `v0.6.0`'s two-column
> `schema_migrations` ledger on SQLite, PostgreSQL and MySQL. Both startup and
> the migrate command refuse a `v0.6.0` SQL database unchanged because
> `checksum` and `state` are absent. On SQL backends, take the paired backup in
> step 4 before changing Edge and plan to start Nexus against a fresh, empty
> database (step 6); a `v0.6.0` MongoDB database remains readable in place.
> Forward in-place schema upgrades across all four backends begin from the 1.0
> baseline.

Do steps 1 to 3 on Edge `v0.9.20` with Nexus `v0.6.0` still running:

1. **Stop new conversions and settle journals**: list any `app_settings` rows
   whose key starts with `gateway_recovery:<namespace>:` or
   `gateway_restore_cleanup:<namespace>:` (not `gateway_recovery_chunk:`), and
   APIs with `gateway_state` `repair_required`. Run
   `POST /api/apis/:id/restore-gateway` for each until none remain, resolving
   any unconfirmed mutation with
   [the runbook above](#resolving-an-unconfirmed-gateway-deployment-mutation).
   An Edge database rebuild issues new deployment tokens, so no journal may
   span the gateway upgrade.
2. **Fix what Edge `v1.0.1` refuses**: every credentialed wildcard CORS policy
   above that violates Edge's rule, through Nexus, the removed palette keys and
   unknown nested keys in any config written by hand, and everything the Edge
   upgrade guide lists for your gateway configuration.
3. **Prove the Edge backup restores.** Take a namespace-complete Edge
   `GET /backup` and check its API specs. Edge `v1.0.1` restores only an
   `api_specs` section of version `"2"` whose every item has a `resource_hash`
   of 64 lowercase hex characters and passes strict API-spec extension
   admission, and refuses the **whole** namespace otherwise. Edge `v0.9.20`
   accepts an empty `resource_hash` on restore and copies a stored hash, empty
   or not, into every later export, so a spec that once came back from an old
   backup can still carry an empty one in a fresh export:

   ```bash
   jq -r '.api_specs.section_version,
          (.api_specs.items[] | select(.resource_hash | test("^[0-9a-f]{64}$") | not) | .id)' \
     ferrum-backup.json
   ```

   It must print `2` and nothing else. For each id it prints, re-submit that
   spec on `v0.9.20` so Edge records its hash (for a Nexus `routes` API,
   publish its current document as a new spec revision through Nexus; for a
   spec Nexus does not own, `PUT /api-specs/{id}` with the same document), then
   export and check again. Run Edge `v1.0.1`'s offline backup validation in the
   target node's mode (`-m database` or `-m cp`) with the target node's full
   configuration loaded — via `--settings` or the target node's environment,
   including `FERRUM_NAMESPACE`, `FERRUM_ADMIN_JWT_SECRET`, `FERRUM_DB_TYPE`,
   `FERRUM_DB_URL`, `FERRUM_BASIC_AUTH_HMAC_SECRET`, backend egress settings,
   spec body limits, and any mode-specific settings (`-m cp` also requires the
   control plane's CP/DP authentication and gRPC/TLS settings; see Edge's
   [backup and restore reference](https://github.com/ferrum-edge/ferrum-edge/blob/v1.0.1/docs/admin_backup_restore.md)):

   ```bash
   # Pass the target node's full Edge settings file (use -m cp for a control
   # plane, or export the target node's full FERRUM_* environment first):
   ferrum-edge validate -m database --settings /path/to/ferrum.conf --backup ferrum-backup.json
   ```

   Then restore the export into a scratch Edge `v1.0.1` instance: a clean
   validation and restore are the proof.

4. **Stop Nexus and take the paired Nexus and Edge backup** following steps
   1–3 of [Ordering and consistency](#ordering-and-consistency), with a fresh
   Edge `GET /backup` that passes the check in step 3. Keep every Nexus
   instance stopped until step 6 so nothing writes after the rollback backup.
5. **Upgrade Edge to `v1.0.1`**, the control plane and every data plane
   together (control plane first), rebuilding the Edge database through that
   backup as the Edge guide's build-out procedure says.
6. **Move Nexus to `v1.0.0`** (which pins Edge `v1.0.1`):
   - **MongoDB:** a `v0.6.0` MongoDB database remains readable in place. Run the
     migrate command (`node server/dist/db/migrate-cli.js`), start Nexus, and
     check `GET /api/health/edge` as an admin.
   - **SQLite, PostgreSQL and MySQL:** a `v0.6.0` SQL database cannot be
     opened in place. Create a fresh, empty Nexus database (for SQLite, delete
     or move aside the database file and its `-wal` and `-shm` files; for
     PostgreSQL or MySQL, drop and recreate the dedicated Nexus database or
     point `NEXUS_DB_URL` at a new one). Deal with what the old portal created
     in Edge — proxies, consumers, credentials and plugin configs in
     `FERRUM_NAMESPACE` stay in Edge, keep serving their callers, and are
     unknown to the new database — by either **removing them** from that
     namespace (stopping the old APIs and credentials) or **leaving them** and
     giving the new portal its own namespace (with matching gateway routing;
     see [Namespace routability](#namespace-routability)). Then start Nexus
     against the empty database, register the founding `super_admin` with the
     bootstrap token ([first run and the bootstrap token](#first-run-and-the-bootstrap-token)),
     re-create organizations, APIs and access, and check `GET /api/health/edge`
     as an admin.

Nexus `v0.6.0` is qualified against Edge `v0.9.20` only. **Rolling back** Edge
to `v0.9.20` is not supported by Nexus `v1.0.0`: restore the paired backup into
Nexus `v0.6.0` and Edge `v0.9.20` instead.

### Palette keys Edge removes

Edge `v0.9.21` and later refuse `ip_restriction` `mode` and the
`response_caching` `cache_key_include_query` and `cache_key_include_consumer` as
unknown keys (Edge issue #7114). `ip_restriction` is fail-closed, so one enabled
config carrying `mode` makes an Admin API write `400`, a reload fail, and a
database-mode gateway refuse to start.

Nexus never writes them: the palette does not offer them, a save that carries
one is `400 VALIDATION_FAILED`, and Nexus does not offer `response_caching` at
all. A config an operator wrote by hand, or one an earlier Nexus release left
in a namespace the current portal does not use, is not the portal's to change:
remove those keys from it yourself before upgrading, as the Edge upgrade guide
says.

### Email

All optional. SMTP can also be configured in **Admin → Settings**, and stored
settings override these at runtime.

| Variable                                  | Default                               |
| ----------------------------------------- | ------------------------------------- |
| `NEXUS_SMTP_HOST`                         | _(unset — mail stays queued)_         |
| `NEXUS_SMTP_PORT`                         | `587`                                 |
| `NEXUS_SMTP_SECURE`                       | `false`                               |
| `NEXUS_SMTP_ALLOW_PLAINTEXT`              | `false`                               |
| `NEXUS_SMTP_USER`                         | _(unset)_                             |
| `NEXUS_SMTP_PASSWORD`                     | _(unset)_                             |
| `NEXUS_EMAIL_FROM`                        | `Ferrum Nexus <no-reply@example.com>` |
| `NEXUS_EMAIL_TEMPLATE_ALLOWED_LINK_HOSTS` | _(empty)_                             |

With `NEXUS_SMTP_SECURE=false` (port 587 style) the connection must upgrade
with STARTTLS: a relay that does not offer it, or a network path that strips
it, fails the delivery before any credential or message is sent.
`NEXUS_SMTP_ALLOW_PLAINTEXT=true` turns that requirement off, for a plaintext
relay on a trusted local network only. It is environment-only; stored settings
cannot enable it.

`NEXUS_EMAIL_FROM` (default `Ferrum Nexus <no-reply@example.com>`, used when it
is unset or blank) and a non-blank **From address** setting
(`smtp.from_address`) must each be exactly one RFC 5322 mailbox that SMTP can
carry, such as `no-reply@example.com` or `Ferrum Nexus <no-reply@example.com>`
(quote a display name with a comma: `"Acme, Inc." <no-reply@example.com>`).
Comments around the address or in the display name, quoted local parts,
internationalised domains (labels separated by `.` or by the ideographic and
fullwidth full stops IDNA treats as `.`) and IPv4 or `IPv6:` address literals
are accepted. The address itself is written in one piece: whitespace or a
comment around its `@` or one of its dots (`portal @ example.com`,
`a .b@example.com`, `portal(x)@example.com`, `portal@example .com`) is refused,
although RFC 5322 reads each without it, because mail software disagrees on
such values. The local part is a dot-atom or one quoted string, as SMTP
carries it (RFC 5321): the obsolete mixed form `"desk ops".oncall` is refused;
write `"desk ops.oncall"`. Outside angle brackets, a quoted local part may not
start with a dot: write `".ops"@example.com` as `<".ops"@example.com>`. Nexus's
own grammar decides what is refused, not the installed Nodemailer release. An
IPv4 address must be in brackets
(`portal@[192.0.2.1]`): a domain whose last label is a number, such as
`portal@192.0.2.1` or `portal@0300.0.2.1`, is refused. Limits:

- At most 64 octets before the `@` and 254 in all, counted as Nexus sends the
  address: the domain IDNA-encoded, and the local part in one canonical
  spelling, with only `"` and `\` escaped (`"service\ desk"` is sent as
  `"service desk"`, and `"portal"` as `portal`). Domain labels are at most 63
  octets.
- A quoted local part may not contain angle brackets, control characters (tab
  included) or the line and paragraph separators U+2028 and U+2029. Other
  UTF-8, Unicode spaces such as U+00A0 included, is kept as written.
- A UTF-8 local part, quoted or not, needs a relay that lists `SMTPUTF8` among
  its EHLO extensions; Nexus refuses to send it through one that does not. A relay may also refuse other
  valid but unusual senders, such as an empty quoted local part
  (`""@example.com`). **Send test email** shows whether yours accepts the
  sender.
- An IPv4 literal may write its octets with leading zeros (`[192.000.002.001]`);
  it is sent as `[192.0.2.1]`, in the `From:` header and the `Message-ID` as
  well as the SMTP envelope (`MAIL FROM`).
- Nexus first trims whitespace, line breaks included, from both ends of the
  value. What remains must be one line: a folded value (a line break inside it)
  is refused. Nexus limits that trimmed value, display name and comments
  included, to 998 UTF-16 code units in `NEXUS_EMAIL_FROM` and to 320 Unicode
  code points in the settings field. The units differ for a character outside
  the Basic Multilingual Plane, such as an emoji: it counts as two towards 998
  and as one towards 320. These are input limits of its own, separate from
  SMTP's. Each line of the `From:` header Nexus writes from it must fit 998
  octets. Nexus folds that header only at spaces and tabs (never at a Unicode
  space such as U+00A0, which stays as written), and non-ASCII names are
  MIME-encoded, so only a long run without a space, such as many `"` in a row,
  can exceed it.

Startup and `npm run migrate` refuse any other non-blank `NEXUS_EMAIL_FROM`,
and the settings API refuses any other From address with
`400 VALIDATION_FAILED`. Nexus 1.0.0 accepted any text in both, and a value with no address in it sent mail
with no `From:` header.

**Before upgrading from 1.0.0**, check both sources: `NEXUS_EMAIL_FROM` in the
deployment's environment, and the From address under Administration → Settings
→ Email. Correct an invalid `NEXUS_EMAIL_FROM` (for example, put a folded value
on one line, shorten or quote the display name, or choose another sender
address) before you run the migration. **Before upgrading from 1.1.0**, check
both the same way for spellings 1.1.0 accepted and 1.2.0 and later refuse:
whitespace or a comment around the address's `@` or a dot of its domain (write
`portal @ example.com` as `portal@example.com`), an obsolete mixed local part
(write `"desk ops".oncall` as `"desk ops.oncall"`), and a quoted local part
that starts with a dot outside angle brackets (write `".ops"@example.com` as
`<".ops"@example.com>`). A stored From address that is not valid does not stop the server,
and the outbox holds every message as `pending` without spending its retries.
Once an SMTP host is configured, **Send test email** reports `Invalid SMTP
sender` and the server logs the problem once; with no host it reports that SMTP
is not configured, and mail is held for that reason first. Save a valid address
in Settings → Email, or clear the field to fall back to `NEXUS_EMAIL_FROM`, and delivery resumes on the next poll. Each
held message goes out once it is due: mail that 1.0.0 already scheduled for a
later retry waits for that time, and a long queue drains a batch per poll.

Held mail can still arrive too late to use: a password-reset link expires after
one hour, and a verification link after 24 hours. Mail that 1.0.0 already sent
without a `From:` header, or that its relay refused until the outbox gave up,
is not resent. Ask those users to request a new password reset or verification
email.

`NEXUS_SMTP_PASSWORD` is only sent with the environment's own host, port, TLS
mode and username. If stored settings change any of those, they need their own
stored password; with none (or one the current `NEXUS_SECRET_KEY` cannot
decrypt) no password is sent and the server logs why
([security.md §6](security.md#6-settings-encryption)).

`NEXUS_EMAIL_TEMPLATE_ALLOWED_LINK_HOSTS` is environment-only: a comma-separated
list of exact lowercase hosts, optionally with a non-default port
(`assets.example.com,docs.example.com:8443`). Schemes, paths, credentials and
wildcards fail startup. Subdomains and other ports need their own entries.
Changing it requires a restart.

Email templates may link to the `NEXUS_PUBLIC_URL` origin and to these hosts
only, with the `http` and `https` schemes only. The check covers every template
field, URL attribute and CSS URL, and re-runs after substitution. `body_html` is
limited to a [listed set of elements, attributes and
styles](guides/admin-guide.md#html-you-can-use) and rebuilt from them before it is
sent.

- A stored template that breaks the policy is not used: the server logs
  `Stored email template refused by the link policy; sending the built-in
template` and sends the built-in one, so account recovery keeps working.
  Repair or reset the template to clear it.
- A rendered message that breaks it (for example mass-email HTML linking to an
  unapproved host) is refused with `Refused unsafe email template` and nothing
  is queued.

See the [template authoring rules](guides/admin-guide.md#placeholders).

### Single sign-on

All optional. Providers can also be added in **Admin → Settings → Single
sign-on**. Setup, fields and the login policies are in
[§14](#14-single-sign-on-openid-connect).

| Variable                             | Default   | Notes                                                                                                                                                                 |
| ------------------------------------ | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXUS_OIDC_PROVIDERS`               | _(empty)_ | JSON array of providers, validated at startup like a settings save. Read-only in the admin UI.                                                                        |
| `NEXUS_OIDC_CLIENT_SECRET_<ID>`      | _(unset)_ | A provider's client secret instead of `client_secret` in the JSON; the id upper-cased, `-` as `_`. Never logged.                                                      |
| `NEXUS_OIDC_ALLOW_HTTP_LOOPBACK`     | `false`   | Development only: accept a plain `http://` issuer on exactly `localhost`, `127.0.0.1` or `::1`. Every other issuer must be `https://`.                                |
| `NEXUS_OIDC_ALLOW_PRIVATE_ADDRESSES` | `false`   | Let provider requests reach private, loopback and reserved addresses, for a provider on a private network. Off, every provider host must resolve to public addresses. |
| `NEXUS_SSO_BREAK_GLASS_LOCAL_LOGIN`  | `false`   | Under the `sso_only` policy, still accept password sign-in for `super_admin` accounts. Environment-only; each such sign-in is audited `break_glass`.                  |

### Abuse controls

Registration may be open, so a signed-up account is semi-trusted. These bounds
limit what one account can consume.

**Rate limiters** (installed when `NEXUS_RATE_LIMIT_ENABLED=true`, answer
`429 RATE_LIMITED`): the per-route limits and keys are listed once, in
[security.md, "Rate limiting"](security.md#rate-limiting).

"Account" limiters fall back to the client IP for anonymous requests. All
counters are in memory, **per process**: with N instances the effective limit is
N × these numbers. Enforce hard limits at your proxy if that matters. IP-keyed
limits depend on `NEXUS_TRUSTED_PROXIES` being right, or every request through
your load balancer shares one bucket.

**Per-account API quota** (`NEXUS_MAX_APIS_PER_OWNER`, default 50). A publish
over the limit is refused with `429 QUOTA_EXCEEDED` and
`details: { limit, current, setting }`, before any gateway write.

- It counts APIs the account currently owns. Deleting one frees a slot;
  retiring one does not (a retired API keeps its gateway resources).
- It applies to administrators too.
- The check is serialized per owner within one process. Across N instances a
  simultaneous burst can overshoot by at most N − 1.

**Spec history** (`NEXUS_SPEC_HISTORY_LIMIT`, default 10). When a new revision
becomes current, non-current revisions beyond the newest N (by publication
order) are deleted in the same transaction. The current revision and its
predecessor are always kept. Up to 1000 old rows are pruned per API per upload,
so a long legacy history shrinks over a few uploads. `api.spec_update` audit
rows record `pruned_revisions`.

**Spec change history** (`SPEC_CHANGE_HISTORY_LIMIT`, 100). Each revision that
replaces another also records a change summary for consumers
(`GET /api/catalog/:slug/changes`) in the same transaction. Summaries are kept
apart from the documents, so they survive the pruning above, and are bounded on
their own: the newest 100 per API are kept, and each lists at most 100 changes
with every name cut to 200 characters, so one summary is at most about 115 KiB
of ASCII (more when names are escaped or not ASCII). Real summaries are a few
KiB. Computing one re-reads the previous revision through the upload checks
and compares the two within a fixed work budget, so an upload costs at most one
more parse.

Together these bound per-account spec storage: each document is at most
`MAX_SPEC_BYTES` (2 MiB), so one account stores at most
`2 MiB × (NEXUS_SPEC_HISTORY_LIMIT + 1) × NEXUS_MAX_APIS_PER_OWNER` of
documents — about 1.1 GiB at the defaults — plus at most
`115 KiB × 100 × NEXUS_MAX_APIS_PER_OWNER` of change summaries, about 560 MiB
more in the worst case. Size the database for your provider count.

#### Messaging

Each message writes a message row and an audit row. A **platform thread** (no
`recipient_user_id`) also notifies and emails every active `admin` and
`super_admin`. Broadcasts and mass email fan out further. The bounds (defaults for
the variables are in the [server table](#server)):

| Bound                             | Value                                               | Where                                 |
| --------------------------------- | --------------------------------------------------- | ------------------------------------- |
| New threads / replies             | 10 / 30 per minute per account                      | Rate limiter                          |
| Messages per account              | per rolling 24 h (`0` = unlimited)                  | `NEXUS_MAX_MESSAGES_PER_USER_PER_DAY` |
| Broadcast recipients              | per broadcast (`0` = unlimited)                     | `NEXUS_MAX_BROADCAST_RECIPIENTS`      |
| Broadcasts per admin              | per rolling 24 h (`0` = unlimited)                  | `NEXUS_MAX_BROADCASTS_PER_DAY`        |
| Mass-email recipients             | per campaign (`0` = unlimited)                      | `NEXUS_MAX_MASS_EMAIL_RECIPIENTS`     |
| Mass-email size                   | rendered bytes per campaign (`0` = unlimited)       | `NEXUS_MAX_MASS_EMAIL_BYTES`          |
| Mass-email campaigns per admin    | per rolling 24 h (`0` = unlimited)                  | `NEXUS_MAX_MASS_EMAILS_PER_DAY`       |
| SMTP tests per admin              | 10 per rolling hour; 3 per minute                   | Fixed; rate limiter                   |
| `message_received` email          | 1 per recipient per thread per 10 minutes           | Outbox idempotency key; fixed         |
| `spec_updated` email              | 1 per recipient per API per clock hour              | Outbox idempotency key; fixed         |
| `api_spec_updated` notice         | 1 while unread; rewritten, not repeated             | Checked per recipient; fixed          |
| `spec_updated` emails per fan-out | `NEXUS_MAX_MASS_EMAIL_RECIPIENTS` (`0` = unlimited) | Past it, in-app only                  |

- **The daily budgets are exact across instances.** The count and the insert run
  under a per-sender lease in `edge_leases`. A sender whose lease is held
  elsewhere for over 30 s gets `409 CONFLICT` ("please retry").
- **Refusals write nothing.** Budgets and ceilings answer `429 QUOTA_EXCEEDED`
  with `details` naming the limit and the variable to raise.
- **Admins are subject to the message budget.** Direct and platform threads
  share one budget per sender.
- **Broadcasts do not spend the sender's message budget.** The two broadcast
  ceilings apply instead, checked before any row is written. Set
  `NEXUS_MAX_BROADCAST_RECIPIENTS` above your account count for an announcement
  to reach everyone.
- **A broadcast is counted when attempted.** Its `god.broadcast` audit row is
  written before fan-out; the outcome is a separate `god.broadcast_complete`
  row with `delivered` and `failed`. A `god.broadcast` with no completion row
  means the fan-out ran but the outcome was not recorded. An audience that
  matches nobody is a `400` and is not counted.
- **The `message_received` email does not quote the message** by default,
  because only the first message in each 10-minute window sends one. In-app
  notifications are still one per message.
- **A spec change reaches each grantee account once.** When a revision that
  changes something is published, every account holding an active grant on the
  API (once, whatever its identities hold) except the publisher gets an
  `api_spec_updated` notice and, if the account turned email on (it is off by
  default), a `spec_updated` email. A provider publishing many revisions sends
  each account at most one email per API per clock hour and one notice, which
  is rewritten until it is read; both link to the API's Changes tab, which
  lists every revision.
- **The fan-out is detached, batched and capped.** It runs after the revision
  commits and the publish response does not wait for it. It works in
  transactions of 200 accounts, re-reading each account's grant and status,
  each with an `api.spec_notify` audit row counting who was notified, emailed,
  coalesced, capped or had the channel off; a failed batch is logged at `warn`,
  counted as `failed_batches`, and does not stop the next. One fan-out queues
  at most `NEXUS_MAX_MASS_EMAIL_RECIPIENTS` emails (`0` = unlimited), so a
  large API cannot bury other routine mail. These messages are normal
  priority: verification and password-reset mail is high priority and is
  claimed ahead of them, while other normal mail queued after a fan-out waits
  behind it ([Priority at each claim](#priority-at-each-claim)). Accounts past
  the cap, the ones latest in the API's grant list, get the in-app notice only.
  Fan-outs of one API run one at a time, and of several waiting only the
  newest runs: its audit rows name the others (`superseded_spec_ids`), and if
  any of them broke something, its notices and email say so. **It is
  best-effort:** on a graceful stop the server stops starting batches and
  waits at most 10 seconds for the running ones; the batches left are skipped
  and recorded as `skipped_batches`, and a crash loses the whole fan-out.
  Nothing retries either.
- **Outbox and notification rows accumulate.** Sent `email_outbox` rows and
  `notifications` are kept, and each spec-change fan-out adds up to one
  notification per grantee account (fewer while notices are unread) and up to
  `NEXUS_MAX_MASS_EMAIL_RECIPIENTS` outbox rows. Neither table is purged by the
  portal; prune old sent outbox rows and read notifications on a schedule if
  they grow large.

#### Branding

`GET /api/branding` is unauthenticated. Its payload is cached for
`NEXUS_BRANDING_CACHE_MS` (5 s) with `Cache-Control: public, max-age=…` and an
`ETag`, and concurrent callers share one assembly. It is also rate limited
(120/min per IP). It never sets cookies, so a CDN or reverse proxy may cache it;
every response that does set one is `Cache-Control: private, no-store`.

- Any committed settings write invalidates the cache on the instance that made
  it. Other instances catch up within the TTL; browser and CDN copies within
  their `max-age`.
- The `portal_name` that email templates receive is memoised the same way, so a
  rename reaches mail rendered on another instance within the same TTL.
- `bootstrap_required: true` (open founder seat) is never cached: the server
  reads it live and serves it `Cache-Control: no-store` with no `ETag`, so no
  browser or CDN holds it either, and a founder seated on any instance shows
  everywhere at once. `false` is held for 1 s.

#### Access requests

| Bound                       | Value                                 | Where                                        |
| --------------------------- | ------------------------------------- | -------------------------------------------- |
| Create / cancel             | 10 / 30 per minute per account        | Rate limiter                                 |
| Access requests per account | 20 per rolling 24 h (`0` = unlimited) | `NEXUS_MAX_ACCESS_REQUESTS_PER_USER_PER_DAY` |

The daily budget counts every request created in the window, cancelled ones
included. It is enforced under a per-requester lease before any row is written;
refusals write nothing.

### Test-only

`NEXUS_TEST_POSTGRES_URL`, `NEXUS_TEST_MYSQL_URL`, `NEXUS_TEST_MONGO_URL` and
`NEXUS_TEST_SKIP_SQLITE` are read by the cross-adapter tests, not by the server. See
[`contributing.md`](contributing.md).

### First run and the bootstrap token

While the portal has no active `super_admin`, the next registration becomes one,
and it must present the bootstrap token. The account, its role, the
`bootstrap.super_admin_claimed` settings record and the `auth.register` audit
row are written in one transaction under the cross-instance super-admin lock,
so a failed attempt leaves nothing behind.

- **`NEXUS_BOOTSTRAP_TOKEN` set:** that value is the token. It is never logged.
- **Unset:** each process generates a 32-byte random token and logs it at `warn`
  if the portal has no active super admin once the schema is ready:

  ```text
  ============================================================================
  FIRST-RUN BOOTSTRAP: this portal has no super_admin yet.

  The next registration becomes the portal super_admin, so it must send
  this bootstrap token as `bootstrap_token` (the sign-up form asks for it):

      9f1c…64 hex characters…

  It was generated for this process only: it changes on every restart and
  differs between instances. Set NEXUS_BOOTSTRAP_TOKEN to pin one value
  across restarts and across a multi-instance deployment.
  ============================================================================
  ```

Consequences:

- **Multi-instance deployments must set the variable**; otherwise each instance
  accepts only its own token.
- **A restart replaces a generated token.**
- The token stays valid until an active super admin exists, then is ignored.
- `GET /api/branding` reports `bootstrap_required: true` while the seat is open.
  It never reveals the token.

### Recovering a portal with no super admin

If a portal has accounts but no active `super_admin`, the bootstrap flow above
recovers it: the condition is "no active super admin", not "no accounts".
Ordinary registration is refused with `403 FORBIDDEN` until an administrator is
seated.

1. **Confirm.** `GET /api/branding` returns `bootstrap_required: true` although
   accounts exist.
2. **Get a token.** Use `NEXUS_BOOTSTRAP_TOKEN`, or restart one instance and read
   the banner it prints.
3. **Register** through the sign-up form (or `POST /api/auth/register`) with a
   **new** email address and the token. That account becomes a verified
   `super_admin`; existing accounts are unchanged.
4. **Verify.** `bootstrap_required` is now `false`. The new administrator can
   promote or remove other accounts as needed.

With a seated administrator the token does nothing, so this cannot mint a
second super admin.

### Recovering a portal locked out by CAPTCHA

With CAPTCHA enabled, `POST /api/auth/login` and `POST /api/auth/register`
require a `captcha_token`, and verification **fails closed**: a wrong site key,
an undecryptable secret, an unreachable vendor or a script the browser cannot
load all answer `400 CAPTCHA_FAILED`, for every account.

**Prevention: the activation self-test.** `PUT /api/admin/settings` refuses to
turn CAPTCHA on, or to change its `provider`, `site_key` or `secret_key` while
on, unless the request includes a `captcha_token` the **new** configuration
verifies. Failure is `400 CAPTCHA_SELF_TEST_FAILED` (`details.reason`:
`token_required`, `rejected` or `provider_unreachable`) and stores nothing.
**Admin → Settings → CAPTCHA** renders the widget from the form's values to
produce that token. Turning CAPTCHA off needs no token.

**Recovery: the break-glass variable.**

1. Set `NEXUS_CAPTCHA_ENFORCEMENT=disabled` and restart every instance. Each
   logs a banner while it is set. Nothing in the database changes.
2. Sign in. Register and login skip verification and the widget is hidden
   (`GET /api/auth/captcha` reports `enabled: false`). Those `auth.login` and
   `auth.register` audit rows carry `captcha_bypassed: true`.
3. Fix or disable CAPTCHA in **Admin → Settings → CAPTCHA**. The page and
   `GET /api/admin/settings` (`captcha.enforcement: "disabled"`) show that
   enforcement is off. The self-test still applies. When switching vendors,
   enter the new vendor's secret in the same save (`400 VALIDATION_FAILED`
   otherwise).
4. Remove the variable and restart. Confirm `captcha.enforcement` is `enforced`,
   then sign out and back in.

Do not leave the variable set: registration is unprotected while it is. To run
without CAPTCHA, turn it off in settings, where the change is audited.

---

## 2. Databases and the schema

### Schema and upgrades

From 1.0.0 onward a database created by one Nexus release is upgraded in place
for the next with forward-only migrations; downgrades are not supported.
Pre-1.0 SQL databases (including `v0.6.0`'s two-column `schema_migrations`
ledger on SQLite, PostgreSQL and MySQL) cannot be opened or upgraded in place:
moving from `v0.6.0` on SQL requires starting against a fresh, empty database,
and `v0.5.2` or earlier must move to `v0.6.0` on Edge `v0.9.20` first (see
[Upgrading Nexus](#upgrading-nexus)); a `v0.6.0` MongoDB database remains
readable. **The migrate command creates or upgrades the schema; the server
refuses to start while migrations are pending.**

**The frozen baseline.** Each backend has one base schema:
`server/src/db/schema/base.sql` (SQLite), `base.pg.sql` (PostgreSQL),
`base.mysql.sql` (MySQL) and the `BASE_INDEXES` list in
`server/src/db/adapters/mongodb/index.ts` (MongoDB). It is the 1.0 baseline,
recorded in the ledger as `000_base_v0_6`, and it never changes again. Every
later schema change is a numbered forward migration in
`server/src/db/migrations/` (`NNN_description.sql`, `.pg.sql` and `.mysql.sql`)
with a MongoDB step of the same id. Each release's notes list the migrations it
adds; a release that adds none leaves the schema exactly as it was.

**Who changes the schema.** Nexus reads the `schema_migrations` table (a
collection on MongoDB) in two places:

- **The [migrate command](#initializing-the-schema)**
  (`node server/dist/db/migrate-cli.js`, or `npm run migrate` from a checkout)
  creates the schema in an empty database and applies the migrations an
  existing one lacks. It is the only thing that upgrades a database. Run it once
  per upgrade, with every Nexus instance stopped, after a backup
  ([upgrading Nexus](#upgrading-nexus)).
- **Server startup** creates the schema in a completely empty database (no
  ledger rows), so a first start needs no separate step. It never changes an
  existing database: unless the ledger holds exactly this release's
  migrations, the server refuses to start and says what to run.

| The ledger holds                                                | The migrate command                                                       | Server startup                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------- |
| nothing, or the table is missing                                | creates the base schema, records `000_base_v0_6`, applies every migration | the same                               |
| exactly this release's migrations                               | does nothing and writes nothing                                           | starts                                 |
| `000_base_v0_6` and some of this release's migrations           | applies the rest, in id order, recording each one's checksum and time     | refuses: run the migrate command       |
| one of this release's migrations recorded in progress           | resumes it (MySQL and MongoDB, after an interrupted upgrade)              | refuses: run the migrate command again |
| no `000_base_v0_6`                                              | refuses: incompatible schema or not created by Nexus                      | the same                               |
| a migration id this release does not know                       | refuses: a newer release upgraded the database                            | the same                               |
| a migration whose recorded checksum differs from this release's | refuses: the release or the ledger was modified                           | the same                               |

Every initial ledger-validation or startup refusal (before any migration work
begins) exits non-zero **before any schema or data change is written**, so
existing tables, indexes, ledger rows and application data are left exactly as
they were. Three narrow exceptions apply to auxiliary state rather than
application tables or data: on SQLite, opening a file-backed database sets
`journal_mode = WAL` before the schema check runs (updating the SQLite file
header if the file was in `DELETE` mode); if a non-empty database had no
`schema_migrations` table yet, the check creates an empty `schema_migrations`
table before refusing; and on MongoDB, passing `--force-unlock` deletes the
`schema_migrations_lock` document before reading the ledger. Once the migrate
command starts applying a migration on MySQL (after preflight validation passes)
or MongoDB, it records an `in_progress` marker before applying schema or
document changes. Both also refuse to run when this release's migrations
are missing or altered: the server compiles in the list of migrations it ships,
with their checksums (`server/src/db/migration-manifest.ts`), and checks the
packaged SQL files and the MongoDB steps against it, so an incomplete image
cannot silently skip one.

How a migration is applied:

- **SQLite, PostgreSQL:** each migration and its ledger row commit in one
  transaction, or neither does, and a new database is created (baseline and
  every migration) in one transaction. PostgreSQL receives each migration file
  whole, so function bodies and other dollar-quoted text arrive intact. A file
  that would end that transaction (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`,
  `VACUUM`, or on PostgreSQL anything `CONCURRENTLY`) is refused before any of
  it runs.
- **MySQL:** DDL commits on its own. A MySQL migration contains only
  statements whose finished state Nexus can check in `information_schema`: a
  plain `CREATE TABLE` of a new table, adding a `VARCHAR`, `INT` or `LONGTEXT`
  column, adding an index, widening a text column to `LONGTEXT`, a boolean
  `CHECK`; each on a different object, no `IF [NOT] EXISTS` forms (MySQL would
  skip such a statement without comparing what is there), and no data changes.
  Nexus refuses any other file before running any of it, and refuses a
  migration that creates a table that already exists.
- **MongoDB:** a step is data: the indexes it creates (a no-op for an identical
  index), then `updateMany` changes whose filters skip documents already
  changed. Its checksum covers every part of both. The ledger and the lock are
  always read from the primary with majority read concern and written with
  majority write concern, whatever the connection URL says.

On MySQL and MongoDB, where a migration cannot commit with its ledger entry,
Nexus records the migration **in progress** before its first change and marks it
applied after its last. If the upgrade is interrupted, the entry stays: running
the migrate command again with the same release resumes the migration (each
step that already landed with the intended definition is skipped; one with any
other definition is refused rather than changed), and every other release, and
server startup, refuses the database.

**One migrator at a time.** When there is work to do, the migrate command (and
startup creating an empty database) takes an exclusive lock. It never waits
for the lock and never takes it over: a second migrator exits non-zero with
`Another Nexus instance holds the … schema migration lock`, changing nothing;
run it again once the first has finished.

- **PostgreSQL** takes a transaction-scoped advisory lock
  (`pg_try_advisory_xact_lock`) in every schema transaction and re-reads the
  ledger under it. Run the migrate command over a **direct connection or a
  session-mode pooler**; a transaction-mode pooler (PgBouncer
  `pool_mode = transaction`) is not supported for it.
- **MySQL** takes a database-scoped advisory lock (`GET_LOCK`), held by the
  migrator's session; run the migrate command against the server directly.
- **MongoDB** inserts a lock document into `schema_migrations_lock` (created
  only when there is work). A migrator that crashes leaves it behind, and every
  later migrator is refused, naming the time it was taken. Clear it only after
  confirming that no migrator is running:

  ```bash
  node server/dist/db/migrate-cli.js --force-unlock
  ```

  The command deletes the lock and then runs normally; a migration the crash
  left in progress is resumed.

- **SQLite** is one process: each migration runs under the database write
  lock, after re-reading the ledger.

PostgreSQL's and MySQL's locks end with the session that holds them, so
`--force-unlock` changes nothing there.

To see what a database holds, run
`SELECT * FROM schema_migrations ORDER BY id` (PostgreSQL, MySQL) or
`db.schema_migrations.find().sort({ _id: 1 })` (MongoDB). For SQLite, open the
real database file read-only, with every Nexus instance stopped (the path is
`NEXUS_SQLITE_PATH`; for the Docker volume in [§3](#3-docker), the file inside
`nexus-data`):

```bash
sqlite3 -readonly /var/lib/ferrum-nexus/nexus.sqlite 'SELECT * FROM schema_migrations ORDER BY id'
```

#### What a refusal means

**Incompatible SQL ledger (missing 1.0 columns):**

```text
This PostgreSQL database's schema_migrations table does not have the required
1.0 ledger columns (id, applied_at, checksum, state), so it cannot be opened or
upgraded in place. Its schema and data were not changed. Back up anything you
need, then start this version against a new, empty database (or drop and
recreate this one).
```

This happens when opening a pre-1.0 SQL database (such as a `v0.6.0` two-column
ledger). Follow [Upgrading Nexus](#upgrading-nexus) before changing Edge:
deployments on `v0.5.2` or earlier must move to `v0.6.0` on Edge `v0.9.20`
first, and `v0.6.0` SQL deployments cut over against a fresh, empty database.

**Missing or incompatible baseline:**

```text
This database's schema ledger does not record the expected baseline
000_base_v0_6 (found: …). Its schema and data were not changed. Back up
anything you need, then start this version against a new, empty database (or
drop and recreate this one).
```

Start Nexus against a dedicated, empty database.

**Upgraded by a newer release (a downgrade):**

```text
This database records schema migrations this build of Ferrum Nexus does not
know (016_example): a newer release upgraded it. Downgrades are not supported,
and its schema and data were not changed. Run the release that upgraded it, or
a newer one, or restore the backup taken before that upgrade.
```

Deploy the release that upgraded the database (or a later one). To go back to
this release, restore the backup taken before the upgrade into an empty
database ([upgrade failures and rollback](#upgrade-failures-and-rollback)).

**A checksum mismatch** (`Schema migration … was applied to this database with
checksum …, but this build's … has checksum …`) means a migration changed
after it was applied: the image is not an official release build, or someone
edited the ledger. Run an official release image. If the ledger was edited,
restore the last backup taken before the edit.

**Migrations pending** (server startup: `This database needs schema migrations
this release ships (…), and the server never applies migrations at startup`):
the release is newer than the database. With every instance stopped and a
backup taken, run the migrate command
([upgrading Nexus](#upgrading-nexus)), then start the server. If the message
says another instance is migrating right now, wait for it and start again.

**An interrupted upgrade** (`An upgrade by this release was interrupted
part-way (… in progress)`): a migrate command stopped part-way on MySQL or
MongoDB. Run the migrate command again with the same release; it resumes.

**Lock held** (`Another Nexus instance holds the … schema migration lock`):
another migrator is running. Wait for it to finish. On MongoDB, if you are sure
none is running (one crashed), use `--force-unlock` as described above.

**A gap** (`Schema migration … has not been applied to this database, but
later migrations (…) have`) means a build inserted a migration before one that
already shipped. It is a release defect: run an official release and report
it.

Never edit `schema_migrations` to get past a refusal: Nexus would then run
against, or apply migrations over, a schema it was not written for. Do not point
an older release at a database a newer one used either: from `v0.6.0` on, it
refuses a database with migrations it does not know. Give Nexus a dedicated
database; creating the schema in one that already holds unrelated tables or
indexes with the same names is not supported.

#### Upgrading Nexus

> **Pre-1.0 deployments:** in-place SQL upgrades start from the 1.0 baseline.
> A `v0.6.0` (or earlier) SQLite, PostgreSQL or MySQL database is refused
> unchanged by the migrate command below. For a `v0.6.0` portal on Edge
> `v0.9.20`, follow [Upgrading to Edge v1.0.1](#upgrading-to-edge-v101)
> before changing Edge, then [Upgrading to Edge v1.7.0](#upgrading-to-edge-v170).
> For `v0.5.2` or earlier (on any database driver), first move the running portal to `v0.6.0` on Edge `v0.9.20` using the
> [`v0.6.0` runbook](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#moving-to-a-new-release)
> (including its Edge preflight checks), and only then follow
> [Upgrading to Edge v1.0.1](#upgrading-to-edge-v101) and
> [Upgrading to Edge v1.7.0](#upgrading-to-edge-v170).

1. Read the release notes: the migrations the release adds, and the Ferrum
   Edge release it is validated against. While the old portal still runs, do
   the preflight of every Edge release between the one you run and that one.
2. Stop every Nexus instance.
3. **Back up Nexus and Edge together**, as one point in time, and record their
   secrets ([§5](#5-backup-and-restore)). This backup is your rollback:
   migrations only move forward, and a release refuses a database with
   migrations it does not know. After an upgrade without migrations the
   release you are leaving still opens the database, but that is not
   supported either: restore the backup.
4. If the new release pairs with a newer Edge release, upgrade Edge now, the
   control plane and every data plane together.
5. Apply the migrations once from the **new** image with the production
   environment:

   ```bash
   docker run --rm --env-file nexus.env <new-image> node server/dist/db/migrate-cli.js
   ```

   For SQLite, mount the portal's own database at its configured path, or the
   command migrates an empty database inside a throwaway container. With the
   volume from [§3](#3-docker) (`NEXUS_SQLITE_PATH=/app/data/nexus.sqlite`):

   ```bash
   docker run --rm --env-file nexus.env -v nexus-data:/app/data <new-image> \
     node server/dist/db/migrate-cli.js
   ```

   Use the same bind mount instead if the portal runs with one.

   It prints `Schema ready (driver: …).` and exits `0`, or prints a refusal or
   a failure and exits non-zero. Re-running it is safe. Always run this step
   when upgrading: the new release's server refuses to start while migrations
   are pending. On PostgreSQL, point it at the database directly or through a
   session-mode pooler.

6. Start the new release on every instance.
7. Verify: `GET /api/health` is `ok`, `schema_migrations` lists `000_base_v0_6`
   and the release's migrations with their checksums, an administrator can
   sign in, and a known client can call an API through the gateway (see
   [verifying a restore](#verifying-a-restore)).

#### Upgrading the Compose stack

The [Compose example](#compose) builds the Nexus image from your checkout, and
`docker compose up -d` does not rebuild it. Without the `build` below, the old
release keeps running after the checkout, and its migrate command reports the
schema as ready too.

Work from the repository root, in a shell that has the stack's own four secrets
exported (do not generate new ones). Do steps 1 to 3 above first. This stops the
portal; Compose also needs the running release's `FERRUM_EDGE_IMAGE` for it:

```bash
set -a
. ./release/compatibility.env
set +a
docker compose stop nexus
```

Then:

```bash
git fetch --tags origin
git checkout --detach v1.7.0
cp docker/docker-compose.example.yml docker-compose.yml
set -a
. ./release/compatibility.env
set +a
docker compose up -d ferrum-edge
docker compose build nexus
docker compose run --rm nexus node server/dist/db/migrate-cli.js
docker compose up -d nexus
```

The `cp` replaces your `docker-compose.yml`; carry over any changes you made to
it. The gateway answers nothing for the few seconds its container is replaced.
To roll back, restore the paired backup as described below, and check out and
build the old release in the same way.

#### Migrations in v1.6.0

`v1.6.0` adds one migration. It only adds an index; no row changes. `v1.7.0` adds none.

| Migration                         | Adds                                                              | Used by                                          |
| --------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------ |
| `018_consumers_namespace_created` | `ix_consumers_namespace_created` on `consumers`, on every backend | the pages of the gateway reconciliation's checks |

**The new server refuses to start on an existing database until the migrate
command has run.** Restarting with a new image is not enough, and a rolling
upgrade is not possible. [Upgrading to Edge v1.6.0](#upgrading-to-edge-v160) has the
steps in order: stop every instance, back up, upgrade Edge, run the migrate command
from the new release, start. From `v1.4.0` or earlier, the same command also applies
the [migrations in v1.5.0](#migrations-in-v150).

After the migrate command, check that the ledger lists the id with state `applied`,
with the [query for your database](#schema-and-upgrades). On the Compose stack:

```bash
docker compose exec postgres \
  psql -U nexus -d nexus -c 'SELECT id, state FROM schema_migrations ORDER BY id'
```

`Schema ready` alone does not show this: the migrate command of an older release
prints it too and applies nothing. If the id is missing, the old release ran; build
the new one and run its migrate command.

The build blocks writes and needs working space as described for the
[migrations in v1.5.0](#migrations-in-v150), here on `consumers`. With one million
consumers, it took less than two seconds on PostgreSQL and MySQL test servers with
data in memory, and the finished index takes about 90 MB. Expect longer on slow disks.

**Going back.** `v1.5.0` and the earlier 1.x releases refuse a database with this
migration, both at startup and in their migrate command, and change nothing. Going
back needs the backup from before the upgrade: see
[Rolling back from v1.6.0](#rolling-back-from-v160).

#### Migrations in v1.5.0

`v1.5.0` adds the first two migrations since the 1.0 baseline. Both only add an
index; no row changes.

| Migration                              | Adds                                                                                                   | Used by                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `016_access_requests_latest`           | `ix_access_requests_user_api_latest` on `access_requests`, on every backend                            | the access state on each catalog page                   |
| `017_api_specs_rolled_back_from_index` | `ix_api_specs_rolled_back_from` on `api_specs`, on SQLite and PostgreSQL; nothing on MySQL and MongoDB | publishing past the revision limit, and deleting an API |

**The new server refuses to start on an existing database until the migrate
command has run.** Restarting with a new image is not enough, and a rolling
upgrade is not possible. [Upgrading to Edge v1.5.0](#upgrading-to-edge-v150) has the
steps in order: stop every instance, back up, upgrade Edge, run the migrate command
from the new release, start.

After the migrate command, check that the ledger lists both ids, with the
[query for your database](#schema-and-upgrades). On the Compose stack:

```bash
docker compose exec postgres \
  psql -U nexus -d nexus -c 'SELECT id, state FROM schema_migrations ORDER BY id'
```

Both must be there with state `applied`, on every backend, including the ones
where `017` has nothing to do. `Schema ready` alone does not show this: the
migrate command of an older release prints it too and applies nothing. If the ids
are missing, the old release ran; build the new one and run its migrate command.

**Time and locks.** With one million access requests and 220,000 revisions,
creating the indexes took a few seconds on PostgreSQL and MySQL test servers with
data in memory. Expect longer on slow disks. PostgreSQL blocks writes to each
table while its index is built, and SQLite blocks all writes. On MySQL, a session
that keeps a transaction open on `access_requests` blocks the command. It waits at
most 30 seconds for each such lock, or less if the server's `lock_wait_timeout` is
shorter, and then fails. End that session and run the command again.

**Disk space.** The finished `016` index takes about 175 MB per million access
requests. The `017` index is much smaller. Building an index needs working space
on top, so check these places first:

- **SQLite:** the new index is written to the `-wal` file beside the database and
  then copied into the database, so the database directory needs about twice the
  size of the index. A large sort also uses SQLite's temporary directory.
- **PostgreSQL:** sort files in the data directory (or `temp_tablespaces`) when
  the sort does not fit in `maintenance_work_mem`, and WAL for the new index in
  `pg_wal`, which stays longer while archiving or a replication slot lags.
- **MySQL:** sort files in `innodb_tmpdir`, or `tmpdir` if that is not set. This
  is often another, smaller file system than the data directory.
- **MongoDB:** sort files under the data directory when the build does not fit in
  memory.

**Going back.** `v1.4.0` and the earlier 1.x releases refuse a database with these
migrations, both at startup and in their migrate command, and change nothing.
Dropping the indexes or editing the ledger is not a supported way back. Stop every
instance, restore the paired backup from before the upgrade, and start the Nexus and
Edge releases that wrote it
([upgrade failures and rollback](#upgrade-failures-and-rollback)). Everything
written after the backup is lost.

#### Upgrade failures and rollback

A failed migration exits non-zero and names itself
(`Schema migration 016_example failed: …`, followed by the driver error). The
migrations before it stay applied and recorded.

- **SQLite, PostgreSQL:** the failed migration rolled back with its ledger row.
  Fix the cause (disk space, permissions, a lock held by another client) and
  run step 5 again. The servers refuse to start until it succeeds.
- **MySQL, MongoDB:** if a migration fails **after** starting to apply changes
  (on MySQL, after preflight validation passes), earlier statements may have
  committed and the migration usually stays recorded in progress, so no other
  release will open the database. If the final ledger update committed on the
  server before its acknowledgement was lost, the command reports failure even
  though the ledger row already says `applied`. Fix the cause and run step 5
  again with the same release: it is safe to re-run, and will either resume an
  `in_progress` migration (skipping what already landed), skip the already
  applied migration and run any remaining ones, or find the schema already
  current if no migrations remain. On MySQL, a preflight refusal (for example
  an unsupported statement or a `CREATE TABLE` target that already exists) exits before
  inserting an `in_progress` row and before running any DDL. A column, index or
  constraint that exists with another definition is refused; restore the
  backup.
- **A failure that repeats** is a release defect. Restore the backup and run the
  previous release, and report it.

To roll back, stop every instance, restore the paired pre-upgrade backup (the
Nexus database into an empty database, and the Edge snapshot into the Edge
release it came from) and start the previous release with the same secrets.
Everything written after the backup is lost
([recovery and rollback limits](#recovery-and-rollback-limits)).

### Initializing the schema

The migrate command creates the schema in an empty database and upgrades an
existing one. The server also creates the schema when it starts against a
completely empty database, so a first start needs no separate step; it never
upgrades one. To create or upgrade the schema as a separate step:

```bash
npm run migrate                      # from a checkout, at the repo root
node server/dist/db/migrate-cli.js   # from a built image
```

Use the root script, not `npm run migrate --workspace server`: only the root
script builds `@ferrum-nexus/shared` first. The runtime image contains only the
compiled output (`shared/dist`, `server/dist`, `web/dist`), so inside a
container use the compiled entry point:

```bash
docker exec <container> node server/dist/db/migrate-cli.js
docker run --rm --env-file .env <image> node server/dist/db/migrate-cli.js
```

The CLI loads the same environment. It creates the base schema in an empty
database, applies the migrations the ledger lacks, prints
`Schema ready (driver: postgres).` and exits `0`. Against a database it must
refuse (incompatible pre-1.0 SQL ledger, missing baseline, upgraded by a newer
release, or with a checksum mismatch; see [schema and upgrades](#schema-and-upgrades)), when this
release's migration files are missing or altered, when another migrator holds
the lock, or when a migration fails, it prints the error and exits non-zero.
Run it with every Nexus instance stopped. `--force-unlock` (in the image:
`node server/dist/db/migrate-cli.js --force-unlock`) first clears a MongoDB
migration lock a crashed migrator left behind; use it only after confirming no
migrator is running.

`npm run build --workspace server` copies `server/src/db/schema/` and
`server/src/db/migrations/` to `server/dist/db/`, replacing stale files. The
loaders find them relative to their own module, not the working directory.

### SQLite

The default, and fine for a single-instance portal.

```bash
NEXUS_DB_DRIVER=sqlite
NEXUS_SQLITE_PATH=/var/lib/ferrum-nexus/nexus.sqlite
```

- Pragmas: `foreign_keys = ON`, `busy_timeout = 5000`; file databases also use
  `journal_mode = WAL` and `synchronous = NORMAL`.
- **WAL means three files** (`nexus.sqlite`, `-wal`, `-shm`). Copying only the
  main file of a running database gives a broken backup.
- Transactions are serialized through an in-process queue; other store calls
  wait until the open transaction ends.
- Only one process may write. Do not point two instances at one file, and do
  not use NFS.

### PostgreSQL

```bash
NEXUS_DB_DRIVER=postgres
NEXUS_DB_URL=postgres://nexus:secret@db.internal:5432/nexus
```

- Pool: `max: 10`, `idleTimeoutMillis: 30000`. A transaction holds one client
  throughout.
- TLS and other options go in the URL. node-postgres, the driver Nexus uses,
  verifies the server certificate for `sslmode=require`, `prefer` and
  `verify-ca` exactly as for `verify-full` (unlike libpq), and logs a
  `SECURITY WARNING` saying so; write `?sslmode=verify-full` to make that
  explicit. The host in the URL must be a name the certificate lists. Trust a
  private CA with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` in the environment the
  server and the migrate command start with (Node reads it only at launch, so
  setting it in the Nexus `.env` file has no effect), or with
  `&sslrootcert=/path/to/ca.pem`. A server with a certificate the process does
  not trust stops the portal at startup (`self-signed certificate`).
  `?uselibpqcompat=true&sslmode=require` restores libpq's encrypt-only meaning,
  which does not authenticate the server.

### MySQL

```bash
NEXUS_DB_DRIVER=mysql
NEXUS_DB_URL=mysql://nexus:secret@db.internal:3306/nexus
```

- Pool: `connectionLimit: 10`, `waitForConnections: true`.
- `charset: utf8mb4_general_ci`, `multipleStatements: false`,
  `dateStrings: true`. Use a `utf8mb4` database.
- Timestamps are ISO-8601 strings in `VARCHAR` columns, so server time-zone
  settings cannot change them.
- TLS and other mysql2 connection options go in the URL query, one option per
  parameter. A value that parses as JSON is used as JSON, and Nexus sets none
  of the options below, so the URL decides them.

#### Authenticating over a connection without TLS

MySQL 8's default account plugin, `caching_sha2_password`, needs the server's
RSA public key to send the password when its login cache is cold (the first
login after a server restart or a password change) and the connection has no
TLS; `sha256_password` needs it on every such login. mysql2, the driver Nexus uses, no longer fetches that key from the server
over a connection without TLS unless told to, because anyone on the network
path could substitute their own key and recover the password. Such a login
fails with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. Choose one, in order of
preference:

- **TLS:** `?ssl={"verifyIdentity":true}` verifies the server certificate
  against Node's default CAs and checks it names the URL's host (mysql2 checks
  only the chain without `verifyIdentity`). Use a DNS name the certificate
  names: with an IP address in the URL, mysql2 sends no server name and the
  check runs against `localhost`. Add a private CA with
  `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` in the environment the server and the
  migrate command start with (for example the container's `environment`):
  Node reads it only at launch, so setting it in the Nexus `.env` file has no
  effect.
- **Pin the server's key:** `?serverPublicKey=<URL-encoded PEM>`, the contents
  of the server's `public_key.pem` in its data directory.
- **Opt in to fetching the key:** `?allowPublicKeyRetrieval=true` accepts the
  risk above. Use it only where nothing untrusted is on the path, such as a
  database on the same host reached over loopback.

```bash
NEXUS_DB_URL='mysql://nexus:secret@db.internal:3306/nexus?ssl={"verifyIdentity":true}'
```

Accounts on `mysql_native_password`, and connections that already use TLS, are
not affected by the key change. mysql2 3.26 also refuses two URL values it used
to accept, whatever the transport: `enableCleartextPlugin` must be `true` or
`false` (not `1` or `0`), and `maxPreparedStatements` must be a positive
integer.

### Retrying interrupted MySQL schema changes

MySQL DDL commits on its own, outside the schema ledger, so neither the base
schema nor a migration can be applied in one transaction. Every statement in
`base.mysql.sql` is a `CREATE TABLE IF NOT EXISTS` with its indexes and
constraints inline, and a MySQL migration may contain only statements whose
finished state Nexus checks in `information_schema` before and after running
them, each changing a different object. Nexus refuses a file before running any
of it if one statement is not replayable. The base schema's ledger entry is
written only after every table exists, so a first start that stops part-way
leaves the ledger empty and the next start replays the file. A migration is
recorded in progress before its first statement and marked applied after its
last, so running the migrate command again with the same release resumes it. Either way, tables,
columns and indexes that already exist with the intended definition are
skipped, with their rows. A database-scoped advisory lock (`GET_LOCK`), never
waited for, keeps a second migrator out.

### MongoDB

```bash
NEXUS_DB_DRIVER=mongodb
NEXUS_DB_URL=mongodb://mongo-a:27017,mongo-b:27017/nexus?replicaSet=rs0
```

**Supported servers: MongoDB 4.4.2 through 9.0.** The `mongodb` 7.x Node.js
driver rejects servers older than 4.4 (wire version 9), and `init()` sends the
`hello` command, which MongoDB added in 4.4.2. CI runs the store contracts on
MongoDB 9.0 and the standalone-refusal check on 4.4.29. Azure Cosmos DB for
MongoDB accounts on server version 4.2 or older and AWS DocumentDB 3.6/4.0 are
below that floor. MongoDB 8.0.21+, 8.3 and 9.0 refuse to start on Linux
kernels 6.19 through 7.0.13 (SERVER-125742, SERVER-121912), which includes
hosts whose kernel reports 7.0.0 such as Ubuntu 26.04. 9.0.4 relaxes that for
Ubuntu kernels that carry the fix (SERVER-136272): it starts on
`7.0.0-1017-azure` but still refuses `7.0.0-1012-azure`. mongod checks the
kernel only while tcmalloc's per-CPU caches are active, and those need the
`rseq` registration that the official image frees by setting
`GLIBC_TUNABLES=glibc.pthread.rseq=0`. CI overrides it with
`GLIBC_TUNABLES=glibc.pthread.rseq=1`: glibc keeps `rseq`, tcmalloc falls back
to per-thread caches, and mongod starts on any kernel, at some cost in
allocator throughput. `db.serverStatus({ tcmalloc: 1 }).tcmalloc.usingPerCPUCaches`
reports `false` when the override is in effect. In production, prefer a
kernel with the fix; the override suits hosts where that throughput cost is
acceptable.

**A replica set or sharded cluster is required.** `init()` checks with `hello`
and refuses to start against a standalone `mongod`:

```
MongoDB is running as a standalone server, which cannot execute the
multi-document transactions credential rotation and grant approval depend on.
Deploy a replica set …
```

On a sharded cluster, leave Nexus's collections unsharded. Nexus joins them with
`$lookup`, and MongoDB before 5.1 cannot join a sharded collection.

`NEXUS_DB_ALLOW_STANDALONE=true` skips the check for development only. With it,
transactions run their steps in order but without atomic commit, so a failure
part-way (for example during an approval) leaves partial writes. Do not use it
in production.

Indexes are created by `migrate()` from `BASE_INDEXES` and from each step in
`MONGO_MIGRATIONS`, and recorded in `schema_migrations` like the SQL backends'.
Collections are created by their first insert. `createIndex` is a no-op for an
existing identical index and each step's updates skip documents already
changed, so a migrate command interrupted part-way finishes when it is run
again with the same release. A lock document in `schema_migrations_lock` keeps
a second migrator out ([one migrator at a time](#schema-and-upgrades)).

**Connection handshake metadata.** The `mongodb` driver sends client metadata
in the handshake of every connection. The server writes it to its log (the
`client metadata` entry for each accepted connection), and `$currentOp` and
the profiler show it. Nexus's client sends:

- `driver`: `nodejs` and the driver version.
- `os`: type, name, architecture and kernel release.
- `platform`: the Node.js version and byte order.
- `application.name`, only when `NEXUS_DB_URL` sets `appName`.
- `env`, when the process runs in AWS Lambda, Azure Functions, Google Cloud
  Functions or Cloud Run, or Vercel: the platform's name, and the region,
  memory and timeout from that platform's environment variables.
- `env.container`: `runtime: docker` when `/.dockerenv` exists, and
  `orchestrator: kubernetes` when `KUBERNETES_SERVICE_HOST` is set.

From driver 7.10 the driver also sends `env.agent`, taken from the first of a
list of environment variables that is set: `AI_AGENT`'s own value (lowercased,
at most 64 bytes), or a fixed name for `CLAUDECODE`, `CURSOR_AGENT` and the
others. Nexus has no use for those variables, so it removes them from its own
process environment before it creates the client, and `env.agent` is never
sent. The list is `DRIVER_AGENT_ENV_VARIABLES` in
`server/src/db/adapters/mongodb/client-metadata.ts`.

### Transactions and contention retries

Atomic writes run in `store.transaction`. Within one instance transactions run
one at a time; across instances the database may roll one back because of a
collision:

| Engine     | Reported as                                                                                               |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| MySQL      | `ER_LOCK_DEADLOCK` (1213), `40001` (a plain `ER_LOCK_WAIT_TIMEOUT` (1205) is **not** retried — see below) |
| PostgreSQL | `40001` serialization failure, `40P01` deadlock                                                           |
| MongoDB    | `WriteConflict` (112), labelled `TransientTransactionError`                                               |
| SQLite     | cannot happen (one connection)                                                                            |

Nexus re-runs the transaction in these cases:

- **MySQL, PostgreSQL:** up to 5 attempts, with jittered exponential backoff of
  5–200 ms.
- **MongoDB:** retries for up to 5 s of contention on the same backoff; the
  whole transaction is capped at 15 s.
- **If it still fails:** `409 CONFLICT` with
  `details.reason: "transaction_contention"`. On MongoDB, a commit whose outcome
  the driver could not confirm is `409 CONFLICT` with
  `details.reason: "transaction_commit_unknown"`; check state before retrying.
- Uniqueness violations, validation errors and lost connections are not retried.
  MySQL `ER_LOCK_WAIT_TIMEOUT` (1205, SQLSTATE `HY000`) is deliberately not
  retried either: the transaction rolls back and the error propagates at once
  to the caller's normal error handling (a `40001`-labelled error still is
  retried).
- Emails, gateway calls and notifications happen after commit, so a retry never
  repeats them.

Occasional retries are normal. A steady stream of `transaction_contention`
conflicts means a hot row (often one busy thread or account) worth
investigating.

---

## 3. Docker

### Single container

Build the image and create the deployment's environment file once:

```bash
docker build -t ferrum-nexus -f docker/Dockerfile .

# Once: generate the master key into a file you keep. The database in the
# nexus-data volume is only readable with this exact key, so never overwrite it.
if [ ! -e nexus.env ]; then
  (
    umask 077
    printf 'NEXUS_SECRET_KEY=%s\n' "$(openssl rand -hex 32)" > nexus.env
    cat >> nexus.env <<'ENV'
FERRUM_ADMIN_URL=http://ferrum-edge:9000
FERRUM_ADMIN_ALLOW_INSECURE_HTTP=true
FERRUM_ADMIN_JWT_SECRET=change-me-at-least-32-characters-long
FERRUM_GATEWAY_PUBLIC_URL=https://api.example.com
NEXUS_PUBLIC_URL=https://portal.example.com
ENV
  )
fi
```

`nexus.env` holds the only copy of `NEXUS_SECRET_KEY`. Back it up with the
volume and never regenerate it for an existing volume: a different key leaves
the stored SMTP password, CAPTCHA secret, single sign-on client secrets and
gateway recovery records unreadable and signs everyone out
([§7](#7-rotating-nexus_secret_key)).

The checkout ignores `/nexus.env` because it contains deployment secrets.
Keep it out of version control; an ignore rule does not remove a file that
Git already tracks. If it is already tracked, run `git rm --cached -- nexus.env`
from the checkout root to stop tracking it while keeping the local file.
If it was committed and exposed, rotate its credentials
and follow the master-key rotation procedure in §7 while retaining the key
needed for existing backups.

Before the first start, edit `nexus.env`:

- **`FERRUM_ADMIN_JWT_SECRET`**: replace the placeholder with the gateway's own
  `FERRUM_ADMIN_JWT_SECRET`. A mismatch does not prevent startup, but gateway
  operations fail authentication.
- **`FERRUM_ADMIN_URL`**: the gateway's Admin API as reached from inside the
  Nexus container. The value above suits a gateway container named
  `ferrum-edge` on the same host, such as the one from
  [Getting started, step 2](getting-started.md#2-start-a-ferrum-edge-gateway):
  the start command below puts both containers on one Docker network and
  reaches the gateway by container name. For a gateway elsewhere, use its
  `https://` Admin URL and remove `FERRUM_ADMIN_ALLOW_INSECURE_HTTP`: over plain
  `http://`, Nexus sends its Admin API bearer tokens in cleartext, so keep that
  override for a trusted private network such as this shared Docker network
  ([security guide](security.md#9-ferrum-edge-admin-jwt-hygiene)).
  `host.docker.internal` is provided by Docker Desktop and Rancher Desktop. On
  Linux Docker Engine, `--add-host=host.docker.internal:host-gateway` maps it
  to the default bridge's gateway address by default, which does not reach a
  port the gateway publishes only on `127.0.0.1`.
- **`FERRUM_GATEWAY_PUBLIC_URL`**: the origin of the gateway's proxy listener
  as API clients reach it. Nexus appends each API's listen path to it to build
  the API's `invoke_url` (for example `https://api.example.com/nexus/orders`),
  unless a **Gateway** URL is saved in the admin settings, which takes
  precedence; with neither, `invoke_url` is `null`. Nexus refuses an upstream
  on any gateway host (the saved Gateway URL, this value and `FERRUM_ADMIN_URL`,
  whatever the port), so every one of those host names must resolve from inside
  the container. A publish that reaches that
  check fails with `400 SPEC_INVALID` (`details.reason: "gateway_unresolvable"`)
  while any of them does not, even if the others resolve.
- **`NEXUS_PUBLIC_URL`**: the `https://` origin of the TLS terminator in front
  of the portal (§4).
- **Backend egress.** Choose the gateway's egress mode with the portal's:
  - **Default (`NEXUS_ALLOW_PRIVATE_UPSTREAMS` unset or `false`).** Run the
    gateway with `FERRUM_BACKEND_ALLOW_IPS=public` and no
    `FERRUM_BACKEND_ALLOW_CIDRS` override, as the [Compose](#compose) example
    does. Nexus publishes only to a gateway that proves public-only backend
    egress. Against one that cannot, such as Edge's default `both`,
    `/api/health` reports `degraded` (an admin session sees
    `edge.reason: "backend_egress_unverified"`; other callers see
    `"unspecified"`), and a publish that reaches the gateway fails with
    `502 EDGE_ERROR` (`details.kind: "backend_egress_unverified"`).
  - **Private upstreams on purpose.** Add `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true`
    to `nexus.env` and configure the gateway to admit those upstreams. Its
    default mode does; under `FERRUM_BACKEND_ALLOW_IPS=public`, list them in
    `FERRUM_BACKEND_ALLOW_CIDRS`. Nexus still refuses an upstream on a gateway
    host. See
    [backend egress admission](#backend-egress-admission-and-the-public-only-guarantee).

Then start the portal:

```bash
# Once, for a gateway container on this host: share a Docker network with it.
docker network create ferrum-nexus
docker network connect ferrum-nexus ferrum-edge

# Every start, including after the container is removed, reuses nexus.env.
# Publish on loopback only and put a TLS terminator in front (see §4).
# A bare -p 8787:8787 exposes an unbootstrapped portal on every interface.
docker run -d --rm --name nexus -p 127.0.0.1:8787:8787 \
  --network ferrum-nexus \
  --env-file nexus.env \
  -v nexus-data:/app/data \
  ferrum-nexus

# First run only: wait for the portal to answer (about a minute at most), then
# read the generated bootstrap token from the log.
deadline=$((SECONDS + 60))
until curl -sf --max-time 2 http://127.0.0.1:8787/api/health >/dev/null; do
  if ! docker container inspect nexus >/dev/null 2>&1; then
    echo 'Nexus exited: run the same docker run without -d to see why.' >&2
    break
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo 'Nexus is still starting: read docker logs nexus.' >&2
    break
  fi
  sleep 1
done
docker logs nexus 2>&1 | grep -A8 'FIRST-RUN BOOTSTRAP'
```

If the block prints `Nexus exited`, Nexus refused to start and `--rm` removed
the container with its log. Run the same `docker run` without `-d` to see the
error in the terminal, correct `nexus.env`, and start it again. If it prints
`Nexus is still starting`, the container is still running: read
`docker logs nexus`, and once the portal answers, run the last line again for
the token.

For a gateway on another host, skip the two network commands and drop
`--network ferrum-nexus`. Joining the network changes how Nexus reaches the
gateway only: the gateway's own `-p 127.0.0.1:…` bindings stay as they were,
on host loopback. `docker stop nexus` followed by the same `docker run` resumes
the same portal.

The recipe leaves `NEXUS_BOOTSTRAP_TOKEN`
unset, so each start generates a token and logs it while the portal has no
super admin ([First run](#first-run-and-the-bootstrap-token)); a restart before
you register replaces it. If you set `NEXUS_BOOTSTRAP_TOKEN` instead, put it in
`nexus.env` too: Nexus never logs a token you supply.

The image ([`docker/Dockerfile`](../docker/Dockerfile)) is a two-stage build on
a digest-pinned `node:22-bookworm-slim`. The supported Node range is
`^22.22.2 || ^24.15.0 || >=26.0.0`.
Dependabot advances the pinned digest within that channel, so the exact Node 22
patch release changes over time. The image sets:

- `NODE_ENV=production`, and runs as the unprivileged `node` user.
- `NEXUS_HOST=0.0.0.0`, `NEXUS_PORT=8787`.
- `NEXUS_SQLITE_PATH=/app/data/nexus.sqlite` with `/app/data` as a `VOLUME`.
  **Mount it, or the SQLite database is lost with the container.**
- `NEXUS_WEB_DIST=/app/web/dist`, so the SPA and API share one origin.
- A `HEALTHCHECK` on `GET /api/health`: every 30 s, 10 s timeout, 20 s start
  period, 3 retries. It fails only on a non-2xx answer, which means the database
  is down; a gateway outage (`degraded`) keeps the container healthy. See
  [§9](#9-health-checks).

### Compose

[`docker/docker-compose.example.yml`](../docker/docker-compose.example.yml)
runs Nexus, PostgreSQL and a Ferrum Edge gateway:

```bash
cp docker/docker-compose.example.yml docker-compose.yml
set -a
. ./release/compatibility.env
set +a
export NEXUS_SECRET_KEY=$(openssl rand -hex 32)
export NEXUS_DB_PASSWORD=$(openssl rand -hex 16)
export FERRUM_ADMIN_JWT_SECRET=$(openssl rand -hex 32)
export FERRUM_BASIC_AUTH_HMAC_SECRET=$(openssl rand -hex 32)
docker compose up -d
```

The four secrets and `FERRUM_EDGE_IMAGE` are required (`${VAR:?…}`); keep the
secrets stable across restarts. [`release/compatibility.env`](../release/compatibility.env)
pins the Edge image by digest (see [Compatible versions](#compatible-versions)). That
is the release the acceptance suite ([`e2e/`](../e2e/README.md)) tests against;
other Edge versions are unverified.

The quickstart pins its PostgreSQL and Alpine images by multi-architecture
digest and sets `FERRUM_BACKEND_ALLOW_IPS=public` on Edge, so the gateway
rechecks public-address policy when it opens each upstream connection. A
deployment that sets `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true` must configure
`FERRUM_BACKEND_ALLOW_CIDRS=<intended private ranges>` while keeping
`FERRUM_BACKEND_ALLOW_IPS=public`. Public mode also screens plugin endpoints,
including private Redis URLs. Under the public profile, any allow-CIDR override
removes the public-only guarantee and refuses backend writes (see
[backend egress admission](#backend-egress-admission-and-the-public-only-guarantee)).

The required `checks` job enforces digest pins for registry-image references in
the tracked operational file forms described in
[image-pin-check.md](image-pin-check.md), with explicit local-build exceptions;
that page lists its scope, exceptions and parser limits. Dependabot proposes the
configured Compose and Dockerfile digest updates, which are reviewed with the
source change; GitHub Actions workflow service images and images in workflow
`docker run` commands need a manual digest refresh when their readable tags
change.

The portal is on `http://127.0.0.1:8787` and the gateway proxy listener on
`http://127.0.0.1:8000`, both bound to loopback. Before adapting it:

- It sets `NEXUS_COOKIE_SECURE=false` so sessions work over plain HTTP on
  loopback. Behind TLS, set `NEXUS_PUBLIC_URL=https://…` and
  `NEXUS_COOKIE_SECURE=true`.
- `FERRUM_GATEWAY_PUBLIC_URL` defaults to `http://127.0.0.1:8000`; override it
  with the real gateway origin elsewhere.
- Both services read `FERRUM_ADMIN_JWT_SECRET` from the same variable, and both
  use `FERRUM_NAMESPACE: nexus`.
- `FERRUM_ADMIN_ALLOW_INSECURE_HTTP` (Nexus) and
  `FERRUM_ALLOW_INSECURE_ADMIN_HTTP` (Edge) are safe only because the Admin API
  is reachable only on the compose network. Do not publish its port.
- Nexus waits for PostgreSQL's `pg_isready` healthcheck before starting. The
  database password comes from `NEXUS_DB_PASSWORD` and is used for both
  `POSTGRES_PASSWORD` and `NEXUS_DB_URL`.
- A one-shot `ferrum-edge-init` container `chown`s the `ferrumdata` volume to
  `65532:65532` (Edge's user) before the gateway starts.
- Optionally export `NEXUS_BOOTSTRAP_TOKEN`; otherwise read the generated one
  with `docker compose logs nexus`.

---

## 4. Running behind TLS and a reverse proxy

Nexus does not terminate TLS. Put it behind nginx, Caddy or a load balancer and
set:

```bash
NEXUS_TRUSTED_PROXIES=10.0.0.0/8   # or: 1, meaning "one hop"
NEXUS_COOKIE_SECURE=true           # the default outside development
NEXUS_PUBLIC_URL=https://portal.example.com
```

These are two separate decisions:

1. `NEXUS_COOKIE_SECURE` marks `nexus_session` and `nexus_csrf` `Secure` and
   sends HSTS (`max-age=31536000; includeSubDomains`).
2. `NEXUS_TRUSTED_PROXIES` decides whether `X-Forwarded-For` sets
   `request.ip`, which is recorded in sessions and audit rows and keys the
   IP rate limiters.

**Name the proxy or count the hops; never trust everything.** Clients control
the left-most `X-Forwarded-For` entry, so trusting every proxy lets anyone forge
their audit IP and dodge rate limits. Nexus cannot be configured that way: use
an allowlist (`10.0.0.0/8`) or a hop count (`1` if exactly one proxy is in
front).

Serve the SPA and API on **one origin**: cookies are `SameSite=Lax` and there
is no CORS support. The simplest setup lets Nexus serve the built SPA
(`NEXUS_WEB_DIST`, or the Docker image) and proxies the whole origin to it.
Non-`/api` 404s fall back to `index.html`, so client-side routes survive a
reload.

```nginx
location / {
    proxy_pass         http://127.0.0.1:8787;
    proxy_set_header   Host              $host;
    proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header   X-Forwarded-Proto $scheme;
}
```

Nexus sets its own security headers (CSP with `frame-ancestors 'none'`,
`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`). Do not let the proxy
overwrite them; see [`security.md`](security.md#8-csp-and-response-headers).

---

## 5. Backup and restore

A deployment is recoverable only as a **pair**: the Nexus database and the
Ferrum Edge state, taken at the same moment, plus the secrets both used. Neither
can be rebuilt from the other. Nexus stores the gateway's consumer and proxy
ids but never credential secrets; Edge stores credentials and ACL groups but
nothing about accounts, approvals or audit history.

### What to back up

1. **The Nexus database**, every table, including `schema_migrations`,
   `consumers`, `gateway_identities` and `credential_metadata` (the mapping into
   Edge). Commands are below.
2. **Nexus secrets and settings:** `NEXUS_SECRET_KEY` (without it, encrypted
   settings are unreadable and sessions and email links stop working;
   [§7](#7-rotating-nexus_secret_key)), `FERRUM_ADMIN_JWT_SECRET`,
   `FERRUM_ADMIN_JWT_ISSUER`, `FERRUM_NAMESPACE` and `FERRUM_ADMIN_URL`. Keep
   them in a secret manager, not beside the dumps.
3. **The Ferrum Edge state** for that namespace: proxies, consumers with
   credentials and ACL groups, plugin configs, upstreams and API specs. Back up
   Edge's database with its own tooling, or use Edge's Admin API `GET /backup`
   with `X-Ferrum-Namespace` set to the portal's namespace (without it Edge
   exports its default `ferrum` namespace) and no `resources` filter, and
   check that the response did not carry `X-Data-Source: cached` (a cached
   export lacks the API specs and their ownership) and that the saved
   export's resources carry that namespace, or for an empty export that the
   request (or its Edge audit record) named it (restore with
   `POST /restore?confirm=true` and the same header; see Edge's
   [backup and restore reference](https://github.com/ferrum-edge/ferrum-edge/blob/v1.7.0/docs/admin_backup_restore.md)).
   Restored into the same namespace on a fresh Edge database (on a SQL backend
   or MongoDB replica set), a full, unfiltered Edge `v1.7.0` database backup of
   a registered namespace brings back every resource with its id as well as the
   `namespace_registry` row (`ferrum-edge#7539`), so every id Nexus recorded
   resolves, the registered namespace description is preserved, and published
   APIs keep serving; the acceptance suite checks this on SQLite. Restoring into
   a different target namespace skips `namespace_registry`. A standalone
   MongoDB cannot restore in one transaction: Edge `v1.7.0` refuses the restore
   with `409` and deletes nothing unless the request also carries
   `confirm_non_atomic=true`. Pass it only while no gateway or control plane
   reads that database, because routes can load before their plugins. It also
   returns `501` if the restore would change the registry row (see Edge's
   backup and restore reference above).
4. **Edge secrets**, especially `FERRUM_BASIC_AUTH_HMAC_SECRET`. Basic-auth
   credentials are stored as HMACs under it, so a different value rejects every
   basic-auth client.
5. **The versions:** the Nexus and Edge image digests.

**Treat the Edge backup as live credentials.** `GET /backup` exports `keyauth`
keys and `jwt` secrets unredacted. The Nexus database holds only credential
fingerprints and last-four characters, but it does hold password hashes,
session-token hashes and encrypted settings. Encrypt both backups and restrict
access.

### Conditional Edge snapshots and namespace restore

The retained Edge `v0.9.11` operator contract introduced `GET /backup?conditional=true` for a
coherent, complete, unfiltered namespace snapshot and matching strong **namespace**
ETag. Preserve that response header and send it in `If-Match` to
`POST /restore?confirm=true`. Body metadata, consumer row ETags and wildcard tags
are not an authorization substitute for that coherent namespace snapshot. Snapshot
credentials remain live secrets, never Nexus DTOs, logs or audit details.

A malformed/unsupported conditional request is `400`; a stale namespace
precondition is `412` and must not overwrite concurrent updates. `501` means the
backend/topology cannot supply the required atomic/coherent capability (for example
standalone MongoDB); `503` means authoritative snapshot/audit/admission is unavailable.
Fail closed, resolve the condition and obtain a new coherent snapshot; never retry
an old restore body under a newly fetched tag. Verify durable/live state after an
uncertain acknowledgement before retrying. These are distinct from strong **row**
`If-Match` used by Nexus's three whole-consumer callers with
`GET /consumers/{id}/verification`. Tokens are opaque quoted visible ASCII,
validated as one strong entity tag and preserved verbatim; syntax checking does not
validate their MAC. Weak, wildcard, list, empty, control/non-ASCII and ambiguous
duplicate tags refuse the write. Consumer metadata uses Edge's masked projection:
hidden Basic/custom state is restored by the owner under that original row fence,
while historical JWT/HMAC entries are canonicalized to their supported secret field.
The complete verification shape can contain historical empty arrays, objects or
other JSON values. Only exact `[REDACTED]` at keyauth/JWT/HMAC secret sites is a
reserved marker; substrings and custom metadata remain valid. Basic plaintext is
never accepted by verification; an invalid hidden Basic shape reports
`consumer_metadata_unrepresentable` before a PUT, without credential details.

Nexus has no namespace Admin restore caller. Its API gateway restore rebuilds
individual resources and repeats egress admission. Conditional Edge backup does not
make Nexus and Edge backups jointly atomic; keep the writer-drain and paired-backup
procedure below. The Edge release and contracts each Nexus release pairs with are
listed under [Compatible versions](#compatible-versions).

### Ordering and consistency

Nexus writes Edge resources during approvals, revocations, credential changes,
publishes and account changes, so the two backups must describe **one point in
time**. The consistent procedure needs a short portal outage (Edge keeps serving
traffic unless you stop it to copy files):

1. **Stop every Nexus instance.** Pause any other Admin API writers too.
2. **Back up the Nexus database.**
3. **Back up Edge** (`GET /backup` with `X-Ferrum-Namespace` set to the
   portal's namespace, checked as in [What to back up](#what-to-back-up), or
   its database; stop Edge or snapshot consistently if you copy files).
4. **Start Nexus.**

If Nexus cannot be stopped, back up Nexus first and Edge immediately after.
Expect drift for anything in between: after a restore, run
`POST /api/admin/gateway/reconcile` and re-issue any credential created or
rotated in that window ([§12](#12-the-credential-mirror)).

| Driver     | Backup                                                               | Notes                                                                                           |
| ---------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| SQLite     | `sqlite3 nexus.sqlite ".backup '/backups/nexus-$(date +%F).sqlite'"` | Or `VACUUM INTO`, or stop the service and copy all three files. Never `cp` a live WAL database. |
| PostgreSQL | `pg_dump --format=custom nexus > nexus.dump`                         | Restore with `pg_restore`.                                                                      |
| MySQL      | `mysqldump --single-transaction --routines nexus > nexus.sql`        | `--single-transaction` gives a consistent InnoDB snapshot.                                      |
| MongoDB    | `mongodump --uri="$NEXUS_DB_URL" --out /backups/$(date +%F)`         | Restore with `mongorestore`. On a replica set, dump from a secondary.                           |

### Compatible versions

- **Nexus:** restore into the Nexus release that wrote the backup. From the 1.0
  baseline onward, to move a restored backup onto a later release: when the
  target release pairs with a newer Edge release, start the original Nexus
  release on the restored Edge pairing first to run the preflight of every
  intervening Edge release, then follow [upgrading Nexus](#upgrading-nexus) to
  stop Nexus, take a fresh paired backup, upgrade Edge, run the new release's
  migrate command, and start the new release (when Edge stays on the same
  release, run the migrate command directly while Nexus is still stopped and
  then start the new release; the later release's server refuses to start while
  migrations are pending; see [schema and upgrades](#schema-and-upgrades)).
  For a `v0.6.0` backup (on MongoDB or SQL), restore both halves into `v0.6.0`
  on Edge `v0.9.20` first, then follow
  [Upgrading to Edge v1.0.1](#upgrading-to-edge-v101) so Edge's `v1.0.1`
  preflight and upgrade run before `v1.0.0` opens the portal (a `v0.6.0`
  MongoDB database remains readable in place once Edge is on `v1.0.1`, while a
  `v0.6.0` SQL backup requires the fresh-database cutover in step 6), and then
  [Upgrading to Edge v1.7.0](#upgrading-to-edge-v170). A backup
  from `v0.5.2` or earlier must be restored into its original paired release
  first, moved to `v0.6.0` on Edge `v0.9.20` using the
  [`v0.6.0` runbook](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#moving-to-a-new-release)
  (including its Edge preflight checks), and only then cut over with
  [Upgrading to Edge v1.0.1](#upgrading-to-edge-v101) and move on with
  [Upgrading to Edge v1.7.0](#upgrading-to-edge-v170). Never restore into an
  older release: it refuses a database with migrations it does not know, and
  is not supported on any other database a newer release used.
- **Ferrum Edge:** restore into the Edge release that wrote it, or one Edge
  documents as compatible. Nexus is validated against the release pinned in
  [`release/compatibility.env`](../release/compatibility.env).
- **Same driver:** moving between database engines is a migration, not a
  restore.

Each Nexus release is validated against one Edge release and vendors that release's
contracts (`contracts/ferrum-contracts/PIN`):

| Nexus release | Ferrum Edge | Vendored contracts     |
| ------------- | ----------- | ---------------------- |
| `v1.7.0`      | `v1.7.0`    | `contracts-edge-1.7.0` |
| `v1.6.0`      | `v1.6.0`    | `contracts-edge-1.6.0` |
| `v1.5.0`      | `v1.5.0`    | `contracts-edge-1.5.0` |
| `v1.4.0`      | `v1.4.0`    | `contracts-edge-1.4.0` |
| `v1.2.0`      | `v1.2.0`    | `contracts-edge-1.2.0` |
| `v1.1.0`      | `v1.1.0`    | `contracts-edge-1.1.0` |
| `v1.0.0`      | `v1.0.1`    | `contracts-edge-1.0.1` |

### Restoring

**Restore both halves from the same backup** whenever you have an Edge backup.
It is the only way to keep issued credentials working.

1. Stop every Nexus instance.
2. Restore Edge with its secrets unchanged (its database with Edge stopped, or
   `POST /restore?confirm=true` with `X-Ferrum-Namespace` set to the portal's
   namespace, which Edge otherwise takes as `ferrum`, from an export you
   checked when it was taken as [What to back up](#what-to-back-up)
   describes: unfiltered, not cached, from that namespace) and start it.
3. Restore the Nexus database into an **empty** database of the same driver.
4. Bring Nexus up with the same `NEXUS_SECRET_KEY`, `FERRUM_ADMIN_JWT_SECRET`,
   `FERRUM_ADMIN_JWT_ISSUER` and `FERRUM_NAMESPACE`, and `FERRUM_ADMIN_URL`
   pointing at the restored gateway (never start Nexus against the target
   database before step 3 finishes: on an empty database it would create a new
   schema):
   - **Same Nexus release (recommended):** start the **same** Nexus release.
     The startup schema check should find the schema current and do nothing.
   - **1.0+ backup moving to a later release on the same Edge version:** keep
     every Nexus instance stopped, run the target release's migrate command
     against the restored database ([upgrading Nexus](#upgrading-nexus), step
     5), and then start the target Nexus release (its server refuses to start
     while migrations are pending).
   - **1.0+ backup moving to a later release paired with a newer Edge
     version:** start the original Nexus release on the restored Edge pairing
     first to complete the preflight of every intervening Edge release
     ([upgrading Nexus](#upgrading-nexus), step 1), then stop every Nexus
     instance (step 2), take a fresh paired backup (step 3 — starting the
     original release can itself reconcile the Edge metrics plugin and write an
     audit row), upgrade Edge (step 4), run the target release's migrate
     command (step 5), and start the target Nexus release.
   - **`v0.6.0` backup (MongoDB or SQL):** start `v0.6.0` on the restored Edge
     `v0.9.20` pairing, verify the restored original pairing in step 5 first,
     and then move forward via
     [Upgrading to Edge v1.0.1](#upgrading-to-edge-v101) (keeping MongoDB in
     place or cutting SQL over to a fresh database in step 6), then
     [Upgrading to Edge v1.7.0](#upgrading-to-edge-v170).
   - **`v0.5.2` or earlier backup:** start the backup's original Nexus release
     on the restored Edge pairing, verify the restored original pairing, move
     to `v0.6.0` on Edge `v0.9.20` following the
     [`v0.6.0` runbook](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#moving-to-a-new-release)
     (including its Edge preflight checks), and then follow
     [Upgrading to Edge v1.0.1](#upgrading-to-edge-v101) and
     [Upgrading to Edge v1.7.0](#upgrading-to-edge-v170).
5. [Verify](#verifying-a-restore) before reopening the portal. Whenever a
   pre-1.0 cutover replaces the Nexus database with a fresh, empty one (a
   `v0.6.0` SQL cutover in
   [Upgrading to Edge v1.0.1](#upgrading-to-edge-v101), or a
   `v0.5.2`-or-earlier hop to `v0.6.0` on any driver including MongoDB), run
   that checklist on the restored original pairing before replacing the
   database; after the cutover, verify the replacement portal with freshly
   recreated grants and newly issued credentials (the fresh database holds none
   of the old portal's canary grants or credentials, even if the old Edge
   namespace still serves them).

**Without an Edge backup**, credentials cannot be recovered: Nexus stores only a
SHA-256 fingerprint and the last four characters. Follow
[§13](#13-retargeting-or-rebuilding-ferrum-edge): restore the Nexus database,
point it at the new gateway, reconcile, and run `POST /api/admin/gateway/repair`.
That recreates consumers and replays ACL groups for **active** grants only,
revokes every credential row, and flags each API for
`POST /api/apis/:id/restore-gateway`. Every client must issue new credentials.

**Restoring only Nexus** against an Edge that has moved on makes the portal
describe the past: later approvals work at Edge but are invisible, later
revocations show as active while Edge refuses them, and later credential changes
can make credential positions unsafe. After restoring only Nexus, reconcile
`basicauth` for every consumer before relying on its positional mirror
([§12](#12-the-credential-mirror)).

### Recovery and rollback limits

A restore returns both stores to the backup. Everything after it is lost:

- **Later revocations are undone.** Grants revoked, accounts disabled and
  credentials revoked after the backup are active again, and their audit rows
  are gone. Keep revocation records elsewhere (email, exported audit logs,
  tickets) and re-apply them before reopening.
- **Later rotations are undone.** The old credential works again and the new
  one does not. If a rotation answered a leak, revoke the restored credential.
- **Later work is lost:** registrations, APIs, approvals, issued credentials
  (their holders now get `401`), messages and settings.
- **Sessions and email links come back** until they expire. After a compromise,
  rotate `NEXUS_SECRET_KEY` ([§7](#7-rotating-nexus_secret_key)) to invalidate
  them.
- **The outbox comes back as it was:** mail pending at backup time is sent
  again; mail queued later never is.

### Verifying a restore

Keep a canary, because show-once credentials cannot be recovered for testing
later: one provider API, one client with an approved grant, and one client whose
grant was **revoked**, each with a stored `keyauth` credential. Rehearse on a
copy first.

1. `GET /api/health` returns `200` with `status: "ok"`, `edge.status: "ok"` and
   `edge.reconciliation.status: "ok"`. As a `super_admin`, run
   `POST /api/admin/gateway/reconcile`: zero `orphaned_consumers`,
   `orphaned_proxies` and `awaiting_restore`, with `error: null` and both
   `complete` fields `true`. If only those are `false`, the pass stopped at its
   limit: see [Covering every reference](#covering-every-reference).
2. As an administrator, check that `smtp.password_set` and `captcha.secret_set`
   are `true` where they were before, and send a test email. This proves
   `NEXUS_SECRET_KEY` is correct.
3. The approved canary's key works:

   ```bash
   curl -i -H "X-API-Key: $CANARY_KEY" "$GATEWAY_URL/<listen-path>/<operation>"
   ```

   The upstream answers. `401` means Edge lost the credential; `404` means the
   proxy is missing.

4. The revoked canary's key gets `403`. `200` means a revocation came back;
   `401` means the credential itself is gone, so the check proved nothing.
5. The portal shows the approved grant and credential `active` and the revoked
   grant `revoked`.
6. Re-apply revocations recorded outside the backup, then reopen.

CI runs steps 3–5 on every change (`e2e/src/dataplane.test.ts`, _restores Nexus
and Edge from one backup_) with PostgreSQL and a copy of Edge's database files.
It does not cover `GET /backup`/`POST /restore`, other drivers, or a different
Edge release.

---

## 6. The email outbox

Transactional mail goes through `email_outbox`: `EmailService.enqueue` renders
a template, and a worker polls every 5 seconds to deliver it. The admin SMTP
configuration probe uses `EmailService.sendTest` inline.

### Priority at each claim

Due pending rows are claimed by highest priority first: verification and
password-reset/recovery messages are high (`2`), routine notifications and the
email copies of a platform broadcast normal (`1`), and new campaigns low (`0`).
Within a lane the order is earliest `next_attempt_at` (null first), oldest
`created_at`, then ascending id. A retry keeps its lane and becomes eligible
only when its backoff is due; sent and failed rows are never claimed.

Each poll sends at most 20 messages, so one instance sends at most 240 a minute.
Normal mail queued after a large broadcast waits behind it: 5,000 copies take 20
minutes or more.

The worker claims one message at a time. Security mail queued during a campaign
send passes the remaining queued campaign rows at the next claim, after the
active send settles. It cannot preempt active SMTP or avoid polling delay,
recipient-lock contention, other security messages or an unavailable relay.
The priority decision uses the pending rows visible to that claim transaction;
a later enqueue is considered by a subsequent claim. Persistent higher-lane
traffic can delay campaigns. Admin SMTP probes bypass this queue.

### Statuses

| Status    | Meaning                                                                   |
| --------- | ------------------------------------------------------------------------- |
| `pending` | Queued, due now or at `next_attempt_at`.                                  |
| `sending` | Claimed by a worker. Claiming increments `attempts`.                      |
| `sent`    | Delivered.                                                                |
| `failed`  | Terminal after 5 attempts (`OUTBOX_MAX_ATTEMPTS`); `last_error` says why. |

Retries back off `30 s × 2^attempts`, capped at one hour, plus up to 10% jitter.

### `failed` has several meanings — read `last_error`

- **Not delivered:** attempts were exhausted or the relay refused permanently.
  `last_error` is the relay's message, or starts with `handoff-expired` when the
  last attempt spent its 60 seconds waiting on the database and never contacted
  the relay. Fix the cause, then re-drive. `last_error` describes only the last
  attempt, so look for earlier ones in the logs. After
  `Outbox message was delivered but its row could not be updated at all`, the message
  was sent. An attempt that was `abandoned mid-flight`, or whose worker crashed
  (`Released stale outbox claims`), may have delivered it: check the relay's logs
  first.
- **Outcome unknown:** `last_error` starts with `attempts-exhausted:`. The row was
  still queued after five attempts, so it is failed without another. Either the
  fifth never recorded an outcome (the worker crashed, or its status write
  failed), or an earlier release, which did not limit `handoff-expired`, left it
  queued. The `last_error` it had before follows, when there was one; it may
  describe an attempt before the fifth. Any of the attempts may have delivered the
  message: check the relay's logs or ask the recipient before re-driving it.
- **Delivered but unacknowledged:** `last_error` starts with
  `delivered-unacknowledged:`. The message reached the relay in full, but Nexus
  could not record success (the status write failed, the connection dropped
  after end-of-data, or the send deadline hit at that point). These rows are
  parked instead of retried to avoid a duplicate. **Re-driving one sends a
  second copy.**
- **Sealed and unreadable:** `last_error` starts with `sealed-unreadable:`. The
  row is a sealed message (see below) that did not open: it was altered, copied
  from another row, or sealed under a previous `NEXUS_SECRET_KEY`. Nothing was
  sent, and re-driving it fails the same way. The recipient requests a new
  link instead.
- **Recipient no longer holds the address:** `last_error` is `address-released`
  (a super admin released the address with
  `POST /api/users/:id/release-address`, which cancels pending mail to it) or
  `recipient-address-changed` (when the message was queued or claimed, the
  recipient account's address was no longer this one: after a release, an
  address change, or a re-drive of an `address-released` row). Nothing was
  sent. Re-driving fails the same way; do not re-drive these.

### Messages carrying a link are sealed

Verification, re-sent verification and password-reset messages carry a
single-use link, so they are never stored in plaintext. Their row has `subject`
`nexus:sealed:v1`, an empty `body_html`, and a `body_text` of
`nexus-sealed-v1:` followed by an AES-256-GCM envelope of the real subject and
bodies. The key is derived from `NEXUS_SECRET_KEY` (HKDF info
`nexus-outbox-v1`), and the envelope is bound to the row's `id` and `to_email`.
The worker opens it immediately before handing the message to SMTP. Other mail
(access decisions, messaging notifications, mass email) is stored as rendered.

Every release since `v0.6.0` seals these rows, and a database from before
`v0.6.0` cannot be opened ([Schema and upgrades](#schema-and-upgrades)), so every
bearer row Nexus can see is sealed. Downgrades
are not supported: going back means restoring the pre-upgrade backup into the
previous release ([upgrade failures and rollback](#upgrade-failures-and-rollback)).

A `sending` row untouched for five minutes is assumed abandoned and returned to
`pending`. This sweep runs at the start of every worker tick, on any instance.
The abandoned attempt still counts: after the fifth, the next claim (`attempts`
is then 6) marks the row `failed` as `attempts-exhausted:` and sends nothing.

The five-minute threshold is safe because rows are claimed one at a time and
each send has a hard 60-second deadline (`OUTBOX_SEND_BUDGET_MS`). Nodemailer's
own timeouts are set to 10 s (connect), 10 s (greeting) and 30 s (socket
inactivity), but those are per phase, not a total. A send cut off by the
deadline is recorded as delivered-unacknowledged if the SMTP DATA stream,
including its terminating marker, had been written, and retried otherwise.
Draining the MIME source after an envelope rejection is not delivery evidence.
The sender owns the actual SMTP connection and destroys its socket and MIME
source before reporting timeout; compilation or
DNS finishing later cannot restart the cancelled operation. There is no live
SMTP attempt hidden behind a `failed` row. Authorization refreshes the claim
inside the recipient transaction, and a handoff that resumes after its absolute
deadline opens no connection: it counts as an undelivered attempt
(`handoff-expired`), backs off like any other and is `failed` on the fifth. The
lifecycle lease is renewed only while this bounded delivery and its bookkeeping
run. Address release waits for the sender's lease or returns `409 CONFLICT`;
crashed claims still recover through the normal five-minute sweep. SMTP may have
accepted an already-transmitted message before cancellation, so delivered-unacknowledged rows remain excluded from retries.

### Two workers, one row

The stale sweep decides by age alone, so it can hand a row to a second worker
while the first is still sending. Each claim carries an internal `generation`
token, and the settling writes (`markSent`, `reschedule`, `markFailed`) require
the claimed id, that token and `status = 'sending'`. A worker whose claim was
taken over logs `Outbox claim was reclaimed by another worker; this attempt did
not settle the row` and changes nothing. A claim is checked the same way: it
takes the row only if nobody claimed it since it was read and it is still due, so
a slow claimant cannot cut short a backoff another worker has just set.

### A mass-email campaign is recorded, then queued in chunks

`POST /api/admin/mass-email` first commits the campaign's `admin.mass_email`
audit row (counted against `NEXUS_MAX_MASS_EMAILS_PER_DAY`), then inserts the
outbox rows in transactions of at most 200 recipients, and fewer when messages
are large (about 4 MiB of rendered content per transaction). Between chunks,
other writes — verification and password-reset enqueues included — get their
turn, so a large campaign no longer stalls the instance while it is written,
and no transaction approaches MongoDB's 16 MB cap.

- **Retry with the same `idempotency_key`.** Rows are keyed
  `mass:<actor_id>:<batch>:<user_id>`, so a retry after a lost response is a no-op. If the
  campaign row cannot be written, nothing is queued. If a chunk fails, it rolls
  back alone, the chunks before it stay queued, and the answer is
  `500 OUTBOX_FAILURE` with `details: { batch_id, recipients, enqueued }`, or
  `409 CONFLICT` when the database was too busy. `enqueued` counts only what this
  attempt is known to have queued: earlier attempts, and a chunk whose commit was
  not acknowledged, may have queued more. The same administrator retrying the
  unchanged request with that `batch_id` as `idempotency_key` queues the matching
  accounts not queued yet (the audience is resolved again) and is not charged for a
  new campaign. Each attempt's result is an `admin.mass_email_complete` row
  (`enqueued`, `chunks`, `failed`).
- **A key names one campaign.** The `admin.mass_email` row stores
  `content_sha256`, a digest of the subject, both bodies and the audience
  selector. The same key with a different subject, body or audience is
  `409 CONFLICT` with `details: { batch_id, reason: "idempotency_key_reused" }`,
  and nothing is queued or charged. Start a new campaign without the key
  instead. An audience that resolves to nobody is `400 VALIDATION_FAILED` and
  costs no campaign.
- **The campaign is bounded** before anything is written, each refusal a
  `429 QUOTA_EXCEEDED` whose `details.setting` names the variable:
  - `NEXUS_MAX_MASS_EMAIL_RECIPIENTS`: the audience.
  - `NEXUS_MAX_MASS_EMAIL_BYTES`: an upper bound on one
    rendered message (subject, HTML and text, for the longest recipient name
    and address after HTML escaping, however often the template repeats them)
    times the recipients. The body limits alone allow about 200 KB per message,
    so 5 000 recipients could otherwise queue about a gigabyte. A single
    message too large for a 4 MiB chunk is refused with `400 VALIDATION_FAILED`
    whatever this is set to.
  - `NEXUS_MAX_MASS_EMAILS_PER_DAY`: campaigns per administrator
    per rolling 24 hours, counted under a per-administrator lease. At the
    [defaults](#server) (64 MiB × 5) a day's campaign backlog stays at about
    320 MiB per administrator. Claim
    priority does not reduce campaign storage, so the cap remains unchanged.

  **Campaign mail uses the low lane in the shared outbox.** Due security mail
  gets the next claim after an active send settles. Keep the bounds close to
  what the portal needs, and prefer several smaller campaigns.

### The quiet failure mode to watch for

**With SMTP unconfigured, the worker claims nothing.** Mail accumulates in
`pending` instead of failing, so configuring SMTP later delivers the backlog. It
also means "no mail arriving" and "no errors in the log" can both be true.

SMTP settings are re-read on every tick, so fixes in the admin UI apply without
a restart.

### Monitoring

There is no outbox API; query the table.

```sql
-- queue health
SELECT status, priority, count(*) FROM email_outbox GROUP BY status, priority;

-- overdue pending rows (substitute now minus 10 minutes)
SELECT count(*) FROM email_outbox
 WHERE status = 'pending'
   AND (next_attempt_at IS NULL OR next_attempt_at < '2026-08-31T09:00:00.000Z');

-- recent failures
SELECT to_email, attempts, last_error, updated_at
  FROM email_outbox WHERE status = 'failed' ORDER BY updated_at DESC LIMIT 20;
```

Alert on growth in `failed`, `pending` rows older than about 15 minutes, and
`sending` rows older than about 10 minutes (the worker is not ticking).

The worker logs these at `warn`:

- `Outbox message delivery failed, retrying later`
- `Outbox message failed permanently`
- `Released stale outbox claims` (with a `released` count; a steady trickle
  means crashes, and possibly duplicate mail)
- `Outbox message was delivered but could not be marked sent; parked to avoid a duplicate`
- `Outbox message was delivered but its row could not be updated at all; a retry may duplicate it`
- `Outbox claim was reclaimed by another worker; this attempt did not settle the row`
  (a steady trickle means deliveries take close to the stale threshold)
- `Outbox message was abandoned mid-flight; it is recovered by the stale sweep`
- `Could not release stale outbox claims`
- `Sealed outbox message could not be opened` (the row is failed as
  `sealed-unreadable:`)
- `Outbox tick failed`

**Re-driving `failed` rows.** First exclude delivered-unacknowledged ones:

```sql
SELECT to_email, attempts, last_error, updated_at
  FROM email_outbox
 WHERE status = 'failed' AND last_error LIKE 'delivered-unacknowledged:%';
```

Also leave out `sealed-unreadable:`, `address-released` and
`recipient-address-changed` rows; they cannot be delivered. Re-drive the others
by setting `status = 'pending'`, `attempts = 0` and
`next_attempt_at = NULL`. The row keeps its `idempotency_key`. Confirm a
delivered-unacknowledged or `attempts-exhausted:` row with the recipient or relay
logs before re-sending it. Reset `attempts`: a row re-driven with 5 or more fails
again without being sent.

### Atomic admin settings saves

One `PUT /api/admin/settings` commits its settings rows, encrypted SMTP/CAPTCHA
values and the `admin.settings_update` audit row in one transaction; any failure
rolls back the whole change. The audit row records changed key names and SMTP
password-source changes (`override` or `environment`), never values. MongoDB
standalone mode has no rollback guarantee.

---

## 7. Rotating `NEXUS_SECRET_KEY`

These subkeys are HKDF-derived from `NEXUS_SECRET_KEY`:

| Subkey                               | HKDF `info`                | Protects                                                                                                  |
| ------------------------------------ | -------------------------- | --------------------------------------------------------------------------------------------------------- |
| Settings encryption (AES-256-GCM)    | `nexus-settings-v1`        | `app_settings` rows with `encrypted = 1`: `smtp.password`, `captcha.secret_key`, `sso.client_secret.<id>` |
| Session token HMAC (HMAC-SHA-256)    | `nexus-session-hmac-v1`    | `sessions.token_hash`, `email_verification_tokens.token_hash`                                             |
| Outbox sealing (AES-256-GCM)         | `nexus-outbox-v1`          | Queued messages carrying a link ([§6](#messages-carrying-a-link-are-sealed))                              |
| Single sign-on attempt (AES-256-GCM) | `nexus-sso-transaction-v1` | The `nexus_sso` cookie of a sign-in in progress (10 minutes at most)                                      |

Encrypted gateway recovery journals use the same settings subkey: every
`gateway_recovery:<namespace>:<api_id>` and
`gateway_restore_cleanup:<namespace>:<api_id>` row and their
`gateway_recovery_chunk:…` rows. The rotation command re-encrypts them with the other settings; losing the
key that sealed them makes recovery refuse instead of guessing at resource
ownership.

Passwords are hashed with scrypt and a random salt, independent of the key, so
password sign-in survives a rotation.

### What rotation does and does not affect

Swapping the key without re-encrypting breaks the encrypted settings:

- **SMTP sends no password.** Nexus does not fall back to `NEXUS_SMTP_PASSWORD`
  (that would send the environment relay's secret to the stored relay). Mail
  fails, a `warn` says the stored password cannot be decrypted, and
  `smtp.password_set` reads `false` until a super admin re-enters it.
- **CAPTCHA fails closed** (`CAPTCHA_FAILED`, "CAPTCHA is enabled but not fully
  configured"), so registration **and login** stop working.
- **A single sign-on provider saved in settings fails closed**
  (`provider_unavailable`) until its client secret is re-entered. Environment
  providers are unaffected. A sign-in in progress during the swap fails with
  `invalid_state` and can simply be retried.

`npm run rotate-secret-key` (in an image: `node server/dist/db/rotate-key-cli.js`)
avoids this. It re-encrypts every encrypted `app_settings` row from
`NEXUS_SECRET_KEY_PREVIOUS` to `NEXUS_SECRET_KEY` in one transaction, and writes
nothing if any row fails to decrypt with the previous key. Both keys come from
the environment, never from arguments. It prints only counts and setting names.

A rotation still invalidates every session and every unused email-verification
and password-reset token, because their hashes used the old HMAC key. For the
same reason the rotation does not re-seal queued mail: a verification or reset
message still in the outbox was sealed under the old key, so the worker fails
it as `sealed-unreadable:` instead of sending a link that no longer works.

### Procedure

1. **Announce a short window.** Everyone will be signed out.
2. **Back up** the database ([§5](#5-backup-and-restore)) and record the current
   key.
3. **Stop every Nexus instance**, so nothing writes under the old key.
4. **Persist the new key first, then rotate.** The environment wins over `.env`,
   so a new key that exists only in your shell while `.env` still has the old
   one causes a lockout at the next restart.

   ```bash
   # 1. Generate the new key and store it where the server reads its config
   #    (NEXUS_SECRET_KEY in .env, or the container environment).
   openssl rand -hex 32

   # 2. Rotate, exporting only the previous key:
   export NEXUS_SECRET_KEY_PREVIOUS="<the key the database was last written with>"
   npm run rotate-secret-key                  # from a checkout
   node server/dist/db/rotate-key-cli.js      # from a built image
   # Re-encrypted 2 setting(s) under the new NEXUS_SECRET_KEY (captcha.secret_key, smtp.password); …
   ```

   The CLI exits non-zero and changes nothing if:
   - the `.env` it loaded has a different `NEXUS_SECRET_KEY` than the one it
     would rotate to (pass `--allow-env-mismatch` only if that file is not this
     deployment's configuration);
   - the previous key is missing, shorter than 32 characters, or wrong;
   - the two keys are equal, or the rotation already ran.

5. **Start the server** with the new key and without `NEXUS_SECRET_KEY_PREVIOUS`.
6. **Verify as a super admin:** sign in (with CAPTCHA on, this proves the secret
   survived), then **Send test email** on the settings page returns `ok: true`.
7. **Optional cleanup** of rows that are now inert:

   ```sql
   DELETE FROM sessions;
   DELETE FROM email_verification_tokens WHERE used_at IS NULL;
   -- lets users request a new verification email immediately:
   DELETE FROM email_token_issue_claims WHERE purpose = 'email_verification';
   ```

   Users with an unused verification link click **Resend verification** on the
   sign-in page (normally limited to once per ten minutes). There is no admin
   control to mark a user verified.

8. **Watch the outbox** (`SELECT status, count(*) FROM email_outbox GROUP BY status`)
   and re-drive failures from the window ([§6](#6-the-email-outbox)).

**Rollback:** run the same command with the keys swapped
(`NEXUS_SECRET_KEY_PREVIOUS` = new key, `NEXUS_SECRET_KEY` = old key) before the
server saves anything under the new key, then restart with the old key. Both
keys must be stored somewhere durable; a key that only lived in a closed shell
is gone.

#### Replacing the key without the command

Use the command whenever the previous key still exists. It needs only the
database connection the server already has, so it also runs inside the server's
own image or container (`node server/dist/db/rotate-key-cli.js` with the same
environment). Replacing the key without re-encrypting is only for a key that is
**lost**, and it cannot recover anything sealed under it:

| Sealed under the old key                                                                  | Without the old key                                                                                                                                                  |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `smtp.password`, `captcha.secret_key`                                                     | Re-entered by a super admin after signing in.                                                                                                                        |
| `sso.client_secret.<id>` (providers saved in settings)                                    | Re-entered by a super admin. Until then that provider answers `provider_unavailable`.                                                                                |
| `gateway_recovery:*` and `gateway_restore_cleanup:*` journals, `gateway_recovery_chunk:*` | **Lost.** Restoring that API fails closed; reconcile its gateway resources by hand ([unconfirmed mutations](#resolving-an-unconfirmed-gateway-deployment-mutation)). |
| Sessions, unused verification and reset links, queued sealed mail                         | Lost. Everyone signs in again; sealed mail fails as `sealed-unreadable:`.                                                                                            |

Before you replace the key, make sure a super admin can still sign in **without**
anything in the first two rows:

1. **Check for gateway recovery state.** This query lists each unfinished
   gateway conversion, recovery or restore cleanup, keyed by API id (on MySQL
   write the column as `` `key` ``; on MongoDB match `_id` in `app_settings`
   against `^gateway_(recovery|restore_cleanup):`):

   ```sql
   SELECT "key" FROM app_settings
     WHERE "key" LIKE 'gateway_recovery:%' OR "key" LIKE 'gateway_restore_cleanup:%';
   ```

   If any exist and the old key can still be found, finish them
   first (an API marked `repair_required` through
   `POST /api/apis/:id/restore-gateway`) and use the command. Otherwise plan to
   reconcile each listed API by hand, as in
   [Resolving an unconfirmed gateway deployment mutation](#resolving-an-unconfirmed-gateway-deployment-mutation).
   When that query returns nothing again, delete every remaining
   `gateway_recovery_chunk:` row (instances stopped, backup taken): they were
   sealed under the lost key and nothing references them, and the rotation
   command refuses to run while any encrypted row does not open.

2. **CAPTCHA:** set `NEXUS_CAPTCHA_ENFORCEMENT=disabled` for the window
   ([Recovering a portal locked out by CAPTCHA](#recovering-a-portal-locked-out-by-captcha)).
3. **Login policy `sso_only`:** password sign-in is refused, and a provider saved
   in settings stops working with the key. Keep one route open:
   - set `NEXUS_SSO_BREAK_GLASS_LOCAL_LOGIN=true` for the window, and confirm a
     `super_admin` account has a password you know; or
   - declare the provider in `NEXUS_OIDC_PROVIDERS` with the **same `id` and
     issuer** and its secret in `NEXUS_OIDC_CLIENT_SECRET_<ID>`. The environment
     entry shadows the stored one, and accounts linked to it keep matching.
     While it does, the stored provider is read-only and its secret cannot be
     re-entered (see the handoff below).

   If neither is possible, do not replace the key: nobody will be able to sign
   in to re-enter the secrets.

Then:

1. Store the new key where the server reads it, restart every instance and sign
   in as that super admin. The server starts: a stored secret the new key
   cannot open reads as unset until you re-enter it (step 2), and the table
   above says what each one stops doing until then. For the SMTP password the
   server also logs a warning:
   `The stored SMTP password cannot be decrypted with the current NEXUS_SECRET_KEY`.
2. Re-enter the SMTP password and CAPTCHA secret, and check **Send test email**.
3. If an environment entry now shadows a stored provider, settle it **before
   saving any provider**: a single sign-on save sends only the providers the
   page lists, and the shadowed one is not listed, so any save deletes it.
   Either keep the environment entry permanently, or hand back without signing
   out: remove the environment entry and restart (your session survives,
   because the key did not change). Then re-enter every stored provider's
   client secret and confirm a single sign-on sign-in works in a separate
   browser.
4. Remove `NEXUS_CAPTCHA_ENFORCEMENT` and `NEXUS_SSO_BREAK_GLASS_LOCAL_LOGIN` and
   restart. Confirm normal sign-in in a separate browser before you sign out.

### Rotating `FERRUM_ADMIN_JWT_SECRET`

This is a shared secret between Nexus and the gateway, not an encryption key.
Change it on both and restart both. In between, every Admin API call fails with
`502 EDGE_ERROR` ("The gateway rejected the Nexus admin credentials"): browsing
works, but publishing, approvals and credential operations do not. Nothing
stored is affected.

---

## 8. Scaling

### How gateway writes are coordinated

The Edge Admin API's `PUT /consumers/{id}` and `PUT /proxies/{id}` replace the
whole resource. Nexus changes them by read-modify-write, so two interleaved
changes can lose one:

- On a **consumer**, a revocation and an approval can both read `[A]`; one
  writes `[]`, the other `[A, B]`, and A stays authorized. Whole-consumer
  replacements now carry the strong row `If-Match` from Edge's verification
  read, so Edge refuses the stale one with `412` (answered as `409 CONFLICT`,
  safe to retry).
- On a **proxy**, two plugin changes can each drop the other's entry, for
  example leaving an API with no auth plugin. Proxy and plugin-config `PUT`s
  carry no concurrency token.

Nexus serializes these writes in two layers:

1. **An in-process queue per resource**, ordering requests on one instance.
2. **A lease row in `edge_leases`**, ordering instances. One row per resource
   (a consumer id, or `proxy:<id>`) holds an owner token and an expiry.

Every path that rewrites a gateway resource takes the same key: approvals and
revocations, credential issue/rotate/revoke, account-disable teardown, backend
and runtime-setting changes, plugin changes, API deletion, the enforcement-mode
rebuild, and their rollback steps. The only exception is publishing a new API,
whose proxy id does not exist until it is created. An API delete strips each
grantee's ACL group afterwards, under that grantee's own consumer key.

| Setting             | Value             | Meaning                                  |
| ------------------- | ----------------- | ---------------------------------------- |
| Lease TTL           | 60 s              | Validity of a lease without renewal.     |
| Renewal             | every 30 s        | A long operation renews at half the TTL. |
| Wait before failing | 30 s              | How long a blocked operation waits.      |
| Poll interval       | 100 ms (jittered) | How often a waiter retries.              |

- **A crash is not a deadlock.** The lease stops being renewed and another
  instance takes it after expiry, at most 60 s later. `edge_leases` needs no
  maintenance: the hourly expiry sweep deletes expired rows, such as those left
  by a crashed holder for a key nothing acquires again.
- **Under contention** a request that cannot get the lease in 30 s fails with
  `409 CONFLICT`: "Another portal instance is updating this gateway resource
  right now — please retry". Nothing was written. If this is routine, look for a
  slow Admin API.
- **Edge does not understand the lease.** A holder paused past the TTL, or on a
  badly skewed clock, can resume after another instance took over. Edge refuses
  its stale whole-consumer `PUT` on the row tag, but accepts a stale proxy or
  plugin-config `PUT`, so run a single gateway-writing instance.
- **The Nexus database is fenced.** Every transaction under a lease re-checks
  the lease owner before committing, so a stale holder's database writes fail
  with `409 CONFLICT` and roll back. Such a `409` is safe to retry. See
  [`security.md`](security.md#cross-instance-locks-are-fenced-at-commit).

### When a gateway change cannot be taken back

No Edge transaction covers a whole Nexus operation. `POST /batch` creates new
consumers, upstreams, proxies and plugin configs together, but it takes no
API-spec import, update or delete (moving a new proxy to its listen path is an
update), and it cannot include the Nexus database. Operations that touch several
gateway objects therefore undo their writes if a later step fails. A failed
publish tries to delete the proxy it created, then any plugin config left. An API `PATCH`
or a spec revision registers an undo step **before** each change to the API's
proxy, plugins or specification and replays them in reverse. The MCP group that
turning agents on adds to existing grantees' consumers stays; an
`access.mcp_enroll` audit row precedes each addition. A write that timed out may
still have applied, so undo steps are
idempotent and scoped to the fields their step wrote. All of this runs in the
process doing the operation: if it stops partway, nothing undoes its writes, and
the gateway may need a repair by hand. Only enforcement conversions and gateway
restores keep a durable [recovery journal](#gateway-recovery-journals).

An undo step that fails does not raise (it would hide the original error). It
logs at `error` and writes an audit row on a best-effort basis: when the
database is unavailable at that moment, the log line is the only record (see
[known limitations](known-limitations.md#gateway-writes)). Nothing repairs
these automatically, so alert on each:

| Row                           | Meaning                                                                                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api.gateway_repair_required` | A change could not be undone. `conversion` or `rollback` leaves a missing or partial deployment tracked as `repair_required`; `compensation` means fields listed in `details.steps` may not match the catalog.      |
| `api.publish_rollback`        | A publish reached the gateway, then failed. `withdrawn: true` needs nothing. `withdrawn: false` means `details.stranded_proxy_id` may still be live on a staging path with no `apis` row.                           |
| `api.plugin_rollback`         | A palette plugin change failed. `restored: true` needs nothing. `restored: false` means the config in `details.plugin_config_id` may still hold the attempted change; `details.step_errors` says which step failed. |

```sql
SELECT created_at, action, target_id AS api_id, details_json
  FROM audit_logs
  WHERE action IN ('api.gateway_repair_required', 'api.publish_rollback', 'api.plugin_rollback')
  ORDER BY created_at DESC;
```

Repairs:

- **`api.plugin_rollback`, `restored: false`:** read the config with
  `GET /plugins/config/{id}`, compare with the API's palette entry, and fix the
  gateway, or ask the provider to re-save the plugin.
- **`api.publish_rollback`, `withdrawn: false`:** check `GET /proxies/{id}`. If
  it exists, nothing in the portal owns it; delete it. Nexus never reuses a
  stranded id, but the stranded proxy keeps the name `nexus-<slug>`, and Edge
  refuses a second proxy of the same name: until you delete it, the provider's
  retry of the same slug fails, with `502 EDGE_ERROR` ("Proxy name … already
  exists") for a `docs_only` API and `400 EDGE_REJECTED_SPEC` naming the
  proxy for a `routes` one. Delete it before the provider retries.
- **`api.gateway_repair_required`, `phase: "conversion"` or `"rollback"`:** restore
  the API through `POST /api/apis/:id/restore-gateway` after fresh policy permits.
  Keep its encrypted recovery setting and original proxy reference until completion.
  If resource validation refuses, reconcile the named partial resources on Edge;
  do not clear the flag merely because that proxy id exists.
- **`api.gateway_repair_required`, `phase: "compensation"`:** compare the fields
  in `details.steps` with the catalog and fix the gateway, or ask the provider
  to re-submit the `PATCH`.

There is deliberately no automatic sweep: deleting every proxy without an `apis`
row would also delete proxies operators created outside the portal.

### The same table guards the last super admin

"Do not remove the last active `super_admin`" is a count followed by a write.
One process's transaction makes that atomic, but two instances could each count
the other's admin and both demote. So every change that can shrink the set (role
change away from `super_admin`, `status: "disabled"`, god mode's
`disable-user`) runs under one lease key, `users:super-admins`. The loser waits,
re-counts, and gets `409 LAST_SUPER_ADMIN` with nothing written. Promotions and
re-enables take no lock.

A second key, `users:lifecycle:<user_id>`, orders an account's role and status
changes against registering a new gateway identity for it
([§11](#11-gateway-revocation-for-disabled-accounts)) and password-reset issuance.
Issuance takes the key before checking eligibility or generating a token and
holds it through preparation and the fenced mint/outbox transaction. A disable
that follows deletes the token; a stale issuer whose lease changed hands cannot
commit after disable/re-enable. A request that takes the key after re-enable
may issue a fresh link. It is always taken inside `users:super-admins` when both
are needed.

This reset-issuance ordering requires every issuing instance to run the
lease-aware version. An older instance can still mint without that key during
a mixed-version rollout.

Another per-account key, `users:recovery:<user_id>`, is held around the
transaction of a password reset that queues an account recovery, and around a
failed grant revocation's rollback transaction, which reads that recovery before
it restores a tool request the revocation cancelled. It is the innermost key
but one: the reset takes it inside its password-change lease and the rollback
inside `users:lifecycle:<user_id>`, and only `auth:registration-policy` is
taken inside it, by the reset. During a mixed-version rollout, an older
instance redeems resets without this key, so the race it closes stays open
until every instance runs the lease-aware version.

Single sign-on uses four of these keys. Every callback that commits a sign-in
(returning, a first-time link or a provisioned account) and every save of the
single sign-on settings take `sso:provider:<id>`; the callback holds it only
around its commit transaction, not across the token exchange. Every settings
save first takes the deployment-wide `sso:settings` key, then the affected
provider keys in sorted order, and commits under `auth:registration-policy`
(the key registration, password sign-in sessions and reset redemptions commit
under, so `sso_only` or a provider's `disable_local_password_for_linked` cannot
land between their final policy read and their commit). A password sign-in also
commits its session under the account's `users:lifecycle:<user_id>` key, taken
inside its password-change lease, so an identity link, role change or disable is
ordered against it. A sign-in into an existing account takes its
`users:lifecycle:<user_id>` key inside the provider key, so a claims promotion
and an automatic link at another provider never miss each other's write.
Unlinking an identity takes the account's lifecycle key too, and re-checks the
account's role inside its transaction, so a concurrent promotion to `admin`
leaves the unlink to a `super_admin`.

Because a returning callback commits under the provider key, a save that cuts
the provider off (removal, disable, or `local_only`) on any instance either
commits before the callback's transactional settings re-read, which refuses the
attempt, or waits for the callback to commit and then revokes the session it
issued. During a mixed-version rollout, an older instance commits returning
callbacks without the provider key, so the ordering holds only once every
instance runs this version; drain older instances before relying on a cut-off
during an upgrade. See [the security contract](security.md#single-sign-on-openid-connect).

Manual role changes take the account lifecycle key as well. A promotion from
below `admin` to an elevated role is refused while the account has an identity
at a provider not trusted to grant `admin`; remove that identity or restore the
provider's admin trust before promoting. Every manual privilege increase
ends all sessions in the promotion transaction (`user.role_change` records
`terminated_sessions`), including sessions from identities already unlinked.
Address release also takes the account lifecycle key and requires a disabled,
unlinked account with completed gateway teardown.

Both behave like gateway leases. A `409 CONFLICT` saying "Another administrator
change is in flight right now — please retry" means two admins changed
administrator accounts at the same moment; retry.

### Supported topologies

> **Run exactly one active Nexus instance that can perform gateway mutations.**

A single instance, or active/passive with only one instance serving at a time,
is supported. Sticky routing is not a substitute: different users can still
target the same consumer or proxy, and an expired lease cannot fence a stale
writer at Edge.

Standby instances must not serve requests or run background workers until
promoted. Active/passive needs one shared PostgreSQL, MySQL or MongoDB
replica-set database. SQLite cannot be shared, so SQLite means one instance.

### Other multi-instance notes

- **The outbox, teardown, account-recovery and access-gateway workers are safe
  on several instances.** Claims are atomic, and any instance's stale sweep recovers
  another's abandoned claims.
- **Sessions live in the database**, so any instance serves any session.
- **Rate limiters are per process** (N instances allow N × the limit).
- **The admin-JWT cache is per process.** Harmless.
- **A generated bootstrap token is per process.** Set `NEXUS_BOOTSTRAP_TOKEN`.
- **The health-probe cache (5 s) and the metrics cache (10 s) are per process**,
  so two instances may briefly disagree.

### Sizing

Each instance opens up to 10 connections per SQL pool. Transactions are
serialized per instance, so that is plenty. Set the database's
`max_connections` to roughly `10 × instances + headroom`.

---

## 9. Health checks

| Endpoint               | Use for                                                          |
| ---------------------- | ---------------------------------------------------------------- |
| `GET /api/health`      | Liveness and readiness. `status` is `ok`, `degraded` or `down`.  |
| `GET /api/health/edge` | Gateway state only. Skips the database and always answers `200`. |

Both are public.

**Probe on the status code.** `/api/health` answers `503` only when the
database probe fails (`status: "down"`); replace the process then. A database
that does not answer within `NEXUS_HEALTH_PROBE_TIMEOUT_MS` (default 1.5 s) has
failed the probe too, and the server logs `Database health check failed`; a
probe arriving while that query is still unanswered waits on it rather than
sending another, until the query has gone a minute without an answer. `200` covers
`ok` and `degraded`. **Keep a `degraded` portal in rotation**: the catalog,
messaging and audit log still work. While the gateway is unreachable, publishing,
approvals and credential operations fail with `502 EDGE_UNAVAILABLE`; a gateway
that answers but refuses the operation, for example over its egress policy or the
admin credentials, gives `502 EDGE_ERROR`. Monitors and dashboards should read the
body.

The overall status is `degraded` when any of these holds:

- **`edge.status: "down"`**: the gateway is unreachable.
- **`edge.status: "not_ready"`**: the gateway answers but reports
  `ready: false` (starting, draining or unavailable).
- **`edge.status: "degraded"`** with `edge.reason: "namespace_unserved"`: the
  gateway does not route this portal's namespace. Published APIs answer `404`.
  See [Namespace routability](#namespace-routability); it will not recover by
  itself.
- **`edge.status: "degraded"`** with `edge.reason: "backend_egress_unverified"`
  (`"unspecified"` for callers below `admin`): Nexus could not verify the
  gateway's backend egress policy, or the gateway rejected the Nexus admin
  credentials. For an admin, `edge.error` names the cause when it is known.
  Publishing makes its own check and is refused while that fails. See
  [backend egress admission](#backend-egress-admission-and-the-public-only-guarantee).
- **`edge.reconciliation.status: "orphaned"`**: a pass found consumer or proxy ids
  that the gateway no longer holds (it was retargeted or rebuilt), or an API still
  awaits a gateway restore.

The `edge.reconciliation` block reports the last reconciliation pass:

```json
{
  "status": "orphaned",
  "checked_at": "2026-09-11T18:22:05.412Z",
  "orphaned_consumers": 14,
  "orphaned_proxies": 3,
  "awaiting_restore": 2,
  "complete": true
}
```

- `status` is `ok`, `orphaned` or `unknown` (no pass has finished, or the last
  one could not read the gateway). **Alert on `orphaned`**; the repair is in
  [§13](#13-retargeting-or-rebuilding-ferrum-edge).
- `awaiting_restore` counts APIs flagged for a gateway restore. It keeps
  `status` at `orphaned` until they are restored, even if the gateway is
  unreachable.
- `complete` is `false` when the pass stopped at
  `NEXUS_GATEWAY_RECONCILE_SAMPLE` references of a kind
  ([Covering every reference](#covering-every-reference)), or when it could not
  read the gateway and `status` is `orphaned`.
- The count fields and `complete` are `null` while `status` is `unknown`, and for
  callers below `admin`. Error
  details and the gateway's `mode` are also admin-only.
- Health requests never run a pass. A positive
  `NEXUS_GATEWAY_RECONCILE_INTERVAL_MS` runs one at startup and on that
  interval; `0` disables both, so `status` stays `unknown` until an on-demand
  pass (`POST /api/admin/gateway/reconcile`, or the repair, which scans first).

**Caching and rate limits.** Each dependency is probed at most once per
`NEXUS_HEALTH_CACHE_MS` (default 5 s) and concurrent callers share the probe. A
failure is cached too, so recovery can take up to the TTL to show; keep it
below your probe interval. The top-level `checked_at` says when the probes ran.
With rate limiting on, `/api/health*` allows 120 requests per minute per client
IP (`429 RATE_LIMITED` above), so set `NEXUS_TRUSTED_PROXIES` correctly.

```bash
curl -sf http://127.0.0.1:8787/api/health | jq '.status, .database.status, .edge.status'
```

### Logging

Structured JSON (pino) at `NEXUS_LOG_LEVEL`. Unhandled 5xx errors log at
`error` with the URL and error; other error responses log at `debug` with
`{ code, status, url }`.

An ordinary refused gateway call logs at `error` as
`Ferrum Edge Admin API returned an error`, with Edge's text in `upstream` and
`reason`, and for an API-spec write the full response in `gateway_response`. Calls
that can carry credentials, and a few others, log `…; response content was omitted`
with only the method, path and status.
[Error content in the log and the answer](edge-response-contracts.md#error-content-in-the-log-and-the-answer)
lists the exceptions and says what the caller gets. A request-serialization bug logs
`Ferrum Edge Admin API request serialization failed` and returns `500 INTERNAL`; it
does not mean the gateway is down.

### Shutdown

`SIGINT`/`SIGTERM` shut down gracefully: the outbox, gateway-teardown,
account-recovery, access-gateway, expiry-sweep and reconciliation workers stop, the Admin API
client closes, Fastify drains, and the store closes. Allow a few seconds of
termination grace. Anything a worker had claimed but not finished is recovered
by a stale sweep five minutes after the claim.

---

## 10. Metrics

Nexus is not a metrics system. It has no `/metrics` endpoint and stores no time
series. It reads the gateway's telemetry on demand to show providers usage for
their APIs.

### Nexus emits nothing; point Prometheus at Edge

Scrape Ferrum Edge directly:

- **`GET /metrics`**: Prometheus exposition. Per-API traffic is in
  `ferrum_requests_total{proxy_id, method, status_code, grpc_status, error_class, namespace}`
  and the `ferrum_request_duration_ms{proxy_id, le, namespace}` histogram.
- **`GET /admin/metrics`**: a JSON snapshot of circuit breakers, health checks,
  connection pools, caches and rate limiters.

They authenticate differently:

- `GET /metrics` accepts an admin JWT, the gateway's
  `FERRUM_METRICS_BEARER_TOKEN`, or a request with no JWT from a source address
  in `FERRUM_METRICS_ALLOWED_CIDRS`.
- `GET /admin/metrics` requires an admin JWT. The metrics bearer token and the
  CIDR list do not open it; the portal uses its optional fleet-read `viewer`
  JWT (`FERRUM_ADMIN_FLEET_READ_JWT_SECRET`) there.

From Ferrum Edge v0.9.17 an admin JWT with an `ns` claim, like the portal's
ordinary one, is refused on both, even from an allowed address. Prometheus
scrapes `/metrics`; give it the bearer token or a CIDR entry:

```yaml
scrape_configs:
  - job_name: ferrum-edge
    scrape_interval: 15s
    metrics_path: /metrics
    static_configs:
      - targets: ['ferrum-edge:9000']
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/ferrum-metrics-token
```

At startup Nexus makes sure a namespace-global `prometheus_metrics` plugin
config exists (created `enabled: true` with `config: {}` if missing; an existing
one, even disabled, is left alone). Creating it logs `Created the Ferrum Edge
namespace-global metrics config` and writes a `gateway.metrics_enable` audit
row. Failure is logged and does not block startup; restart Nexus to retry. Only
traffic after the plugin is enabled is counted.

An API with no `ferrum_requests_total` series for its own `proxy_id` shows
`available: false` with an `unavailable_reason` instead of zero counters. The
portal's own reads of both endpoints need extra credentials on Ferrum Edge
v0.9.17 and later; see
[Namespace-bounded admin tokens](#namespace-bounded-admin-tokens-ferrum-edge-v0917).

To match a dashboard to a portal API, use the `proxy_id` label: it is the
`ferrum_proxy_id` on the `apis` row, shown as **Edge proxy id** on the API page.

### What Nexus shows, and its cache

`GET /api/apis/:id/usage` (the provider's **Usage** card) reads both gateway
endpoints and shows request counts by status class and method, `429`/`401`/`403`
totals, estimated p50/p95/p99 latency, and a backend verdict from the proxy's
circuit breaker and ejected targets.

| Layer   | Cache                                          |
| ------- | ---------------------------------------------- |
| Edge    | 5 s, for both endpoints                        |
| Nexus   | 10 s, shared across proxies, per process       |
| The SPA | refetches every 30 s while an API page is open |

So the card can lag by about 15 seconds, and instances may briefly disagree.
Do not bill from it.

- **Load:** at most one scrape per Nexus process per 10 s.
- **Gateway problems never return 5xx.** The route answers `200` with
  `available: false` and a generic reason a provider can read; it never names a
  setting or a gateway version. The operator's detail goes to the log at `warn`:
  `Ferrum Edge request metrics could not be read` and
  `Ferrum Edge runtime metrics could not be read`, each with the `status`, the
  `credential` presented and a `hint` naming what to check or set, logged once
  per change of cause rather than on every cache miss; and
  `Ferrum Edge metrics scrape could not reach the gateway` for each scrape that
  reached nothing. Watch the log, not the status.
- **Counters reset when the gateway restarts.** `gateway_uptime_seconds` shows
  how far back they go.
- **There is no per-consumer breakdown**: `ferrum_requests_total` has no consumer
  label. Use Edge's access logs for that.

---

## 11. Gateway revocation for disabled accounts

Disabling an account also has to remove its access at Edge: every ACL group off
its consumers and every credential deleted. Until that happens, its API keys
keep working. The Edge calls cannot join the database transaction, so the
disable writes a `gateway_teardown_jobs` row **in the same transaction** as
`users.status = 'disabled'`, tries the teardown immediately, and leaves the job
for a worker if Edge refuses. See [`security.md`](security.md#disabling-an-account).

### Statuses

| Status    | Meaning                                                                |
| --------- | ---------------------------------------------------------------------- |
| `pending` | Owed, due now or at `next_attempt_at`. **Credentials are still live.** |
| `sending` | Claimed by a request or the worker; claiming increments `attempts`.    |
| `done`    | Edge confirmed the teardown; `completed_at` says when.                 |

There is **no terminal failure state**. Retries back off `10 s × 2^attempts`,
capped at five minutes, plus up to 10% jitter, for as long as the account stays
disabled. Re-enabling the account deletes the job. There is one job per account;
disabling again resets it.

A `sending` job untouched for five minutes returns to `pending` at the start of
every worker tick. One job tears down every identity the account holds: five
Edge calls for its own consumer and for each application, and a read and a
delete for each test or older foreign consumer. Each call is bounded by
`FERRUM_ADMIN_TIMEOUT_MS`, and each identity can add up to 30 s waiting for its
lease. That is about 55 s at the defaults for an account with only its own
consumer, but several minutes for one with many applications on a slow gateway,
or with a raised `FERRUM_ADMIN_TIMEOUT_MS`. The worker renews its claim before
each identity, so the five minutes are measured from its last progress, not from
the claim: only a single identity that outlasts them, which takes a
`FERRUM_ADMIN_TIMEOUT_MS` near its 60 s ceiling, makes a live job look crashed. Its claim is then released, and the original attempt stops at its next
identity instead of repeating work the new claim will redo. Each claim carries
an internal `generation` token, so a superseded attempt cannot settle a newer
job.

### Which identities a teardown finds

The account's canonical consumer comes from `consumers`. Other identities (a
provider's `nexus-test-<api_id>` test consumer) are found through:

- **`gateway_identities`**, where a test consumer is registered **before** it is
  created on the gateway, under the account's `users:lifecycle:<user_id>` lease.
  A disable that lands mid-creation therefore still finds it. The registration
  is deleted once its consumer is gone.
- **Live `credential_metadata` rows**, for consumers created before that table
  existed.

If an identity is registered after the account's job closed (a failed cleanup),
the job is reopened and the worker removes the consumer.

`DELETE /api/apis/:id` tears down the API's own `nexus-test-<api_id>` consumer
after deleting the proxy and before dropping the portal rows. If that fails, the
delete answers `502 EDGE_ERROR` and the API stays in the catalog to be deleted
again. The `api.delete` audit row names `test_consumer_id` and
`test_consumer_revoked_credentials` when there was one.

### Monitoring

```sql
-- revocation owed now
SELECT status, count(*) FROM gateway_teardown_jobs GROUP BY status;

-- stuck jobs
SELECT user_id, attempts, last_error, next_attempt_at, updated_at
  FROM gateway_teardown_jobs WHERE status <> 'done'
  ORDER BY updated_at DESC LIMIT 20;

-- identities still registered to disabled accounts
SELECT gi.user_id, gi.ferrum_username, gi.ferrum_consumer_id, gi.updated_at
  FROM gateway_identities AS gi
  JOIN users AS u ON u.id = gi.user_id
 WHERE u.status = 'disabled';
```

`GET /api/users` (admin) reports the backlog (`pending` plus `sending`) as
`pending_gateway_teardowns`, and `GET /api/users/:id` includes the account's
`gateway_teardown` state. The admin **Users** page shows a _Gateway revocation
pending_ or _Gateway revocation in progress_ badge with a **Retry** button.

**Alert on this `warn` line** (fields `user_id`, `attempts`, `error`):

```
Gateway revocation for a disabled account failed; it stays queued for retry
```

One occurrence during an Edge restart is expected. Repeats for the same
`user_id` mean a disabled account still has working credentials. The worker
also logs `Gateway revocation retry failed; the credentials are still live`,
`Gateway revocation for a disabled account completed`,
`Released stale gateway teardown claims`,
`Gateway teardown job was abandoned mid-flight; it is recovered by the stale sweep`,
`Could not release stale gateway teardown claims` and
`Gateway teardown tick failed`.

**Also alert on these `warn` lines** from the credentials service, logged when
cleanup after a failed request could not finish (fields `user_id`,
`consumer_username`, `error`, and `consumer_id` for the second):

```
an abandoned gateway identity could not be resolved; its registration was kept for teardown
an abandoned gateway identity could not be deleted; its registration was kept for teardown
```

They are the only sign that a `nexus-test-<api_id>` consumer may still exist.
Its registration is kept, so the account teardown or the API delete will collect
it; retrying the original request usually clears it.

**And on this one**, from the password-reset and verification endpoints (fields
`purpose`, `error`):

```
an email token could not be issued; the caller was answered uniformly
```

The caller got the normal `200 { "ok": true }` but no email. Retrying works, but
repeats mean self-service recovery is silently broken.

### Re-driving one by hand

`POST /api/users/:id/gateway-teardown/retry` (admin, CSRF) re-queues the job and
runs it at once, returning `gateway_teardown: "ok"` if Edge accepted or
`"pending"` if not. It is audited as `user.gateway_teardown_retry` and is the
**Retry** button on the Users page. Do not edit the table by hand.

### Access gateway jobs

A targeted grant revocation and an access approval each change the gateway
after their decision commits: the revocation takes the ACL group off the
identity's consumer after `active → revoked`, and the approval writes it before
its grant row. The claim writes an `access_gateway_jobs` row in the same
transaction (issue #651), owned by the request that made it, which deletes the
row once the gateway matches the portal: the removal landed, the grant
committed, or the compensation left nothing behind. A revocation whose
rollback put the grant back deletes it too.

- `sending` is owned (by the request, or by a worker that claimed it; claiming
  increments `attempts`); `pending` is owed at `next_attempt_at`. A `sending`
  row untouched for five minutes returns to `pending`, which is how a row whose
  process stopped between the claim and the Edge write reaches the worker.
  Success deletes the row. There is no failed state.
- `kind = 'revoke'` (`subject_id` is the grant): the worker takes the grant's
  REST and MCP groups off, unless the grant is active again or another active
  grant now holds them, and writes `access.revoke_complete`.
- `kind = 'approve'` (`subject_id` is the request): under the API's proxy lease,
  re-reading the API inside it, the worker sets the identity's groups for the
  API to exactly what its active grant currently covers (removing what no grant
  covers, and putting back a covered group a stale write dropped, while the
  account is active) and returns a request still `approved` without
  its grant to `pending`. It cancels it instead (clearing `decided_by` and
  `decided_at`) for a tool request whose grant is gone, when another active
  grant now holds the access, or when a newer request holds the identity's
  pending slot (`pending_request_id`). It writes `access.approve_rollback` or
  `access.tools_approve_rollback` with `recovered: true`. It never completes an
  approval.
- Retries back off `10 s × 2^attempts`, capped at five minutes, plus up to 10%
  jitter.
- Recovery of an approval rewrites the identity's consumer even when no group
  changes. Edge stamps every row `PUT`, which retires the row's tag, so an
  approval that froze after its own checks and wakes after recovery has its
  late write refused by `If-Match` rather than landing a group no grant or job
  stands behind. A compensation moves its request only while its own job, at
  its generation, is still there, so it never resets a newer decision of the
  same request.
- A request holds its fresh job for at most about
  `6 × FERRUM_ADMIN_TIMEOUT_MS + 2 × 30 s + 60 s` (Edge round trips, two lease
  waits, and a rollback waiting out a crashed key holder): about 150 s by
  default, 480 s at the 60 s ceiling. Above the five-minute stale threshold
  the worker may start recovering a decision its request is still settling;
  it re-checks under the same keys, so this wastes work rather than granting
  access, and the worker logs a warning at startup when the configured
  timeout allows it.

```sql
SELECT kind, subject_id, user_id, status, attempts, last_error, next_attempt_at, updated_at
  FROM access_gateway_jobs
  ORDER BY updated_at DESC LIMIT 20;
```

**Alert on** repeats of these `warn` lines, which carry the job, `attempts`
and `error`: a row that keeps failing means an identity may hold access no
active grant stands behind.

```
Access gateway retry failed; a revoked grant may still hold its ACL group
Access gateway retry failed; an approval that never committed may still hold its ACL group
Access gateway tick failed
```

The worker also logs `Released stale access gateway claims`,
`Could not release stale access gateway claims`,
`Access gateway job was abandoned mid-flight; the stale sweep recovers it` and
`Dropped an access gateway job that was no longer owed`, and the access service
`Completed the gateway removal of an interrupted revocation`,
`Compensated an approval whose grant never committed` and
`Could not settle an access gateway job; the worker recovers it`.

To repair, read `last_error` and restore what it names (usually Edge
reachability or the admin JWT). The worker keeps retrying and needs no
re-driving. Do not edit the table by hand.

A request that stalls past the stale threshold loses its job to the worker and
then writes nothing: its consumer write re-checks, inside the consumer key, that
it still owns the job at its generation and that no active grant now holds the
group. A stalled approval answers `409 CONFLICT` and is compensated by the
worker; a stalled revocation still answers with the revoked grant, and the
worker finishes its removal.

### Account recovery revocations

A password reset that records an account's first trusted proof of its address
owes a revocation of every credential the account and its applications hold
(see [`security.md`](security.md#2-session-security)). The reset writes an
`account_recovery_jobs` row in the same transaction, tries the revocation at
once, and leaves the row for the account-recovery worker if Edge refuses.

- `pending` is owed at `next_attempt_at`; `sending` is claimed (claiming
  increments `attempts`). Success deletes the row. There is no failed state.
- Retries back off `10 s × 2^attempts`, capped at five minutes, plus up to 10%
  jitter. A `sending` row untouched for five minutes returns to `pending`.
- While the row blocks issuance (`unblocked_at` is unset), the account's
  credential issuance is refused (`409 CONFLICT`). After 8 failed attempts the
  worker stamps `unblocked_at`,
  stops refusing issuance, audits `credential.recovery_stalled`, and keeps
  retrying. When the job lands it revokes only credentials created before
  `unblocked_at`, so keys the owner issued afterwards survive.

```sql
SELECT user_id, status, attempts, last_error, next_attempt_at, unblocked_at, updated_at
  FROM account_recovery_jobs
  ORDER BY updated_at DESC LIMIT 20;
```

**Alert on** `credential.recovery_stalled` audit rows and on repeats of these
`warn` lines: an outstanding row means the previous holder's keys may still be
live. The first two carry `user_id` and `error`.

```
Account recovery revocation failed; credential issuance stays blocked
Account recovery revocation failed again; it is retried, but no longer blocks issuance
Account recovery tick failed
```

The worker also logs `Account recovery revocation completed`,
`Released stale account recovery claims`,
`Could not release stale account recovery claims` and
`Account recovery job was abandoned mid-flight; the stale sweep recovers it`.

To repair, read `last_error` and restore what it names (usually Edge
reachability or the admin JWT). The worker keeps retrying and needs no
re-driving. Intervene only when a delete cannot be placed: then
[reconcile the pair](#reconciling-one) with `POST /api/admin/credentials/reconcile`.
That is destructive: it deletes every credential of the selected type on the
consumer, newer keys included, and they must be re-issued. The job completes on
its next attempt. Do not edit the table by hand.

---

## 12. The credential mirror

Edge credential entries have **no id**: `POST` appends, and
`DELETE /consumers/{id}/credentials/{type}/{i}` removes by 0-based index. Nexus
writes one `credential_metadata` row per append, with the fingerprint of the
secret and an **`edge_ordinal`** that increases per consumer and type, assigned
under the same per-consumer lock as the Edge append. The non-revoked rows for a
`(consumer, type)` pair **mirror** the Edge array.

Nexus does not own that array. An operator, Foundry or automation can append,
remove or reorder entries at any time, outside the portal's lock, so a position
counted off the portal's rows can name somebody else's key while every length
still agrees.

**`keyauth` and `jwt` are located by their secret, never by a position.** Every
delete of one (revoke, rotation, a retry, the take-back of an appended entry):

1. reads the consumer **credential-complete** inside the consumer's lock
   (`GET /consumers/{id}/verification`, which Edge audits);
2. finds the target by the fingerprint of its secret, which must match exactly
   one entry, with every entry's secret visible;
3. deletes at **that read's** index, with that read's consumer `ETag` as
   `If-Match` (ferrum-edge#7393).

Several matching entries or an unreadable consumer refuse the operation with
nothing sent (`409 CONFLICT`, "cannot be identified on the gateway by its
value", or the read's own error). A target the read does not hold is already
gone: a revoke completes without a delete (`credential.revoke` with
`evidence: "entry_absent"`), and a rotation answers `409` ("no longer on the
gateway") and marks the row revoked.

Edge `v0.9.21` and later (ferrum-edge#7393; `v1.7.0` pins Edge `v1.7.0` in
[`release/compatibility.env`](../release/compatibility.env)) refuses a consumer that
changed after the read with `412`, which reaches the caller as `409 CONFLICT`
with nothing deleted and is never resent.

`basicauth` is the exception: Edge keeps only its hash, so no read can identify
an entry. It keeps the positional rules in
[the `basicauth` section](#basicauth-an-unconfirmed-outcome-blocks-positions).
The account teardown and the admin reconcile delete whole types whatever they
hold, decide nothing from a read, and stay unconditional.

### A row changes state only on evidence

Before deleting an entry, Nexus moves its row to **`retiring`**, and after Edge
confirms, to `revoked`. `retiring` still counts as a live slot. It means "the
gateway entry behind this row may already be gone".

For `keyauth` and `jwt`, a credential-complete read decides every row, and no
array length is ever taken as proof:

- **Every rotate, revoke and issue** first settles each live row of the pair
  whose secret the read does not hold — a delete Edge applied whose
  acknowledgement was lost, or an entry another writer removed — to `revoked`,
  with a `credential.settle` audit row (`evidence: "entry_absent"`,
  `previous_status`) in the same transaction. A row whose entry is there, or
  that cannot be identified, is left as it is.
- **A delete that fails** is followed by a fresh read. A `412` (or a failure
  before the delete was sent) proves only that Nexus's delete did not run:
  another writer changed the consumer, perhaps by removing that very entry.
  So: entry still there, the row goes back to `active`
  (`credential.revoke_rollback`); entry gone, it is settled `revoked`
  (`credential.settle`); the read fails, it stays `retiring` and the next
  operation decides it. A retry locates the entry afresh, so a moved entry is
  never deleted by its old position.

A `retiring` `keyauth` or `jwt` row therefore needs no action: it is still
revocable, and the next rotate, revoke or issue on the pair settles it.

`basicauth` is never settled automatically: Edge omits it from reads. See the
next section.

### `basicauth`: an unconfirmed outcome blocks positions

For `basicauth` the portal's rows are the only record of where each entry
sits. A `basicauth` row is therefore written as `retiring` **before** its
append and becomes `active` only once Edge acknowledges it. An append whose
outcome cannot be confirmed (a lost acknowledgement, a `408` or `5xx`, or a row
that could not be activated) fails the request and leaves the row `retiring`,
with a `credential.append_rollback` row (`withdrawn: false`,
`stranded_credential_id`). A delete whose outcome cannot be proved also stays
`retiring`.

While any `basicauth` row of a consumer is `retiring`, positions are unknown,
so issuing, rotating and revoking a single credential by position return
`409 CONFLICT` with
`details: { consumer_id, credential_type, unconfirmed_credentials, active_credentials }`.
Nothing is deleted. The message names the repair that applies:

- **No `active` row left:** revoke the retiring credential. With no other
  `active` row of the type, a revoke deletes the whole type on the gateway and
  settles every `retiring` row with it (named in the `credential.revoke` row's
  `swept_credential_ids`).
- **`active` rows remain:** revoke with
  `DELETE /api/credentials/:id?clear_type=true`, which deletes every HTTP Basic
  credential of that consumer, active ones included. The credentials page
  offers this as a second confirmation, "Revoke all HTTP Basic credentials",
  only after a plain revoke was refused this way. `clear_type` is refused for
  other types (`400`), and for a non-admin when the consumer holds a row
  attributed to another account (`403`).
- Either way, **an administrator can [reconcile](#reconciling-one) the
  consumer** for `basicauth`.

Then issue new credentials. To find affected consumers:

```sql
SELECT ferrum_consumer_id, COUNT(*) AS unconfirmed
  FROM credential_metadata
  WHERE credential_type = 'basicauth' AND status = 'retiring'
  GROUP BY ferrum_consumer_id;
```

**Restores.** A Nexus database restored on its own can be older than the
gateway's HTTP Basic entries, which no read can reveal. After restoring only
Nexus, reconcile `basicauth` for every consumer before relying on revoking a
single HTTP Basic credential ([§5](#5-backup-and-restore)).

If an append is in flight while a whole-type revoke runs and the lease fence
prevents the append holder from activating its row, the issue response fails
and Nexus restores that undelivered credential's row to `retiring`. Clear the
type before issuing again.

### Consumer identity recovery

Canonical consumers use a stable derived id, recorded in `consumers`; provider
test consumers are recorded in `gateway_identities`. Normal provisioning does
not list the namespace. Keep these tables in every backup, and never change a
consumer's id or username on Edge.

Nexus never looks a consumer up by username. A consumer whose id is neither
recorded nor derived from its username is not the portal's: a create that
conflicts with it fails with `EDGE_ERROR`, and teardown does not find it. If a
mapping was lost (for example, after restoring Edge but not Nexus):

1. Back up the portal database and pause Nexus during maintenance.
2. Restore the affected mapping from a consistent Nexus backup: the `consumers`
   row, or the identity's `ferrum_consumer_id` in `gateway_identities`, with the
   correct owner and namespace.
3. Verify it with `GET /consumers/{id}` under the right `X-Ferrum-Namespace`:
   the username must be exactly `nexus-user-<user_id>` for an account,
   `nexus-app-<application_id>` for one of its applications, or the registered
   `nexus-test-<api_id>`.
4. Resume Nexus and retry the operation or pending teardown.

### What a drifted consumer looks like

A `keyauth` or `jwt` consumer edited outside Nexus is not drift to Nexus: entries
another writer added are left alone, rows whose entries were removed are settled
on the next operation, and every delete still lands on its own entry. What
refuses is a credential that cannot be identified by its secret — the same
secret on two entries — with `409 CONFLICT`:

> This credential cannot be identified on the gateway by its value, so nothing
> was changed. An administrator must reconcile this consumer …

with `details: { consumer_id, credential_type }`. Remove the duplicated entry on
the gateway by hand, or [reconcile](#reconciling-one) the type.

A `basicauth` consumer edited outside Nexus cannot be detected at all: Edge
never shows `basicauth`, so its positions rest on the portal's rows alone, and
a password added there by hand moves every index after it. A revoke of one of
several `basicauth` credentials would then delete a different password. After
anyone edits a consumer's HTTP Basic credentials outside Nexus, clear the type
(`DELETE /api/credentials/:id?clear_type=true`, or
[reconcile](#reconciling-one)) and issue new ones. Look for pending
retirements:

```sql
SELECT ferrum_consumer_id, credential_type, COUNT(*) AS retiring
  FROM credential_metadata
  WHERE status = 'retiring'
  GROUP BY ferrum_consumer_id, credential_type;
```

A `retiring` `keyauth` or `jwt` row settles itself on the next operation on the
pair. A `retiring` `basicauth` row has no array to compare against; see
[the `basicauth` section](#basicauth-an-unconfirmed-outcome-blocks-positions).

### Reconciling one

The only repair that needs no guessing is to **empty the type and re-issue**:

```http
POST /api/admin/credentials/reconcile
{ "consumer_id": "<edge consumer id>", "credential_type": "keyauth", "reason": "…" }
```

Under the consumer's lock it deletes the whole credential type on the gateway,
moves every live portal row for the pair to `revoked`, writes a
`credential.reconcile` audit row, and notifies each affected account. The
response reports `revoked_credentials` and `gateway_cleared` (whether the
consumer still existed). It is admin-only, idempotent and **destructive**: every
credential of that type on that consumer stops working. It answers
`403 FORBIDDEN` for a consumer the portal does not own (no mapping, registered
identity or credential rows).

Check what the portal thinks is live first:

```sql
SELECT id, credential_type, last4, status, edge_ordinal, created_at
  FROM credential_metadata
  WHERE ferrum_consumer_id = '<edge consumer id>' AND status <> 'revoked'
  ORDER BY edge_ordinal;
```

Then have the account holder issue new credentials; the old secrets cannot be
recovered.

**Failed rotations usually need none of this:**

- **At the cap**, the old entry is deleted before the new one is appended. If
  the append fails, the error says the previous credential was removed and a
  new one must be issued; everything else stays revocable.
- **Below the cap**, the new entry is appended first, and the old one is then
  located again by its secret and deleted. If that delete fails, Nexus removes
  the new entry (found by its secret too) and returns the original error. Both
  outcomes write `credential.append_rollback`. If the new entry is not removed,
  the error message says which case applies:

  > The gateway did not acknowledge removing the previous credential and no longer
  > holds it; the replacement created in its place is live but its secret was
  > never delivered — revoke the credential named here and issue a new one

  The old entry is gone (the delete applied and its acknowledgement was lost,
  or another writer removed it), so its row is already settled and the new
  entry is kept as the identity's credential. Do **not** reconcile.

  > The previous credential could not be removed from the gateway and the
  > replacement created for it could not be taken back; the portal holds a live
  > row for each — revoke the credential named here and try again

  Both sides agree; the account holder revokes the named credential.

  > The previous credential could not be removed from the gateway and the
  > replacement created for it could not be taken back; an administrator must
  > reconcile this consumer

  Genuine drift; reconcile.

All three carry `details.stranded_credential_id` and
`details.retired_credential_id`. Audit rows with `withdrawn: false` find gateway
entries nobody holds, including suspected ones (`suspected: true`) where an
append's `POST` failed and Nexus could not prove whether it applied:

```sql
SELECT created_at, target_id AS consumer_id, details_json
  FROM audit_logs
  WHERE action = 'credential.append_rollback'
  ORDER BY created_at DESC;
```

---

## 13. Retargeting or rebuilding Ferrum Edge

Nexus stores two kinds of gateway ids: `consumers.ferrum_consumer_id` (one
consumer per identity per namespace: each account, and each of its
applications) and `apis.ferrum_proxy_id` (one proxy per API). They cannot be
re-derived.

If `FERRUM_ADMIN_URL` points at a different Edge, or the gateway is rebuilt,
those ids point at nothing. New accounts and new publishes work, but:

- approving access or issuing a credential for an existing account or
  application answers `502 EDGE_ERROR` ("The gateway consumer for this account
  no longer exists");
- existing APIs have proxy ids that `404`, and serve nothing.

### The signal

A reconciliation pass asks Edge about each stored reference. A positive
`NEXUS_GATEWAY_RECONCILE_INTERVAL_MS` (15 min default) runs one at startup and on
that interval; `0` disables both. Passes also run on demand
(`POST /api/admin/gateway/reconcile`; `POST /api/admin/gateway/repair` scans
before it repairs), and with `0` they are the only ones. The
result appears as `edge.reconciliation` on both health endpoints
([§9](#9-health-checks)); `status: "orphaned"` degrades the portal, and the
server logs `The gateway no longer holds references the portal stored; run the
gateway repair …` at `warn`.

Only a `404` counts as an orphan. Any other error (connection refused, `500`,
rejected JWT) ends the pass with the reason in `error`, so a flaky gateway is
never mistaken for a rebuilt one. `status` is then `unknown`, or `orphaned` while
an API awaits a restore.

To run a pass now and see the details:

```http
POST /api/admin/gateway/reconcile
```

`super_admin` only. It returns per-kind `checked`/`orphaned`/`complete` counts
plus `orphaned_consumers` (`user_id`, `application_id`, `ferrum_consumer_id`,
`ferrum_username`) and `orphaned_proxies` (`api_id`, `slug`, `ferrum_proxy_id`),
and writes a `gateway.reconcile` audit row. `orphaned_consumers` has one entry
per identity, so an account with applications can appear several times:
`application_id` is `null` for the account's own consumer and names the
application otherwise.

### Covering every reference

A pass checks at most `NEXUS_GATEWAY_RECONCILE_SAMPLE` references of each kind (200
default), newest first, and reports `complete: false` for a kind if any are left.
`status: "ok"` then covers only the references it checked. To check them all, raise
the setting to at least the number of stored references of each kind and restart.
A pass requested while a repair is checking returns the repair's full check.

The setting ends at 100 000. With more references of one kind, such a read-only
pass stays partial, and only [the repair](#the-repair) covers them all: it checks
every reference before it changes anything, and returns what it found in `report`.
It then repairs the orphans you asked for, which can change the gateway, so first
make sure that Nexus points at the right gateway and `FERRUM_NAMESPACE`.

### The repair

**Nothing is repaired automatically.** A deliberate cutover and a staging portal
briefly pointed at production look the same from inside. The repair is an
explicit, audited request:

```http
POST /api/admin/gateway/repair
{ "all": true, "reason": "Edge rebuild" }
```

`super_admin` only. Instead of `all`, name targets with `user_ids` and/or
`api_ids`; a user id covers every orphaned identity of that account, its
applications included. It always runs a fresh pass first, over every stored
reference whatever `NEXUS_GATEWAY_RECONCILE_SAMPLE` says, and refuses with
`502 EDGE_UNAVAILABLE` if that pass cannot read the gateway. On a large portal
this takes a while. If a reverse proxy gives up on the request first, the
repair still runs to the end; the audit rows below name each repaired target.

**For each orphaned identity** (an account's own consumer, or one of its
applications') it:

1. takes the identity's provisioning lock and re-checks the consumer;
2. recreates the consumer with the **same identity**: username
   `nexus-user-<user_id>` and `custom_id` set to the user id for the account,
   or `nexus-app-<application_id>` and `custom_id` set to the application id
   for an application, with the same derived consumer id;
3. replays the ACL groups of that identity's own **active** grants: the
   `nexus:api:<api_id>:approved` group of each, plus the approved MCP groups
   of a grant on an agent API. An application gets only its own grants, never
   its owner's. A grant on an API that is gone or recorded under another
   namespace adds nothing, and nothing is replayed for a disabled account;
4. in one transaction, re-links the `consumers` row, revokes every live
   `credential_metadata` row for the old consumer, and writes a
   `gateway.consumer_repair` audit row. If this fails, the recreated consumer is
   deleted again so a later repair starts clean;
5. notifies the account holder when any credential was revoked.

**Credentials are not replaced.** They are show-once, so the repair revokes the
portal rows and reports `credentials_requiring_reissue`. Each account holder
issues new credentials, for the account and for each repaired application.

**If the repair loses its lease** after step 2 (the instance stalled past the
TTL), step 4's transaction is refused. The recreated consumer is then kept,
since another instance may already be using it. The repair logs _"A consumer
repair lost its lease after recreating the consumer"_, retakes the locks, and
finishes: it revokes exactly the rows that were live before the recreation and
writes `gateway.consumer_repair` with `resumed: true`. If another instance
already completed it, the entry reports `The gateway consumer already exists;
nothing to repair`. If the second attempt also fails, it logs _"A consumer
repair that lost its lease could not be completed"_ with the consumer and its
`stale_credential_ids`. A crash at that point leaves the same state. Later
passes see the consumer as healthy, but its old credential rows stay `active`;
clear them by [reconciling](#reconciling-one) each affected credential type on
that consumer, then have the holder issue new credentials.

**For each orphaned API** the repair clears the dead `ferrum_proxy_id`, sets
`gateway_state` to `repair_required`, notifies the owner, and writes an
`api.gateway_repair_required` audit row with `phase: "orphaned_proxy"`. It does
not rebuild the proxy. The catalog entry, spec history, grants and access
requests are untouched. Just before flagging, it re-checks the gateway under the
same per-API lock that `restore-gateway` uses; an API whose proxy is back is
reported with `flagged: false` and left alone.

Flagged APIs count toward `awaiting_restore` in every pass and keep the portal
`degraded` until restored.

**Restoring a deployment.** The API's owner or an admin rebuilds it from the API
page, or with
[`POST /api/apis/:id/restore-gateway`](api.md#post-apiapisidrestore-gateway):

```bash
curl -sS -X POST -b cookies.txt -H "X-Nexus-CSRF: $CSRF" \
  http://127.0.0.1:8787/api/apis/$API_ID/restore-gateway | jq .
```

It recreates the proxy, auth plugin, access control, rate limit, CORS policy and
plugin palette from the portal's stored settings, and moves the proxy onto its
public listen path last, as a publish does. The API keeps its id, slug, owner,
spec history, gateway URL and grants, and approved clients keep their
credentials (the ACL group derives from the API id). Audit rows:
`api.gateway_restore_start` before the first gateway call, `api.gateway_restore`
on success, and `api.gateway_restore_failed` on failure, in which case what was
built is withdrawn where the gateway allows and the API stays flagged. A gateway
that cannot be reached answers `502 EDGE_UNAVAILABLE` (not `502 EDGE_ERROR`,
which is a gateway that answered with an error). Unreachable when the restore reads the recorded
proxy, it is never taken for a deleted proxy and nothing changes. Once the proxy
is confirmed missing, the API is flagged `repair_required` before anything is
built, so a failure after that leaves it flagged; the
`api.gateway_restore_failed` row says whether what was built was withdrawn; if
it was not, the cleanup journal is kept and another restore is refused with
`409 CONFLICT` until the stranded proxy is resolved.

The repair response lists every target with a per-target `error`:

```json
{
  "report": { "status": "orphaned", "...": "..." },
  "consumers": [
    {
      "user_id": "…",
      "application_id": null,
      "previous_ferrum_consumer_id": "…",
      "ferrum_consumer_id": "…",
      "credentials_requiring_reissue": 1,
      "restored_groups": 3,
      "error": null
    }
  ],
  "apis": [{ "api_id": "…", "previous_ferrum_proxy_id": "…", "flagged": true, "error": null }]
}
```

### Cutover checklist

1. Stop Nexus, or accept that operations on existing rows fail until step 5.
2. Point `FERRUM_ADMIN_URL` at the new Edge, with matching
   `FERRUM_ADMIN_JWT_SECRET`, `FERRUM_ADMIN_JWT_ISSUER` and `FERRUM_ADMIN_JWT_AUDIENCE`.
3. Start Nexus. `GET /api/health` reports `degraded` with
   `edge.reconciliation.status: "orphaned"`.
4. `POST /api/admin/gateway/reconcile`. If `error` is not `null`, Nexus could not
   read the gateway: fix that first. If `consumers.complete` or
   `proxies.complete` is `false`, the counts cover only the newest references
   ([Covering every reference](#covering-every-reference)).
   Check the orphan counts match what you expect: at most one consumer per
   account and one per application (only identities that already had a gateway
   consumer are counted), and one proxy per API with a gateway deployment, retired
   ones included. If not, you may have the wrong gateway or `FERRUM_NAMESPACE`.
5. `POST /api/admin/gateway/repair` with `{ "all": true, "reason": "…" }`.
6. Tell account holders listed in `consumers[]` to issue new credentials (for
   each entry, the account itself or the application it names), and
   restore each API in `apis[]` with `restore-gateway`. Both are also notified
   in the portal.
7. Re-run step 4 after the restores: `status` should be `ok` for
   [every reference](#covering-every-reference), and health `ok`.

If the old Edge database still exists, restoring it is usually better: it keeps
credentials working, which no repair can. Reconciliation passes never change
the gateway, so you can run one at any time to decide.

### Sharing the namespace with GitForgeOps

Nexus provisions into the gateway's proxy namespace, so a gateway that is also
managed with [GitForgeOps](https://github.com/ferrum-edge/ferrum-edge-git-forge-ops)
has that tool's resources in the same `FERRUM_NAMESPACE`. GitForgeOps decides
what it may delete per environment with `ownership.mode`:

- **`shared`** directly deletes only rows its own repository applied or
  adopted (its ledger records them). The proxies, plugins and consumers Nexus
  creates are left alone unless that ledger records them, for example after
  an earlier exclusive apply adopted one (step 2 below covers that). Edge
  still cleans up after any apply's proxy writes, for example an unattached
  `proxy_group` config that no proxy references any more.
  **Use `shared` for the namespace Nexus provisions into.**
- **`exclusive`** prunes every proxy, consumer, upstream and plugin config in
  its `ownership.namespaces` that its repository does not declare, except rows
  an API spec import owns, which it deletes only with
  `--confirm-api-spec-deletion`. Nexus's rows are never in that repository, so
  the next apply deletes them. The `provisioned-by: ferrum-nexus` label
  ([attribution](#gateway-resource-attribution)) does not exempt them, and
  GitForgeOps's large-prune guard (by default 25% of the prunable rows the
  apply selects) does not stop a few Nexus rows next to a larger repository.

What an exclusive apply with the default `incremental` strategy does to them:

- A `docs_only` API (the default) loses its proxy and its plugin configs, so
  it answers `404` once each serving data plane has applied the deletion.
- A `routes` API
  ([enforcement level](guides/provider-guide.md#enforcement-level)) keeps its
  proxy, which Edge's spec importer owns, but loses the authentication,
  access-control and other plugin configs Nexus attached to it. **It keeps
  serving its declared operations without those controls**: unauthenticated
  requests reach the backend unless other surviving policy stops them.
  Reconciliation checks only that the proxy exists, so it reports nothing
  for this API.
- Every account, application and provider test consumer is deleted, so
  issuing credentials or approving access for an affected account fails with
  `502 EDGE_ERROR`.

The portal keeps each API's catalog status as it was. Every later exclusive
apply can delete again whatever you restore.

To run both safely:

1. Give the GitForgeOps environment that manages this gateway
   `ownership.mode: shared` with `apply_strategy: incremental` for the Nexus
   namespace. GitForgeOps accepts `full_replace` only with `exclusive`, so
   changing just the mode of a `full_replace` environment leaves an invalid
   configuration. An `exclusive` environment must not list that namespace in
   `ownership.namespaces`.
2. Never declare in the GitForgeOps repository a resource Nexus created
   (identify them with the inventory in step 3, not only by the label, which
   an Admin API update can remove). GitForgeOps would overwrite it with the
   repository's version, or, for a spec-owned row such as a `routes` API's
   proxy, report an ownership conflict and skip that namespace. When an
   existing environment switches to `shared`, the switch alone is not enough:
   shared mode still deletes rows its ledger (`.state/<env>.json`) records
   once they are no longer declared. Follow GitForgeOps's own procedure for
   the switch (its `docs/ownership.md`, "Sharing a namespace with other
   tools", in releases that include
   ferrum-edge/ferrum-edge-git-forge-ops#808): let older applies finish,
   remove any Nexus row from the ledger in the same pull request through its
   [state override](https://github.com/ferrum-edge/ferrum-edge-git-forge-ops/blob/v1.0.1/docs/ownership.md#state-file-trust-model),
   and check `gitforgeops export` and a live `gitforgeops plan` for the
   environment before merging.
3. Before switching any environment to `exclusive`, run `gitforgeops plan`
   with the new setting against the gateway, with the scope the apply will
   have (the same environment and credentials, and no local
   `FERRUM_NAMESPACE`, which GitForgeOps reads as a namespace filter). The
   plan counts only if it compared live state: it must not report
   `SKIPPED (no live config available)` or a Live Data Provenance warning.
   Check every `DELETE` it lists against the portal's own inventory, which holds
   the ids Nexus created whether or not the gateway kept their labels, and
   do not switch if one matches or its owner is unclear. On MongoDB the
   collections and fields have the same names, except that an API's `id` is
   its document's `_id`:

   ```sql
   -- Proxies (one per deployed API, including retired APIs).
   SELECT id, slug, ferrum_proxy_id FROM apis
     WHERE namespace = '<namespace>' AND ferrum_proxy_id IS NOT NULL;
   -- Consumers: accounts, applications and provider test consumers. A
   -- consumer is also the portal's when its live username is one of these
   -- ferrum_username values (a first consumer's id need not be recorded).
   SELECT ferrum_consumer_id, ferrum_username FROM consumers
     WHERE namespace = '<namespace>';
   SELECT ferrum_consumer_id, ferrum_username FROM gateway_identities
     WHERE namespace = '<namespace>';
   -- Plugin configs: first-class, palette, each routes API's spec-generated
   -- openapi_validator (carrying api_spec_id), and each agent API's five
   -- spec-owned configs (<ferrum_proxy_id>-nexus-routes, -nexus-mcp,
   -- -nexus-governor, -nexus-shield, and -nexus-tool-budget).
   SELECT p.api_id, p.role, p.ferrum_plugin_config_id
     FROM api_gateway_plugins AS p JOIN apis AS a ON a.id = p.api_id
     WHERE a.namespace = '<namespace>' AND p.ferrum_plugin_config_id IS NOT NULL;
   SELECT p.api_id, p.plugin_name, p.ferrum_plugin_config_id
     FROM api_plugins AS p JOIN apis AS a ON a.id = p.api_id
     WHERE a.namespace = '<namespace>' AND p.ferrum_plugin_config_id IS NOT NULL;
   ```

   Nexus also creates the namespace-global `prometheus_metrics` config when
   a `gateway.metrics_enable` audit event records it (it leaves an operator's
   existing one alone); that config is the portal's too. A `DELETE` of any
   other config attached to one of those proxies also breaks that API, so
   treat it as a match; it may be an operator's policy rather than a Nexus
   row, so do not move it out of GitForgeOps's management on that ground
   alone. `plan` cannot preview what `--confirm-api-spec-deletion` deletes on
   top, which includes every `routes` API's proxy; never run such an apply
   against the Nexus namespace.

If an exclusive apply already deleted Nexus rows, recovery is not clean:

- **Block first.** Block every route of the Nexus namespace at the ingress in
  front of Edge, other tools' routes included (the prune may also have
  deleted a namespace-global policy). A surviving `routes` proxy may be
  serving without authentication. Keep the block until the end.
- **Stop the deletions** by switching the GitForgeOps environment to `shared`
  as step 2 above describes, before restoring anything; otherwise the next
  apply deletes what you restore.
- **If consumers were deleted and a backup pair taken before the prune holds
  the credentials clients use now**, restoring it is the only way to keep
  those credentials working. A backup brings back only the consumers and
  credentials it contains: a consumer created, or a key rotated, after it was
  taken stays lost. Restore the Edge side and the Nexus database together as
  [Restoring](#restoring) describes. For an Admin API export of the namespace
  (`GET /backup`), send `POST /restore?confirm=true` with
  `X-Ferrum-Namespace: <portal namespace>`: without the header Edge selects
  its default `ferrum` namespace and replaces that instead. That rolls back
  the whole portal namespace. An Edge database backup instead rolls back every
  namespace in that Edge database, and a Nexus database restore rolls back
  everything in the Nexus database; extend the block to everything the restore
  rolls back. Reapply what changed since the backup (revocations, rotations,
  the now-shared GitForgeOps apply, other tools' deployments) before reopening
  ([Recovery and rollback limits](#recovery-and-rollback-limits)).
- **Otherwise** (no consumer deleted, or no backup holding the current
  credentials), use the gateway repair (steps 4 to 7 of the [cutover
  checklist](#cutover-checklist)). Credentials of surviving consumers keep
  working, but **it revokes the credentials of every account and application
  consumer it recreates**, so those account holders and applications must
  issue new ones; providers create new test credentials for their deleted test
  consumers. **Restore gateway deployment** refuses a surviving `routes` proxy
  that lost its configs; keep that API blocked until an operator has rebuilt
  it.
- **Before lifting the block**, run `POST /api/admin/gateway/reconcile` and
  check that `error` is `null` and that nothing is orphaned, with both
  `consumers.complete` and `proxies.complete` `true` (if only those are `false`,
  see [Covering every reference](#covering-every-reference)).
  Reconciliation does not check plugins, so then confirm
  that every blocked route has its intended policy back, including any
  namespace-global controls (such as an IP allowlist) it relied on, and test
  each API through Edge: a request without credentials is refused, for a
  requestable API a valid credential without a grant is refused too, and an
  approved client's request succeeds. Other tools' routes stay blocked until
  their owners have verified their policy.

### Keeping this from being a surprise

- Back up the Nexus and Edge databases together ([§5](#5-backup-and-restore)).
- Never change a consumer's id or username on Edge by hand.
- Use a separate `FERRUM_NAMESPACE` per environment, so a misdirected
  `FERRUM_ADMIN_URL` finds an empty namespace instead of another environment's
  consumers.
- If GitForgeOps also manages the gateway, keep the Nexus namespace in a
  `shared` GitForgeOps environment
  ([Sharing the namespace with GitForgeOps](#sharing-the-namespace-with-gitforgeops)).
- Alert on `edge.reconciliation.status == "orphaned"` and on the
  `The gateway no longer holds references the portal stored` log line.

---

## 14. Single sign-on (OpenID Connect)

Nexus signs users in with any standards-compliant OpenID Connect provider —
Keycloak, Dex, Entra ID, Okta, Auth0, Google Workspace — using the
authorization-code flow with PKCE. Accounts are created on first sign-in, roles
and organizations follow the provider's groups or claims, and each deployment
chooses whether passwords still work. The security model is in
[`security.md`, "Single sign-on"](security.md#single-sign-on-openid-connect).

### Register Nexus with the provider

Create a confidential OpenID Connect client (a public client works too; PKCE is
always used) with:

- **Redirect URI:** `NEXUS_PUBLIC_URL` + `/api/auth/sso/<id>/callback`, where
  `<id>` is the provider id you give Nexus, e.g.
  `https://portal.example.com/api/auth/sso/corp/callback`. **Admin → Settings →
  Single sign-on** shows the exact value for each provider.
- **Grant type:** authorization code. **PKCE:** `S256` (Nexus refuses a
  provider whose discovery document lists PKCE methods without it).
- **Scopes:** `openid email profile`, plus whatever carries your groups (Dex:
  `groups`; Keycloak: a "groups" client-scope mapper, or `realm_access.roles`).
- **ID token signing:** `RS256` or `ES256`. Nothing else is accepted.
- **Claims:** `sub`, `email` and `email_verified`. An address the provider does
  not mark `email_verified: true` (the JSON boolean) is never linked to an
  existing account automatically, never admitted by a domain list, and by
  default never provisioned. Providers that omit the claim (Entra ID, for one)
  need `require_verified_email: false` and no domain list. Their users are then
  provisioned, but an existing account is linked only explicitly, from its
  profile, once the portal holds proof of its address (see "Explicit linking"
  below).

The issuer must be `https://` and must match the provider's discovery document
exactly — including any trailing slash (`https://tenant.auth0.com/`). Nexus
fetches `<issuer>/.well-known/openid-configuration` and the key set over HTTPS,
without following redirects, and caches both for an hour; a failed fetch is
retried after 30 seconds at the earliest. Every provider host, the endpoints
its discovery document names included, must resolve to public addresses. For
a provider on a private network set `NEXUS_OIDC_ALLOW_PRIVATE_ADDRESSES=true`.
Provider requests always connect directly and ignore the environment proxy
settings (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, and Node's
`NODE_USE_ENV_PROXY` / `--use-env-proxy`), because a proxy resolves the
provider name itself and cannot be vetted; a deployment whose only egress is a
proxy must allow direct egress to the identity provider.

### Configure the provider in Nexus

Either in the environment (read-only in the admin UI):

```bash
NEXUS_OIDC_PROVIDERS='[{
  "id": "corp",
  "display_name": "Corporate SSO",
  "issuer": "https://idp.example.com/realms/corp",
  "client_id": "nexus",
  "scopes": ["openid", "email", "profile", "groups"],
  "role_mappings": [
    { "claim": "groups", "value": "api-publishers", "role": "provider" },
    { "claim": "groups", "value": "nexus-admins", "role": "admin" }
  ]
}]'
NEXUS_OIDC_CLIENT_SECRET_CORP='…'   # or "client_secret" in the JSON
```

or as a `super_admin` in **Admin → Settings → Single sign-on**, where the
client secret is write-only and stored AES-256-GCM encrypted under
`NEXUS_SECRET_KEY` (`rotate-secret-key` re-encrypts it). An id declared in the
environment cannot also be saved in settings. At most 10 providers in all.

A saved provider's `issuer` cannot change while accounts are linked through it:
the links belong to the old issuer's subjects. Remove the provider, which
deletes its links, and add it again. Accounts it provisioned keep their
password lock (see "How accounts are matched"). If an environment provider is later
declared with the id of a saved one, the environment provider is in force. The
settings page then lists the saved one as shadowed
(`shadowed_provider_ids`), and saving the providers removes it. The
environment provider's links are kept.

| Field                               | Default                        | Meaning                                                                                                                                                                                  |
| ----------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                | _(required)_                   | 1–32 lower-case letters, digits or hyphens; part of the redirect URI.                                                                                                                    |
| `display_name`                      | the id                         | Label of the sign-in button.                                                                                                                                                             |
| `issuer`, `client_id`               | _(required)_                   | As registered at the provider.                                                                                                                                                           |
| `client_secret`                     | _(none — public client)_       | Sent with `client_secret_basic` (or `client_secret_post` when that is all the provider supports). In the environment it may come from `NEXUS_OIDC_CLIENT_SECRET_<ID>` (`-` becomes `_`). |
| `scopes`                            | `["openid","email","profile"]` | Must include `openid`.                                                                                                                                                                   |
| `enabled`                           | `true`                         | A disabled provider has no button and refuses callbacks.                                                                                                                                 |
| `jit_provisioning`                  | `true`                         | Create an account on first sign-in when none is linked or matched.                                                                                                                       |
| `link_existing_accounts`            | `true`                         | Link automatically to an existing non-admin account with the same address, under the proven-address rule below.                                                                          |
| `require_verified_email`            | `true`                         | Provision only when the provider asserts `email_verified: true`.                                                                                                                         |
| `allowed_email_domains`             | `[]`                           | This provider only: linking and provisioning need a verified address in one of these domains, on top of the deployment-wide list. Empty admits any.                                      |
| `disable_local_password_for_linked` | `false`                        | Refuse password sign-in and reset for accounts linked at this provider, so its offboarding and MFA bind them.                                                                            |
| `sync_roles`                        | `true`                         | Re-apply the mapped role on every sign-in.                                                                                                                                               |
| `default_role`                      | `client`                       | Role when no mapping matches; `null` refuses the sign-in instead.                                                                                                                        |
| `role_mappings`                     | `[]`                           | `{ claim, value, role }`, `role` one of `client`, `provider`, `admin`. The highest matching role wins.                                                                                   |
| `org_mappings`                      | `[]`                           | `{ claim, value, org_id }`; the first match wins, no match means no organization. Empty: organizations are not managed from claims.                                                      |

The **Default** column applies to `NEXUS_OIDC_PROVIDERS` only: it fills the
fields an environment entry omits. A provider saved in **Admin → Settings →
Single sign-on** or with `PUT /api/admin/sso` carries every field except
`client_secret` (see [api.md](api.md)); a body that omits one is refused with
`400 VALIDATION_FAILED` naming it.

A `claim` is a claim name (`groups`, or a namespaced `https://example.com/groups`)
or a dot path into the ID token (`realm_access.roles`). It matches when the
claim equals the value or is an array containing it; values compare exactly.
Claims are read from the ID token only — map groups into the ID token at the
provider.

**`super_admin` cannot be mapped.** A mapping names `client`, `provider` or
`admin` only. An account that is a `super_admin` is never changed by claims,
and is not refused when its claims map to no role.
Mapping `admin` makes the provider's group the source of truth for who
administers the portal, which is why only a `super_admin` may edit these
settings.

**Claims do not promote an account another provider can open.** A role
belongs to the account, and a session does not record which provider opened
it. So when a sign-in's claims would raise an account to `admin`, and the
account also holds an identity at another provider that is not itself trusted
with `admin`, the promotion is **withheld**: the sign-in goes ahead with the
account's current role, and an `auth.sso_claims_sync` row records
`role_withheld`, `withheld_reason: "lower_trust_identities"` and
`lower_trust_provider_ids`. Otherwise the identity at that other provider, and
every session opened through it, would become an administrator's too. A
provider is trusted with `admin` when `sync_roles` is on and its default role
or one of its mappings is `admin`: its own identities could already raise the
account. Explicitly linked identities count like automatic ones, since the
portal cannot tell who held the session that linked them. To finish a
withheld promotion, a `super_admin` reviews the account's links
(`GET /api/users/:id/identities`) and either removes the ones its holder does
not recognise, after which the next sign-in promotes it, or restores admin
trust to those providers before promoting the account by hand. A manual
promotion is refused while a lower-trust identity remains linked.

A promotion that goes through ends every other session the account holds
(`terminated_sessions` in the same row), so no session opened before it, by
password, through another provider or through an identity since removed,
carries the new role. The holder's other browsers sign in again. A demotion
needs no such step: every request reloads the role.

### Deployment-wide settings

Also in **Admin → Settings → Single sign-on** (`PUT /api/admin/sso`):

- **Login policy.** `local_and_sso` (the default — with no provider it is
  password-only in effect), `local_only` (single sign-on off), or `sso_only`:
  password sign-in and self-service registration are refused. `sso_only` cannot
  be saved without an enabled provider, nor before the `super_admin` saving it
  has linked their own account to an enabled provider.
- **Allowed email domains.** When set, every single sign-on must present an
  address the provider verified in one of these domains. That includes
  returning users, so once a list is set, a provider that never sends
  `email_verified` (Entra ID, for one) is refused for everyone
  (`email_not_verified`). Domains match exactly: `example.com` does not admit
  `sub.example.com`. A provider's own `allowed_email_domains` applies as well
  when it links or provisions.
- **Deprovision on access loss.** Off by default. When on, a sign-in whose
  claims map to no role disables the account, ends its sessions, revokes its
  outstanding password-reset links and queues the same gateway revocation an
  administrator's disable does
  ([§11](#11-gateway-revocation-for-disabled-accounts)): every ACL group and
  credential of `nexus-user-<id>` and each `nexus-app-<id>` goes. Grants are
  kept, so re-enabling the account restores their ACL groups, as for any
  disable. This runs **when the user next signs in**; Nexus gets no events
  from the provider.

Every save takes the deployment-wide SSO settings lock as well as locks for
the affected providers. A save does not overwrite another administrator's: the
**Sign-in policy** and **Identity providers** cards each send the revision they
were loaded from, and a save made after another save changed that card's
settings (in another tab or by a colleague) is refused with `409 CONFLICT`, as
is one that overlaps another save in progress. Reload the page and save again.
An API client gets the same protection by sending `expected_revision` (see
[api.md](api.md)); without it a save is unconditional. When disabling `sync_roles`
on a provider trusted to grant `admin`, its linked identities keep opening any
existing admin accounts with their current role. The save records the provider
id in `providers_trust_lowered`. To find affected accounts, inspect each admin's
linked identities with `GET /api/users/:id/identities` and look for that
provider id. See
[Single sign-on in the security guide](security.md#single-sign-on-openid-connect).

### How accounts are matched

1. A returning sign-in is matched on the provider id, its issuer and `sub`,
   never on the address. The account's own address is not rewritten when the
   provider's changes.
2. With no link, an existing account with the same address is linked
   automatically only when all of these hold:
   - `link_existing_accounts` is on;
   - the account is not an `admin` or `super_admin`, and the provider's claims
     would not make it one (`privileged_account`);
   - the provider asserts `email_verified: true`;
   - the portal holds a **recorded trusted proof** of the account's address:
     the holder completed a password reset for it, or an identity provider
     asserted it verified when it provisioned or linked the account. A
     redeemed registration verification link is recorded as proof for other
     purposes but does **not** count for SSO matching.

   The registration policy plays no part. Accounts registered while
   `require_email_verification` was off have no proof, and turning the
   requirement on later does not give them one. They are linked, automatically
   or explicitly (below), only once their holder completes a password reset
   (or gains a provider-asserted proof). Otherwise the sign-in is refused
   with `account_exists`.

3. Otherwise a new account is created (`jit_provisioning`) with the mapped role
   and organization. It has no usable password: password sign-in fails,
   **Forgot password** sends nothing, and a reset link is refused. The account
   signs in through its provider only. This lock is kept apart from the link
   and cannot be cleared. Unlinking the identity or removing the provider
   leaves the account active but with no way to sign in until a provider
   links it again by its proven address. To end such an account's access,
   disable it.

**An address another provider got to first.** If a provider the holder does
not use provisioned or linked an account at their address first, and the
holder's own provider maps them to `admin`, their sign-in is refused with
`privileged_account`. That is deliberate: linking would promote the account
and hand administrator access to the other provider's identity. When that
account was provisioned through single sign-on it has no password either, so
its holder cannot sign in and link explicitly. The way out depends on whose
account it is, and a `super_admin` decides:

- If the account is the holder's after all (they used the other provider
  once), the holder signs in through that provider and links their
  admin-mapped provider from **Profile → Linked sign-in**. The promotion is
  withheld until a `super_admin` has reviewed the other identity (above).
- If it is not, a `super_admin` disables it (`PATCH /api/users/:id` with
  `status: "disabled"`), which ends its sessions and revokes its gateway
  credentials. In **Admin → Users → Release address**, review and remove
  every identity link and wait for gateway revocation to complete (or use
  **Retry**). Then release the address: `POST /api/users/:id/release-address`
  with `{ "email": "the-current-address" }`. This retains the disabled
  account’s ID and history at a unique reserved `released.nexus.invalid`
  address, deletes its remaining sessions and verification/reset links, and
  cancels queued mail in one audited transaction. A send already in progress
  refuses the release; wait for it to settle and retry. The old account can
  never be re-enabled. The rightful holder’s next sign-in creates a separate
  account with its mapped role; no old grants or credentials transfer.
  `super_admin` accounts cannot be released. A MongoDB replica set is required.
  Upgrade **all** sender instances before using recovery: new account mail is
  bound to the original recipient ID and refused after an address change,
  while an older sender can still enqueue unbound work after release.

**Explicit linking.** A signed-in user links their own account from **Profile →
Linked sign-in**, whatever address the provider holds. The provider's domain
list still applies. This is how administrators link: no provider can link an
`admin` or `super_admin` account by address.

An explicit link needs the same **recorded trusted proof** of the account's
address as an automatic one (a completed password reset, or an earlier
provider-verified provisioning or automatic link), and is refused with
`address_unproven` without it. The **founding `super_admin`**, seated with the
bootstrap token, links without one. Why the provider's `email_verified` is not
enough is explained in
[security.md, "Single sign-on"](security.md#single-sign-on-openid-connect).

With no SMTP configured, a locally registered account cannot earn a trusted
proof (reset mail stays queued), so such an account without one can link
explicitly only if it is the founder. Accounts a provider provisioned with
`email_verified: true`, and accounts that already hold a password-reset or
provider proof, keep it and can still link. To offer single sign-on to such
accounts, configure SMTP: holders, new registrations included, then prove their
address with **Forgot password** (redeeming the registration verification link
is not enough). Otherwise let the provider create the accounts
(`jit_provisioning`), or link them automatically once their address is proven.
The founder's exemption keeps the `sso_only` setup below open on a portal
without mail.

**Passwords of linked accounts.** A pre-existing account keeps its password
when it is linked, outside the provider's offboarding and MFA. Set
`disable_local_password_for_linked` on the provider, or use `sso_only`, where
that matters: with the flag on, password sign-in and reset are refused for
every account linked at that provider while the link exists. A `super_admin` is
exempt, so break-glass sign-in and password reset always work for one.

Administrators see and remove an account's links with
`GET /api/users/:id/identities` and
`DELETE /api/users/:id/identities/:identityId`. A user sees their own with
`GET /api/users/me/identities`.

### Moving to SSO only, and getting back in

1. Configure the provider under `local_and_sso`. Every `super_admin` signs in
   with their password and links their account from **Profile → Linked
   sign-in**. The portal refuses `sso_only` until the `super_admin` saving it
   has a link to an enabled provider. The founder links without an address
   proof; any other `super_admin` must first complete a password reset, or
   already hold a provider-verified proof (`address_unproven` otherwise; a
   redeemed verification link is not enough).
2. Switch the policy to `sso_only`. The founding registration (with the
   bootstrap token) still works on an empty portal.
3. Keep `NEXUS_SSO_BREAK_GLASS_LOCAL_LOGIN` in your runbook. Set it to `true`
   and restart, and a `super_admin` can sign in with a password under
   `sso_only`, audited with `break_glass: true`, while everyone else is still
   refused. Use it when the provider is down or misconfigured, fix the
   settings, then remove it.

### When a sign-in fails

The browser lands on `/login?sso_error=<reason>`, or on
`/profile?sso_error=<reason>` for a link started from the profile, and the
server logs
`A single sign-on attempt was refused` at `warn` with the provider id, the
reason and a short detail (never a token or secret):

| Reason                     | Usual cause                                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sso_disabled`             | Policy `local_only`, or an unknown or disabled provider — including one removed, disabled or edited while the sign-in was in flight.              |
| `provider_unavailable`     | Discovery, JWKS or the token endpoint failed; an issuer mismatch; a secret that no longer decrypts.                                               |
| `invalid_state`            | The sign-in took over 10 minutes, cookies were blocked, or the response was not for this browser.                                                 |
| `idp_error`                | The provider refused the request (consent denied, client misconfigured).                                                                          |
| `token_invalid`            | The ID token failed validation: wrong issuer or audience, expired or `iat` in the future (beyond 60 s of skew), older than 10 minutes, bad nonce. |
| `email_required`           | No usable `email` claim — request the `email` scope.                                                                                              |
| `email_domain_not_allowed` | The address is outside the allowed domains (deployment-wide or the provider's).                                                                   |
| `email_not_verified`       | The provider did not assert `email_verified: true` where linking, a domain list or provisioning needs it.                                         |
| `account_exists`           | An account holds the address but the portal has no proof of it, or it is linked there already (see "How accounts are matched").                   |
| `address_unproven`         | A profile link to an account the portal holds no address proof for: use **Forgot password**, which confirms the address, then link again.         |
| `privileged_account`       | The account is an `admin` or `super_admin`, or this provider's claims would make it one: it links from its profile only (see below the table).    |
| `link_session_mismatch`    | A profile link came back to a different session, or none: start it again while signed in.                                                         |
| `already_linked`           | A profile link found the identity linked to another account, or this account linked at that provider.                                             |
| `access_denied`            | The claims map to no role.                                                                                                                        |
| `account_disabled`         | The linked account is disabled.                                                                                                                   |
| `signup_disabled`          | No account matched and `jit_provisioning` is off.                                                                                                 |
| `server_error`             | Anything else; see the log.                                                                                                                       |

A holder refused with `privileged_account` who has no other way into the
account holding their address needs a `super_admin`: see "An address another
provider got to first" under "How accounts are matched".

### Local development against a provider

`NEXUS_OIDC_ALLOW_HTTP_LOOPBACK=true` accepts a plain `http://` issuer on
exactly `localhost`, `127.0.0.1` or `::1`, such as a Dex or Keycloak on the
same machine, and exempts those hosts from the public-address check. Every
other issuer must be HTTPS whatever it says. Never set it in production.

The acceptance suite signs in through a real Dex this way
([`e2e/src/sso.test.ts`](../e2e/src/sso.test.ts), `./e2e/run.sh sso`): issuer
`http://127.0.0.1:5556/dex`, `NEXUS_OIDC_ALLOW_HTTP_LOOPBACK=true`, and
`NEXUS_OIDC_ALLOW_PRIVATE_ADDRESSES` left off. Because the issuer must be the
same URL for the browser and for the portal's own calls to the provider, the
portal container shares Dex's network namespace there. A containerized portal
in development needs the same arrangement, or an HTTPS issuer both can reach.

## Gateway resource attribution

Initial provisioning sends `X-Ferrum-Provisioned-By: ferrum-nexus`. A gateway
with resource-label support records `labels: {provisioned-by: ferrum-nexus}` on
consumers, proxies and plugin configs Nexus creates, including resources
generated from API specs. Labels survive later updates. Gateways without label
support ignore the header. Labels are informational: Nexus's stored ids remain
authoritative, and JWT subjects still identify the acting user. Recovery recreation
omits the informational header and carries the retained resource labels exactly,
including an absent origin that an operator removed. Native import replacement
preserves the labels of those same resource ids. Original deployment evidence,
conditional authority, actor subjects and namespace admission remain required.
