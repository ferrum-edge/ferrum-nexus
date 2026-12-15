/**
 * The audience selector shared by the mass-email composer and the god-mode
 * broadcast panel.
 *
 * Both endpoints take the same {@link MassEmailAudience}, and the server has
 * always accepted several roles at once, an organization filter, a status and
 * an explicit list of recipients. The two composers used to emit exactly one
 * shape — `{ scope: 'filtered', roles: [oneRole], status: 'active' }` — with
 * two consequences worth spelling out:
 *
 * - the "Administrator" option meant `roles: ['admin']`, which does not match
 *   `super_admin`, so the audience an operator reaches for in an incident
 *   silently skipped the most privileged accounts;
 * - the guide's mandatory pre-send step — send to yourself first, with an
 *   explicit audience of one — was impossible, and organizations were
 *   unaddressable.
 *
 * Roles are therefore a multi-select with an "all administrative roles"
 * shortcut, and the `explicit` scope is a real recipient list.
 */

import { useState, type ReactElement } from 'react';
import {
  audienceFilterNarrows,
  ELEVATED_ROLES,
  ROLE_LABELS,
  ROLE_ORDER,
  type MassEmailAudience,
  type Role,
  type UserStatus,
} from '@ferrum-nexus/shared';
import { cn } from '../../lib/cn';
import { useUsers } from '../../hooks/useUsers';
import { organizationsApi } from '../../lib/api';
import { queryKeys } from '../../hooks/keys';
import { AsyncSelect } from '../ui/AsyncSelect';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { Checkbox, Field, FieldGroup, Input } from '../ui/Input';
import type { SelectOption } from '../ui/Select';

/**
 * Sentinel for "no organization filter". A select item's value may not be the
 * empty string, so the unfiltered choice needs a value of its own.
 */
const ANY_ORG = '__any__';

/** One named recipient of an `explicit` audience. */
export interface RecipientChoice {
  id: string;
  label: string;
}

/** Everything the composer needs to build a {@link MassEmailAudience}. */
export interface AudienceDraft {
  scope: MassEmailAudience['scope'];
  roles: readonly Role[];
  status: UserStatus;
  orgId: string | null;
  /** Name of {@link AudienceDraft.orgId}, kept so the confirmation can say it. */
  orgName: string | null;
  recipients: readonly RecipientChoice[];
}

/** The default draft: every active account, exactly as before. */
export const EVERYONE: AudienceDraft = {
  scope: 'all',
  roles: [],
  status: 'active',
  orgId: null,
  orgName: null,
  recipients: [],
};

/** Translate the draft into the wire audience. */
export function audienceFrom(draft: AudienceDraft): MassEmailAudience {
  if (draft.scope === 'all') return { scope: 'all' };
  if (draft.scope === 'explicit') {
    return { scope: 'explicit', user_ids: draft.recipients.map((recipient) => recipient.id) };
  }
  return {
    scope: 'filtered',
    status: draft.status,
    // No role checked means "any role", which is what omitting the filter does.
    ...(draft.roles.length > 0 ? { roles: [...draft.roles] } : {}),
    ...(draft.orgId !== null ? { org_id: draft.orgId } : {}),
  };
}

/**
 * False while the draft cannot be sent: an explicit audience with nobody in
 * it, or a filtered one that narrows nothing (the server refuses both).
 */
export function audienceReady(draft: AudienceDraft): boolean {
  if (draft.scope === 'explicit') return draft.recipients.length > 0;
  if (draft.scope === 'filtered') return filterNarrows(draft);
  return true;
}

function filterNarrows(draft: AudienceDraft): boolean {
  return audienceFilterNarrows({
    roles: [...draft.roles],
    status: draft.status,
    ...(draft.orgId !== null ? { org_id: draft.orgId } : {}),
  });
}

/** One line naming the audience, for the confirmation dialog. */
export function describeAudience(draft: AudienceDraft): string {
  if (draft.scope === 'all') return 'every active account';
  if (draft.scope === 'explicit') {
    const names = draft.recipients.map((recipient) => recipient.label).join(', ');
    if (draft.recipients.length === 1) return names;
    return `${draft.recipients.length} accounts (${names})`;
  }
  const labels: string[] = [];
  for (const role of ROLE_ORDER) {
    if (draft.roles.includes(role)) labels.push(ROLE_LABELS[role]);
  }
  const roles = labels.length === 0 ? 'every role' : labels.join(', ');
  const status = draft.status === 'active' ? 'active' : 'disabled';
  const where = draft.orgName ? ` in ${draft.orgName}` : '';
  return `${status} accounts with ${roles}${where}`;
}

/** Spelled out because the omission it warns about is the defect this fixes. */
const ROLE_HINT =
  'Leave every box clear to reach all roles. Administrators are two separate roles — a send ' +
  'aimed at Admin alone does not reach a super admin.';

/** Why a filtered draft that narrows nothing cannot be sent. */
const NARROW_HINT =
  'Choose some roles (not every one), an organization or disabled accounts. To reach every ' +
  'active account, choose Everyone.';

const SCOPES: ReadonlyArray<{
  value: MassEmailAudience['scope'];
  label: string;
  description: string;
}> = [
  { value: 'all', label: 'Everyone', description: 'Every active account, whatever their role.' },
  {
    value: 'filtered',
    label: 'Filtered',
    description: 'Combine roles, status and organization.',
  },
  {
    value: 'explicit',
    label: 'Specific accounts',
    description: 'A list you name, up to 5000 — this is how you send a test to yourself.',
  },
];

/**
 * A native radio, so the group stays keyboard- and test-reachable, dressed as
 * a selectable row so the chosen scope is legible at a glance.
 */
function Radio({
  id,
  name,
  label,
  description,
  checked,
  onSelect,
}: {
  id: string;
  name: string;
  label: string;
  description: string;
  checked: boolean;
  onSelect: () => void;
}): ReactElement {
  return (
    <div
      className={cn(
        'flex items-start gap-2.5 rounded-md border px-3 py-2.5 transition-colors',
        checked
          ? 'border-accent-ring bg-accent-soft'
          : 'border-border bg-surface hover:border-border-strong',
      )}
    >
      <input
        type="radio"
        id={id}
        name={name}
        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
        checked={checked}
        onChange={onSelect}
      />
      <div className="min-w-0">
        <label htmlFor={id} className="cursor-pointer text-sm font-medium text-fg">
          {label}
        </label>
        {/* Muted, not subtle, while selected: the subtle grey drops under 4.5:1
            on the accent tint. */}
        <p className={cn('text-xs', checked ? 'text-fg-muted' : 'text-fg-subtle')}>{description}</p>
      </div>
    </div>
  );
}

/** One chosen recipient of an explicit audience, with the control that drops it. */
function RecipientChip({
  recipient,
  onRemove,
}: {
  recipient: RecipientChoice;
  onRemove: () => void;
}): ReactElement {
  return (
    <li className="flex items-center gap-1 rounded-full border border-border bg-surface py-1 pr-1 pl-3 text-xs text-fg">
      {recipient.label}
      <Button
        size="icon-sm"
        variant="ghost"
        className="h-5 w-5 rounded-full"
        aria-label={`Remove ${recipient.label}`}
        onClick={onRemove}
      >
        <Icon name="x" className="h-3.5 w-3.5" />
      </Button>
    </li>
  );
}

export interface AudienceFieldsProps {
  value: AudienceDraft;
  onChange: (next: AudienceDraft) => void;
  /**
   * The signed-in account, offered as a one-click explicit recipient. Omitted
   * by the broadcast panel, which excludes its sender from every send.
   */
  self?: RecipientChoice | null;
  /** Distinguishes the radio groups when two composers share a page. */
  name?: string;
}

/** Audience controls for `POST /api/admin/mass-email` and the god broadcast. */
export function AudienceFields({
  value,
  onChange,
  self = null,
  name = 'audience',
}: AudienceFieldsProps): ReactElement {
  const [search, setSearch] = useState('');
  const term = search.trim();
  const matches = useUsers(
    { q: term, limit: 10, status: 'active' },
    value.scope === 'explicit' && term.length > 0,
  );
  const chosen = new Set(value.recipients.map((recipient) => recipient.id));

  const toggleRole = (role: Role, checked: boolean): void => {
    onChange({
      ...value,
      roles: ROLE_ORDER.filter((entry) => {
        if (entry === role) return checked;
        return value.roles.includes(entry);
      }),
    });
  };

  const addRecipient = (recipient: RecipientChoice): void => {
    if (chosen.has(recipient.id)) return;
    onChange({ ...value, recipients: [...value.recipients, recipient] });
  };

  const removeRecipient = (id: string): void => {
    onChange({ ...value, recipients: value.recipients.filter((entry) => entry.id !== id) });
  };

  const chooseOrg = (next: string, option: SelectOption): void => {
    if (next === ANY_ORG) {
      onChange({ ...value, orgId: null, orgName: null });
      return;
    }
    onChange({ ...value, orgId: next, orgName: option.label });
  };

  return (
    <div className="flex flex-col gap-4">
      <FieldGroup label="Audience">
        <div className="flex flex-col gap-2">
          {SCOPES.map((scope) => (
            <Radio
              key={scope.value}
              id={`${name}-${scope.value}`}
              name={name}
              label={scope.label}
              description={scope.description}
              checked={value.scope === scope.value}
              onSelect={() => onChange({ ...value, scope: scope.value })}
            />
          ))}
        </div>
      </FieldGroup>

      {value.scope === 'filtered' ? (
        <div className="grid gap-4 rounded-md border border-border bg-inset p-4 md:grid-cols-2">
          <FieldGroup label="Roles" hint={ROLE_HINT}>
            <div className="flex flex-col gap-2">
              {ROLE_ORDER.map((role) => (
                <Checkbox
                  key={role}
                  label={ROLE_LABELS[role]}
                  checked={value.roles.includes(role)}
                  onChange={(event) => toggleRole(role, event.target.checked)}
                />
              ))}
              <div className="pt-1">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onChange({ ...value, roles: [...ELEVATED_ROLES] })}
                >
                  All administrative roles
                </Button>
              </div>
            </div>
          </FieldGroup>
          <FieldGroup label="Account status">
            <div className="flex flex-col gap-2">
              <Radio
                id={`${name}-status-active`}
                name={`${name}-status`}
                label="Active accounts"
                description="The usual choice; an Everyone send never mails a disabled account."
                checked={value.status === 'active'}
                onSelect={() => onChange({ ...value, status: 'active' })}
              />
              <Radio
                id={`${name}-status-disabled`}
                name={`${name}-status`}
                label="Disabled accounts"
                description="Reaches accounts that can no longer sign in."
                checked={value.status === 'disabled'}
                onSelect={() => onChange({ ...value, status: 'disabled' })}
              />
            </div>
          </FieldGroup>
          <AsyncSelect
            className="md:col-span-2"
            label="Organization"
            value={value.orgId ?? ANY_ORG}
            onValueChange={chooseOrg}
            queryKey={queryKeys.organizations.picker}
            fetchPage={({ q, limit, offset }) => organizationsApi.list({ q, limit, offset })}
            toOption={(org) => ({ value: org.id, label: org.name })}
            fixedOptions={[{ value: ANY_ORG, label: 'Every organization' }]}
            selectedLabel={value.orgName ?? undefined}
            searchPlaceholder="Search organizations"
            emptyLabel="No organizations found."
          />
          {filterNarrows(value) ? null : (
            <p className="text-sm text-fg-muted md:col-span-2">{NARROW_HINT}</p>
          )}
        </div>
      ) : null}

      {value.scope === 'explicit' ? (
        <div className="flex flex-col gap-4 rounded-md border border-border bg-inset p-4">
          <Field
            label="Find an account"
            htmlFor={`${name}-recipient-search`}
            hint="Search by name or email, then add each recipient."
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1">
                <Input
                  id={`${name}-recipient-search`}
                  placeholder="Search by name or email"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </span>
              {self ? (
                <Button variant="secondary" onClick={() => addRecipient(self)}>
                  Add myself
                </Button>
              ) : null}
            </div>
          </Field>
          {term.length > 0 ? (
            <ul className="divide-y divide-border overflow-hidden rounded-md border border-border bg-surface">
              {(matches.data?.items ?? []).map((user) => (
                <li
                  key={user.id}
                  className="flex items-center justify-between gap-3 px-3 py-2 transition-colors hover:bg-surface-hover"
                >
                  <span className="min-w-0 truncate text-sm text-fg">
                    {user.display_name} <span className="text-xs text-fg-subtle">{user.email}</span>
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    aria-label={`Add ${user.display_name}`}
                    disabled={chosen.has(user.id)}
                    onClick={() => addRecipient({ id: user.id, label: user.display_name })}
                  >
                    {chosen.has(user.id) ? 'Added' : 'Add'}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          <FieldGroup label="Recipients">
            {value.recipients.length === 0 ? (
              <p className="text-sm text-fg-subtle">Nobody selected yet.</p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {value.recipients.map((recipient) => (
                  <RecipientChip
                    key={recipient.id}
                    recipient={recipient}
                    onRemove={() => removeRecipient(recipient.id)}
                  />
                ))}
              </ul>
            )}
          </FieldGroup>
        </div>
      ) : null}
    </div>
  );
}
