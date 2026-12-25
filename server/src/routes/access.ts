/**
 * `/api/access-requests` and `/api/grants` — the approval workflow's HTTP face.
 *
 * Both plugins only require a session: a client raises and cancels requests, a
 * provider decides the ones on their own APIs, and an admin may act on any of
 * them. That "who may act on this row" question is answered by the access
 * service, not by a route-level role hook, because it depends on who owns the
 * API the request points at.
 */

import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import {
  MAX_JUSTIFICATION_LENGTH,
  MAX_AGENT_TOOLS,
  type ApproveAccessRequestResponse,
  type CancelAccessRequestResponse,
  type CreateAccessRequestResponse,
  type DenyAccessRequestResponse,
  type ListAccessRequestsResponse,
  type ListGrantsResponse,
  type RelinquishGrantResponse,
  type RequestGrantToolsResponse,
  type RevokeGrantResponse,
} from '@ferrum-nexus/shared';

import type { ApplicationsService } from '../applications/service.js';
import type { AccessService } from '../access/service.js';
import { clientIp, requireAuth, requireAuthHook } from '../middleware/auth-plugin.js';
import { parseOrThrow } from '../middleware/error-handler.js';
import {
  booleanQuerySchema,
  countableListQuerySchema,
  idParamSchema,
  listOptions,
  listQuerySchema,
  toBoolean,
} from './common.js';

/** Services these route plugins need. */
export interface AccessRoutesOptions {
  access: AccessService;
  /** Resolves and authorizes the application an access request is for. */
  applications: ApplicationsService;
}

const toolSubset = z.array(z.string().uuid()).max(MAX_AGENT_TOOLS).nullable();

const createBody = z.object({
  requested_tools: toolSubset.optional(),
  api_id: z.string().trim().min(1).max(64),
  justification: z.string().trim().min(1).max(MAX_JUSTIFICATION_LENGTH),
  /**
   * The identity the access is for. Absent or `null` is the account itself,
   * which is what every request made before applications existed is.
   */
  application_id: z.string().trim().min(1).max(64).nullish(),
});

const decideBody = z
  .object({
    decision_note: z.string().trim().max(2_000).nullish(),
    approved_tools: toolSubset.optional(),
  })
  .strict();

const listRequestsQuery = listQuerySchema.extend({
  mine: booleanQuerySchema,
  api_id: z.string().trim().min(1).max(64).optional(),
  status: z.enum(['pending', 'approved', 'denied', 'revoked', 'cancelled']).optional(),
});

const listGrantsQuery = countableListQuerySchema.extend({
  mine: booleanQuerySchema,
  api_id: z.string().trim().min(1).max(64).optional(),
  user_id: z.string().trim().min(1).max(64).optional(),
  status: z.enum(['active', 'revoked']).optional(),
});

const revokeBody = z.object({ reason: z.string().trim().max(2_000).nullish() });

const relinquishBody = z.object({}).strict();

const toolRequestBody = z
  .object({
    requested_tools: z.array(z.string().uuid()).min(1).max(MAX_AGENT_TOOLS),
    justification: z.string().trim().min(1).max(MAX_JUSTIFICATION_LENGTH),
  })
  .strict();

/**
 * Per-account burst limits on the two client write paths, enforced by the
 * `@fastify/rate-limit` instance the composition root registers on this scope
 * with `global: false`.
 */
export const ACCESS_REQUEST_CREATE_RATE_LIMIT = { max: 10, timeWindow: '1 minute' } as const;

/** Per-account burst limit on `POST /api/access-requests/:id/cancel`. */
export const ACCESS_REQUEST_CANCEL_RATE_LIMIT = { max: 30, timeWindow: '1 minute' } as const;

/** Per-account burst limit on `POST /api/grants/:id/relinquish`. */
export const GRANT_RELINQUISH_RATE_LIMIT = { max: 30, timeWindow: '1 minute' } as const;

/** `/api/access-requests` route plugin. */
export const accessRequestRoutes: FastifyPluginAsync<AccessRoutesOptions> = async (
  app,
  options,
) => {
  const { access, applications } = options;
  app.addHook('onRequest', requireAuthHook);

  app.get('/', async (request): Promise<ListAccessRequestsResponse> => {
    const { user } = requireAuth(request);
    const query = parseOrThrow(listRequestsQuery, request.query);
    const mine = toBoolean(query.mine);
    return access.listRequests(
      user,
      {
        ...(mine !== undefined ? { mine } : {}),
        ...(query.api_id !== undefined ? { api_id: query.api_id } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
      },
      listOptions(query),
    );
  });

  app.post(
    '/',
    { config: { rateLimit: { ...ACCESS_REQUEST_CREATE_RATE_LIMIT } } },
    async (request, reply): Promise<CreateAccessRequestResponse> => {
      const { user } = requireAuth(request);
      const input = parseOrThrow(createBody, request.body);
      // Resolved before anything else: this is what checks the caller owns the
      // application and that it is active. `null` passes straight through as
      // the account's own identity.
      const application = await applications.resolveForActor(user, input.application_id ?? null);
      const created = await access.request(
        user,
        input.api_id,
        input.justification,
        application?.id ?? null,
        clientIp(request),
        input.requested_tools ?? null,
      );
      reply.status(201);
      return { access_request: created };
    },
  );

  app.post(
    '/:id/cancel',
    { config: { rateLimit: { ...ACCESS_REQUEST_CANCEL_RATE_LIMIT } } },
    async (request): Promise<CancelAccessRequestResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      return { access_request: await access.cancel(user, id, clientIp(request)) };
    },
  );

  app.post('/:id/approve', async (request): Promise<ApproveAccessRequestResponse> => {
    const { user } = requireAuth(request);
    const { id } = parseOrThrow(idParamSchema, request.params);
    const body = parseOrThrow(decideBody, request.body ?? {});
    return access.approve(
      user,
      id,
      body.decision_note ?? null,
      clientIp(request),
      body.approved_tools,
    );
  });

  app.post('/:id/deny', async (request): Promise<DenyAccessRequestResponse> => {
    const { user } = requireAuth(request);
    const { id } = parseOrThrow(idParamSchema, request.params);
    const body = parseOrThrow(decideBody, request.body ?? {});
    return {
      access_request: await access.deny(user, id, body.decision_note ?? null, clientIp(request)),
    };
  });
};

/** `/api/grants` route plugin. */
export const grantRoutes: FastifyPluginAsync<AccessRoutesOptions> = async (app, options) => {
  const { access } = options;
  app.addHook('onRequest', requireAuthHook);

  app.get('/', async (request): Promise<ListGrantsResponse> => {
    const { user } = requireAuth(request);
    const query = parseOrThrow(listGrantsQuery, request.query);
    const mine = toBoolean(query.mine);
    return access.listGrants(
      user,
      {
        ...(mine !== undefined ? { mine } : {}),
        ...(query.api_id !== undefined ? { api_id: query.api_id } : {}),
        ...(query.user_id !== undefined ? { user_id: query.user_id } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
      },
      listOptions(query),
    );
  });

  // The grantee asks for more MCP tools on its own grant. Limited like a new
  // access request, whose daily budget it shares.
  app.post(
    '/:id/tool-requests',
    { config: { rateLimit: { ...ACCESS_REQUEST_CREATE_RATE_LIMIT } } },
    async (request, reply): Promise<RequestGrantToolsResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const input = parseOrThrow(toolRequestBody, request.body ?? {});
      const created = await access.requestTools(
        user,
        id,
        input.justification,
        input.requested_tools,
        clientIp(request),
      );
      reply.status(201);
      return { access_request: created };
    },
  );

  // The grantee gives up its own access. Authorised by the service — only the
  // account that holds the grant — like `/:id/tool-requests`.
  app.post(
    '/:id/relinquish',
    { config: { rateLimit: { ...GRANT_RELINQUISH_RATE_LIMIT } } },
    async (request): Promise<RelinquishGrantResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      parseOrThrow(relinquishBody, request.body ?? {});
      return { grant: await access.relinquish(user, id, clientIp(request)) };
    },
  );

  app.post('/:id/revoke', async (request): Promise<RevokeGrantResponse> => {
    const { user } = requireAuth(request);
    const { id } = parseOrThrow(idParamSchema, request.params);
    const body = parseOrThrow(revokeBody, request.body ?? {});
    return { grant: await access.revoke(user, id, body.reason ?? null, clientIp(request)) };
  });
};
