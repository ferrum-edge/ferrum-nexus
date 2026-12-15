import type { SsoAdminSettingsResponse } from '@ferrum-nexus/shared';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearClients, renderPage } from '../../../../test/helpers';
import { adminApi } from '../../../lib/api';
import { SsoTab } from './SsoTab';

vi.mock('../../../stores/auth', () => ({ useAuth: () => ({ canSuperAdmin: true }) }));

afterEach(() => {
  cleanup();
  clearClients();
  vi.restoreAllMocks();
});

function settings(policy: string, providers: string): SsoAdminSettingsResponse {
  return {
    policy: 'local_and_sso',
    allowed_email_domains: [],
    deprovision_on_access_loss: false,
    break_glass_local_login: false,
    providers: [],
    shadowed_provider_ids: [],
    revision: { policy, providers },
  };
}

describe('<SsoTab>', () => {
  it('sends the revision each card was loaded from, and the saved one next (#818)', async () => {
    vi.spyOn(adminApi, 'getSso').mockResolvedValue(settings('policy-1', 'providers-1'));
    const update = vi
      .spyOn(adminApi, 'updateSso')
      .mockResolvedValueOnce(settings('policy-1', 'providers-2'))
      // The policy save's response reveals another administrator's change:
      // their domain, and a providers revision this page's drafts never saw.
      .mockResolvedValueOnce({
        ...settings('policy-2', 'providers-9'),
        allowed_email_domains: ['other.example'],
      })
      .mockResolvedValue(settings('policy-3', 'providers-9'));
    renderPage(<SsoTab />);

    const saveProviders = await screen.findByRole('button', { name: 'Save providers' });
    fireEvent.click(saveProviders);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[0]).toMatchObject({
      providers: [],
      expected_revision: { providers: 'providers-1' },
    });
    await waitFor(() => expect(saveProviders).not.toBeDisabled());

    const savePolicy = screen.getByRole('button', { name: 'Save sign-in policy' });
    fireEvent.click(savePolicy);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1]?.[0]).toEqual({
      policy: 'local_and_sso',
      allowed_email_domains: [],
      deprovision_on_access_loss: false,
      expected_revision: { policy: 'policy-1' },
    });
    await waitFor(() => expect(savePolicy).not.toBeDisabled());

    // The providers card keeps the revision of its own drafts, not the newer
    // one the policy save put in the shared query.
    fireEvent.click(saveProviders);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(3));
    expect(update.mock.calls[2]?.[0]).toMatchObject({
      expected_revision: { providers: 'providers-2' },
    });

    // The policy card took its fields and revision from its save's response.
    fireEvent.click(savePolicy);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(4));
    expect(update.mock.calls[3]?.[0]).toMatchObject({
      allowed_email_domains: ['other.example'],
      expected_revision: { policy: 'policy-2' },
    });
  });

  it('keeps a policy edit made while its save was in flight (#818)', async () => {
    vi.spyOn(adminApi, 'getSso').mockResolvedValue(settings('policy-1', 'providers-1'));
    let answer: (value: SsoAdminSettingsResponse) => void = () => undefined;
    vi.spyOn(adminApi, 'updateSso').mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    renderPage(<SsoTab />);

    fireEvent.click(await screen.findByRole('button', { name: 'Save sign-in policy' }));
    await waitFor(() => expect(adminApi.updateSso).toHaveBeenCalledTimes(1));
    const domains = screen.getByLabelText('Allowed email domains');
    fireEvent.change(domains, { target: { value: 'typed.example' } });
    answer({ ...settings('policy-2', 'providers-1'), allowed_email_domains: ['other.example'] });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save sign-in policy' })).not.toBeDisabled(),
    );
    expect(domains).toHaveValue('typed.example');

    // The edit is kept with the revision it was based on, so its save is
    // checked against what this page last showed, not the newer settings.
    fireEvent.click(screen.getByRole('button', { name: 'Save sign-in policy' }));
    await waitFor(() => expect(adminApi.updateSso).toHaveBeenCalledTimes(2));
    expect(vi.mocked(adminApi.updateSso).mock.calls[1]?.[0]).toMatchObject({
      allowed_email_domains: ['typed.example'],
      expected_revision: { policy: 'policy-1' },
    });
  });

  it('reports a failed first load with a retry instead of spinning forever', async () => {
    vi.spyOn(adminApi, 'getSso').mockRejectedValue(new Error('Bad gateway'));
    renderPage(<SsoTab />);

    expect(await screen.findByText('Single sign-on settings unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Loading single sign-on')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(adminApi.getSso).toHaveBeenCalledTimes(2));
  });
});
