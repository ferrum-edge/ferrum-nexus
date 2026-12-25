/**
 * `/api/apis` — the provider's own view of what they publish.
 *
 * The whole plugin requires at least `provider`; ownership is checked one level
 * down, in the publishing service, because "owner **or** admin" is a rule about
 * a specific row rather than about the route.
 *
 * Spec uploads arrive as a JSON string field rather than a multipart file: the
 * SPA reads the file client-side and the documents are small, so a single JSON
 * body keeps the CSRF story and the error shape identical to every other route.
 */

import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import {
  AUTH_PLUGIN_TYPES,
  AGENT_TOOL_NAME_PATTERN,
  MAX_AGENT_TOOLS,
  MAX_AGENT_DESCRIPTION_LENGTH,
  DEFAULT_SPEC_ENFORCEMENT,
  HTTP_METHODS,
  MAX_API_SLUG_LENGTH,
  MAX_BACKEND_TIMEOUT_MS,
  MAX_CORS_ORIGINS,
  MAX_RATE_LIMIT_REQUESTS,
  MAX_RATE_LIMIT_WINDOW_SECONDS,
  MAX_UPSTREAM_URL_LENGTH,
  SPEC_ENFORCEMENT_LEVELS,
  isUpstreamUrlWithinLimit,
  type ApiUsageResponse,
  MIN_BACKEND_TIMEOUT_MS,
  type CorsConfig,
  type CreateTestConsumerResponse,
  type DeleteApiPluginResponse,
  type DeleteApiResponse,
  type DiffApiSpecResponse,
  type GetApiResponse,
  type GetApiRevisionDiffResponse,
  type GetApiRevisionResponse,
  type GetApiSpecResponse,
  type ListApiPluginsResponse,
  type AuthorizeApiViewerResponse,
  type ListApiRevisionsResponse,
  type ListApiViewersResponse,
  type RevokeApiViewerResponse,
  type ListApisResponse,
  type PublishApiResponse,
  type RollbackApiSpecResponse,
  type RestoreApiGatewayResponse,
  type SetApiPluginResponse,
  type UpdateApiResponse,
  type UpdateApiSpecResponse,
} from '@ferrum-nexus/shared';

import { clientIp, requireAuth, requireRole } from '../middleware/auth-plugin.js';
import { userOrIpKey } from '../middleware/rate-limit-keys.js';
import { parseOrThrow } from '../middleware/error-handler.js';
import { parsePluginConfig, pluginTriggerSchema } from '../plugins/schema.js';
import type { ApiPluginsService } from '../plugins/service.js';
import {
  isExactHttpOrigin,
  isValidCorsOrigin,
  MAX_CORS_ORIGIN_BYTES,
} from '../publishing/cors-origins.js';
import type { ApiViewersService } from '../publishing/viewers.js';
import type { PublishingService } from '../publishing/service.js';
import type { UsageService } from '../usage/service.js';
import {
  booleanQuerySchema,
  countableListQuerySchema,
  idParamSchema,
  listOptions,
  listQuerySchema,
  toBoolean,
} from './common.js';

/** Services this route plugin needs. */
export interface PublishingRoutesOptions {
  publishing: PublishingService;
  usage: UsageService;
  apiPlugins: ApiPluginsService;
  apiViewers: ApiViewersService;
}

/**
 * An uploaded document. Its size is checked in bytes, by `parseOpenApiSpec`
 * in `oas.ts`, which answers `SPEC_INVALID` naming the `MAX_SPEC_BYTES` limit.
 *
 * No `.max()` here (ferrum-nexus#812): zod counts UTF-16 code units, so a
 * character ceiling at the byte constant answered an ASCII document one byte
 * over 2 MiB with `VALIDATION_FAILED` ("characters") instead of the documented
 * `SPEC_INVALID`. A document never has more characters than UTF-8 bytes, so the
 * byte check refuses everything the ceiling did; the 4 MiB request body limit
 * still bounds what reaches it.
 */
const specField = z.string().min(1);

/**
 * The route config every **mutating** route here shares.
 *
 * Each of them costs several Ferrum Edge round trips, and a publish or a spec
 * replace also stores a document of up to `MAX_SPEC_BYTES`. None of it was
 * bounded before (GHSA-g32g-g9q4-q5wr): a self-registered provider could hold
 * the publishing endpoints open in a loop until the gateway or the database ran
 * out. 30 a minute is an order of magnitude above what the SPA produces — one
 * request per form save — and an order of magnitude below what a script needs
 * to matter.
 *
 * Keyed **per account** ({@link userOrIpKey}), not per IP. Behind a session the
 * account is the thing worth bounding: an IP bucket punishes a whole office
 * behind one NAT and lets a single account multiply its allowance by rotating
 * source addresses. The generator falls back to the IP for a request with no
 * session, which on this scope only happens if the role guard is ever relaxed.
 *
 * The limiter is only installed when `config.rateLimitEnabled` — the composition
 * root registers `@fastify/rate-limit` on this scope with `global: false`, so
 * without it these configs are inert and the reads stay unlimited either way.
 * The quota in `publishing/service.ts` is the other half: this bounds the
 * *rate*, the quota bounds the *total*.
 */
const MUTATION_RATE_LIMIT = {
  rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: userOrIpKey },
} as const;

const rateLimitSchema = z
  .object({
    limit: z.number().int().min(1).max(MAX_RATE_LIMIT_REQUESTS),
    window_seconds: z.number().int().min(1).max(MAX_RATE_LIMIT_WINDOW_SECONDS),
  })
  .nullable();

/**
 * Browser CORS policy.
 *
 * An origin is a single token — `https://app.example.com`, or `*` — so any
 * internal whitespace means the provider pasted a comma- or newline-separated
 * list into one entry, which Edge would happily store and then never match.
 * Rejecting it here is a clearer failure than a silently dead policy.
 *
 * An *empty* origin list is rejected rather than accepted as "no CORS": that is
 * what `null` means, and the two are different plugin states on the gateway.
 *
 * `origins` is an input alias for `allowed_origins` (common OpenAPI/CORS
 * naming). Both keys with different values are refused. Normalization to
 * `allowed_origins` happens in {@link corsOrNull} rather than a zod
 * `.transform()`, so this schema's input and output types stay identical for
 * {@link parseOrThrow}.
 */
const corsOriginListSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^\S+$/, 'An origin cannot contain whitespace')
      .refine(
        (origin) => Buffer.byteLength(origin, 'utf8') <= MAX_CORS_ORIGIN_BYTES,
        `An origin cannot exceed ${MAX_CORS_ORIGIN_BYTES} UTF-8 bytes`,
      ),
  )
  .min(1, 'allowed_origins (or the origins alias) must list at least one origin')
  .max(
    MAX_CORS_ORIGINS,
    `allowed_origins (or the origins alias) accepts at most ${MAX_CORS_ORIGINS} origins`,
  );

function sameOriginList(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

const corsSchema = z
  .object({
    allowed_origins: corsOriginListSchema.optional(),
    origins: corsOriginListSchema.optional(),
    allow_credentials: z.boolean().optional(),
    allowed_headers: z
      .array(
        z
          .string()
          .min(1)
          .max(128)
          .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/),
      )
      .max(64)
      .optional(),
    enforce_websocket_origins: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    const canonical = value.allowed_origins;
    const alias = value.origins;
    if (canonical === undefined && alias === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowed_origins'],
        message: 'Provide allowed_origins, or the origins alias',
      });
      return;
    }
    if (canonical !== undefined && alias !== undefined && !sameOriginList(canonical, alias)) {
      const message = 'allowed_origins and origins must be the same list when both are supplied';
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['allowed_origins'], message });
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['origins'], message });
      return;
    }
    const resolved = canonical ?? alias;
    if (resolved === undefined) return;

    const field = canonical !== undefined ? 'allowed_origins' : 'origins';
    if (value.enforce_websocket_origins === true) {
      for (const [index, origin] of resolved.entries()) {
        if (!isExactHttpOrigin(origin)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field, index],
            message:
              'WebSocket origin enforcement requires exact HTTP(S) origins without wildcards',
          });
        }
      }
      return;
    }

    for (const [index, origin] of resolved.entries()) {
      if (!isValidCorsOrigin(origin)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field, index],
          message:
            'Each origin must be an exact HTTP(S) origin (scheme://host[:port]), a wildcard subdomain (*.example.com), or *',
        });
      }
    }
  });

/**
 * Apply the `allow_credentials` default, fold `origins` onto
 * `allowed_origins`, and collapse "absent" onto `null`.
 *
 * The default lives here rather than as `z.boolean().default(false)` because a
 * zod default makes a schema's input and output types differ, which
 * {@link parseOrThrow}'s single-type signature cannot express.
 */
function corsOrNull(value: z.infer<typeof corsSchema> | null | undefined): CorsConfig | null {
  if (value === undefined || value === null) return null;
  const allowed_origins = value.allowed_origins ?? value.origins;
  if (allowed_origins === undefined) return null;
  return {
    allowed_origins,
    allow_credentials: value.allow_credentials ?? false,
    ...(value.allowed_headers === undefined ? {} : { allowed_headers: value.allowed_headers }),
    ...(value.enforce_websocket_origins === undefined
      ? {}
      : { enforce_websocket_origins: value.enforce_websocket_origins }),
  };
}

/**
 * Methods the gateway will accept, as the provider chose them.
 *
 * Deduplicated because Edge stores the list verbatim and a repeated entry is
 * noise the portal would then show back; the order the provider sent is kept
 * so the round trip is stable. An *empty* list is rejected rather than read as
 * "all methods" — that is what `null` means, and a proxy whose
 * `allowed_methods` is `[]` accepts nothing at all.
 */
const allowedMethodsSchema = z
  .array(z.enum(HTTP_METHODS))
  .min(1)
  .max(HTTP_METHODS.length)
  .transform((methods) => [...new Set(methods)]);

/**
 * Backend timeouts, in milliseconds.
 *
 * All three are required together: `PUT /proxies/{id}` is a whole-resource
 * replace, so a half-supplied set would silently reset the omitted ones to
 * Edge's defaults rather than leave them alone. `null` is the way to ask for
 * the defaults explicitly.
 */
const timeoutMs = z.number().int().min(MIN_BACKEND_TIMEOUT_MS).max(MAX_BACKEND_TIMEOUT_MS);
const timeoutsSchema = z.object({
  connect_ms: timeoutMs,
  read_ms: timeoutMs,
  write_ms: timeoutMs,
});

const listApisQuery = countableListQuerySchema.extend({
  mine: booleanQuerySchema,
  owner_user_id: z.string().trim().min(1).max(64).optional(),
  status: z.enum(['published', 'retired']).optional(),
  q: z.string().trim().max(200).optional(),
});

const agentsSchema = z
  .object({
    operations: z
      .array(
        z
          .object({
            // Round-trip presentation IDs and hashes are accepted but never trusted.
            id: z.string().uuid().optional(),
            path: z.string().min(1).max(2_048),
            method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
            name: z.string().regex(AGENT_TOOL_NAME_PATTERN),
            description: z.string().trim().min(1).max(MAX_AGENT_DESCRIPTION_LENGTH),
            definition_hash: z.string().max(128).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_AGENT_TOOLS),
  })
  .strict()
  .nullable();

/**
 * A typed upstream URL. The limit holds for the text and for the normalized URL
 * the API records and returns, so a returned URL can be sent back unchanged.
 */
const upstreamUrlField = z
  .string()
  .trim()
  .refine(
    isUpstreamUrlWithinLimit,
    `must be at most ${MAX_UPSTREAM_URL_LENGTH} characters, as written and once normalized ` +
      '(explicit port, percent-encoded path)',
  );

const publishBody = z.object({
  name: z.string().trim().min(1).max(200),
  // A requested slug is normalized with the shared `slugify` contract, so API
  // callers that send `My_API` keep working; the browser validates first.
  slug: z.string().trim().max(MAX_API_SLUG_LENGTH).optional(),
  description: z.string().trim().max(4_000).nullish(),
  version: z.string().trim().max(60).optional(),
  // A usable absolute root server URL in the document supplies the default.
  upstream_url: upstreamUrlField.optional(),
  spec: specField,
  auth_plugin: z.enum(AUTH_PLUGIN_TYPES),
  requestable: z.boolean(),
  visibility: z.enum(['public', 'internal', 'private']),
  rate_limit: rateLimitSchema.optional(),
  cors: corsSchema.nullish(),
  allowed_methods: allowedMethodsSchema.nullish(),
  timeouts: timeoutsSchema.nullish(),
  circuit_breaker: z.boolean().optional(),
  spec_enforcement: z.enum(SPEC_ENFORCEMENT_LEVELS).optional(),
  agents: agentsSchema.optional(),
});

const updateBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(4_000).nullish(),
  version: z.string().trim().max(60).optional(),
  upstream_url: upstreamUrlField.optional(),
  auth_plugin: z.enum(AUTH_PLUGIN_TYPES).optional(),
  requestable: z.boolean().optional(),
  visibility: z.enum(['public', 'internal', 'private']).optional(),
  rate_limit: rateLimitSchema.optional(),
  cors: corsSchema.nullish(),
  allowed_methods: allowedMethodsSchema.nullish(),
  timeouts: timeoutsSchema.nullish(),
  circuit_breaker: z.boolean().optional(),
  // `undefined` leaves the level — and therefore the validator plugin — alone.
  spec_enforcement: z.enum(SPEC_ENFORCEMENT_LEVELS).optional(),
  agents: agentsSchema.optional(),
  status: z.enum(['published', 'retired']).optional(),
  // Acknowledges that an `auth_plugin` change locks every credential of the
  // outgoing flavour out of this API. Only `true` means anything: without it
  // the service refuses such a change with
  // `409 ACCESS_DISRUPTION_CONFIRMATION_REQUIRED` rather than breaking live
  // integrations silently.
  confirm_access_disruption: z.boolean().optional(),
});

const specBody = z.object({
  spec: specField,
  version: z.string().trim().max(60).optional(),
});

const testConsumerBody = z.object({ label: z.string().trim().max(120).nullish() });

/** A revision addressed within its API — both halves are checked together. */
const revisionParamsSchema = z.object({
  id: z.string().trim().min(1).max(64),
  revisionId: z.string().trim().min(1).max(64),
});

/** The change-review body: the same field `PUT /spec` takes, and nothing else. */
const diffBody = z.object({ spec: specField });

/** An authorized viewer addressed within their API. */
const viewerParamsSchema = z.object({
  id: z.string().trim().min(1).max(64),
  userId: z.string().trim().min(1).max(64),
});

/**
 * Authorizing a viewer: the account, named either way, plus an optional note.
 *
 * Exactly one identifier — accepting both and silently preferring one would
 * make a UI bug look like a permission decision.
 */
const viewerBody = z
  .object({
    email: z.string().trim().max(320).email().optional(),
    user_id: z.string().trim().min(1).max(64).optional(),
    note: z.string().trim().max(500).nullish(),
  })
  .refine(
    (body) => (body.email === undefined) !== (body.user_id === undefined),
    'Provide exactly one of `email` or `user_id`',
  );

/**
 * The palette route's params.
 *
 * `name` is only shape-checked here — whether it is a plugin at all, and which
 * one, is the service's `descriptorFor`, so an unknown name is a `404` and a
 * name Nexus manages from a first-class field is a `400` that says which field.
 */
const pluginParamsSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(64),
});

/**
 * The outer envelope of a palette save. `config` is deliberately `unknown`
 * here: its schema is built from the plugin's descriptor once the name has
 * resolved, so the closed key set is checked against the right plugin rather
 * than against a union of all of them.
 */
const pluginBody = z.object({
  enabled: z.boolean().optional(),
  config: z.unknown(),
  trigger: pluginTriggerSchema.nullish(),
});

/** `/api/apis` route plugin. */
export const publishingRoutes: FastifyPluginAsync<PublishingRoutesOptions> = async (
  app,
  options,
) => {
  const { publishing, usage, apiPlugins, apiViewers } = options;
  app.addHook('onRequest', requireRole('provider'));

  app.get('/', async (request): Promise<ListApisResponse> => {
    const { user } = requireAuth(request);
    const query = parseOrThrow(listApisQuery, request.query);
    const mine = toBoolean(query.mine);
    return publishing.list(
      user,
      {
        ...(mine !== undefined ? { mine } : {}),
        ...(query.owner_user_id !== undefined ? { owner_user_id: query.owner_user_id } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.q !== undefined ? { q: query.q } : {}),
      },
      listOptions(query),
    );
  });

  app.post(
    '/',
    { config: MUTATION_RATE_LIMIT },
    async (request, reply): Promise<PublishApiResponse> => {
      const { user } = requireAuth(request);
      const input = parseOrThrow(publishBody, request.body);
      const result = await publishing.publish(
        user,
        {
          ...input,
          slug: input.slug ?? '',
          version: input.version ?? '',
          upstream_url: input.upstream_url ?? '',
          description: input.description ?? null,
          rate_limit: input.rate_limit ?? null,
          cors: corsOrNull(input.cors),
          allowed_methods: input.allowed_methods ?? null,
          timeouts: input.timeouts ?? null,
          circuit_breaker: input.circuit_breaker ?? false,
          spec_enforcement: input.spec_enforcement ?? DEFAULT_SPEC_ENFORCEMENT,
        },
        clientIp(request),
      );
      reply.status(201);
      return result;
    },
  );

  app.get('/:id/spec', async (request): Promise<GetApiSpecResponse> => {
    const { user } = requireAuth(request);
    const { id } = parseOrThrow(idParamSchema, request.params);
    return publishing.spec(user, id);
  });

  app.get('/:id', async (request): Promise<GetApiResponse> => {
    const { user } = requireAuth(request);
    const { id } = parseOrThrow(idParamSchema, request.params);
    return publishing.get(user, id);
  });

  /**
   * Read-only gateway telemetry for one API. Owner or admin, like every other
   * provider-side read of the row.
   *
   * This answers `200` even when the gateway is unreachable — the body then
   * carries `available: false`. A provider's overview page must not break
   * because Edge is restarting. Limited per account, like every route behind
   * a session ({@link userOrIpKey}).
   */
  app.get(
    '/:id/usage',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: userOrIpKey } } },
    async (request): Promise<ApiUsageResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      return usage.forApi(user, id);
    },
  );

  app.patch(
    '/:id',
    { config: MUTATION_RATE_LIMIT },
    async (request): Promise<UpdateApiResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const patch = parseOrThrow(updateBody, request.body);
      // `undefined` means "leave the setting alone"; `null` means "remove it" —
      // for the proxy fields, "back to the gateway default".
      const body = {
        ...patch,
        cors: patch.cors === undefined ? undefined : corsOrNull(patch.cors),
      };
      return publishing.update(user, id, body, clientIp(request));
    },
  );

  app.delete(
    '/:id',
    { config: MUTATION_RATE_LIMIT },
    async (request): Promise<DeleteApiResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      await publishing.remove(user, id, clientIp(request));
      return { ok: true };
    },
  );

  app.put(
    '/:id/spec',
    { config: MUTATION_RATE_LIMIT },
    async (request): Promise<UpdateApiSpecResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const body = parseOrThrow(specBody, request.body);
      return publishing.updateSpec(user, id, body.spec, body.version, clientIp(request));
    },
  );

  /* ── Plugin palette ───────────────────────────────────────────────────
   *
   * The palette itself (which plugins exist, and what each one accepts) is the
   * static `PROVIDER_PLUGINS` catalog in `@ferrum-nexus/shared`, which the SPA
   * already has — so these routes carry only *state*: what this API currently
   * has switched on.
   */

  app.get('/:id/plugins', async (request): Promise<ListApiPluginsResponse> => {
    const { user } = requireAuth(request);
    const { id } = parseOrThrow(idParamSchema, request.params);
    return { plugins: await apiPlugins.list(user, id) };
  });

  app.put(
    '/:id/plugins/:name',
    { config: MUTATION_RATE_LIMIT },
    async (request): Promise<SetApiPluginResponse> => {
      const { user } = requireAuth(request);
      const { id, name } = parseOrThrow(pluginParamsSchema, request.params);
      const body = parseOrThrow(pluginBody, request.body ?? {});
      // Resolve the plugin first: an unknown name must not be reported as a
      // config problem, and the descriptor is what the config is validated
      // against.
      const descriptor = apiPlugins.descriptorFor(name);
      const plugin = await apiPlugins.set(
        user,
        id,
        descriptor.name,
        {
          enabled: body.enabled ?? true,
          config: parsePluginConfig(descriptor, body.config),
          trigger: body.trigger ?? null,
        },
        clientIp(request),
      );
      return { plugin };
    },
  );

  app.delete(
    '/:id/plugins/:name',
    { config: MUTATION_RATE_LIMIT },
    async (request): Promise<DeleteApiPluginResponse> => {
      const { user } = requireAuth(request);
      const { id, name } = parseOrThrow(pluginParamsSchema, request.params);
      await apiPlugins.remove(user, id, name, clientIp(request));
      return { ok: true };
    },
  );

  /* ── Private documentation access ─────────────────────────────────────
   *
   * Who may *read* this API's catalog entry and specification. Administered by
   * whoever administers the API, and deliberately nothing to do with grants:
   * an entry here confers no ACL group, touches no consumer and reaches no
   * gateway (issue #288).
   */

  app.get('/:id/viewers', async (request): Promise<ListApiViewersResponse> => {
    const { user } = requireAuth(request);
    const { id } = parseOrThrow(idParamSchema, request.params);
    const query = parseOrThrow(listQuerySchema, request.query);
    return apiViewers.list(user, id, listOptions(query));
  });

  app.post(
    '/:id/viewers',
    { config: MUTATION_RATE_LIMIT },
    async (request, reply): Promise<AuthorizeApiViewerResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const body = parseOrThrow(viewerBody, request.body);
      const viewer = await apiViewers.authorize(
        user,
        id,
        {
          email: body.email ?? null,
          user_id: body.user_id ?? null,
          note: body.note ?? null,
        },
        clientIp(request),
      );
      reply.status(201);
      return { viewer };
    },
  );

  app.delete(
    '/:id/viewers/:userId',
    { config: MUTATION_RATE_LIMIT },
    async (request): Promise<RevokeApiViewerResponse> => {
      const { user } = requireAuth(request);
      const { id, userId } = parseOrThrow(viewerParamsSchema, request.params);
      await apiViewers.revoke(user, id, userId, clientIp(request));
      return { ok: true };
    },
  );

  /* ── Specification history, change review and rollback ───────────────
   *
   * All four are owner-or-admin like every other provider-side read of the
   * row, and all four scope the revision by API in the lookup itself — a
   * revision id belonging to somebody else's API reads as absent rather than
   * as forbidden, so the endpoints cannot be used to confirm that an id
   * exists.
   */

  app.get('/:id/revisions', async (request): Promise<ListApiRevisionsResponse> => {
    const { user } = requireAuth(request);
    const { id } = parseOrThrow(idParamSchema, request.params);
    const query = parseOrThrow(listQuerySchema, request.query);
    return publishing.revisions(user, id, listOptions(query));
  });

  app.get('/:id/revisions/:revisionId', async (request): Promise<GetApiRevisionResponse> => {
    const { user } = requireAuth(request);
    const { id, revisionId } = parseOrThrow(revisionParamsSchema, request.params);
    return publishing.revision(user, id, revisionId);
  });

  app.get(
    '/:id/revisions/:revisionId/diff',
    { config: MUTATION_RATE_LIMIT },
    async (request): Promise<GetApiRevisionDiffResponse> => {
      const { user } = requireAuth(request);
      const { id, revisionId } = parseOrThrow(revisionParamsSchema, request.params);
      return { diff: await publishing.diffRevision(user, id, revisionId) };
    },
  );

  /**
   * What an upload *would* change, without uploading it.
   *
   * A `POST` because the document is a body rather than a parameter, but
   * read-only: nothing is stored and nothing reaches the gateway. It carries
   * the mutation rate limit anyway — it parses a document up to
   * `MAX_SPEC_BYTES`, which is the cost the limit exists to bound.
   */
  app.post(
    '/:id/spec/diff',
    { config: MUTATION_RATE_LIMIT },
    async (request): Promise<DiffApiSpecResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const body = parseOrThrow(diffBody, request.body);
      return { diff: await publishing.diffUpload(user, id, body.spec) };
    },
  );

  app.post(
    '/:id/revisions/:revisionId/rollback',
    { config: MUTATION_RATE_LIMIT },
    async (request): Promise<RollbackApiSpecResponse> => {
      const { user } = requireAuth(request);
      const { id, revisionId } = parseOrThrow(revisionParamsSchema, request.params);
      return publishing.rollbackSpec(user, id, revisionId, clientIp(request));
    },
  );

  /**
   * Rebuild the gateway deployment of an API the gateway no longer serves.
   *
   * Owner or admin, like every other write on the row — the restore replays
   * what the portal already stores and grants nobody anything they did not
   * already have. It is deliberately a `POST` with an empty body: there is
   * nothing for a caller to choose, and anything it accepted would be a second
   * way to configure an API.
   */
  app.post(
    '/:id/restore-gateway',
    { config: MUTATION_RATE_LIMIT },
    async (request): Promise<RestoreApiGatewayResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const result = await publishing.restoreGateway(user, id, clientIp(request));
      return { api: result.api, spec: result.spec, proxy_id: result.proxyId };
    },
  );

  app.post(
    '/:id/test-consumer',
    { config: MUTATION_RATE_LIMIT },
    async (request, reply): Promise<CreateTestConsumerResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const body = parseOrThrow(testConsumerBody, request.body ?? {});
      const result = await publishing.createTestConsumer(
        user,
        id,
        body.label ?? null,
        clientIp(request),
      );
      reply.status(201);
      return result;
    },
  );
};
