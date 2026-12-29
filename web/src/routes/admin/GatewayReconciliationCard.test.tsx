/**
 * The gateway-reference repair card through the second half of an incident.
 *
 * After "Repair all" the dead proxy ids are cleared but the APIs are still not
 * deployed, and the server keeps the verdict `orphaned` with both orphan counts
 * at zero and `awaiting_restore` above it. The card used to read only the two
 * orphan counts: it showed zeros, kept offering a repair with nothing left to
 * repair, and reported a re-check that found APIs awaiting a restore, and a
 * repair whose rows failed, as successes.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EdgeReconciliationHealth,
  GatewayReconciliationReport,
  RepairGatewayReferencesResponse,
} from '@ferrum-nexus/shared';
import {
  GatewayReconciliationCard,
  SampledReferencesNote,
  recheckToast,
  repairToast,
} from './AdminSettingsPage';

const state = vi.hoisted(() => ({
  reconciliation: null as unknown,
  repairResponse: null as unknown,
  canSuperAdmin: true,
  push: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock('../../hooks/useHealth', () => ({
  useEdgeHealth: () => ({ data: { reconciliation: state.reconciliation } }),
}));
vi.mock('../../hooks/useGatewayReconciliation', () => ({
  useIsGatewayRepairRunning: () => false,
  useReconcileGateway: () => ({ mutate: vi.fn(), isPending: false }),
  useRepairGatewayReferences: () => ({
    isPending: false,
    mutate: (_body: unknown, options: { onSuccess: (response: unknown) => void }) =>
      options.onSuccess(state.repairResponse),
  }),
}));
vi.mock('../../stores/auth', () => ({
  useAuth: () => ({ canSuperAdmin: state.canSuperAdmin }),
}));
vi.mock('../../stores/toast', () => ({
  useToast: () => ({ push: state.push, success: vi.fn(), error: vi.fn() }),
}));

const health = (overrides: Partial<EdgeReconciliationHealth>): EdgeReconciliationHealth => ({
  status: 'orphaned',
  checked_at: '2026-11-10T12:00:00.000Z',
  orphaned_consumers: 0,
  orphaned_proxies: 0,
  awaiting_restore: 0,
  complete: true,
  ...overrides,
});

const report = (overrides: Partial<GatewayReconciliationReport>): GatewayReconciliationReport => ({
  status: 'orphaned',
  checked_at: '2026-11-10T12:00:00.000Z',
  namespace: 'nexus',
  consumers: { checked: 3, orphaned: 0, complete: true },
  proxies: { checked: 2, orphaned: 0, complete: true },
  orphaned_consumers: [],
  orphaned_proxies: [],
  awaiting_restore: 0,
  error: null,
  ...overrides,
});

beforeEach(() => {
  state.reconciliation = null;
  state.repairResponse = null;
  state.canSuperAdmin = true;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('GatewayReconciliationCard', () => {
  it('counts the APIs awaiting a restore and points at them once nothing is left to repair', () => {
    state.reconciliation = health({ awaiting_restore: 2 });
    render(<GatewayReconciliationCard />);

    expect(screen.getByText('APIs awaiting a restore').previousElementSibling).toHaveTextContent(
      '2',
    );
    expect(screen.queryByRole('button', { name: 'Repair all' })).not.toBeInTheDocument();
    expect(screen.getByText('Find the APIs to restore').closest('a')).toHaveAttribute(
      'href',
      '/admin/apis',
    );
    expect(screen.getByText(/rebuilds it with “Restore gateway deployment”/)).toBeInTheDocument();
  });

  it('offers the repair while orphaned references remain', () => {
    state.reconciliation = health({ orphaned_consumers: 1, awaiting_restore: 1 });
    render(<GatewayReconciliationCard />);

    expect(screen.getByRole('button', { name: 'Repair all' })).toBeInTheDocument();
    expect(screen.queryByText('Find the APIs to restore')).not.toBeInTheDocument();
  });

  it('says that the counts are partial when the check stopped at its limit', () => {
    state.reconciliation = health({ orphaned_consumers: 200, complete: false });
    const { unmount } = render(<GatewayReconciliationCard />);
    expect(screen.getByText(/there may be orphans it missed/)).toBeInTheDocument();
    unmount();

    state.reconciliation = health({ orphaned_consumers: 200 });
    render(<GatewayReconciliationCard />);
    expect(screen.queryByText(/there may be orphans it missed/)).not.toBeInTheDocument();
  });

  it('does not warn about a check that found no orphan, partial or not', () => {
    for (const complete of [true, false]) {
      state.reconciliation = health({ status: 'ok', complete });
      const { container, unmount } = render(<GatewayReconciliationCard />);
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it('offers the repair next to the restores when the check was partial', () => {
    state.reconciliation = health({ awaiting_restore: 1, complete: false });
    render(<GatewayReconciliationCard />);
    expect(screen.getByRole('button', { name: 'Repair all' })).toBeInTheDocument();
    expect(screen.getByText('Find the APIs to restore')).toBeInTheDocument();
  });

  it('reports a repair with a failed row as an error', () => {
    state.reconciliation = health({ orphaned_consumers: 2 });
    state.repairResponse = {
      report: report({}),
      consumers: [
        {
          user_id: 'u1',
          application_id: null,
          previous_ferrum_consumer_id: 'old-1',
          ferrum_consumer_id: 'new-1',
          credentials_requiring_reissue: 1,
          restored_groups: 1,
          error: null,
        },
        {
          user_id: 'u2',
          application_id: 'app-1',
          previous_ferrum_consumer_id: 'old-2',
          ferrum_consumer_id: null,
          credentials_requiring_reissue: 0,
          restored_groups: 0,
          error: 'gateway refused the consumer',
        },
      ],
      apis: [],
    } satisfies RepairGatewayReferencesResponse;
    render(<GatewayReconciliationCard />);

    fireEvent.click(screen.getByRole('button', { name: 'Repair all' }));
    expect(state.push).toHaveBeenCalledWith(
      '1 gateway reference(s) could not be repaired',
      expect.objectContaining({
        variant: 'error',
        description: expect.stringContaining('gateway refused the consumer'),
      }),
    );
  });
});

describe('SampledReferencesNote', () => {
  it('offers the full check when a partial one found no orphan', () => {
    state.reconciliation = health({ status: 'ok', complete: false });
    state.repairResponse = {
      report: report({ status: 'ok' }),
      consumers: [],
      apis: [],
    } satisfies RepairGatewayReferencesResponse;
    render(<SampledReferencesNote />);
    expect(screen.getByText(/No orphans found in the sample/)).toBeInTheDocument();
    expect(screen.getByText(/can change the gateway/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Check and repair all' }));
    expect(state.push).toHaveBeenCalledWith(
      'Every stored gateway reference is live',
      expect.objectContaining({ variant: 'success' }),
    );
  });

  it('keeps the action from an admin who may not run it', () => {
    state.canSuperAdmin = false;
    state.reconciliation = health({ status: 'ok', complete: false });
    render(<SampledReferencesNote />);
    expect(screen.getByText(/No orphans found in the sample/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('is silent after a complete check, and next to the warning card', () => {
    for (const shown of [health({ status: 'ok' }), health({ complete: false })]) {
      state.reconciliation = shown;
      const { container, unmount } = render(<SampledReferencesNote />);
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });
});

describe('repairToast', () => {
  it('is a success only when every row was repaired', () => {
    const toast = repairToast({
      report: report({}),
      consumers: [],
      apis: [
        { api_id: 'a1', previous_ferrum_proxy_id: 'p1', flagged: true, error: null },
        // A proxy that came back before the flag is left alone, not a failure.
        { api_id: 'a2', previous_ferrum_proxy_id: 'p2', flagged: false, error: null },
      ],
    });
    expect(toast.variant).toBe('success');
    expect(toast.description).toContain('1 API(s) marked for a gateway restore');
  });

  it('is an error when an API could not be flagged', () => {
    const toast = repairToast({
      report: report({}),
      consumers: [],
      apis: [{ api_id: 'a1', previous_ferrum_proxy_id: 'p1', flagged: false, error: 'locked' }],
    });
    expect(toast.variant).toBe('error');
    expect(toast.description).toContain('locked');
  });

  it('names the APIs still awaiting a restore when no reference was orphaned', () => {
    const toast = repairToast({ report: report({ awaiting_restore: 2 }), consumers: [], apis: [] });
    expect(toast.variant).toBe('info');
    expect(toast.title).toBe('2 API(s) await a gateway restore');
  });
});

describe('recheckToast', () => {
  it('names the APIs still awaiting a restore instead of "0 references"', () => {
    const toast = recheckToast(report({ awaiting_restore: 3 }));
    expect(toast.variant).toBe('info');
    expect(toast.title).toBe('3 API(s) await a gateway restore');
  });

  it('names both orphaned references and APIs awaiting a restore', () => {
    const toast = recheckToast(
      report({ consumers: { checked: 3, orphaned: 2, complete: true }, awaiting_restore: 1 }),
    );
    expect(toast.title).toBe('2 reference(s) are still orphaned; 1 API(s) await a gateway restore');
  });

  it('does not call an unfinished pass healthy', () => {
    const toast = recheckToast(report({ status: 'unknown', error: 'gateway unreachable' }));
    expect(toast.variant).toBe('error');
    expect(toast.description).toBe('gateway unreachable');
  });

  it('reports a failed check as an error while APIs await a restore', () => {
    const toast = recheckToast(report({ awaiting_restore: 2, error: 'gateway unreachable' }));
    expect(toast.variant).toBe('error');
    expect(toast.title).toBe('The gateway references could not be checked');
    expect(toast.description).toBe('2 API(s) still await a gateway restore. gateway unreachable');
  });

  it('says so when every reference is live', () => {
    expect(recheckToast(report({ status: 'ok' })).variant).toBe('success');
  });

  it('does not call every reference live when the check stopped at its limit', () => {
    const toast = recheckToast(
      report({ status: 'ok', consumers: { checked: 200, orphaned: 0, complete: false } }),
    );
    expect(toast.variant).toBe('info');
    expect(toast.title).toBe('The 202 gateway references checked are live');
    expect(toast.description).toContain('Check and repair all');
  });
});
