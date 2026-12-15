/**
 * The stored single sign-on configuration, and the providers in force.
 *
 * | key                      | contents                                           | encrypted |
 * | ------------------------ | -------------------------------------------------- | --------- |
 * | `sso`                    | policy, allowed domains, deprovisioning, providers | no        |
 * | `sso.client_secret.<id>` | one provider's client secret                       | **yes**   |
 *
 * Environment providers (`NEXUS_OIDC_PROVIDERS`) are never stored: they are
 * merged in front of the stored ones on every read, and an id the environment
 * declares cannot be saved as a settings provider.
 *
 * Reads are lenient — a malformed stored provider is dropped rather than
 * failing every sign-in — and writes are strict (`sso/service.ts`).
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  DEFAULT_LOGIN_POLICY,
  isLoginPolicy,
  type LoginPolicy,
  type Role,
  type SsoProviderSettings,
  type SsoProviderSource,
  type SsoSettingsRevision,
} from '@ferrum-nexus/shared';

import type { NexusConfig } from '../config/index.js';
import type { NexusStore, SettingRecord } from '../db/store.js';
import type { NexusCrypto } from '../lib/crypto.js';
import { conflict } from '../lib/errors.js';
import { readBoundToSetting } from '../lib/setting-generation.js';
import { normalizeEmailDomain, ssoProviderSettingsSchema } from './config.js';

/** `app_settings` key of the non-secret single sign-on configuration. */
export const SSO_SETTINGS_KEY = 'sso';

/** `app_settings` key of one settings provider's encrypted client secret. */
export function ssoClientSecretKey(providerId: string): string {
  return `sso.client_secret.${providerId}`;
}

/** The stored `sso` row, with defaults applied. */
export interface StoredSsoSettings {
  policy: LoginPolicy;
  allowed_email_domains: string[];
  deprovision_on_access_loss: boolean;
  /** Settings-sourced providers only. */
  providers: SsoProviderSettings[];
}

/** JSON with every object's keys sorted, so equal settings hash equally. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('base64url').slice(0, 22);
}

/**
 * The revision tokens of `stored`, one per part a save replaces (ferrum-nexus
 * #818). A page sends back the tokens it loaded; a part whose token no longer
 * matches was changed by another save since, and the save is refused.
 *
 * The `providers` token covers everything a providers save is decided from:
 * the stored list, each stored provider's client-secret row (its ciphertext,
 * which changes on every write and reveals nothing of the secret), and the
 * environment provider ids, which decide which stored providers the page
 * shows at all.
 */
export async function readSsoSettingsRevision(
  config: NexusConfig,
  store: NexusStore,
  stored: StoredSsoSettings,
): Promise<SsoSettingsRevision> {
  const secrets: Record<string, string | null> = {};
  for (const provider of stored.providers) {
    const row = await store.settings.get(ssoClientSecretKey(provider.id));
    secrets[provider.id] = row === null ? null : digest(String(row.value));
  }
  return {
    policy: digest({
      policy: stored.policy,
      allowed_email_domains: stored.allowed_email_domains,
      deprovision_on_access_loss: stored.deprovision_on_access_loss,
    }),
    providers: digest({
      providers: stored.providers,
      secrets,
      environment: config.sso.providers.map((provider) => provider.settings.id),
    }),
  };
}

/** A provider in force, from either source. */
export interface ResolvedSsoProvider {
  settings: SsoProviderSettings;
  source: SsoProviderSource;
  /** `null` for a public client, or when a stored secret no longer decrypts. */
  clientSecret: string | null;
  /**
   * True when a secret is stored but does not decrypt (`NEXUS_SECRET_KEY` was
   * rotated without `rotate-key`). Sign-in through the provider then fails
   * closed rather than presenting no secret at all.
   */
  secretUnreadable: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** Read the `sso` row leniently: unknown or malformed parts fall back to defaults. */
export async function readStoredSsoSettings(store: NexusStore): Promise<StoredSsoSettings> {
  return parseStoredSsoSettings(await store.settings.get(SSO_SETTINGS_KEY));
}

/** The `sso` row, already read, parsed as {@link readStoredSsoSettings} does. */
export function parseStoredSsoSettings(row: SettingRecord | null): StoredSsoSettings {
  const value = asRecord(row?.value);
  const domains = Array.isArray(value.allowed_email_domains)
    ? value.allowed_email_domains.flatMap((entry: unknown) => {
        const domain = typeof entry === 'string' ? normalizeEmailDomain(entry) : null;
        return domain === null ? [] : [domain];
      })
    : [];
  const providers = Array.isArray(value.providers)
    ? value.providers.flatMap((entry: unknown) => {
        const parsed = ssoProviderSettingsSchema.safeParse(entry);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  return {
    policy: isLoginPolicy(value.policy) ? value.policy : DEFAULT_LOGIN_POLICY,
    allowed_email_domains: [...new Set(domains)],
    deprovision_on_access_loss: value.deprovision_on_access_loss === true,
    providers,
  };
}

/** The deployment's login policy. Used by the password flows as well as SSO. */
export async function readLoginPolicy(store: NexusStore): Promise<LoginPolicy> {
  return (await readStoredSsoSettings(store)).policy;
}

/**
 * The settings of every provider in force, environment first, in
 * configuration order, without reading any secret. A stored provider whose id
 * the environment also declares is shadowed.
 */
export function providersInForce(
  config: NexusConfig,
  stored: StoredSsoSettings,
): { settings: SsoProviderSettings; source: SsoProviderSource }[] {
  const envIds = new Set(config.sso.providers.map((provider) => provider.settings.id));
  return [
    ...config.sso.providers.map((provider) => ({
      settings: provider.settings,
      source: 'environment' as const,
    })),
    ...stored.providers
      .filter((provider) => !envIds.has(provider.id))
      .map((provider) => ({ settings: provider, source: 'settings' as const })),
  ];
}

/**
 * Stored providers whose id the environment now also declares. The
 * environment one is in force; reported so an administrator can see why a
 * stored provider does nothing, and remove it.
 */
export function shadowedProviderIds(config: NexusConfig, stored: StoredSsoSettings): string[] {
  const envIds = new Set(config.sso.providers.map((provider) => provider.settings.id));
  return stored.providers.filter((provider) => envIds.has(provider.id)).map(({ id }) => id);
}

/**
 * Whether an account may no longer use a password — sign-in or reset.
 *
 * - Never for a `super_admin`, so break-glass sign-in
 *   (`NEXUS_SSO_BREAK_GLASS_LOCAL_LOGIN`) and a reset always work for one,
 *   whatever its links.
 * - Always for an account an identity provider provisioned
 *   (`user_password_locks`): it never had a password, and one set later
 *   through a reset would let its holder keep access after the provider
 *   offboarded them. The lock outlives the link and the provider.
 * - For an account linked to a provider in force that sets
 *   `disable_local_password_for_linked`, while the link exists.
 */
export async function localPasswordBlocked(
  config: NexusConfig,
  store: NexusStore,
  account: { id: string; role: Role },
): Promise<boolean> {
  if (account.role === 'super_admin') return false;
  if (await store.passwordLocks.findByUser(account.id)) return true;
  const identities = await store.userIdentities.listByUser(account.id);
  if (identities.length === 0) return false;
  const strict = new Set(
    providersInForce(config, await readStoredSsoSettings(store))
      .filter(({ settings }) => settings.disable_local_password_for_linked)
      .map(({ settings }) => settings.id),
  );
  return identities.some((identity) => strict.has(identity.provider_id));
}

/**
 * Every provider in force, as {@link providersInForce} orders them, with its
 * secret.
 *
 * A stored provider's settings (issuer, client id) and its client secret are
 * two rows, which the settings writer commits together. The secrets are read
 * only while the `sso` row is the generation `stored` was parsed from (see
 * {@link readBoundToSetting}), so a sign-in that straddles an administrator's
 * provider change can never send the new client secret to the previous
 * issuer. A `stored` that is already out of date is refused with `CONFLICT`,
 * and the attempt starts again.
 */
export async function resolveSsoProviders(
  config: NexusConfig,
  store: NexusStore,
  crypto: NexusCrypto,
  stored: StoredSsoSettings,
): Promise<ResolvedSsoProvider[]> {
  return readBoundToSetting(store, SSO_SETTINGS_KEY, async (row, reader) => {
    if (!isDeepStrictEqual(parseStoredSsoSettings(row), stored)) {
      throw conflict('The single sign-on settings changed during this request; retry', {
        setting: SSO_SETTINGS_KEY,
      });
    }
    return resolveWithSecrets(config, reader, crypto, stored);
  });
}

async function resolveWithSecrets(
  config: NexusConfig,
  store: NexusStore,
  crypto: NexusCrypto,
  stored: StoredSsoSettings,
): Promise<ResolvedSsoProvider[]> {
  const resolved: ResolvedSsoProvider[] = [];
  for (const { settings, source } of providersInForce(config, stored)) {
    if (source === 'environment') {
      const declared = config.sso.providers.find(
        (provider) => provider.settings.id === settings.id,
      );
      resolved.push({
        settings,
        source,
        clientSecret: declared?.clientSecret ?? null,
        secretUnreadable: false,
      });
      continue;
    }
    const secret = await readClientSecret(store, crypto, settings.id);
    resolved.push({
      settings,
      source,
      clientSecret: secret.state === 'value' ? secret.value : null,
      secretUnreadable: secret.state === 'unreadable',
    });
  }
  return resolved;
}

/** What a stored client secret read found. */
export type ClientSecretRead =
  { state: 'absent' } | { state: 'value'; value: string } | { state: 'unreadable' };

/** A stored client secret, telling "none" apart from "stored but unreadable". */
export async function readClientSecret(
  store: NexusStore,
  crypto: NexusCrypto,
  providerId: string,
): Promise<ClientSecretRead> {
  const row = await store.settings.get(ssoClientSecretKey(providerId));
  if (!row) return { state: 'absent' };
  if (!row.encrypted || typeof row.value !== 'string') return { state: 'unreadable' };
  try {
    const value = crypto.decryptJson<unknown>(ssoClientSecretKey(providerId), row.value);
    return typeof value === 'string' && value !== ''
      ? { state: 'value', value }
      : { state: 'unreadable' };
  } catch {
    return { state: 'unreadable' };
  }
}
