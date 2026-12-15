/**
 * `/api/health` — public liveness/readiness for the portal itself.
 *
 * The Edge probe must never fail the endpoint. A gateway that is unreachable
 * (`edge.status = 'down'`), reachable-but-unready (`'not_ready'`) or reachable
 * but not routing the portal's namespace or lacking verified egress policy
 * (`'degraded'`) all leave the portal `degraded` on **HTTP 200**, so a
 * load balancer keeps it in rotation while the gateway recovers. Only a broken
 * database makes the overall status `down`, and that answers **HTTP 503** —
 * container and load-balancer probes key on the status code, not the body.
 *
 * **This endpoint is unauthenticated**, so no failure detail crosses it. A
 * driver message ("connect ECONNREFUSED 10.0.3.14:5432", `password
 * authentication failed for user "nexus_app"`) hands an anonymous caller
 * internal addresses and account names; the body carries the constant
 * {@link OPAQUE_ERROR} instead and the real text goes to the log. Nor does
 * anything that fingerprints the deployment: the Nexus and Edge versions,
 * uptime, the database driver and the configured namespace are `null` for
 * anyone who is not a signed-in admin (issue #583). Liveness and readiness
 * are the status code and the `status` verdicts, which stay public.
 *
 * ## Why the probes are cached
 *
 * Being unauthenticated, these routes are also an amplifier: one cheap public
 * request used to become a database query *and* a signed Admin API call, with
 * no cache and no deduplication. A flood turned into downstream load on exactly
 * the two dependencies the portal cannot afford to lose, and a slow gateway
 * kept every one of those probes in flight for `FERRUM_ADMIN_TIMEOUT_MS`.
 *
 * So each dependency is probed at most once per `NEXUS_HEALTH_CACHE_MS`
 * (default 5 s) and concurrent callers share the one in-flight promise — the
 * same shape the metrics scrape in `ferrum-admin/client.ts` uses. A **failing**
 * probe is cached for the same window: probes key on the status code, and
 * serving a `down` a few seconds after the dependency recovered is much cheaper
 * than letting anonymous traffic set the probe rate. `checked_at` reports when
 * the probes actually ran, not when the request arrived.
 *
 * What is cached is the *raw* probe result. Every request still renders it
 * itself, so the admin-only detail rules below apply per caller and a cached
 * result never leaks a gateway diagnostic to an anonymous one.
 *
 * `NEXUS_HEALTH_CACHE_MS=0` disables the cache and probes on every request.
 * The request rate itself is bounded by the route-scoped limiter
 * (`HEALTH_RATE_LIMIT` in `server/src/index.ts`).
 *
 * ## `edge.reconciliation` is read, never taken
 *
 * A reachable Admin API is not the same thing as *the* Admin API: retarget
 * `FERRUM_ADMIN_URL` at a fresh gateway and every probe here stays green while
 * every consumer and proxy id the portal stored points at nothing
 * (issue #235). `edge.reconciliation` is the signal for that, and an
 * `orphaned` verdict degrades the portal exactly as an unreachable gateway
 * does.
 *
 * It is filled from the cached result of the background pass in
 * `admin/gateway-reconciliation.ts` — these routes never run one. The pass
 * costs an Admin API read per stored reference, which is the last thing an
 * unauthenticated endpoint should be able to trigger.
 */

import { createRequire } from 'node:module';

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import {
  roleAtLeast,
  type AppHealth,
  type DependencyHealth,
  type EdgeHealth,
  type EdgeHealthReason,
  type EdgeHealthStatus,
  type EdgeNamespaceRouting,
  type EdgeReconciliationHealth,
  type GatewayReconciliationReport,
  type HealthStatus,
} from '@ferrum-nexus/shared';

import type { GatewayReconciliationService } from '../admin/gateway-reconciliation.js';
import type { NexusConfig } from '../config/index.js';
import type { NexusStore, StoreHealth } from '../db/store.js';
import {
  NAMESPACE_UNSERVED_REASON,
  type EdgeProbe,
  type FerrumAdminClient,
} from '../ferrum-admin/index.js';

/**
 * Version `GET /api/health` reports to an admin: `server/package.json`'s,
 * read once at load, so release prep bumps it in one place (issue #679).
 *
 * The relative path holds from `src/routes/` under tsx and from
 * `dist/routes/` in the build; the image copies `server/package.json` beside
 * `server/dist`.
 */
export const NEXUS_VERSION: string = (
  createRequire(import.meta.url)('../../package.json') as { version: string }
).version;

/** Services this route plugin needs. */
export interface HealthRoutesOptions {
  config: NexusConfig;
  store: NexusStore;
  edge: FerrumAdminClient;
  /**
   * Read-only view of the gateway-reference reconciliation pass.
   *
   * Only `snapshot()` is taken, and deliberately so: the pass costs one Admin
   * API read per stored consumer and proxy reference, and these routes are
   * unauthenticated. Triggering one from here would rebuild exactly the
   * amplifier the probe cache exists to remove.
   */
  reconciliation: Pick<GatewayReconciliationService, 'snapshot'>;
}

const startedAt = Date.now();

/** What an unauthenticated caller is told instead of the driver's message. */
export const OPAQUE_ERROR = 'unreachable';

/**
 * An admin's `edge.error` when the gateway refused the portal's admin JWT: the
 * same words every write's `502 EDGE_ERROR` carries, and where to look (#841).
 */
export const ADMIN_CREDENTIALS_REJECTED =
  'The gateway rejected the Nexus admin credentials, so its backend egress policy could not ' +
  'be read; check that FERRUM_ADMIN_JWT_SECRET (and FERRUM_ADMIN_JWT_ISSUER and ' +
  "FERRUM_ADMIN_JWT_AUDIENCE, if set) match the gateway's";

/** A probe result and the moment it was taken. */
interface Probed<T> {
  value: T;
  /** Epoch milliseconds at which the underlying call started. */
  checkedAt: number;
}

/**
 * Memoise `run` for `ttlMs`, coalescing concurrent callers onto one call.
 *
 * The two halves answer different floods: the TTL bounds a *sustained* one to
 * a single probe per window, and the shared in-flight promise bounds a
 * *simultaneous* burst — the one that actually hurts, because a slow dependency
 * would otherwise hold one socket and one pending promise per inbound request.
 *
 * A rejection is never cached: the assignment happens after the await, and
 * `pending` is cleared either way, so the next caller retries. `ttlMs <= 0`
 * removes the memo entirely rather than shrinking it to nothing, so "no cache"
 * means exactly one probe per request and no coalescing either.
 */
function memoizeProbe<T>(ttlMs: number, run: () => Promise<T>): () => Promise<Probed<T>> {
  if (ttlMs <= 0) {
    return async () => {
      const checkedAt = Date.now();
      return { value: await run(), checkedAt };
    };
  }

  let cached: (Probed<T> & { expiresAt: number }) | null = null;
  let pending: Promise<Probed<T>> | null = null;

  return async function probe(): Promise<Probed<T>> {
    if (cached && cached.expiresAt > Date.now()) {
      return { value: cached.value, checkedAt: cached.checkedAt };
    }
    pending ??= (async () => {
      const checkedAt = Date.now();
      const value = await run();
      cached = { value, checkedAt, expiresAt: Date.now() + ttlMs };
      return { value, checkedAt };
    })().finally(() => {
      pending = null;
    });
    return pending;
  };
}

/**
 * Render a gateway probe for one caller.
 *
 * `/api/health` is unauthenticated, and the probe's message can name the Admin
 * API's host and port, so the detail is reserved for admins the same way the
 * database driver's message is. Everyone else gets {@link OPAQUE_ERROR}; the
 * real text is logged when the probe runs. This rendering happens per request
 * even when the result behind it was cached, so an anonymous caller never
 * inherits the rendering an admin got.
 *
 * `ready === false` is reported as `not_ready`, never as `down`: Edge answers
 * `503` with a full health payload while it is `starting`, `draining` or
 * `unavailable`, and conflating that with an unreachable gateway hid a
 * recovering gateway behind a connectivity diagnostic. A gateway that answered
 * without a `ready` field at all is taken at its word and reads `ok`.
 */
function presentEdge(
  result: EdgeProbe,
  routing: EdgeNamespaceRouting,
  reconciliation: GatewayReconciliationReport | null,
  request: FastifyRequest,
): EdgeHealth {
  const detailAllowed =
    request.currentUser !== null && roleAtLeast(request.currentUser.role, 'admin');
  // Reachability comes first: a gateway that did not answer cannot also be
  // reported as misconfigured, and its last known namespace verdict says
  // nothing about why it is down.
  const status: EdgeHealthStatus = !result.reachable
    ? 'down'
    : result.ready === false
      ? 'not_ready'
      : routing.unserved || result.backendEgressVerified !== true
        ? 'degraded'
        : 'ok';
  // The egress verdict describes the gateway's topology and posture, which an
  // anonymous caller is not told: it reads the generic `unspecified` instead.
  const reason: EdgeHealthReason | null =
    status !== 'degraded'
      ? null
      : routing.unserved
        ? NAMESPACE_UNSERVED_REASON
        : detailAllowed
          ? 'backend_egress_unverified'
          : 'unspecified';
  return {
    status,
    reason,
    latency_ms: result.latencyMs,
    error:
      reason === 'backend_egress_unverified'
        ? result.backendEgressCredentialsRejected === true
          ? ADMIN_CREDENTIALS_REJECTED
          : result.backendEgressSchemaUnsupported === true
            ? 'The gateway publishes a backend egress policy schema this portal does not read; check the Ferrum Edge compatibility record'
            : typeof result.backendEgressDetail === 'string'
              ? `Required backend egress policy could not be verified: ${result.backendEgressDetail}`
              : 'Required backend egress policy could not be verified; check the configured pairing'
        : result.error === null
          ? null
          : detailAllowed
            ? result.error
            : OPAQUE_ERROR,
    ready: result.ready,
    // Edge itself only reveals `mode` and `admin_writes_enabled` to an
    // authenticated caller; the portal keeps the same line for its anonymous
    // probe. `ready` is the readiness signal a monitor needs and stays public.
    mode: detailAllowed ? result.mode : null,
    admin_writes_enabled: detailAllowed ? result.adminWritesEnabled : null,
    // Version detail fingerprints the deployment for vulnerability matching;
    // a monitor needs none of it (issue #583).
    edge_version: detailAllowed ? result.version : null,
    public_egress_guaranteed: detailAllowed ? result.publicEgressGuaranteed === true : null,
    namespace: detailAllowed ? routing.configured : null,
    // `unserved` and the reason above are the monitor's signal and stay
    // public; the gateway's *own* namespace and serving scope are deployment
    // topology Edge itself only tells an authenticated caller, so they follow
    // `mode` behind the admin gate, and so does the portal's configured
    // namespace (issue #583). The operator who has to fix this is an admin,
    // and the publish refusal names both namespaces to the provider who hit it.
    namespace_routing: detailAllowed
      ? routing
      : {
          ...routing,
          configured: null,
          active: null,
          serving_scope: null,
          data_plane_single_namespace: null,
        },
    reconciliation: presentReconciliation(reconciliation, detailAllowed),
  };
}

/**
 * Render the last reconciliation pass for one caller.
 *
 * The verdict and its timestamp are public: a monitor has to be able to see
 * that the portal is talking to a gateway which does not hold the ids it
 * stored, and how stale that reading is. How *many* accounts and APIs are
 * affected is a size-of-the-portal signal and follows the same admin-only rule
 * as the Edge diagnostic text above.
 *
 * No pass having run yet reads `unknown` with a `null` timestamp — the same
 * shape as a pass that could not reach the gateway, because neither is
 * evidence about the references either way.
 */
function presentReconciliation(
  report: GatewayReconciliationReport | null,
  detailAllowed: boolean,
): EdgeReconciliationHealth {
  if (report === null || report.status === 'unknown') {
    return {
      status: 'unknown',
      checked_at: report?.checked_at ?? null,
      orphaned_consumers: null,
      orphaned_proxies: null,
      awaiting_restore: null,
      complete: null,
    };
  }
  return {
    status: report.status,
    checked_at: report.checked_at,
    orphaned_consumers: detailAllowed ? report.consumers.orphaned : null,
    orphaned_proxies: detailAllowed ? report.proxies.orphaned : null,
    awaiting_restore: detailAllowed ? report.awaiting_restore : null,
    complete: detailAllowed ? report.consumers.complete && report.proxies.complete : null,
  };
}

/**
 * How long a database health query may stay unanswered before later probes
 * stop waiting on it and send a fresh one (ferrum-nexus#816). Long enough that
 * a hung database costs one pool connection a minute at most; short enough
 * that one dead connection cannot pin the verdict at `down`.
 */
const ABANDON_UNANSWERED_MS = 60_000;

/** `/api/health` route plugin. */
export const healthRoutes: FastifyPluginAsync<HealthRoutesOptions> = async (app, options) => {
  const { config, store, edge, reconciliation } = options;

  // A database that stops answering without closing its connections (a hung
  // or paused server, a partition that drops packets) used to hold the probe,
  // and so every `/api/health` request, until the caller gave up: no `503`, no
  // log line (ferrum-nexus#816). The probe now gets the same deadline as the
  // gateway's, and a probe still unanswered at the deadline is a failed one.
  //
  // A query still in flight is shared rather than re-issued, by concurrent
  // probes and by later ones alike, so a hung database ties up one pool
  // connection for health checks however many probes arrive. A query that
  // stays unanswered for {@link ABANDON_UNANSWERED_MS} is given up on, so one
  // connection that stalled for good (a black-holed socket after a failover)
  // cannot keep the portal `down` once the database answers on others.
  let inFlight: { check: Promise<StoreHealth>; since: number } | null = null;
  async function checkDatabaseWithin(deadlineMs: number): Promise<StoreHealth> {
    // A monotonic clock: a wall-clock step (an NTP correction) must neither
    // extend nor cut short a deadline or the abandonment window.
    const started = performance.now();
    if (inFlight === null || started - inFlight.since > ABANDON_UNANSWERED_MS) {
      const current = { check: store.healthCheck(), since: started };
      inFlight = current;
      const settle = (): void => {
        if (inFlight === current) inFlight = null;
      };
      current.check.then(settle, settle);
    }
    // The deadline runs from when the shared query was sent, not from when
    // this caller arrived: a probe that joins an overdue query fails at once,
    // and a query that answers after its deadline is a failed probe for every
    // caller, so a database that is consistently slower than the deadline
    // never reads `ok`.
    const { check, since } = inFlight;
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, since + deadlineMs - performance.now()));
    });
    try {
      const result = await Promise.race([check, expired]);
      if (result !== null && performance.now() - since <= deadlineMs) return result;
    } finally {
      clearTimeout(timer);
    }
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - since),
      error: `The database did not answer the health check within ${deadlineMs} ms`,
    };
  }

  // Logging lives inside the memo rather than in the handler: a cached `down`
  // is served for the whole window, and re-logging it on every hit would
  // reproduce exactly the amplification the cache exists to stop.
  const probeDatabase = memoizeProbe(config.healthCacheMs, async () => {
    const result = await checkDatabaseWithin(config.healthProbeTimeoutMs);
    if (!result.ok) {
      // The operator gets the driver's text; the caller gets a constant.
      app.log.error(
        { driver: config.db.driver, error: result.error },
        'Database health check failed',
      );
    }
    return result;
  });

  const probeEdge = memoizeProbe(config.healthCacheMs, async () => {
    const result = await edge.probe(config.healthProbeTimeoutMs);
    if (!result.reachable && result.error !== null) {
      app.log.error({ error: result.error }, 'Ferrum Edge health probe failed');
    }
    if (result.reachable && result.ready === false) {
      app.log.warn(
        { edgeStatus: result.status, mode: result.mode },
        'Ferrum Edge answered but is not ready',
      );
    }
    // `probe()` folded the payload's `namespace` block into the monitor before
    // returning, so this reads the verdict the probe just refreshed.
    const routing = edge.namespaceMonitor.routing();
    if (result.reachable && routing.unserved) {
      app.log.error(
        {
          configuredNamespace: routing.configured,
          activeNamespace: routing.active,
          servingScope: routing.serving_scope,
        },
        'Ferrum Edge does not route the namespace Nexus publishes into; ' +
          'published APIs answer 404 until FERRUM_NAMESPACE matches on both sides',
      );
    }
    return result;
  });

  app.get('/', async (request, reply: FastifyReply): Promise<AppHealth> => {
    const [db, gateway] = await Promise.all([probeDatabase(), probeEdge()]);
    const dbResult = db.value;

    // Version, uptime and the database driver identify the deployment and
    // when it was last restarted, which is vulnerability-matching material and
    // nothing a monitor keys on; only an admin reads them (issue #583).
    const detailAllowed =
      request.currentUser !== null && roleAtLeast(request.currentUser.role, 'admin');

    const database: DependencyHealth & { driver: AppHealth['database']['driver'] } = {
      status: dbResult.ok ? 'ok' : 'down',
      latency_ms: dbResult.latencyMs,
      error: dbResult.ok ? null : OPAQUE_ERROR,
      driver: detailAllowed ? config.db.driver : null,
    };
    const edgeHealth = presentEdge(
      gateway.value,
      edge.namespaceMonitor.routing(),
      reconciliation.snapshot(),
      request,
    );

    // The database is load-bearing; the gateway only degrades the portal —
    // both `not_ready` and `down` on the Edge side keep the portal serving.
    // Orphaned references degrade it too: the gateway answers perfectly, and
    // the half of the portal that predates the retarget is nonetheless broken,
    // which is precisely the failure this endpoint used to report as `ok`.
    const status: HealthStatus = !dbResult.ok
      ? 'down'
      : edgeHealth.status === 'ok' && edgeHealth.reconciliation.status !== 'orphaned'
        ? 'ok'
        : 'degraded';

    // Probes key on the status code: `down` must not answer 200, and
    // `degraded` must not answer 503 or a gateway restart pulls the whole
    // portal out of rotation.
    if (status === 'down') reply.status(503);

    return {
      status,
      version: detailAllowed ? NEXUS_VERSION : null,
      uptime_seconds: detailAllowed ? Math.round((Date.now() - startedAt) / 1000) : null,
      // The older of the two probes: the payload is only as fresh as its
      // stalest half, and a monitor reading this must not be told otherwise.
      checked_at: new Date(Math.min(db.checkedAt, gateway.checkedAt)).toISOString(),
      database,
      edge: edgeHealth,
    };
  });

  app.get('/edge', async (request): Promise<EdgeHealth> => {
    const gateway = await probeEdge();
    return presentEdge(
      gateway.value,
      edge.namespaceMonitor.routing(),
      reconciliation.snapshot(),
      request,
    );
  });
};
