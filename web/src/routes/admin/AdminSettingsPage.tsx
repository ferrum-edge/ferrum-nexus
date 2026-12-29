import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useState, type ReactElement, type ReactNode } from 'react';
import {
  BEARER_EMAIL_TEMPLATE_KEYS,
  EMAIL_TEMPLATE_KEYS,
  EMAIL_TEMPLATE_LABELS,
  REGISTRABLE_ROLES,
  ROLE_LABELS,
  type AdminSettingsResponse,
  type CaptchaProvider,
  type EdgeHealthStatus,
  type EdgeHealthNamespaceRouting,
  type EmailTemplateKey,
  type ReconcileGatewayResponse,
  type RegistrableRole,
  type RepairGatewayReferencesResponse,
} from '@ferrum-nexus/shared';
import {
  useAdminSettings,
  useEmailTemplate,
  useEmailTemplates,
  useResetEmailTemplate,
  useSmtpTest,
  useUpdateAdminSettings,
  useUpdateEmailTemplate,
} from '../../hooks/useAdminSettings';
import { useEdgeHealth } from '../../hooks/useHealth';
import {
  useIsGatewayRepairRunning,
  useReconcileGateway,
  useRepairGatewayReferences,
} from '../../hooks/useGatewayReconciliation';
import { useAuth } from '../../stores/auth';
import { useToast } from '../../stores/toast';
import { CaptchaWidget } from '../../components/auth/CaptchaWidget';
import { RoleGuard } from '../../components/layout/RoleGuard';
import { Badge, type BadgeTone } from '../../components/ui/Badge';
import { Button, buttonClassName } from '../../components/ui/Button';
import { Card, CardBody, CardHeader, PageHeader } from '../../components/ui/Card';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { Icon, type IconName } from '../../components/ui/Icon';
import { Checkbox, FieldGroup, LabeledInput, LabeledTextarea } from '../../components/ui/Input';
import { LabeledSelect } from '../../components/ui/Select';
import { LoadingPanel } from '../../components/ui/Spinner';
import { QueryErrorState } from '../../components/ui/QueryErrorState';
import { parseWholeNumber } from '../../lib/numbers';
import { Tabs } from '../../components/ui/Tabs';
import { FormNotice } from '../../components/auth/AuthShell';
import { BrandingTab } from './settings/BrandingTab';
import { SsoTab } from './settings/SsoTab';

/** The provider and site key an in-progress activation self-test belongs to. */
interface PendingChallenge {
  provider: CaptchaProvider;
  siteKey: string;
  /**
   * Bumped on every press of "Test this CAPTCHA configuration", and used as the
   * widget's React key, so asking again for the same provider and site key
   * remounts the vendor widget and mints a fresh token. Vendor tokens are
   * single-use and expire, so re-solving has to be possible without editing a
   * field first.
   */
  attempt: number;
}

const CAPTCHA_PROVIDERS: ReadonlyArray<{ value: CaptchaProvider; label: string }> = [
  { value: 'none', label: 'Disabled' },
  { value: 'turnstile', label: 'Cloudflare Turnstile' },
  { value: 'hcaptcha', label: 'hCaptcha' },
  { value: 'recaptcha', label: 'Google reCAPTCHA' },
];

/**
 * The self-test's failure note. The page's Content-Security-Policy admits only
 * the enabled provider's hosts, plus every provider's when this settings page
 * was loaded by a signed-in super admin, so a page opened before signing in
 * cannot load another vendor's script until it is reloaded.
 */
export const CAPTCHA_SELF_TEST_LOAD_FAILURE =
  "The provider's CAPTCHA script could not be loaded. Reload this page and test again: the " +
  "portal's security policy admits a provider that is not yet enabled only on this page, loaded " +
  'while signed in as a super admin.';

/**
 * Shown in place of the save button on a section an ordinary `admin` may read
 * but not write.
 *
 * `PUT /api/admin/settings` refuses an `smtp`, `captcha`, or `gateway` section from anyone
 * below `super_admin` with a 403, because all three are escalation paths rather than
 * preferences: whoever owns the SMTP relay receives every verification and
 * password-reset link the portal sends, and whoever owns CAPTCHA owns the
 * registration brake, and whoever controls the gateway address can redirect
 * client credentials. The email templates that carry a sign-in link follow the
 * same rule. The fields stay visible but disabled rather than hidden —
 * an admin is still allowed to *read* the configuration, and needs to when
 * diagnosing mail that is not arriving.
 */
function SuperAdminOnlyNotice({ what }: { what: string }): ReactElement {
  return (
    // Shaped like `FormNotice`'s info tone, but with the shield the rest of the
    // portal uses for privilege — the primitive fixes one icon per tone, and
    // `role="status"` keeps it out of the way of the cards' single `alert`.
    <p
      role="status"
      className="flex items-start gap-2.5 rounded-md border border-info/30 bg-info-soft p-3 text-sm text-fg"
    >
      <Icon name="shield" className="mt-0.5 h-4 w-4 shrink-0 text-info" />
      <span>
        Only a <strong className="font-medium text-fg">super admin</strong> can change {what}. Ask
        one to make the change — these settings can be used to take over accounts, so they sit above
        the administrator role.
      </span>
    </p>
  );
}

/** The row a settings card ends with: its save control, or why there isn't one. */
function CardFooter({ children }: { children: ReactNode }): ReactElement {
  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-border bg-inset/40 px-5 py-3">
      {children}
    </div>
  );
}

/**
 * Prose the warning card closes with.
 *
 * Held as a constant rather than as JSX text so the repair's two hard limits —
 * credentials cannot come back, proxies are not rebuilt by the repair — are
 * stated in one place and read the same as the operations guide.
 */
const REPAIR_EXPLANATION =
  'Repairing recreates the gateway consumer of each account and application under the same ' +
  'identity and replays its approved access. Credentials cannot be recovered, because their ' +
  'secrets were only ever shown once, so the portal’s rows are revoked and each holder issues ' +
  'new ones. An API whose proxy is gone has the dead id cleared and is marked “Not deployed”; ' +
  'its owner or an admin then rebuilds it with “Restore gateway deployment” on the API’s page.';

/**
 * The toast for a finished repair, read from its per-row results.
 *
 * A `200` only says the request ran: each consumer and API reports its own
 * outcome, and a row that failed has to be visible rather than buried under
 * "repaired".
 */
export function repairToast(response: RepairGatewayReferencesResponse): {
  variant: 'success' | 'error' | 'info';
  title: string;
  description: string;
} {
  const failedConsumers = response.consumers.filter((row) => row.error !== null);
  const failedApis = response.apis.filter((row) => row.error !== null);
  const recreated = response.consumers.length - failedConsumers.length;
  const flagged = response.apis.filter((row) => row.flagged).length;
  const done =
    `${recreated} gateway consumer(s) recreated, ${flagged} API(s) marked for a gateway ` +
    'restore.';
  const failed = failedConsumers.length + failedApis.length;
  if (response.consumers.length === 0 && response.apis.length === 0) {
    const awaiting = response.report.awaiting_restore;
    if (awaiting > 0) {
      return {
        variant: 'info',
        title: `${awaiting} API(s) await a gateway restore`,
        description: 'No orphaned reference needed a repair.',
      };
    }
    return {
      variant: 'success',
      title: 'Every stored gateway reference is live',
      description: 'Nothing needed a repair.',
    };
  }
  if (failed === 0) {
    return { variant: 'success', title: 'Gateway references repaired', description: done };
  }
  const firstError = failedConsumers[0]?.error ?? failedApis[0]?.error ?? '';
  return {
    variant: 'error',
    title: `${failed} gateway reference(s) could not be repaired`,
    description: `${done} First failure: ${firstError}`,
  };
}

/** The toast for a finished re-check, naming everything still outstanding. */
export function recheckToast(report: ReconcileGatewayResponse): {
  variant: 'success' | 'error' | 'info';
  title: string;
  description?: string;
} {
  // Before the status: a check that failed while APIs await a restore still
  // reads `orphaned`, and its counts say nothing about the references.
  if (report.error !== null) {
    const awaiting =
      report.awaiting_restore > 0
        ? `${report.awaiting_restore} API(s) still await a gateway restore. `
        : '';
    return {
      variant: 'error',
      title: 'The gateway references could not be checked',
      description: `${awaiting}${report.error}`,
    };
  }
  if (report.status === 'ok') {
    if (!report.consumers.complete || !report.proxies.complete) {
      const checked = report.consumers.checked + report.proxies.checked;
      return {
        variant: 'info',
        title: `The ${checked} gateway references checked are live`,
        description:
          'The check stopped at its limit, so older references were not checked. ' +
          '“Check and repair all” covers them.',
      };
    }
    return { variant: 'success', title: 'Every stored gateway reference is live' };
  }
  const orphaned = report.consumers.orphaned + report.proxies.orphaned;
  const outstanding: string[] = [];
  if (orphaned > 0) outstanding.push(`${orphaned} reference(s) are still orphaned`);
  if (report.awaiting_restore > 0) {
    outstanding.push(`${report.awaiting_restore} API(s) await a gateway restore`);
  }
  return {
    variant: 'info',
    title: outstanding.length > 0 ? outstanding.join('; ') : 'Gateway references still need repair',
  };
}

/**
 * The repair of every reference that needs it, with its outcome as a toast.
 *
 * The note and the card below share the pending state: the server publishes the
 * orphans a repair found before it has repaired them, so a health refresh can
 * swap one for the other while the repair still runs.
 */
function useRepairAll(): { isPending: boolean; run: () => void } {
  const repair = useRepairGatewayReferences();
  const isPending = useIsGatewayRepairRunning();
  const toast = useToast();
  return {
    isPending,
    run: () =>
      repair.mutate(
        { all: true },
        {
          onSuccess: (response) => {
            const { variant, title, description } = repairToast(response);
            toast.push(title, { variant, description });
          },
        },
      ),
  };
}

/**
 * The line for a check that found no orphan but stopped at its limit.
 *
 * A portal with more references than the sample is in this state after every
 * background pass, so it is a neutral line and not the warning card: a warning
 * that never goes away is one nobody reads. The full check is offered here
 * because only the repair makes one, and it changes the gateway when it finds
 * an orphan.
 */
export function SampledReferencesNote(): ReactElement | null {
  const state = useEdgeHealth().data?.reconciliation;
  const { canSuperAdmin } = useAuth();
  const repair = useRepairAll();
  if (state?.status !== 'ok' || state.complete !== false) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm leading-relaxed text-fg-muted">
        No orphans found in the sample. The last check of the gateway references did not cover the
        older ones.
        {canSuperAdmin
          ? ' “Check and repair all” checks every reference and repairs the orphans it finds, ' +
            'which can change the gateway.'
          : null}
      </p>
      {canSuperAdmin ? (
        <Button variant="secondary" loading={repair.isPending} onClick={repair.run}>
          Check and repair all
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The gateway-reference reconciliation warning.
 *
 * Retargeting `FERRUM_ADMIN_URL` at a fresh gateway, or rebuilding the one it
 * points at, leaves the portal holding consumer and proxy ids nothing answers
 * for: new accounts and new publishes keep working while every account and API
 * that predates the change breaks (issue #235). The server reports that on the
 * Edge health payload; this is the operator-facing half of it.
 *
 * The verdict comes from `GET /api/health/edge`, which reads a cached
 * background pass rather than probing — so re-checking is an explicit button,
 * and so is the repair.
 */
export function GatewayReconciliationCard(): ReactElement | null {
  const health = useEdgeHealth();
  const { canSuperAdmin } = useAuth();
  const reconcile = useReconcileGateway();
  const repair = useRepairAll();
  const toast = useToast();
  const state = health.data?.reconciliation;

  // Nothing to say while the first pass is still outstanding, and nothing to
  // say when the references are fine — an operator surface that reports “all
  // good” on every page load is one nobody reads when it stops saying that.
  if (!state || state.status !== 'orphaned') return null;

  // The references the last check left out may be orphaned too, and only the
  // repair looks at them all.
  const partial = state.complete === false;
  const consumers = state.orphaned_consumers ?? 0;
  const apis = state.orphaned_proxies ?? 0;
  // The server keeps the verdict `orphaned` while any API is still flagged
  // `repair_required`, so after a repair this is often the only non-zero
  // count: the dead references are cleared, the deployments are not back.
  const awaiting = state.awaiting_restore ?? 0;
  const orphaned = consumers > 0 || apis > 0;
  const repairable = orphaned || partial;
  const checked = state.checked_at ? new Date(state.checked_at).toLocaleString() : 'unknown';
  const findings: string[] = [];
  if (orphaned) {
    findings.push(
      `${consumers} identity(ies) (accounts or applications) have no gateway consumer and ` +
        `${apis} API(s) point at a proxy that no longer exists. Approvals and ` +
        'credential operations on those identities fail, and those APIs serve nothing.',
    );
  }
  if (partial) {
    findings.push(
      'The last check did not cover every stored reference, so there may be orphans it missed. ' +
        'The repair checks them all.',
    );
  }
  if (awaiting > 0) {
    findings.push(
      `${awaiting} API(s) are not deployed on the gateway and wait for “Restore gateway ` +
        'deployment” on their page.',
    );
  }
  const summary = `${findings.join(' ')} Last checked ${checked}.`;

  return (
    <Card>
      <CardHeader
        icon="alert"
        title="Gateway references need repair"
        description="The gateway no longer holds objects this portal created — what a retargeted or rebuilt gateway looks like."
        actions={
          <Badge tone="danger" dot>
            Orphaned
          </Badge>
        }
      />
      <CardBody className="flex flex-col gap-4">
        <FormNotice tone="warning">{summary}</FormNotice>
        <div className="grid gap-3 sm:grid-cols-3">
          <ReferenceCount icon="users" label="Identities with no consumer" value={consumers} />
          <ReferenceCount icon="spec" label="APIs pointing at a dead proxy" value={apis} />
          <ReferenceCount icon="refresh" label="APIs awaiting a restore" value={awaiting} />
        </div>
        <p className="text-sm leading-relaxed text-fg-muted">{REPAIR_EXPLANATION}</p>
      </CardBody>
      <CardFooter>
        {orphaned ? null : (
          // No orphan is known: what remains is a restore, which the API's
          // owner or any admin runs from the API's own page.
          <Link to="/admin/apis" className={buttonClassName({ variant: 'primary' })}>
            Find the APIs to restore
          </Link>
        )}
        {canSuperAdmin ? (
          <>
            {repairable ? (
              <Button
                variant={orphaned ? 'primary' : 'secondary'}
                loading={repair.isPending}
                onClick={repair.run}
              >
                Repair all
              </Button>
            ) : null}
            <Button
              variant="secondary"
              loading={reconcile.isPending}
              onClick={() =>
                reconcile.mutate(undefined, {
                  onSuccess: (report) => {
                    const { variant, title, description } = recheckToast(report);
                    toast.push(title, { variant, description });
                  },
                })
              }
            >
              <Icon name="refresh" />
              Re-check now
            </Button>
          </>
        ) : repairable ? (
          <SuperAdminOnlyNotice what="the portal’s gateway references" />
        ) : null}
      </CardFooter>
    </Card>
  );
}

/**
 * The gateway's reachability, as a pill.
 *
 * `StatusPill` covers the portal's own `HealthStatus`; Edge adds `not_ready`,
 * which it has no descriptor for, so the four states are mapped here.
 */
const EDGE_STATUS: Readonly<Record<EdgeHealthStatus, { label: string; tone: BadgeTone }>> = {
  ok: { label: 'Reachable', tone: 'success' },
  degraded: { label: 'Degraded', tone: 'warning' },
  not_ready: { label: 'Not ready', tone: 'warning' },
  down: { label: 'Unreachable', tone: 'danger' },
};

function EdgeStatusBadge({ status }: { status: EdgeHealthStatus }): ReactElement {
  // A status this build does not know (a newer server, or a stubbed payload)
  // still renders rather than taking the whole tab down.
  const descriptor = EDGE_STATUS[status] ?? { label: String(status), tone: 'neutral' as const };
  return (
    <Badge tone={descriptor.tone} dot>
      {descriptor.label}
    </Badge>
  );
}

/** One orphan tally from the last reconciliation pass. */
function ReferenceCount({
  icon,
  label,
  value,
}: {
  icon: IconName;
  label: string;
  value: number;
}): ReactElement {
  return (
    <div className="flex items-center gap-3 rounded-md border border-border bg-surface px-4 py-3">
      <span
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-md ${
          value > 0 ? 'bg-danger-soft text-danger' : 'bg-neutral-soft text-fg-muted'
        }`}
      >
        <Icon name={icon} className="h-4 w-4" />
      </span>
      <span className="min-w-0">
        <span className="block text-xl font-semibold text-fg tabular-nums">{value}</span>
        <span className="block truncate text-xs text-fg-subtle">{label}</span>
      </span>
    </div>
  );
}

/**
 * Where the gateway's proxy listener answers.
 *
 * Restricted to super admins because clients trust this origin with gateway
 * credentials. Until it is set, every API in the catalog reports a null invoke
 * URL and clients have to be told the address by hand.
 */
function GatewayTab({ settings }: { settings: AdminSettingsResponse }): ReactElement {
  const update = useUpdateAdminSettings(true);
  const toast = useToast();
  const { canSuperAdmin } = useAuth();
  const [publicUrl, setPublicUrl] = useState(settings.gateway.public_url ?? '');
  const health = useEdgeHealth().data;
  const routing = health?.namespace_routing;

  return (
    <div className="flex flex-col gap-5">
      <GatewayReconciliationCard />
      <Card>
        <CardHeader
          icon="globe"
          title="Gateway"
          description="The public address of the gateway's proxy listener, shown to clients in the catalog."
          actions={
            health ? (
              <span className="flex flex-wrap items-center gap-1.5">
                <Badge mono>{health.namespace}</Badge>
                <EdgeStatusBadge status={health.status} />
              </span>
            ) : null
          }
        />
        <CardBody className="flex flex-col gap-5">
          {update.error ? <FormNotice>{update.error.message}</FormNotice> : null}
          {routing?.unserved ? <NamespaceUnservedNotice routing={routing} /> : null}
          <SampledReferencesNote />
          <div className="grid gap-5 md:grid-cols-2">
            <LabeledInput
              label="Public gateway URL"
              placeholder="https://api.example.com"
              value={publicUrl}
              onChange={(event) => setPublicUrl(event.target.value)}
              disabled={!canSuperAdmin}
              hint="Scheme, host and port only — no path. This is where clients send API traffic, which is not this portal’s own address. Leave it blank to fall back to FERRUM_GATEWAY_PUBLIC_URL."
            />
            <p className="text-sm leading-relaxed text-fg-muted">
              Each published API is called at this origin followed by its{' '}
              <code className="rounded-xs bg-neutral-soft px-1.5 py-0.5 font-mono text-xs">
                /&lt;namespace&gt;/&lt;slug&gt;
              </code>{' '}
              listen path. While it is unset the catalog can only show the listen path.
            </p>
          </div>
        </CardBody>
        <CardFooter>
          {canSuperAdmin ? (
            <Button
              variant="primary"
              loading={update.isPending}
              onClick={() =>
                update.mutate(
                  { gateway: { public_url: publicUrl.trim() || null } },
                  { onSuccess: () => toast.success('Gateway address saved') },
                )
              }
            >
              Save gateway
            </Button>
          ) : (
            <SuperAdminOnlyNotice what="the public gateway URL" />
          )}
        </CardFooter>
      </Card>
    </div>
  );
}

/**
 * The gateway does not route the namespace this portal publishes into.
 *
 * The card next to it is the one that explains the `/<namespace>/<slug>` listen
 * path, and an admin is the only person who can fix this, so it belongs here
 * rather than behind a status page nobody opens. `active` is `null` for a
 * non-admin, for the header-only signal, and for a gateway that withholds its
 * namespace from the portal's namespace-scoped token: each says which
 * namespace is wrong without saying which one is right.
 */
function NamespaceUnservedNotice({
  routing,
}: {
  routing: EdgeHealthNamespaceRouting;
}): ReactElement {
  // `configured` is withheld below admin (#583); this card is admin-only.
  const portal =
    routing.configured === null
      ? 'its configured Ferrum Edge namespace'
      : `the Ferrum Edge namespace '${routing.configured}'`;
  const gateway =
    routing.active === null
      ? "read the gateway's own active namespace from its GET /health, field namespace.active, with a fleet admin token (one without an ns claim)"
      : `the gateway's data plane serves '${routing.active}'`;
  return (
    <FormNotice tone="danger">
      {`Published APIs are not reachable. This portal publishes into ${portal}, which this gateway accepts and never routes — ${gateway}. Every API already published here answers 404 on the listener, and new publishes are refused until FERRUM_NAMESPACE matches on the portal and on the gateway.`}
    </FormNotice>
  );
}

/**
 * Who may create an account, and how.
 *
 * `allowed_roles` is bound to the stored policy rather than to the
 * `REGISTRABLE_ROLES` constant: the server enforces the stored list on every
 * registration and `GET /api/branding` publishes it to the sign-up form, so a
 * card that advertised the constant contradicted whichever administrator had
 * narrowed it. Exported for its test; rendered beneath the CAPTCHA card.
 */
export function RegistrationCard({ settings }: { settings: AdminSettingsResponse }): ReactElement {
  const update = useUpdateAdminSettings();
  const toast = useToast();
  const [openRegistration, setOpenRegistration] = useState(settings.registration.open_registration);
  const [requireVerification, setRequireVerification] = useState(
    settings.registration.require_email_verification,
  );
  const [allowedRoles, setAllowedRoles] = useState<RegistrableRole[]>(() =>
    REGISTRABLE_ROLES.filter((role) => settings.registration.allowed_roles.includes(role)),
  );
  const toggleRole = (role: RegistrableRole, checked: boolean): void => {
    setAllowedRoles((current) =>
      REGISTRABLE_ROLES.filter((value) => {
        if (value === role) return checked;
        return current.includes(value);
      }),
    );
  };

  return (
    <Card>
      <CardHeader
        icon="users"
        title="Registration"
        description="Who may create an account, and how."
      />
      <CardBody className="grid gap-5 md:grid-cols-2">
        <FieldGroup
          label="Sign-up"
          hint="Applied by the server on every registration, and published to the sign-up form."
        >
          <div className="flex flex-col gap-2 pt-1">
            <Checkbox
              label="Allow self-service registration"
              checked={openRegistration}
              onChange={(event) => setOpenRegistration(event.target.checked)}
            />
            <Checkbox
              label="Require email verification before sign-in"
              checked={requireVerification}
              onChange={(event) => setRequireVerification(event.target.checked)}
            />
          </div>
        </FieldGroup>
        <FieldGroup
          label="Self-selectable roles"
          hint="Which roles the sign-up form offers. Registration with any other role is refused with a 403."
        >
          <div className="flex flex-col gap-2 pt-1">
            {REGISTRABLE_ROLES.map((role) => (
              <Checkbox
                key={role}
                label={ROLE_LABELS[role]}
                checked={allowedRoles.includes(role)}
                onChange={(event) => toggleRole(role, event.target.checked)}
              />
            ))}
          </div>
        </FieldGroup>
        {allowedRoles.length === 0 ? (
          <div className="md:col-span-2">
            <FormNotice tone="danger">
              With no self-selectable role, self-service registration cannot complete at all. Turn
              off open registration instead if that is what you mean.
            </FormNotice>
          </div>
        ) : null}
      </CardBody>
      <CardFooter>
        <Button
          variant="primary"
          loading={update.isPending}
          onClick={() =>
            update.mutate(
              {
                registration: {
                  open_registration: openRegistration,
                  require_email_verification: requireVerification,
                  allowed_roles: allowedRoles,
                },
              },
              { onSuccess: () => toast.success('Registration settings saved') },
            )
          }
        >
          Save registration settings
        </Button>
      </CardFooter>
    </Card>
  );
}

/**
 * CAPTCHA configuration, with the activation self-test the server demands.
 *
 * Turning the challenge on — or moving its provider, site key or secret while
 * it is on — makes register *and login* require a token from every account,
 * this administrator included. So `PUT /api/admin/settings` refuses such a
 * patch unless it carries a `captcha_token` the **new** configuration verifies
 * (`400 CAPTCHA_SELF_TEST_FAILED`), and this card is where that token is
 * minted: the widget below is rendered from the values in the form, not from
 * the stored ones, so solving it proves the site key, the secret and the vendor
 * script all work together before anything is saved (ferrum-nexus#252).
 *
 * The challenge is frozen when "Test this CAPTCHA configuration" is pressed, so
 * typing in the site-key field does not re-render the vendor's widget on every
 * keystroke; editing either field afterwards drops the token and asks again.
 * Vendor tokens are single-use, so that button stays on screen until one has
 * been solved, and a failed save drops the spent token rather than offering it
 * again.
 *
 * Moving to another vendor while a secret is stored also requires typing one,
 * even with CAPTCHA off: the stored one belongs to the previous vendor, and the
 * server refuses to replay it against another.
 *
 * Exported for its test.
 */
export function CaptchaCard({ settings }: { settings: AdminSettingsResponse }): ReactElement {
  const update = useUpdateAdminSettings();
  const toast = useToast();
  // This card is super_admin-only; the Registration card below it is not.
  const { canSuperAdmin } = useAuth();
  const [enabled, setEnabled] = useState(settings.captcha.enabled);
  const [provider, setProvider] = useState<CaptchaProvider>(settings.captcha.provider);
  const [siteKey, setSiteKey] = useState(settings.captcha.site_key ?? '');
  const [secretKey, setSecretKey] = useState('');
  /** The configuration the rendered widget belongs to; `null` before it is asked for. */
  const [challenge, setChallenge] = useState<PendingChallenge | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const onToken = useCallback((value: string | null) => setToken(value), []);

  const trimmedSiteKey = siteKey.trim();
  const trimmedSecretKey = secretKey.trim();
  // Trimmed on both sides of the comparison, as the server trims both: a stored
  // key with stray whitespace (reachable only from a legacy or direct-database
  // write) must not make this card ask for a challenge the server would not.
  const storedSiteKey = settings.captcha.site_key?.trim() ?? '';
  // The stored secret was issued by the stored provider, so the server refuses
  // a move to another vendor that does not bring its own secret rather than
  // replaying the old one there — with CAPTCHA off too, because the next
  // activation would replay it.
  const secretStored = settings.captcha.secret_set || settings.captcha.secret_unreadable;
  const providerChangeNeedsSecret =
    (enabled || (secretStored && provider !== 'none')) &&
    provider !== settings.captcha.provider &&
    trimmedSecretKey === '';
  const captchaIncomplete =
    enabled &&
    (provider === 'none' || !trimmedSiteKey || (!secretKey.trim() && !settings.captcha.secret_set));
  // The same four conditions the server checks before it demands a self-test.
  const selfTestRequired =
    enabled &&
    (!settings.captcha.enabled ||
      provider !== settings.captcha.provider ||
      trimmedSiteKey !== storedSiteKey ||
      trimmedSecretKey !== '');
  const challengeCurrent =
    challenge !== null && challenge.provider === provider && challenge.siteKey === trimmedSiteKey;
  // A token minted for a configuration the form has since moved away from would
  // be rejected by the server, so it is not offered to it.
  const provenToken = challengeCurrent ? token : null;
  const canSelfTest =
    canSuperAdmin && selfTestRequired && !captchaIncomplete && !providerChangeNeedsSecret;

  /** Freeze the values the widget below is rendered from, and drop any old token. */
  const startSelfTest = (): void => {
    setToken(null);
    setChallenge((previous) => ({
      provider,
      siteKey: trimmedSiteKey,
      attempt: (previous?.attempt ?? 0) + 1,
    }));
  };

  /**
   * Forget the solved challenge.
   *
   * Vendor tokens are single-use, so a save that reached the self-test and then
   * failed for any other reason — a validation error elsewhere in the patch, a
   * `CONFLICT`, a transient database fault — has already spent this one.
   * Keeping it would let the next Save resend a burnt token and come back with
   * "the provider rejected the challenge", which reads as "your keys are
   * wrong" about a configuration that may be perfectly correct.
   */
  const forgetChallenge = (): void => {
    setToken(null);
    setChallenge(null);
  };

  return (
    <Card>
      <CardHeader
        icon="shield"
        title="CAPTCHA"
        description="Applied to sign-in and registration. The secret key is stored AES-256-GCM encrypted and never returned."
        actions={
          settings.captcha.enabled ? (
            <Badge tone="success" dot>
              Enabled
            </Badge>
          ) : (
            <Badge dot>Off</Badge>
          )
        }
      />
      <CardBody className="grid gap-5 md:grid-cols-2">
        {settings.captcha.enforcement === 'disabled' ? (
          <div className="md:col-span-2">
            <FormNotice tone="warning">
              {`This server runs with NEXUS_CAPTCHA_ENFORCEMENT=disabled, so sign-in and registration accept every request whatever this card says. It is the break-glass setting for a portal locked out by a CAPTCHA it cannot verify: fix the configuration here, then remove that variable from the server environment and restart. Sessions created meanwhile are recorded in the audit log with captcha_bypassed: true.`}
            </FormNotice>
          </div>
        ) : null}
        <div className="md:col-span-2">
          <Checkbox
            label="Require a CAPTCHA challenge"
            checked={enabled}
            disabled={!canSuperAdmin}
            onChange={(event) => setEnabled(event.target.checked)}
          />
        </div>
        <LabeledSelect<CaptchaProvider>
          label="Provider"
          value={provider}
          disabled={!canSuperAdmin}
          onValueChange={setProvider}
          options={CAPTCHA_PROVIDERS.map((option) => ({ ...option }))}
        />
        <LabeledInput
          label="Site key"
          value={siteKey}
          disabled={!canSuperAdmin}
          onChange={(event) => setSiteKey(event.target.value)}
        />
        <LabeledInput
          className="md:col-span-2"
          label="Secret key"
          type="password"
          autoComplete="off"
          placeholder={settings.captcha.secret_set ? '•••••••• (stored)' : 'Not set'}
          value={secretKey}
          disabled={!canSuperAdmin}
          onChange={(event) => setSecretKey(event.target.value)}
          hint="Leave blank to keep the stored value. A new provider needs its own."
        />
        {captchaIncomplete ? (
          <div className="md:col-span-2">
            <FormNotice tone="danger">
              Choose a provider and enter a site key and secret key before enabling CAPTCHA.
            </FormNotice>
          </div>
        ) : null}
        {!captchaIncomplete && providerChangeNeedsSecret ? (
          <div className="md:col-span-2">
            <FormNotice tone="danger">
              Enter the secret key for the new provider. The stored one is not reused after a
              provider change, so it is never sent to another vendor.
            </FormNotice>
          </div>
        ) : null}
        {canSelfTest ? (
          <div className="flex flex-col gap-3 rounded-md border border-border bg-inset p-4 md:col-span-2">
            <p className="text-sm leading-relaxed text-fg-muted">
              This change makes every sign-in require a challenge, including yours. Solve one with
              the configuration above and the portal will save it only if the vendor accepts the
              answer.
            </p>
            {challenge !== null && challengeCurrent && provider !== 'none' ? (
              <CaptchaWidget
                key={challenge.attempt}
                config={{ enabled: true, provider, site_key: trimmedSiteKey }}
                onToken={onToken}
                failureNote={CAPTCHA_SELF_TEST_LOAD_FAILURE}
              />
            ) : null}
            {provenToken === null ? (
              <div>
                <Button onClick={startSelfTest}>Test this CAPTCHA configuration</Button>
              </div>
            ) : (
              <p className="flex items-center gap-1.5 text-sm text-success" role="status">
                <Icon name="check" className="h-4 w-4" />
                Challenge solved. Save to apply this configuration.
              </p>
            )}
          </div>
        ) : null}
      </CardBody>
      <CardFooter>
        {canSuperAdmin ? (
          <Button
            variant="primary"
            loading={update.isPending}
            disabled={
              captchaIncomplete ||
              providerChangeNeedsSecret ||
              (selfTestRequired && provenToken === null)
            }
            onClick={() =>
              update.mutate(
                {
                  captcha: {
                    enabled,
                    provider,
                    site_key: trimmedSiteKey || null,
                    // Trimmed, so a field holding only whitespace keeps the
                    // stored secret instead of being sent as an empty one,
                    // which the server reads as "enabled with no usable
                    // secret" and refuses.
                    ...(trimmedSecretKey ? { secret_key: trimmedSecretKey } : {}),
                    ...(provenToken ? { captcha_token: provenToken } : {}),
                  },
                },
                {
                  onSuccess: () => {
                    setSecretKey('');
                    forgetChallenge();
                    toast.success('CAPTCHA settings saved');
                  },
                  // The self-test runs before anything is written, so a save
                  // that failed afterwards has spent this token either way.
                  onError: forgetChallenge,
                },
              )
            }
          >
            Save CAPTCHA settings
          </Button>
        ) : (
          <SuperAdminOnlyNotice what="the CAPTCHA settings" />
        )}
      </CardFooter>
    </Card>
  );
}

function CaptchaTab({ settings }: { settings: AdminSettingsResponse }): ReactElement {
  return (
    <div className="flex flex-col gap-6">
      <CaptchaCard settings={settings} />
      <RegistrationCard settings={settings} />
    </div>
  );
}

function EmailTab({ settings }: { settings: AdminSettingsResponse }): ReactElement {
  const update = useUpdateAdminSettings();
  const smtpTest = useSmtpTest();
  const toast = useToast();
  // The SMTP fields are super_admin-only. "Send test email" is not — it changes
  // nothing, and an admin diagnosing a delivery problem needs it — but only a
  // super_admin may aim it at an address other than their own (the server
  // refuses an admin that tries), so the recipient field is theirs alone.
  const { canSuperAdmin } = useAuth();
  const [host, setHost] = useState(settings.smtp.host ?? '');
  const [port, setPort] = useState(String(settings.smtp.port));
  const [secure, setSecure] = useState(settings.smtp.secure);
  const [username, setUsername] = useState(settings.smtp.username ?? '');
  const [password, setPassword] = useState('');
  const [fromAddress, setFromAddress] = useState(settings.smtp.from_address ?? '');
  const [testTo, setTestTo] = useState('');

  return (
    <div className="flex flex-col gap-5">
      <Card>
        <CardHeader
          icon="mail"
          title="Email delivery"
          description="Transactional mail is queued in the outbox and sent by the worker; the password is stored encrypted."
          actions={
            settings.smtp.host ? (
              <Badge tone="success" dot>
                Relay configured
              </Badge>
            ) : (
              <Badge tone="warning" dot>
                No relay
              </Badge>
            )
          }
        />
        <CardBody className="grid gap-5 md:grid-cols-2">
          <LabeledInput
            label="SMTP host"
            placeholder="smtp.example.com"
            value={host}
            disabled={!canSuperAdmin}
            onChange={(e) => setHost(e.target.value)}
          />
          <LabeledInput
            label="Port"
            type="number"
            min={1}
            max={65535}
            value={port}
            disabled={!canSuperAdmin}
            onChange={(event) => setPort(event.target.value)}
          />
          <LabeledInput
            label="Username"
            autoComplete="off"
            value={username}
            disabled={!canSuperAdmin}
            onChange={(event) => setUsername(event.target.value)}
          />
          <LabeledInput
            label="Password"
            type="password"
            autoComplete="off"
            placeholder={settings.smtp.password_set ? '•••••••• (stored)' : 'Not set'}
            value={password}
            disabled={!canSuperAdmin}
            onChange={(event) => setPassword(event.target.value)}
            hint="Leave blank to keep the stored value."
          />
          <LabeledInput
            label="From address"
            type="email"
            placeholder="Portal <no-reply@example.com>"
            value={fromAddress}
            disabled={!canSuperAdmin}
            onChange={(event) => setFromAddress(event.target.value)}
            hint="One address. Leave blank to use the deployment default."
          />
          <div className="flex items-center pt-1 md:pt-7">
            <Checkbox
              label="Use TLS (implicit)"
              description="Port 465 style. Leave off for STARTTLS on 587."
              checked={secure}
              disabled={!canSuperAdmin}
              onChange={(event) => setSecure(event.target.checked)}
            />
          </div>
        </CardBody>
        <CardFooter>
          {canSuperAdmin ? (
            <Button
              variant="primary"
              loading={update.isPending}
              onClick={() => {
                // The whole field, so `25e1` is port 250 rather than 25
                // (issue #597). A blank field keeps the STARTTLS default.
                const parsedPort = port.trim() === '' ? 587 : parseWholeNumber(port);
                if (parsedPort === null || parsedPort < 1 || parsedPort > 65_535) {
                  toast.error(
                    'Invalid port',
                    'The SMTP port must be a whole number from 1 to 65535.',
                  );
                  return;
                }
                update.mutate(
                  {
                    smtp: {
                      host: host.trim() || null,
                      port: parsedPort,
                      secure,
                      username: username.trim() || null,
                      from_address: fromAddress.trim() || null,
                      ...(password ? { password } : {}),
                    },
                  },
                  {
                    onSuccess: () => {
                      setPassword('');
                      toast.success('Email settings saved');
                    },
                  },
                );
              }}
            >
              Save email settings
            </Button>
          ) : (
            <SuperAdminOnlyNotice what="the SMTP settings" />
          )}
        </CardFooter>
      </Card>

      <Card>
        <CardHeader
          icon="send"
          title="Delivery test"
          description="Sends one message straight through the settings above, up to 10 an hour. Changes nothing, so any administrator may run it."
        />
        <CardBody>
          {canSuperAdmin ? (
            <LabeledInput
              className="max-w-md"
              label="Send a test email to"
              type="email"
              placeholder="Defaults to your own address"
              value={testTo}
              onChange={(event) => setTestTo(event.target.value)}
            />
          ) : (
            <p className="text-sm text-fg-muted">
              The test message goes to your own account address. Only a super admin can send it
              anywhere else.
            </p>
          )}
        </CardBody>
        <CardFooter>
          <Button
            variant="secondary"
            loading={smtpTest.isPending}
            onClick={() =>
              smtpTest.mutate(canSuperAdmin && testTo.trim() ? { to_email: testTo.trim() } : {}, {
                onSuccess: (response) => {
                  if (response.ok) toast.success('Test email sent');
                  else toast.error('Test email failed', response.error ?? undefined);
                },
              })
            }
          >
            Send test email
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}

/** @internal Exported for tests. */
export function TemplatesTab(): ReactElement {
  const [key, setKey] = useState<EmailTemplateKey>('verification');
  const query = useEmailTemplate(key);
  const overrides = useEmailTemplates();
  const update = useUpdateEmailTemplate();
  const reset = useResetEmailTemplate();
  const toast = useToast();
  const [confirmReset, setConfirmReset] = useState(false);

  const [subject, setSubject] = useState('');
  const [bodyHtml, setBodyHtml] = useState('');
  const [bodyText, setBodyText] = useState('');
  // The template the editor fields were loaded from. The selector moves on
  // its own, so without this a failed load for the newly chosen template
  // left the previous one's content on screen, and Save wrote it under the
  // new key (issue #594).
  const [loadedKey, setLoadedKey] = useState<EmailTemplateKey | null>(null);

  useEffect(() => {
    if (query.data && query.data.template.key === key) {
      setSubject(query.data.template.subject);
      setBodyHtml(query.data.template.body_html);
      setBodyText(query.data.template.body_text);
      setLoadedKey(key);
    }
  }, [query.data, key]);

  const editorReady = query.data !== undefined && loadedKey === key;
  // Only a saved override can be reset; the default is what the editor shows
  // for every other key.
  const overridden = overrides.data?.templates.some((template) => template.key === key) ?? false;
  // The templates that carry a single-use sign-in link are super_admin-only,
  // like the SMTP settings that deliver them; an admin may still read them.
  const { canSuperAdmin } = useAuth();
  const canEdit = canSuperAdmin || !BEARER_EMAIL_TEMPLATE_KEYS.includes(key);

  return (
    <Card>
      <CardHeader
        icon="spec"
        title="Email templates"
        description="Placeholders are interpolated by the email service when the message is enqueued."
      />
      <CardBody className="flex flex-col gap-5">
        <LabeledSelect<EmailTemplateKey>
          className="max-w-md"
          label="Template"
          value={key}
          onValueChange={setKey}
          options={EMAIL_TEMPLATE_KEYS.map((value) => ({
            value,
            label: EMAIL_TEMPLATE_LABELS[value],
          }))}
        />

        {query.isError && !query.data ? (
          <QueryErrorState
            title="Template unavailable"
            description="This template could not be loaded, so it cannot be edited or saved."
            onRetry={() => query.refetch()}
            retrying={query.isFetching}
          />
        ) : !editorReady ? (
          <LoadingPanel />
        ) : (
          <>
            {query.data && query.data.available_variables.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-inset px-3 py-2.5">
                <span className="text-xs font-medium text-fg-subtle">Available variables</span>
                {query.data.available_variables.map((variable) => (
                  <Badge key={variable} mono>
                    {`{{${variable}}}`}
                  </Badge>
                ))}
              </div>
            ) : null}

            <LabeledInput
              label="Subject"
              value={subject}
              disabled={!canEdit}
              onChange={(event) => setSubject(event.target.value)}
            />
            <LabeledTextarea
              label="HTML body"
              mono
              rows={10}
              value={bodyHtml}
              disabled={!canEdit}
              onChange={(event) => setBodyHtml(event.target.value)}
            />
            <LabeledTextarea
              label="Plain-text body"
              mono
              rows={6}
              value={bodyText}
              disabled={!canEdit}
              onChange={(event) => setBodyText(event.target.value)}
            />
          </>
        )}
      </CardBody>
      <CardFooter>
        {canEdit ? (
          <>
            <Button
              variant="primary"
              loading={update.isPending}
              disabled={!editorReady}
              onClick={() => {
                if (!editorReady) return;
                update.mutate(
                  { key, body: { subject, body_html: bodyHtml, body_text: bodyText } },
                  { onSuccess: () => toast.success('Template saved') },
                );
              }}
            >
              Save template
            </Button>
            <Button
              variant="secondary"
              disabled={!editorReady || !overridden || update.isPending}
              onClick={() => setConfirmReset(true)}
            >
              Reset to default
            </Button>
          </>
        ) : (
          <SuperAdminOnlyNotice what={`the ${EMAIL_TEMPLATE_LABELS[key]} template`} />
        )}
      </CardFooter>
      <ConfirmDialog
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title="Reset template"
        description={`The saved ${EMAIL_TEMPLATE_LABELS[key]} template is deleted and the built-in default is sent again.`}
        confirmLabel="Reset"
        danger
        loading={reset.isPending}
        onConfirm={() =>
          reset.mutate(key, {
            onSuccess: () => {
              setConfirmReset(false);
              toast.success('Template reset to the default');
            },
          })
        }
      />
    </Card>
  );
}

function SettingsTabs(): ReactElement {
  const query = useAdminSettings();
  const [tab, setTab] = useState('branding');

  if (query.isLoading) return <LoadingPanel label="Loading settings" />;
  if (query.isError || !query.data) {
    return (
      <QueryErrorState
        title="Settings unavailable"
        description="Portal settings could not be loaded."
        onRetry={() => query.refetch()}
        retrying={query.isFetching}
      />
    );
  }
  const settings = query.data;

  return (
    <Tabs
      value={tab}
      onValueChange={setTab}
      tabs={[
        { value: 'branding', label: 'Branding', content: <BrandingTab settings={settings} /> },
        { value: 'gateway', label: 'Gateway', content: <GatewayTab settings={settings} /> },
        { value: 'captcha', label: 'CAPTCHA', content: <CaptchaTab settings={settings} /> },
        { value: 'sso', label: 'Single sign-on', content: <SsoTab /> },
        { value: 'email', label: 'Email', content: <EmailTab settings={settings} /> },
        { value: 'templates', label: 'Templates', content: <TemplatesTab /> },
      ]}
    />
  );
}

/** Portal configuration: branding, gateway, CAPTCHA, single sign-on, email and templates. */
export function AdminSettingsPage(): ReactElement {
  return (
    <RoleGuard minRole="admin">
      <PageHeader
        title="Settings"
        description="Portal-wide configuration. Encrypted values are write-only and never returned by the API."
      />
      <SettingsTabs />
    </RoleGuard>
  );
}
