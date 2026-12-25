/**
 * `/api/users` and `/api/organizations`.
 *
 * `/me` is available to any signed-in account; everything else requires
 * `admin`. The role and last-super-admin guards live in the users service, so
 * these handlers only validate shapes and pass the caller through.
 */

import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import {
  MIN_PASSWORD_LENGTH,
  ROLE_ORDER,
  type CreateOrganizationResponse,
  type GetMeUserResponse,
  type GetNotificationPreferencesResponse,
  type GetOrganizationResponse,
  type GetUserResponse,
  type ListOrganizationsResponse,
  type ListUserIdentitiesResponse,
  type ListUsersResponse,
  type ReleaseUserAddressResponse,
  type RetryGatewayTeardownResponse,
  type UnlinkUserIdentityResponse,
  type UpdateMeResponse,
  type UpdateNotificationPreferencesResponse,
  type UpdateOrganizationResponse,
  type UpdateUserResponse,
} from '@ferrum-nexus/shared';

import type { NexusConfig } from '../config/index.js';
import { clientIp, requestContext, requireAuth, requireRole } from '../middleware/auth-plugin.js';
import { parseOrThrow } from '../middleware/error-handler.js';
import { setSessionCookies } from '../middleware/session-cookies.js';
import type { SsoService } from '../sso/service.js';
import { toTeardownState, type UsersService } from '../users/service.js';
import { countableListQuerySchema, idParamSchema, listOptions, listQuerySchema } from './common.js';

/** Services this route plugin needs. */
export interface UsersRoutesOptions {
  users: UsersService;
  /** Cookie policy for the session a password change re-issues. */
  config: NexusConfig;
  /** An account's identity-provider links. */
  sso: SsoService;
}

/**
 * The fields this route only hashes or compares with a hash, never stores as
 * text, so U+0000 in them is accepted (`parseOrThrow`'s `hashed`).
 */
const PASSWORDS: ReadonlySet<string> = new Set(['current_password', 'new_password']);

const updateMeBody = z.object({
  display_name: z.string().trim().min(1).max(200).optional(),
  company: z.string().trim().max(200).nullish(),
  phone: z.string().trim().max(64).nullish(),
  current_password: z.string().min(1).max(1024).optional(),
  new_password: z.string().min(MIN_PASSWORD_LENGTH).max(1024).optional(),
});

/**
 * Per-account burst limit on `PATCH /api/users/me`, enforced by the
 * `@fastify/rate-limit` instance the composition root registers on this scope
 * with `global: false` (so every other route here stays unthrottled).
 *
 * The route checks `current_password`, which makes it a password oracle for
 * anyone holding a session — a stolen cookie, an unlocked laptop — and it sat
 * outside the `/api/auth` limiter that bounds every other place a password is
 * checked (issue #333). Keyed per account rather than per IP, because the
 * guesser is by definition already signed in. Ten a minute is far more than a
 * person editing their own profile needs.
 */
export const UPDATE_ME_RATE_LIMIT = { max: 10, timeWindow: '1 minute' } as const;

/**
 * Per-account limit on organization creates and updates, the same 30 a minute
 * as the other admin-facing mutation groups (`/api/apis`, `/api/applications`).
 * The `/api/organizations` scope registers `@fastify/rate-limit` with
 * `global: false`, so the reads stay unlimited.
 */
export const ORGANIZATION_MUTATION_RATE_LIMIT = { max: 30, timeWindow: '1 minute' } as const;

const updateNotificationPreferencesBody = z
  .object({
    api_spec_updated_in_app: z.boolean().optional(),
    api_spec_updated_email: z.boolean().optional(),
  })
  .strict();

const listUsersQuery = countableListQuerySchema.extend({
  role: z.enum(ROLE_ORDER).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  org_id: z.string().trim().min(1).max(64).optional(),
  q: z.string().trim().max(200).optional(),
});

const updateUserBody = z.object({
  role: z.enum(ROLE_ORDER).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  org_id: z.string().trim().min(1).max(64).nullish(),
  display_name: z.string().trim().min(1).max(200).optional(),
});

const releaseAddressBody = z.object({ email: z.string().trim().min(1).max(320) }).strict();

const createOrganizationBody = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullish(),
});

const identityParams = z.object({
  id: z.string().trim().min(1).max(64),
  identityId: z.string().trim().min(1).max(64),
});

const updateOrganizationBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(2000).nullish(),
});

const listOrganizationsQuery = listQuerySchema.extend({ q: z.string().trim().max(200).optional() });

/** `/api/users` route plugin. */
export const usersRoutes: FastifyPluginAsync<UsersRoutesOptions> = async (app, options) => {
  const { users, config, sso } = options;

  app.get('/me', async (request): Promise<GetMeUserResponse> => {
    const { user } = requireAuth(request);
    return { user: users.getMe(user) };
  });

  /** The caller's own single sign-on links, for the profile page. */
  app.get('/me/identities', async (request): Promise<ListUserIdentitiesResponse> => {
    const { user } = requireAuth(request);
    return { items: await sso.listIdentities(user.id) };
  });

  app.patch(
    '/me',
    { config: { rateLimit: { ...UPDATE_ME_RATE_LIMIT } } },
    async (request, reply): Promise<UpdateMeResponse> => {
      const { user } = requireAuth(request);
      const input = parseOrThrow(updateMeBody, request.body, undefined, PASSWORDS);
      const result = await users.updateMe(user, input, requestContext(request));
      // A password change killed every session, including this request's own;
      // the replacement has to reach the browser or the caller is signed out.
      if (result.reissued) setSessionCookies(reply, config, result.reissued);
      return { user: result.user };
    },
  );

  app.get(
    '/me/notification-preferences',
    async (request): Promise<GetNotificationPreferencesResponse> => {
      const { user } = requireAuth(request);
      return { preferences: await users.getNotificationPreferences(user) };
    },
  );

  // The same per-account limit as `PATCH /me`: each change writes a row and an
  // audit row, and nothing a person does needs more.
  app.patch(
    '/me/notification-preferences',
    { config: { rateLimit: { ...UPDATE_ME_RATE_LIMIT } } },
    async (request): Promise<UpdateNotificationPreferencesResponse> => {
      const { user } = requireAuth(request);
      const input = parseOrThrow(updateNotificationPreferencesBody, request.body);
      const preferences = await users.updateNotificationPreferences(user, input, clientIp(request));
      return { preferences };
    },
  );

  app.post(
    '/:id/release-address',
    { onRequest: requireRole('super_admin') },
    async (request): Promise<ReleaseUserAddressResponse> => {
      const { user: actor } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const { email } = parseOrThrow(releaseAddressBody, request.body);
      return { user: await users.releaseAddress(actor, id, email, clientIp(request)) };
    },
  );

  app.get('/', { onRequest: requireRole('admin') }, async (request): Promise<ListUsersResponse> => {
    const query = parseOrThrow(listUsersQuery, request.query);
    const [page, pendingGatewayTeardowns] = await Promise.all([
      users.listUsers(query, listOptions(query)),
      users.countPendingGatewayTeardowns(),
    ]);
    return { ...page, pending_gateway_teardowns: pendingGatewayTeardowns };
  });

  // Declared after `/me` (registered above) so the literal route wins the
  // parametric one for that path.
  app.get(
    '/:id',
    { onRequest: requireRole('admin') },
    async (request): Promise<GetUserResponse> => {
      const { id } = parseOrThrow(idParamSchema, request.params);
      return users.getUser(id);
    },
  );

  app.patch(
    '/:id',
    { onRequest: requireRole('admin') },
    async (request): Promise<UpdateUserResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const patch = parseOrThrow(updateUserBody, request.body);
      const result = await users.updateUser(user, id, patch, clientIp(request));
      return {
        user: result.user,
        ...(result.gateway_teardown !== undefined
          ? { gateway_teardown: result.gateway_teardown }
          : {}),
      };
    },
  );

  /**
   * Re-drive a disabled account's gateway revocation now.
   *
   * The operator handle on `gateway_teardown: "pending"`: the teardown worker
   * retries on a backoff, and this is how an admin stops waiting for it once
   * Edge is back.
   */
  app.post(
    '/:id/gateway-teardown/retry',
    { onRequest: requireRole('admin') },
    async (request): Promise<RetryGatewayTeardownResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const result = await users.retryGatewayTeardown(user, id, clientIp(request));
      return {
        gateway_teardown: result.gateway_teardown,
        job: result.job ? toTeardownState(result.job) : null,
      };
    },
  );

  /** The account's identity-provider links (single sign-on). */
  app.get(
    '/:id/identities',
    { onRequest: requireRole('admin') },
    async (request): Promise<ListUserIdentitiesResponse> => {
      const { id } = parseOrThrow(idParamSchema, request.params);
      return { items: await sso.listIdentities(id) };
    },
  );

  /**
   * Remove one link, ending every session of the account with it. The account
   * keeps everything else; its next single sign-on through that provider is
   * matched afresh — linked again only under the verified-email rule, or
   * refused.
   */
  app.delete(
    '/:id/identities/:identityId',
    { onRequest: requireRole('admin') },
    async (request): Promise<UnlinkUserIdentityResponse> => {
      const { user } = requireAuth(request);
      const { id, identityId } = parseOrThrow(identityParams, request.params);
      await sso.unlinkIdentity(user, id, identityId, clientIp(request));
      return { ok: true };
    },
  );
};

/** `/api/organizations` route plugin — admin only, all of it. */
export const organizationRoutes: FastifyPluginAsync<UsersRoutesOptions> = async (app, options) => {
  const { users } = options;
  app.addHook('onRequest', requireRole('admin'));

  app.get('/', async (request): Promise<ListOrganizationsResponse> => {
    const query = parseOrThrow(listOrganizationsQuery, request.query);
    return users.listOrganizations({ ...listOptions(query), ...(query.q ? { q: query.q } : {}) });
  });

  app.get('/:id', async (request): Promise<GetOrganizationResponse> => {
    const { id } = parseOrThrow(idParamSchema, request.params);
    return { organization: await users.getOrganization(id) };
  });

  app.post(
    '/',
    { config: { rateLimit: { ...ORGANIZATION_MUTATION_RATE_LIMIT } } },
    async (request, reply): Promise<CreateOrganizationResponse> => {
      const { user } = requireAuth(request);
      const input = parseOrThrow(createOrganizationBody, request.body);
      const organization = await users.createOrganization(user, input, clientIp(request));
      reply.status(201);
      return { organization };
    },
  );

  // Body: `UpdateOrganizationRequest`.
  app.patch(
    '/:id',
    { config: { rateLimit: { ...ORGANIZATION_MUTATION_RATE_LIMIT } } },
    async (request): Promise<UpdateOrganizationResponse> => {
      const { user } = requireAuth(request);
      const { id } = parseOrThrow(idParamSchema, request.params);
      const patch = parseOrThrow(updateOrganizationBody, request.body);
      return { organization: await users.updateOrganization(user, id, patch, clientIp(request)) };
    },
  );
};
