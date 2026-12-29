/**
 * The repair button through a repair that outlasts a health refresh.
 *
 * The server publishes the orphans a repair found before it has repaired them.
 * A refresh in between replaces the sampled-check note with the warning card,
 * whose own button must not offer a second repair next to the running one.
 */

import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  EdgeHealthResponse,
  EdgeReconciliationHealth,
  RepairGatewayReferencesResponse,
} from '@ferrum-nexus/shared';
import { clearClients, deferred, renderPage } from '../../../test/helpers';
import { queryKeys } from '../../hooks/keys';
import { adminApi, healthApi } from '../../lib/api';
import { GatewayReconciliationCard, SampledReferencesNote } from './AdminSettingsPage';

vi.mock('@tanstack/react-router', async () => {
  const { TestLink } = await import('../../../test/helpers');
  return { Link: TestLink };
});
vi.mock('../../stores/auth', () => ({ useAuth: () => ({ canSuperAdmin: true }) }));

const SAMPLED: EdgeReconciliationHealth = {
  status: 'ok',
  checked_at: '2026-11-10T12:00:00.000Z',
  orphaned_consumers: 0,
  orphaned_proxies: 0,
  awaiting_restore: 0,
  complete: false,
};

afterEach(() => {
  cleanup();
  clearClients();
  vi.restoreAllMocks();
});

it('keeps the repair pending when the note gives way to the warning card', async () => {
  let reconciliation = SAMPLED;
  vi.spyOn(healthApi, 'edge').mockImplementation(
    async () => ({ reconciliation }) as EdgeHealthResponse,
  );
  const repair = deferred<RepairGatewayReferencesResponse>();
  vi.spyOn(adminApi, 'repairGatewayReferences').mockReturnValue(repair.promise);
  const { client } = renderPage(
    <>
      <GatewayReconciliationCard />
      <SampledReferencesNote />
    </>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Check and repair all' }));

  reconciliation = { ...SAMPLED, status: 'orphaned', orphaned_consumers: 2, complete: true };
  await act(async () => {
    await client.invalidateQueries({ queryKey: queryKeys.edgeHealth });
  });
  // The spinner adds “Loading” to the name of a pending button.
  const button = await screen.findByRole('button', { name: /Repair all$/ });
  expect(screen.queryByRole('button', { name: /Check and repair all$/ })).not.toBeInTheDocument();
  expect(button).toBeDisabled();
  fireEvent.click(button);

  await act(async () => {
    repair.resolve({
      report: {
        status: 'orphaned',
        checked_at: SAMPLED.checked_at ?? '',
        namespace: 'nexus',
        consumers: { checked: 3, orphaned: 2, complete: true },
        proxies: { checked: 0, orphaned: 0, complete: true },
        orphaned_consumers: [],
        orphaned_proxies: [],
        awaiting_restore: 0,
        error: null,
      },
      consumers: [],
      apis: [],
    });
  });
  await waitFor(() => expect(button).toBeEnabled());
  expect(adminApi.repairGatewayReferences).toHaveBeenCalledTimes(1);
});
