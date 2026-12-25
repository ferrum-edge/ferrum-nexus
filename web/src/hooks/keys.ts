/**
 * React Query key factory.
 *
 * Keys are prefix-structured (`['apis', 'list', params]`) so a mutation can
 * invalidate a whole domain with `{ queryKey: queryKeys.apis.all }`.
 */

export const queryKeys = {
  branding: ['branding'] as const,
  captcha: ['captcha'] as const,
  sso: ['sso'] as const,
  health: ['health'] as const,
  edgeHealth: ['health', 'edge'] as const,

  catalog: {
    all: ['catalog'] as const,
    list: (params: unknown) => ['catalog', 'list', params] as const,
    detail: (slug: string) => ['catalog', 'detail', slug] as const,
    spec: (slug: string) => ['catalog', 'spec', slug] as const,
    changes: (slug: string, params: unknown) => ['catalog', 'changes', slug, params] as const,
    identityAccess: (slug: string, applicationId: string | null) =>
      ['catalog', 'identity-access', slug, applicationId] as const,
  },

  applications: {
    all: ['applications'] as const,
    list: (params: unknown) => ['applications', 'list', params] as const,
    /** Prefix for the identity pickers' search pages; the search params are appended. */
    picker: ['applications', 'picker'] as const,
    detail: (id: string) => ['applications', 'detail', id] as const,
  },

  apis: {
    all: ['apis'] as const,
    spec: (id: string) => ['apis', 'spec', id] as const,
    list: (params: unknown) => ['apis', 'list', params] as const,
    detail: (id: string) => ['apis', 'detail', id] as const,
    usage: (id: string) => ['apis', 'usage', id] as const,
    plugins: (id: string) => ['apis', 'plugins', id] as const,
    viewers: (id: string, params: unknown) => ['apis', 'viewers', id, params] as const,
    revisions: (id: string, params: unknown) => ['apis', 'revisions', id, params] as const,
    revision: (id: string, revisionId: string) => ['apis', 'revision', id, revisionId] as const,
    revisionDiff: (id: string, revisionId: string) =>
      ['apis', 'revision-diff', id, revisionId] as const,
  },

  accessRequests: {
    all: ['access-requests'] as const,
    list: (params: unknown) => ['access-requests', 'list', params] as const,
  },

  grants: {
    all: ['grants'] as const,
    list: (params: unknown) => ['grants', 'list', params] as const,
  },

  credentials: {
    all: ['credentials'] as const,
    list: (params: unknown) => ['credentials', 'list', params] as const,
  },

  threads: {
    all: ['threads'] as const,
    list: (params: unknown) => ['threads', 'list', params] as const,
    detail: (id: string) => ['threads', 'detail', id] as const,
  },

  notifications: {
    all: ['notifications'] as const,
    list: (params: unknown) => ['notifications', 'list', params] as const,
    unreadCount: ['notifications', 'unread-count'] as const,
  },

  users: {
    all: ['users'] as const,
    list: (params: unknown) => ['users', 'list', params] as const,
    detail: (id: string) => ['users', 'detail', id] as const,
    identities: (id: string) => ['users', 'identities', id] as const,
    me: ['users', 'me'] as const,
    notificationPreferences: ['users', 'me', 'notification-preferences'] as const,
    myIdentities: ['users', 'me', 'identities'] as const,
  },

  organizations: {
    all: ['organizations'] as const,
    list: (params: unknown) => ['organizations', 'list', params] as const,
    picker: ['organizations', 'picker'] as const,
    detail: (id: string) => ['organizations', 'detail', id] as const,
  },

  adminSettings: ['admin', 'settings'] as const,
  adminSso: ['admin', 'sso'] as const,
  emailTemplates: {
    all: ['admin', 'email-templates'] as const,
    detail: (key: string) => ['admin', 'email-templates', key] as const,
  },
  auditLogs: {
    all: ['admin', 'audit-logs'] as const,
    list: (params: unknown) => ['admin', 'audit-logs', 'list', params] as const,
  },
} as const;
