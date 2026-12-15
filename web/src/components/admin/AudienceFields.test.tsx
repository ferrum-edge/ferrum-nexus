import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Organization } from '@ferrum-nexus/shared';
import { organizationsApi } from '../../lib/api';
import {
  AudienceFields,
  EVERYONE,
  audienceFrom,
  audienceReady,
  type AudienceDraft,
} from './AudienceFields';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('filtered audience organization selector', () => {
  it('searches and selects an organization beyond the first page', async () => {
    const late: Organization = {
      id: 'org-201',
      name: 'Zeta 201',
      description: null,
      created_at: '2026-09-07T12:00:00.000Z',
      updated_at: '2026-09-07T12:00:00.000Z',
    };
    const list = vi.spyOn(organizationsApi, 'list').mockImplementation(async (query = {}) => ({
      items: query.q === late.name ? [late] : [],
      total: query.q === late.name ? 1 : 0,
    }));
    const value: AudienceDraft = { ...EVERYONE, scope: 'filtered' };
    const onChange = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <AudienceFields value={value} onChange={onChange} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Organization' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search Organization' }), {
      target: { value: late.name },
    });
    fireEvent.click(await screen.findByRole('option', { name: late.name }));
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(expect.objectContaining({ q: late.name })),
    );
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: late.id, orgName: late.name }),
    );
  });
});

describe('filtered audience that narrows nothing', () => {
  it('cannot be sent, and says to choose a filter or Everyone', () => {
    const value: AudienceDraft = { ...EVERYONE, scope: 'filtered' };
    expect(audienceReady(value)).toBe(false);
    expect(audienceReady({ ...value, roles: [] })).toBe(false);
    expect(audienceReady({ ...value, roles: ['client'] })).toBe(true);
    const everyRole = ['client', 'provider', 'admin', 'super_admin'] as const;
    expect(audienceReady({ ...value, roles: everyRole })).toBe(false);
    expect(audienceReady({ ...value, roles: everyRole, orgId: 'org-1', orgName: 'Org' })).toBe(
      true,
    );
    expect(audienceReady({ ...value, status: 'disabled' })).toBe(true);
    expect(audienceReady({ ...value, orgId: 'org-1', orgName: 'Org' })).toBe(true);
    expect(audienceReady(EVERYONE)).toBe(true);

    vi.spyOn(organizationsApi, 'list').mockResolvedValue({ items: [], total: 0 });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <AudienceFields value={value} onChange={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(
      screen.getByText(/Choose some roles \(not every one\), an organization or disabled/),
    ).toBeTruthy();

    rerender(
      <QueryClientProvider client={client}>
        <AudienceFields value={{ ...value, roles: ['client'] }} onChange={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(
      screen.queryByText(/Choose some roles \(not every one\), an organization or disabled/),
    ).toBeNull();
  });

  it('sends only the fields of its scope', () => {
    expect(audienceFrom(EVERYONE)).toEqual({ scope: 'all' });
    expect(
      audienceFrom({ ...EVERYONE, scope: 'filtered', roles: ['admin'], orgId: 'org-1' }),
    ).toEqual({ scope: 'filtered', status: 'active', roles: ['admin'], org_id: 'org-1' });
    expect(
      audienceFrom({
        ...EVERYONE,
        scope: 'explicit',
        roles: ['admin'],
        recipients: [{ id: 'u-1', label: 'One' }],
      }),
    ).toEqual({ scope: 'explicit', user_ids: ['u-1'] });
  });
});
