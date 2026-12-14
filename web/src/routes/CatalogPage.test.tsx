import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { onlineManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PAGE_SIZE,
  MAX_JUSTIFICATION_LENGTH,
  MAX_THREAD_SUBJECT_LENGTH,
  consumerUsernameForApplication,
  consumerUsernameForUser,
  emptySpecChangeReport,
  type AccessRequest,
  type ApiSpecChangeEntry,
  type Application,
  type ApplicationSummary,
  type CatalogDetailResponse,
  type CatalogIdentityAccessResponse,
  type CatalogListResponse,
  type CatalogSpecResponse,
  type Grant,
  type SpecChange,
} from '@ferrum-nexus/shared';
import {
  API,
  GRANT,
  RAW_SPEC,
  REQUEST,
  SPEC,
  THREAD_RESPONSE,
  catalogEntry,
} from '../../test/fixtures';
import { changeField, clearClients, deferred, renderPage, selectTab } from '../../test/helpers';
import { queryKeys } from '../hooks/keys';
import { accessRequestsApi, applicationsApi, catalogApi, grantsApi, threadsApi } from '../lib/api';
import { CatalogDetailPage } from './CatalogDetailPage';
import { CatalogPage } from './CatalogPage';

const BILLING_API = /Billing API/;
const NOT_PUBLISHED_ASK_YOUR = /Not published — ask your administrator/;
const REPLACED_V2_0_0 = /replaced v2\.0\.0/;
const NO_STRUCTURAL_DIFFERENCES_FOUND = /No structural differences found/;
const STRUCTURAL_COMPARISON = /structural comparison/;
const COMPARISON_INCOMPLETE = /This comparison is incomplete/;
const WHY_DO_YOU_NEED_ACCESS = /Why do you need access/;
const ACCESS_GRANTED_YOUR_ACCOUNT = /Access granted to your account/;
const MANAGE_YOUR_CREDENTIALS = /Manage your credentials/;
const STOPS_ACCEPTING_CALLS_API = /stops accepting calls to this API from your account/;
const REQUEST_ACCESS_WAIT_APPROVAL = /request access and wait for approval/;
const NO_APPROVAL_NEEDED = /No approval needed/;
const PORTAL_HAS_NO_GATEWAY = /This portal has no gateway address configured/;
const EXPLAIN_YOUR_USE_CASE = /Explain your use case/;
const RETIRED_NO_LONGER_ACCEPTING = /retired and is no longer accepting new access requests/i;
const ACCESS_GRANTED_APPLICATION = /Access granted to Application A/;
const SUBJECT = /Subject/;
const SUBJECT_TOO_LONG = /At most 200 characters/;
const MESSAGE = /Message/;
const REQUEST_APPLICATION_AWAITING_REVIEW = /The request for Application A is awaiting review/;
const ONLY_APPLICATION_GATEWAY_CONSUMER = /Only Application A’s gateway consumer carries/;
const CREDENTIALS_ISSUED_YOUR_ACCOUNT =
  /credentials issued to your account or your other applications cannot/;
const ACCESS_GRANTED = /Access granted/;
const APPLICATION_DISABLED = /Application A is disabled/;
const API_PRIVATE = /This API is private/;
const EVERY_CREDENTIAL_ISSUED_YOUR = /every credential issued to your account can call this API/;
const APPROVAL_ADDS_API_APPLICATION = /Approval adds this API to that application only/;
const BASE64_ENCODE_NEXUS_APP = /Base64-encode nexus-app-app-a/;
const CLAIM_MUST = /claim must be/;
const APPLICATION_CREDENTIALS_PAGE = /to Application A from the credentials page/;
const ACCESS_GRANTED_APPLICATION_B = /Access granted to Application B/;
const LIST_OPERATION = /list \(GET/;
const CREATE_OPERATION = /create \(POST \/invoices\)/;
const WHY_DO_YOU_NEED_TOOLS = /Why do you need these tools/;
const ACCESS_GRANTED_OLD_WORKER = /Access granted to Old worker/;
const LAST_DECISION = /Last decision/;
const API_COULD_NOT_REFRESHED = /This API could not be refreshed/;

const session = vi.hoisted(() => ({ canAdmin: false }));
const navigate = vi.hoisted(() => vi.fn());
/** The detail route's search params, e.g. `{ tab: 'changes' }` from a notification link. */
const search = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('@tanstack/react-router', async () => {
  const { TestLink } = await import('../../test/helpers');
  return {
    Link: TestLink,
    useParams: () => ({ slug: 'billing' }),
    useSearch: () => search.value,
    useNavigate: () => navigate,
  };
});
vi.mock('../stores/auth', () => ({
  useAuth: () => ({ user: { id: 'user-1' }, canAdmin: session.canAdmin }),
}));

let detail: CatalogDetailResponse;
/** Each identity's own standing, keyed by application id or `account`. */
let identities: Record<string, CatalogIdentityAccessResponse>;

const NO_ACCESS: CatalogIdentityAccessResponse = { application: null, request: null, grant: null };

beforeEach(() => {
  session.canAdmin = false;
  navigate.mockReset();
  search.value = {};
  detail = { api: catalogEntry(), spec: SPEC, my_request: null, my_grant: null };
  identities = {};
  vi.spyOn(catalogApi, 'list').mockResolvedValue({ items: [], total: 0 });
  vi.spyOn(catalogApi, 'detail').mockImplementation(async () => detail);
  vi.spyOn(catalogApi, 'identityAccess').mockImplementation(
    async (_slug, applicationId) => identities[applicationId ?? 'account'] ?? NO_ACCESS,
  );
  vi.spyOn(catalogApi, 'spec').mockResolvedValue({
    api_id: API.id,
    version: API.version,
    raw_spec: RAW_SPEC,
    content_type: 'application/json',
    parsed_title: SPEC.parsed_title,
    parsed_version: SPEC.parsed_version,
  });
  vi.spyOn(threadsApi, 'create').mockResolvedValue(THREAD_RESPONSE);
  vi.spyOn(catalogApi, 'changes').mockResolvedValue({ items: [], total: 0 });
});

afterEach(() => {
  cleanup();
  clearClients();
  vi.restoreAllMocks();
});

/** The example request's text, exactly as shown and copied. */
function exampleRequest(): string {
  const code = screen.getByText(
    (_, element) => element?.tagName === 'CODE' && (element.textContent ?? '').startsWith('curl '),
  );
  return code.textContent ?? '';
}

async function openDetail(tab = 'Overview', name = API.name): Promise<void> {
  renderPage(<CatalogDetailPage />);
  await screen.findByRole('heading', { name });
  if (tab !== 'Overview') selectTab(tab);
}

describe('catalog browsing', () => {
  it('shows loading, paginates results, and resets the page when searching', async () => {
    const first = deferred<CatalogListResponse>();
    vi.mocked(catalogApi.list).mockImplementationOnce(() => first.promise);
    renderPage(<CatalogPage />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading catalog');
    await act(async () => {
      first.resolve({ items: [catalogEntry()], total: DEFAULT_PAGE_SIZE + 1 });
    });
    expect(await screen.findByRole('link', { name: BILLING_API })).toHaveAttribute(
      'href',
      '/catalog/billing',
    );
    expect(screen.getByText('by Billing team')).toBeInTheDocument();
    expect(screen.getByText('Requestable')).toBeInTheDocument();

    vi.mocked(catalogApi.list).mockResolvedValue({
      items: [
        catalogEntry({
          id: 'api-2',
          slug: 'reports',
          name: 'Reports',
          description: null,
          requestable: false,
          visibility: 'internal',
          owner: null,
          access_state: 'open',
        }),
      ],
      total: DEFAULT_PAGE_SIZE + 1,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByRole('heading', { name: 'Reports' });
    expect(catalogApi.list).toHaveBeenLastCalledWith({
      limit: DEFAULT_PAGE_SIZE,
      offset: DEFAULT_PAGE_SIZE,
    });
    expect(screen.getByText('No description provided.')).toBeInTheDocument();
    expect(screen.getByText('Open')).toBeInTheDocument();
    expect(screen.getByText('Open access')).toBeInTheDocument();
    // `internal` is unlisted, not secret, and the badge says the true thing:
    // calling it "Internal" was what made providers reach for it when they
    // wanted "Private" (issue #288).
    expect(screen.getByText('Unlisted')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();

    vi.mocked(catalogApi.list).mockResolvedValue({ items: [], total: 0 });
    changeField('Search the catalog', '  missing  ');
    await screen.findByText('No catalog entry matches your search.');
    expect(catalogApi.list).toHaveBeenLastCalledWith({
      limit: DEFAULT_PAGE_SIZE,
      offset: 0,
      q: 'missing',
    });
    changeField('Search the catalog', '');
    await screen.findByText('Nothing has been published to this portal yet.');
  });

  it('moves back to the last page when the page asked for no longer exists (#852)', async () => {
    const items = Array.from({ length: DEFAULT_PAGE_SIZE }, (_, index) =>
      catalogEntry({ id: `api-${index}`, slug: `item-${index}`, name: `Item ${index}` }),
    );
    vi.mocked(catalogApi.list)
      .mockResolvedValueOnce({ items, total: DEFAULT_PAGE_SIZE + 1 })
      // One API left the catalog before the second page was asked for.
      .mockResolvedValueOnce({ items: [], total: DEFAULT_PAGE_SIZE })
      .mockResolvedValue({ items, total: DEFAULT_PAGE_SIZE });
    renderPage(<CatalogPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    // Page one, asked for again once the second page came back past the end.
    await waitFor(() => expect(catalogApi.list).toHaveBeenCalledTimes(3));
    expect(catalogApi.list).toHaveBeenLastCalledWith({ limit: DEFAULT_PAGE_SIZE, offset: 0 });
    await screen.findByText(`${DEFAULT_PAGE_SIZE} APIs`);
    expect(await screen.findByRole('heading', { name: 'Item 0' })).toBeInTheDocument();
    expect(screen.queryByText('No APIs found')).not.toBeInTheDocument();
  });

  it('moves to the last page left, not the first (#852)', async () => {
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) =>
        catalogEntry({
          id: `api-${from + index}`,
          slug: `item-${from + index}`,
          name: `Item ${from + index}`,
        }),
      );
    vi.mocked(catalogApi.list)
      .mockResolvedValueOnce({ items: page(0, DEFAULT_PAGE_SIZE), total: 51 })
      .mockResolvedValueOnce({ items: page(DEFAULT_PAGE_SIZE, DEFAULT_PAGE_SIZE), total: 51 })
      // Eleven APIs left before page three was asked for: 40 remain.
      .mockResolvedValueOnce({ items: [], total: 40 })
      .mockResolvedValueOnce({ items: page(DEFAULT_PAGE_SIZE, 15), total: 40 });
    renderPage(<CatalogPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    await screen.findByRole('heading', { name: `Item ${DEFAULT_PAGE_SIZE}` });
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(catalogApi.list).toHaveBeenCalledTimes(4));
    expect(catalogApi.list).toHaveBeenLastCalledWith({
      limit: DEFAULT_PAGE_SIZE,
      offset: DEFAULT_PAGE_SIZE,
    });
    await screen.findByText('40 APIs');
    expect(screen.getByRole('heading', { name: `Item ${DEFAULT_PAGE_SIZE}` })).toBeInTheDocument();
  });

  it('moves back from an empty page whose count still covers it (#852)', async () => {
    const items = Array.from({ length: DEFAULT_PAGE_SIZE }, (_, index) =>
      catalogEntry({ id: `api-${index}`, slug: `item-${index}`, name: `Item ${index}` }),
    );
    vi.mocked(catalogApi.list)
      .mockResolvedValueOnce({ items, total: DEFAULT_PAGE_SIZE + 1 })
      // Counted before the 26th API left, read after.
      .mockResolvedValueOnce({ items: [], total: DEFAULT_PAGE_SIZE + 1 })
      .mockResolvedValue({ items, total: DEFAULT_PAGE_SIZE });
    renderPage(<CatalogPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(catalogApi.list).toHaveBeenCalledTimes(3));
    expect(catalogApi.list).toHaveBeenLastCalledWith({ limit: DEFAULT_PAGE_SIZE, offset: 0 });
    await screen.findByText(`${DEFAULT_PAGE_SIZE} APIs`);
    expect(screen.queryByText('No APIs found')).not.toBeInTheDocument();
  });

  it('keeps a page that has APIs whatever its count says (#852)', async () => {
    const items = Array.from({ length: DEFAULT_PAGE_SIZE }, (_, index) =>
      catalogEntry({ id: `api-${index}`, slug: `item-${index}`, name: `Item ${index}` }),
    );
    const extra = catalogEntry({ id: 'api-extra', slug: 'item-extra', name: 'Item extra' });
    vi.mocked(catalogApi.list)
      .mockResolvedValueOnce({ items, total: DEFAULT_PAGE_SIZE + 1 })
      // Counted before an API arrived, read after: the count is one short.
      .mockResolvedValueOnce({ items: [extra], total: DEFAULT_PAGE_SIZE });
    renderPage(<CatalogPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    expect(await screen.findByRole('heading', { name: 'Item extra' })).toBeInTheDocument();
    expect(catalogApi.list).toHaveBeenCalledTimes(2);
  });

  it('shows the loading state, not an empty catalog, while a fetch waits offline', async () => {
    onlineManager.setOnline(false);
    try {
      vi.mocked(catalogApi.list).mockResolvedValue({ items: [catalogEntry()], total: 1 });
      renderPage(<CatalogPage />);
      expect(await screen.findByRole('status')).toHaveTextContent('Loading catalog');
      expect(screen.queryByText('No APIs found')).not.toBeInTheDocument();
      expect(screen.queryByText('Nothing has been published to this portal yet.')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
    expect(await screen.findByText('1 API')).toBeInTheDocument();
  });

  it('never shows the empty catalog while it corrects the page (#852)', async () => {
    const items = Array.from({ length: DEFAULT_PAGE_SIZE }, (_, index) =>
      catalogEntry({ id: `api-${index}`, slug: `item-${index}`, name: `Item ${index}` }),
    );
    const firstPage = deferred<CatalogListResponse>();
    vi.mocked(catalogApi.list)
      .mockResolvedValueOnce({ items, total: DEFAULT_PAGE_SIZE + 1 })
      .mockResolvedValueOnce({ items: [], total: DEFAULT_PAGE_SIZE })
      .mockImplementationOnce(() => firstPage.promise);
    renderPage(<CatalogPage />);
    const next = await screen.findByRole('button', { name: 'Next page' });
    // Every node added on the way, however briefly it stays.
    const shown: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) shown.push(node.textContent ?? '');
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    fireEvent.click(next);
    await waitFor(() =>
      expect(catalogApi.list).toHaveBeenLastCalledWith({ limit: DEFAULT_PAGE_SIZE, offset: 0 }),
    );
    await act(async () => {
      firstPage.resolve({ items, total: DEFAULT_PAGE_SIZE });
    });
    await screen.findByRole('heading', { name: 'Item 0' });
    observer.disconnect();
    expect(shown.some((text) => text.includes('No APIs found'))).toBe(false);
    expect(shown.some((text) => text.includes('Nothing has been published'))).toBe(false);
  });

  it('asks again for a cached page rather than trust it while correcting (#852)', async () => {
    const items = Array.from({ length: DEFAULT_PAGE_SIZE }, (_, index) =>
      catalogEntry({ id: `api-${index}`, slug: `item-${index}`, name: `Item ${index}` }),
    );
    const extra = catalogEntry({ id: 'api-extra', slug: 'item-extra', name: 'Item extra' });
    vi.mocked(catalogApi.list)
      .mockResolvedValueOnce({ items, total: DEFAULT_PAGE_SIZE + 1 })
      // One API left: page two is past the end, and page one (cached with a
      // count of 26) is asked for anew.
      .mockResolvedValueOnce({ items: [], total: DEFAULT_PAGE_SIZE })
      .mockResolvedValueOnce({ items, total: DEFAULT_PAGE_SIZE + 1 })
      // It came back: page two, cached empty, exists again.
      .mockResolvedValueOnce({ items: [extra], total: DEFAULT_PAGE_SIZE + 1 });
    // As in production, where a page stays fresh for 30 seconds.
    renderPage(<CatalogPage />, { staleTime: 30_000 });
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(catalogApi.list).toHaveBeenCalledTimes(3));
    expect(catalogApi.list).toHaveBeenLastCalledWith({ limit: DEFAULT_PAGE_SIZE, offset: 0 });
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    expect(await screen.findByRole('heading', { name: 'Item extra' })).toBeInTheDocument();
    expect(catalogApi.list).toHaveBeenCalledTimes(4);
    expect(catalogApi.list).toHaveBeenLastCalledWith({
      limit: DEFAULT_PAGE_SIZE,
      offset: DEFAULT_PAGE_SIZE,
    });
  });

  it('shows the empty state, not a cached page, when the catalog empties (#852)', async () => {
    vi.mocked(catalogApi.list)
      .mockResolvedValueOnce({ items: [catalogEntry()], total: DEFAULT_PAGE_SIZE + 1 })
      .mockResolvedValue({ items: [], total: 0 });
    renderPage(<CatalogPage />, { staleTime: 30_000 });
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    await screen.findByText('Nothing has been published to this portal yet.');
    expect(catalogApi.list).toHaveBeenCalledTimes(3);
    expect(catalogApi.list).toHaveBeenLastCalledWith({ limit: DEFAULT_PAGE_SIZE, offset: 0 });
  });

  it('still says nothing is published when the whole catalog empties (#852)', async () => {
    vi.mocked(catalogApi.list)
      .mockResolvedValueOnce({ items: [catalogEntry()], total: DEFAULT_PAGE_SIZE + 1 })
      .mockResolvedValue({ items: [], total: 0 });
    renderPage(<CatalogPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    await screen.findByText('Nothing has been published to this portal yet.');
    expect(catalogApi.list).toHaveBeenLastCalledWith({ limit: DEFAULT_PAGE_SIZE, offset: 0 });
  });

  it('labels a non-requestable API as open access on the catalog card', async () => {
    vi.mocked(catalogApi.list).mockResolvedValue({
      items: [catalogEntry({ requestable: false, access_state: 'open' })],
      total: 1,
    });
    renderPage(<CatalogPage />);
    const card = await screen.findByRole('link', { name: BILLING_API });
    expect(within(card).getByText('Open access')).toBeInTheDocument();
    expect(within(card).getByText('Open')).toBeInTheDocument();
    expect(within(card).queryByText('No access')).not.toBeInTheDocument();
  });

  it('labels a retired API on the catalog card', async () => {
    vi.mocked(catalogApi.list).mockResolvedValue({
      items: [catalogEntry({ status: 'retired' })],
      total: 1,
    });
    renderPage(<CatalogPage />);
    const card = await screen.findByRole('link', { name: BILLING_API });
    expect(within(card).getByText('Retired')).toBeInTheDocument();
    expect(within(card).queryByText('Requestable')).not.toBeInTheDocument();
  });

  it('provides a catalog return link when an entry cannot be loaded', async () => {
    vi.mocked(catalogApi.detail).mockRejectedValue(new Error('Not found'));
    renderPage(<CatalogDetailPage />);
    expect(await screen.findByText('API not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to catalog' })).toHaveAttribute(
      'href',
      '/catalog',
    );
    expect(catalogApi.spec).not.toHaveBeenCalled();
  });

  it('renders runtime metadata and lazily loads the documentation', async () => {
    detail = { ...detail, api: catalogEntry({ rate_limit: { limit: 100, window_seconds: 60 } }) };
    const pendingSpec = deferred<CatalogSpecResponse>();
    vi.mocked(catalogApi.spec).mockImplementation(() => pendingSpec.promise);
    await openDetail();
    expect(screen.getByText(API.invoke_url!)).toBeInTheDocument();
    expect(screen.getByText('100 requests / 60s')).toBeInTheDocument();
    expect(screen.getByText('Billing specification (1.0.0)')).toBeInTheDocument();
    // The visibility reads as a label, not the raw `public` value.
    expect(screen.getByText('Public')).toBeInTheDocument();
    expect(screen.queryByText('public')).not.toBeInTheDocument();
    expect(catalogApi.spec).not.toHaveBeenCalled();
    selectTab('Documentation');
    expect(screen.getByRole('status')).toHaveTextContent('Loading specification');
    await act(async () => {
      pendingSpec.resolve({
        api_id: API.id,
        version: API.version,
        raw_spec: RAW_SPEC,
        content_type: 'application/json',
        parsed_title: SPEC.parsed_title,
        parsed_version: SPEC.parsed_version,
      });
    });
    expect(await screen.findByText('List invoices')).toBeInTheDocument();
    expect(catalogApi.spec).toHaveBeenCalledWith('billing');
  });

  it('explains a missing document without fetching it', async () => {
    detail = { ...detail, spec: null, api: catalogEntry({ invoke_url: null, description: null }) };
    await openDetail();
    expect(screen.getByText(NOT_PUBLISHED_ASK_YOUR)).toBeInTheDocument();
    expect(screen.getByText('None published')).toBeInTheDocument();
    selectTab('Documentation');
    expect(screen.getByText('No specification published')).toBeInTheDocument();
    expect(catalogApi.spec).not.toHaveBeenCalled();
  });

  it('reports a failed document request', async () => {
    vi.mocked(catalogApi.spec).mockRejectedValue(new Error('Unavailable'));
    await openDetail('Documentation');
    expect(await screen.findByText('Specification unavailable')).toBeInTheDocument();
  });
});

/** One recorded change summary, as `GET /api/catalog/:slug/changes` serves it. */
function changeEntry(overrides: Partial<ApiSpecChangeEntry> = {}): ApiSpecChangeEntry {
  return {
    id: 'change-1',
    api_id: API.id,
    revision_id: 'revision-2',
    previous_revision_id: 'revision-1',
    kind: 'update',
    version: '2.0.0',
    previous_version: '1.0.0',
    report: emptySpecChangeReport(),
    created_at: '2026-09-20T10:00:00.000Z',
    ...overrides,
  };
}

function change(overrides: Partial<SpecChange>): SpecChange {
  return {
    kind: 'operation_added',
    severity: 'non_breaking',
    operation: { method: 'GET', path: '/orders' },
    section: 'operation',
    location: null,
    schema_path: null,
    from: null,
    to: null,
    ...overrides,
  };
}

describe('catalog change history (issue #448)', () => {
  it('fetches nothing until opened, then shows the empty state', async () => {
    await openDetail();
    expect(catalogApi.changes).not.toHaveBeenCalled();
    selectTab('Changes');
    expect(await screen.findByText('No changes since it was first published')).toBeInTheDocument();
    expect(catalogApi.changes).toHaveBeenCalledWith('billing', { limit: 10, offset: 0 });
  });

  it('lists each revision, breaking changes first, as text', async () => {
    const hostilePath = '/orders/<img src=x onerror=alert(1)>';
    vi.mocked(catalogApi.changes).mockResolvedValue({
      total: 2,
      items: [
        changeEntry({
          id: 'change-2',
          kind: 'rollback',
          version: '1.0.0',
          previous_version: '2.0.0',
          report: {
            ...emptySpecChangeReport(),
            changed: true,
            changes: [
              change({
                kind: 'operation_removed',
                severity: 'breaking',
                operation: { method: 'DELETE', path: hostilePath },
              }),
              change({
                kind: 'schema_property_added',
                section: 'response',
                location: '200 application/json',
                schema_path: 'currency',
                to: 'optional',
              }),
            ],
            counts: {
              ...emptySpecChangeReport().counts,
              breaking: 1,
              non_breaking: 3,
              operations_removed: 1,
            },
            truncated: true,
            info_changes: ['version'],
          },
        }),
        changeEntry(),
      ],
    });
    await openDetail('Changes');
    const panel = await screen.findByRole('tabpanel');
    await within(panel).findByText('Rollback');
    expect(within(panel).getByText('Update')).toBeInTheDocument();
    expect(within(panel).getByText(REPLACED_V2_0_0)).toBeInTheDocument();
    expect(
      within(panel).getByText('Operation removed: requests to it may now fail'),
    ).toBeInTheDocument();
    expect(
      within(panel).getByText('Response 200 application/json, field currency: added (optional)'),
    ).toBeInTheDocument();
    expect(within(panel).getByText('1 breaking')).toBeInTheDocument();
    expect(within(panel).getByText('3 non-breaking')).toBeInTheDocument();
    expect(within(panel).getByText('Also changed: version')).toBeInTheDocument();
    expect(within(panel).getByText('…and 2 more changes not listed.')).toBeInTheDocument();
    // Provider-written names are text, never markup.
    expect(within(panel).getByText(hostilePath)).toBeInTheDocument();
    expect(panel.querySelector('img')).toBeNull();
    // The unchanged revision says so, and the caveat is always there.
    expect(within(panel).getByText(NO_STRUCTURAL_DIFFERENCES_FOUND)).toBeInTheDocument();
    expect(within(panel).getByText(STRUCTURAL_COMPARISON)).toBeInTheDocument();
  });

  it('says when a comparison is incomplete instead of claiming nothing changed', async () => {
    vi.mocked(catalogApi.changes).mockResolvedValue({
      total: 1,
      items: [changeEntry({ report: emptySpecChangeReport(false) })],
    });
    await openDetail('Changes');
    const panel = await screen.findByRole('tabpanel');
    expect(await within(panel).findByText(COMPARISON_INCOMPLETE)).toBeInTheDocument();
    expect(within(panel).queryByText(NO_STRUCTURAL_DIFFERENCES_FOUND)).not.toBeInTheDocument();
  });

  it('pages through a long history', async () => {
    vi.mocked(catalogApi.changes).mockResolvedValue({ total: 12, items: [changeEntry()] });
    await openDetail('Changes');
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    await waitFor(() =>
      expect(catalogApi.changes).toHaveBeenLastCalledWith('billing', { limit: 10, offset: 10 }),
    );
  });

  it('opens the Changes tab directly from a link', async () => {
    search.value = { tab: 'changes' };
    renderPage(<CatalogDetailPage />);
    await screen.findByRole('heading', { name: API.name });
    expect(screen.getByRole('tab', { name: 'Changes' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('No changes since it was first published')).toBeInTheDocument();
  });

  it('reports a failed history request', async () => {
    vi.mocked(catalogApi.changes).mockRejectedValue(new Error('Unavailable'));
    await openDetail('Changes');
    expect(await screen.findByText('Change history unavailable')).toBeInTheDocument();
  });
});

describe('catalog access', () => {
  it('validates a justification, submits it, and withdraws the pending request', async () => {
    vi.spyOn(accessRequestsApi, 'create').mockImplementation(async () => {
      detail = { ...detail, api: catalogEntry({ access_state: 'pending' }), my_request: REQUEST };
      identities.account = { ...NO_ACCESS, request: REQUEST };
      return { access_request: REQUEST };
    });
    vi.spyOn(accessRequestsApi, 'cancel').mockImplementation(async () => {
      const cancelled = { ...REQUEST, status: 'cancelled' as const };
      detail = { ...detail, api: catalogEntry(), my_request: cancelled };
      identities.account = { ...NO_ACCESS, request: cancelled };
      return { access_request: cancelled };
    });
    await openDetail('Access');
    expect(await screen.findByRole('button', { name: 'Request access' })).toBeDisabled();
    expect(screen.getByLabelText(WHY_DO_YOU_NEED_ACCESS)).toHaveAttribute(
      'maxlength',
      String(MAX_JUSTIFICATION_LENGTH),
    );
    changeField(WHY_DO_YOU_NEED_ACCESS, '   ');
    expect(screen.getByRole('button', { name: 'Request access' })).toBeDisabled();
    changeField(WHY_DO_YOU_NEED_ACCESS, '  Reconcile invoices  ');
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await screen.findByRole('button', { name: 'Withdraw request' });
    expect(accessRequestsApi.create).toHaveBeenCalledWith({
      api_id: API.id,
      justification: 'Reconcile invoices',
      requested_tools: null,
      // The identity defaults to the account itself, which is what every
      // request made before applications existed is (issue #289).
      application_id: null,
    });
    expect(screen.queryByText('Call this API')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw request' }));
    await screen.findByText('Request withdrawn');
    expect(accessRequestsApi.cancel).toHaveBeenCalledWith(REQUEST.id);
    expect(await screen.findByRole('button', { name: 'Request access' })).toBeDisabled();
  });

  it('keeps the justification for retry when submission fails', async () => {
    vi.spyOn(accessRequestsApi, 'create').mockRejectedValue(new Error('Gateway unavailable'));
    await openDetail('Access');
    await screen.findByRole('button', { name: 'Request access' });
    changeField(WHY_DO_YOU_NEED_ACCESS, 'Reconcile invoices');
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(accessRequestsApi.create).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Request access' })).toBeEnabled(),
    );
    expect(screen.getByLabelText(WHY_DO_YOU_NEED_ACCESS)).toHaveValue('Reconcile invoices');
    expect(screen.queryByText('Access request submitted')).not.toBeInTheDocument();
  });

  it.each([
    ['key_auth', "-H 'X-API-Key: <your key>'"],
    ['basic_auth', "--user 'nexus-user-user-1:<your password>'"],
    ['jwt_auth', "-H 'Authorization: Bearer <token you sign>'"],
  ] as const)('shows the %s recipe only after access is granted', async (authPlugin, recipe) => {
    detail = {
      ...detail,
      api: catalogEntry({ access_state: 'granted', auth_plugin: authPlugin }),
      my_grant: GRANT,
    };
    identities.account = { ...NO_ACCESS, grant: GRANT };
    await openDetail('Access');
    await screen.findByText(ACCESS_GRANTED_YOUR_ACCOUNT);
    expect(screen.getByText('Call this API')).toBeInTheDocument();
    expect(exampleRequest()).toContain(recipe);
    expect(exampleRequest()).not.toContain('base64(');
    expect(screen.getByText(GRANT.acl_group)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: MANAGE_YOUR_CREDENTIALS })).toHaveAttribute(
      'href',
      '/credentials',
    );
    expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument();
  });

  it('lets the grantee give up its own access after confirming', async () => {
    detail = {
      ...detail,
      api: catalogEntry({ access_state: 'granted' }),
      my_grant: GRANT,
    };
    identities.account = { ...NO_ACCESS, grant: GRANT };
    vi.spyOn(grantsApi, 'relinquish').mockImplementation(async () => {
      const revoked = { ...GRANT, status: 'revoked' as const };
      detail = { ...detail, api: catalogEntry({ access_state: 'revoked' }), my_grant: revoked };
      identities.account = { ...NO_ACCESS, grant: revoked };
      return { grant: revoked };
    });
    await openDetail('Access');
    await screen.findByText(ACCESS_GRANTED_YOUR_ACCOUNT);
    fireEvent.click(screen.getByRole('button', { name: 'Give up access' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(STOPS_ACCEPTING_CALLS_API)).toBeInTheDocument();
    expect(within(dialog).getByText(REQUEST_ACCESS_WAIT_APPROVAL)).toBeInTheDocument();
    // Nothing is sent until the dialog is confirmed.
    expect(grantsApi.relinquish).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Give up access' }));
    await screen.findByText(`Gave up access to ${API.name}`);
    expect(grantsApi.relinquish).toHaveBeenCalledWith(GRANT.id);
    await waitFor(() =>
      expect(screen.queryByText(ACCESS_GRANTED_YOUR_ACCOUNT)).not.toBeInTheDocument(),
    );
  });

  it('labels a non-requestable API as open access beside the title', async () => {
    detail = {
      ...detail,
      api: catalogEntry({ requestable: false, access_state: 'open' }),
    };
    await openDetail();
    expect(screen.getAllByText('Open access').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Any portal account may call it')).toBeInTheDocument();
    expect(screen.queryByText('No access')).not.toBeInTheDocument();
  });

  it('shows the gateway path for an open API without a configured gateway origin', async () => {
    detail = {
      ...detail,
      api: catalogEntry({ requestable: false, access_state: 'open', invoke_url: null }),
    };
    await openDetail('Access');
    expect(screen.getByText(NO_APPROVAL_NEEDED)).toBeInTheDocument();
    expect(screen.getByText(PORTAL_HAS_NO_GATEWAY)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy Invoke URL' })).not.toBeInTheDocument();
    expect(screen.queryByText('No access')).not.toBeInTheDocument();
  });

  it('keeps call instructions available when an open API is retired', async () => {
    detail = {
      ...detail,
      api: catalogEntry({ status: 'retired', requestable: false, access_state: 'open' }),
    };
    await openDetail('Access');
    expect(screen.getByText(NO_APPROVAL_NEEDED)).toBeInTheDocument();
    expect(screen.getByLabelText('Calling as')).toBeInTheDocument();
    expect(screen.getByText('Call this API')).toBeInTheDocument();
    expect(exampleRequest()).toContain("-H 'X-API-Key: <your key>'");
    expect(screen.queryByLabelText('Access for')).not.toBeInTheDocument();
  });

  it('shows the last denial and permits a new request', async () => {
    detail = {
      ...detail,
      api: catalogEntry({ access_state: 'denied' }),
      my_request: { ...REQUEST, status: 'denied', decision_note: 'Explain your use case' },
      my_grant: { ...GRANT, status: 'revoked' },
    };
    identities.account = {
      ...NO_ACCESS,
      request: { ...REQUEST, status: 'denied', decision_note: 'Explain your use case' },
    };
    await openDetail('Access');
    expect(await screen.findByText(EXPLAIN_YOUR_USE_CASE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request access' })).toBeDisabled();
    expect(screen.queryByText('Call this API')).not.toBeInTheDocument();
  });

  it('shows the retired state instead of a new-request form for a denied request', async () => {
    detail = {
      ...detail,
      api: catalogEntry({ status: 'retired', access_state: 'denied' }),
      my_request: { ...REQUEST, status: 'denied', decision_note: 'Explain your use case' },
      my_grant: { ...GRANT, status: 'revoked' },
    };
    identities.account = {
      ...NO_ACCESS,
      request: { ...REQUEST, status: 'denied', decision_note: 'Explain your use case' },
    };
    await openDetail('Access');
    expect(await screen.findByText(RETIRED_NO_LONGER_ACCEPTING)).toBeInTheDocument();
    expect(screen.getByText(EXPLAIN_YOUR_USE_CASE)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument();
    const accessLabel = screen.getByText('Access', { selector: 'span' });
    expect(within(accessLabel.parentElement!).getByText('Retired')).toBeInTheDocument();
  });

  it('keeps withdrawal available for a pending request on a retired API', async () => {
    detail = { ...detail, api: catalogEntry({ status: 'retired', access_state: 'pending' }) };
    identities.account = { ...NO_ACCESS, request: REQUEST };
    vi.spyOn(accessRequestsApi, 'cancel').mockResolvedValue({
      access_request: { ...REQUEST, status: 'cancelled' },
    });
    await openDetail('Access');
    expect(await screen.findByRole('button', { name: 'Withdraw request' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw request' }));
    await screen.findByText('Request withdrawn');
  });

  it('shows an existing application grant on a retired API', async () => {
    const app = {
      id: 'app-a',
      owner_user_id: 'user-1',
      name: 'Application A',
      description: null,
      status: 'active' as const,
      active_grants: 1,
      active_credentials: 0,
      created_at: API.created_at,
      updated_at: API.created_at,
    };
    const appGrant = { ...GRANT, application_id: 'app-a' };
    detail = {
      ...detail,
      api: catalogEntry({ status: 'retired', access_state: 'granted' }),
      my_grant: appGrant,
    };
    identities['app-a'] = {
      application: {
        id: app.id,
        name: app.name,
        owner_user_id: app.owner_user_id,
        status: app.status,
      },
      request: null,
      grant: appGrant,
    };
    vi.spyOn(applicationsApi, 'list').mockResolvedValue({ items: [app], total: 1 });
    await openDetail('Access');
    fireEvent.click(screen.getByLabelText('Access for'));
    fireEvent.click(await screen.findByRole('option', { name: 'Application A' }));
    await screen.findByText(ACCESS_GRANTED_APPLICATION);
    expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument();
  });

  it.each([false, true])('gives the owner a management link (admin: %s)', async (canAdmin) => {
    session.canAdmin = canAdmin;
    detail = { ...detail, api: catalogEntry({ access_state: 'owner' }) };
    await openDetail('Access');
    expect(screen.getByText('You publish this API')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Manage API' })).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Manage API' })).toHaveAttribute('href', '/apis/api-1');
    expect(screen.queryByRole('button', { name: 'Message provider' })).not.toBeInTheDocument();
  });

  it('lets an administrator manage another provider’s API', async () => {
    session.canAdmin = true;
    await openDetail();
    expect(screen.getByRole('link', { name: 'Manage API' })).toHaveAttribute('href', '/apis/api-1');
  });

  it.each([185, 186, 200])(
    'suggests a subject the server accepts for a %i-character API name (#854)',
    async (length) => {
      const name = 'A'.repeat(length);
      detail = { ...detail, api: { ...detail.api, name } };
      await openDetail('Overview', name);
      fireEvent.click(screen.getByRole('button', { name: 'Message provider' }));
      const dialog = await screen.findByRole('dialog');
      const suggested = `Question about ${name}`;
      // ASCII names, so code units and code points agree here.
      const expected =
        suggested.length <= MAX_THREAD_SUBJECT_LENGTH
          ? suggested
          : `${suggested.slice(0, MAX_THREAD_SUBJECT_LENGTH - 1)}…`;
      expect(within(dialog).getByLabelText(SUBJECT)).toHaveValue(expected);
      changeField(MESSAGE, 'Please explain invoice exports');
      // Cleared, the subject falls back to the same suggestion.
      changeField(SUBJECT, '   ');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(threadsApi.create).toHaveBeenCalledTimes(1));
      const sent = vi.mocked(threadsApi.create).mock.calls[0]![0];
      expect(sent.subject).toBe(expected);
      expect(sent.subject.length).toBeLessThanOrEqual(MAX_THREAD_SUBJECT_LENGTH);
    },
  );

  it('keeps a suggestion that fits in code points, as the server counts (#854)', async () => {
    // 15 + 185 = 200 code points, though 385 UTF-16 code units.
    const name = '😀'.repeat(185);
    detail = { ...detail, api: { ...detail.api, name } };
    await openDetail('Overview', name);
    fireEvent.click(screen.getByRole('button', { name: 'Message provider' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText(SUBJECT)).toHaveValue(`Question about ${name}`);
    expect(within(dialog).queryByText(SUBJECT_TOO_LONG)).toBeNull();
  });

  it('refuses a typed subject over the limit before sending (#854)', async () => {
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'Message provider' }));
    const dialog = await screen.findByRole('dialog');
    changeField(MESSAGE, 'Hello');
    changeField(SUBJECT, 'x'.repeat(MAX_THREAD_SUBJECT_LENGTH + 1));
    expect(within(dialog).getByText(SUBJECT_TOO_LONG)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Send' })).toBeDisabled();
    changeField(SUBJECT, 'x'.repeat(MAX_THREAD_SUBJECT_LENGTH));
    expect(within(dialog).getByRole('button', { name: 'Send' })).toBeEnabled();
    // Counted in code points, as the server counts it: an emoji is one.
    changeField(SUBJECT, `${'x'.repeat(MAX_THREAD_SUBJECT_LENGTH - 1)}😀`);
    expect(within(dialog).queryByText(SUBJECT_TOO_LONG)).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('addresses a new conversation to the provider and the current API', async () => {
    await openDetail();
    expect(screen.queryByRole('link', { name: 'Manage API' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Message provider' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText(SUBJECT)).toHaveValue('Question about Billing API');
    changeField(MESSAGE, '  Please explain invoice exports  ');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    expect(threadsApi.create).toHaveBeenCalledWith({
      subject: 'Question about Billing API',
      body: 'Please explain invoice exports',
      api_id: API.id,
      recipient_user_id: 'provider-1',
    });
    expect(navigate).toHaveBeenCalledWith({
      to: '/messages/$threadId',
      params: { threadId: 'thread-1' },
    });
  });
});

describe('per-identity catalog access (issue #314)', () => {
  const application = (id: string, name: string): Application => ({
    id,
    owner_user_id: 'user-1',
    name,
    description: null,
    status: 'active',
    active_grants: 0,
    active_credentials: 0,
    created_at: API.created_at,
    updated_at: API.created_at,
  });
  const summary = (item: Application): ApplicationSummary => ({
    id: item.id,
    name: item.name,
    owner_user_id: item.owner_user_id,
    status: item.status,
  });
  const APP_A = application('app-a', 'Application A');
  const APP_B = application('app-b', 'Application B');
  const requestFor = (item: Application): AccessRequest => ({
    ...REQUEST,
    id: `request-${item.id}`,
    application_id: item.id,
    application: summary(item),
  });
  const grantFor = (item: Application): Grant => ({
    ...GRANT,
    id: `grant-${item.id}`,
    application_id: item.id,
    application: summary(item),
  });

  beforeEach(() => {
    vi.spyOn(applicationsApi, 'list').mockResolvedValue({ items: [APP_A, APP_B], total: 2 });
    vi.spyOn(accessRequestsApi, 'create').mockResolvedValue({ access_request: REQUEST });
  });

  async function chooseIdentity(name: string, label = 'Requesting for'): Promise<void> {
    fireEvent.click(screen.getByLabelText(label));
    fireEvent.click(await screen.findByRole('option', { name }));
  }

  it('shows A pending while B, and the account, can still request', async () => {
    // The account-wide representative is A's pending request — the very thing
    // that used to hide the form for every identity.
    detail = {
      ...detail,
      api: catalogEntry({ access_state: 'pending' }),
      my_request: requestFor(APP_A),
    };
    identities['app-a'] = { application: summary(APP_A), request: requestFor(APP_A), grant: null };
    identities['app-b'] = { ...NO_ACCESS, application: summary(APP_B) };
    await openDetail('Access');

    // The account has neither a request nor a grant of its own.
    expect(await screen.findByRole('button', { name: 'Request access' })).toBeInTheDocument();
    expect(catalogApi.identityAccess).toHaveBeenCalledWith('billing', null);

    await chooseIdentity('Application A');
    expect(await screen.findByText(REQUEST_APPLICATION_AWAITING_REVIEW)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Withdraw request' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument();
    expect(catalogApi.identityAccess).toHaveBeenCalledWith('billing', 'app-a');
    // The picker searches the caller's own applications on the server,
    // disabled ones included: they keep, and may give up, what they hold.
    expect(applicationsApi.list).toHaveBeenCalledWith({
      mine: true,
      limit: DEFAULT_PAGE_SIZE,
      offset: 0,
    });

    await chooseIdentity('Application B');
    fireEvent.change(await screen.findByLabelText(WHY_DO_YOU_NEED_ACCESS), {
      target: { value: 'Second integration' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() =>
      expect(accessRequestsApi.create).toHaveBeenCalledWith({
        api_id: API.id,
        justification: 'Second integration',
        application_id: 'app-b',
        requested_tools: null,
      }),
    );
  });

  it('shows A granted — on its credentials only — while B can still request', async () => {
    detail = {
      ...detail,
      api: catalogEntry({ access_state: 'granted' }),
      my_grant: grantFor(APP_A),
    };
    identities['app-a'] = { application: summary(APP_A), request: null, grant: grantFor(APP_A) };
    identities['app-b'] = { ...NO_ACCESS, application: summary(APP_B) };
    await openDetail('Access');

    // The account itself is not the grantee, so it may still ask.
    expect(await screen.findByRole('button', { name: 'Request access' })).toBeInTheDocument();
    expect(screen.queryByText(ACCESS_GRANTED_YOUR_ACCOUNT)).not.toBeInTheDocument();

    await chooseIdentity('Application A');
    expect(await screen.findByText(ACCESS_GRANTED_APPLICATION)).toBeInTheDocument();
    expect(screen.getByText(ONLY_APPLICATION_GATEWAY_CONSUMER)).toBeInTheDocument();
    expect(screen.getByText(CREDENTIALS_ISSUED_YOUR_ACCOUNT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument();

    await chooseIdentity('Application B');
    expect(await screen.findByRole('button', { name: 'Request access' })).toBeInTheDocument();
    expect(screen.queryByText(ACCESS_GRANTED)).not.toBeInTheDocument();
  });

  it('lets a disabled application give up a grant but not ask for new access', async () => {
    const disabled = { ...APP_A, status: 'disabled' as const };
    vi.mocked(applicationsApi.list).mockResolvedValue({ items: [disabled, APP_B], total: 2 });
    identities['app-a'] = { application: summary(disabled), request: null, grant: grantFor(APP_A) };
    detail = { ...detail, api: catalogEntry({ access_state: 'granted' }) };
    vi.spyOn(grantsApi, 'relinquish').mockImplementation(async () => {
      const revoked = { ...grantFor(APP_A), status: 'revoked' as const };
      identities['app-a'] = { application: summary(disabled), request: null, grant: null };
      return { grant: revoked };
    });
    await openDetail('Access');
    await screen.findByRole('button', { name: 'Request access' });

    await chooseIdentity('Application A (disabled)');
    expect(await screen.findByText(ACCESS_GRANTED_APPLICATION)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Give up access' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Give up access' }));
    await waitFor(() => expect(grantsApi.relinquish).toHaveBeenCalledWith('grant-app-a'));

    // With nothing left, a disabled application is told why it cannot ask.
    expect(await screen.findByText(APPLICATION_DISABLED)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument();
  });

  it('warns that giving up a private API can hide it', async () => {
    detail = {
      ...detail,
      api: catalogEntry({ access_state: 'granted', visibility: 'private' }),
      my_grant: GRANT,
    };
    identities.account = { ...NO_ACCESS, grant: GRANT };
    await openDetail('Access');
    await screen.findByText(ACCESS_GRANTED_YOUR_ACCOUNT);
    fireEvent.click(screen.getByRole('button', { name: 'Give up access' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(API_PRIVATE)).toBeInTheDocument();
  });

  it('describes an account-level grant as reaching every account credential', async () => {
    detail = { ...detail, api: catalogEntry({ access_state: 'granted' }), my_grant: GRANT };
    identities.account = { ...NO_ACCESS, grant: GRANT };
    identities['app-a'] = { ...NO_ACCESS, application: summary(APP_A) };
    await openDetail('Access');

    expect(await screen.findByText(ACCESS_GRANTED_YOUR_ACCOUNT)).toBeInTheDocument();
    expect(screen.getByText(EVERY_CREDENTIAL_ISSUED_YOUR)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request access' })).not.toBeInTheDocument();

    // An application does not inherit the account's grant; it asks on its own.
    await chooseIdentity('Application A');
    expect(await screen.findByRole('button', { name: 'Request access' })).toBeInTheDocument();
  });

  it('pages and searches the identity picker on the server', async () => {
    const many = Array.from({ length: DEFAULT_PAGE_SIZE + 5 }, (_, index) =>
      application(`app-${index}`, `Integration ${index}`),
    );
    vi.mocked(applicationsApi.list).mockImplementation(async (query = {}) => {
      const matching = many.filter(
        (item) => query.q === undefined || item.name.toLowerCase().includes(query.q.toLowerCase()),
      );
      const offset = query.offset ?? 0;
      return {
        items: matching.slice(offset, offset + (query.limit ?? DEFAULT_PAGE_SIZE)),
        total: matching.length,
      };
    });
    await openDetail('Access');
    await screen.findByRole('button', { name: 'Request access' });

    fireEvent.click(screen.getByLabelText('Requesting for'));
    await screen.findByRole('option', { name: 'Integration 0' });
    expect(screen.queryByRole('option', { name: 'Integration 29' })).not.toBeInTheDocument();
    expect(screen.getByText(`1–${DEFAULT_PAGE_SIZE} of ${many.length}`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'More Requesting for results' }));
    expect(await screen.findByRole('option', { name: 'Integration 29' })).toBeInTheDocument();
    expect(applicationsApi.list).toHaveBeenLastCalledWith({
      mine: true,
      limit: DEFAULT_PAGE_SIZE,
      offset: DEFAULT_PAGE_SIZE,
    });

    fireEvent.change(screen.getByLabelText('Search Requesting for'), {
      target: { value: ' integration 7 ' },
    });
    await waitFor(() =>
      expect(applicationsApi.list).toHaveBeenLastCalledWith({
        mine: true,
        q: 'integration 7',
        limit: DEFAULT_PAGE_SIZE,
        offset: 0,
      }),
    );
    fireEvent.click(await screen.findByRole('option', { name: 'Integration 7' }));
    expect(await screen.findByText(APPROVAL_ADDS_API_APPLICATION)).toBeVisible();
    expect(catalogApi.identityAccess).toHaveBeenLastCalledWith('billing', 'app-7');
  });
  describe('call instructions follow the selected identity (issue #374)', () => {
    /** The consumer the account-level credential endpoint issues on. */
    const ACCOUNT_CONSUMER = consumerUsernameForUser('user-1');

    it('shows the agent badge and tool coverage only connects an approved identity', async () => {
      detail = {
        ...detail,
        api: catalogEntry({
          access_state: 'granted',
          auth_plugin: 'basic_auth',
          agents: {
            operations: [
              { path: '/invoices', method: 'GET', name: 'list', description: 'List invoices' },
            ],
          },
        }),
        my_grant: grantFor(APP_A),
      };
      identities['app-a'] = { application: summary(APP_A), request: null, grant: grantFor(APP_A) };
      await openDetail('Access');
      await screen.findByRole('button', { name: 'Request access' });
      expect(screen.getByText('AI agents')).toBeInTheDocument();
      expect(screen.queryByText('Connect an agent')).not.toBeInTheDocument();
      expect(
        screen.getByRole('region', { name: 'Tools available after approval' }),
      ).toBeInTheDocument();
      await chooseIdentity('Application A');
      await screen.findByText(ACCESS_GRANTED_APPLICATION);
      expect(screen.getByText('Connect an agent')).toBeInTheDocument();
      expect(
        screen.getByRole('region', { name: 'Tools covered by this grant' }),
      ).toBeInTheDocument();
      expect(screen.getByText(BASE64_ENCODE_NEXUS_APP)).toBeInTheDocument();
      await chooseIdentity('My account');
      await screen.findByRole('button', { name: 'Request access' });
      expect(screen.queryByText('Connect an agent')).not.toBeInTheDocument();
    });

    /** The JWT `sub` the note tells the caller to sign. */
    function jwtSubject(): string {
      return screen.getByText(CLAIM_MUST).querySelectorAll('code')[1]?.textContent ?? '';
    }

    it('calls as the account when only the account is approved', async () => {
      detail = {
        ...detail,
        api: catalogEntry({ access_state: 'granted', auth_plugin: 'basic_auth' }),
        my_grant: GRANT,
      };
      identities.account = { ...NO_ACCESS, grant: GRANT };
      identities['app-a'] = { ...NO_ACCESS, application: summary(APP_A) };
      await openDetail('Access');

      await screen.findByText(ACCESS_GRANTED_YOUR_ACCOUNT);
      expect(exampleRequest()).toContain(`--user '${ACCOUNT_CONSUMER}:<your password>'`);

      // The account's grant does not reach the application, so there is
      // nothing to call as it until it is approved.
      await chooseIdentity('Application A');
      await screen.findByRole('button', { name: 'Request access' });
      expect(screen.queryByText('Call this API')).not.toBeInTheDocument();
    });

    it('calls as the approved application, never the unapproved account', async () => {
      detail = {
        ...detail,
        api: catalogEntry({ access_state: 'granted', auth_plugin: 'basic_auth' }),
        my_grant: grantFor(APP_A),
      };
      identities['app-a'] = { application: summary(APP_A), request: null, grant: grantFor(APP_A) };
      await openDetail('Access');

      // The account-wide state says "granted", but the account holds nothing.
      await screen.findByRole('button', { name: 'Request access' });
      expect(screen.queryByText('Call this API')).not.toBeInTheDocument();
      expect(screen.getByText('No access')).toBeInTheDocument();

      await chooseIdentity('Application A');
      await screen.findByText(ACCESS_GRANTED_APPLICATION);
      const example = exampleRequest();
      expect(example).toContain(
        `--user '${consumerUsernameForApplication('app-a')}:<your password>'`,
      );
      expect(example).not.toContain(ACCOUNT_CONSUMER);
      expect(screen.getByText(APPLICATION_CREDENTIALS_PAGE)).toBeInTheDocument();
    });

    it('switches the JWT subject between approved applications', async () => {
      detail = {
        ...detail,
        api: catalogEntry({ access_state: 'granted', auth_plugin: 'jwt_auth' }),
        my_grant: grantFor(APP_A),
      };
      identities['app-a'] = { application: summary(APP_A), request: null, grant: grantFor(APP_A) };
      identities['app-b'] = { application: summary(APP_B), request: null, grant: grantFor(APP_B) };
      await openDetail('Access');
      await screen.findByRole('button', { name: 'Request access' });

      await chooseIdentity('Application A');
      await screen.findByText(ACCESS_GRANTED_APPLICATION);
      expect(jwtSubject()).toBe(consumerUsernameForApplication('app-a'));

      await chooseIdentity('Application B');
      await screen.findByText(ACCESS_GRANTED_APPLICATION_B);
      expect(jwtSubject()).toBe(consumerUsernameForApplication('app-b'));
    });

    it('lets an API without approval be called as any identity', async () => {
      detail = {
        ...detail,
        api: catalogEntry({ requestable: false, access_state: 'open', auth_plugin: 'basic_auth' }),
      };
      await openDetail('Access');

      expect(await screen.findByText('Call this API')).toBeInTheDocument();
      expect(exampleRequest()).toContain(`--user '${ACCOUNT_CONSUMER}:<your password>'`);

      await chooseIdentity('Application B', 'Calling as');
      await waitFor(() =>
        expect(exampleRequest()).toContain(
          `--user '${consumerUsernameForApplication('app-b')}:<your password>'`,
        ),
      );
      // Open access has no per-identity grant to look up.
      expect(catalogApi.identityAccess).not.toHaveBeenCalled();
    });
  });
});

describe('more agent tools on an existing grant (issue #525)', () => {
  const TOOLS = {
    operations: [
      {
        id: 'tool-1',
        path: '/invoices',
        method: 'GET' as const,
        name: 'list',
        description: 'List',
      },
      {
        id: 'tool-2',
        path: '/invoices',
        method: 'POST' as const,
        name: 'create',
        description: 'Create',
      },
    ],
  };
  const NARROW: Grant = { ...GRANT, approved_tools: ['tool-1'] };

  it('asks for the uncovered tools while the grant stays in place', async () => {
    detail = {
      ...detail,
      api: catalogEntry({ access_state: 'granted', agents: TOOLS }),
      my_grant: NARROW,
    };
    identities.account = { ...NO_ACCESS, grant: NARROW };
    const pending: AccessRequest = {
      ...REQUEST,
      grant_id: GRANT.id,
      requested_tools: ['tool-2'],
    };
    const requestTools = vi.spyOn(grantsApi, 'requestTools').mockImplementation(async () => {
      identities.account = { ...NO_ACCESS, grant: NARROW, request: pending };
      return { access_request: pending };
    });
    await openDetail('Access');
    await screen.findByText(ACCESS_GRANTED_YOUR_ACCOUNT);
    // Only the tool the grant lacks is offered.
    expect(screen.queryByRole('checkbox', { name: LIST_OPERATION })).not.toBeInTheDocument();
    const submit = screen.getByRole('button', { name: 'Request tools' });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: CREATE_OPERATION }));
    changeField(WHY_DO_YOU_NEED_TOOLS, '  Create invoices  ');
    fireEvent.click(submit);
    await waitFor(() =>
      expect(requestTools).toHaveBeenCalledWith(GRANT.id, {
        requested_tools: ['tool-2'],
        justification: 'Create invoices',
      }),
    );
    expect(await screen.findByRole('button', { name: 'Withdraw tool request' })).toBeVisible();
    expect(screen.getByText(ACCESS_GRANTED_YOUR_ACCOUNT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request tools' })).not.toBeInTheDocument();
  });

  it('keeps a disabled application’s pending tool request withdrawable, and offers no new one', async () => {
    const disabledApp = {
      id: 'app-off',
      name: 'Old worker',
      owner_user_id: 'user-1',
      status: 'disabled' as const,
    };
    vi.spyOn(applicationsApi, 'list').mockResolvedValue({
      items: [
        {
          ...disabledApp,
          description: null,
          active_grants: 1,
          active_credentials: 0,
          created_at: API.created_at,
          updated_at: API.created_at,
        },
      ],
      total: 1,
    });
    const appGrant: Grant = { ...NARROW, application_id: 'app-off', application: disabledApp };
    const pending: AccessRequest = {
      ...REQUEST,
      application_id: 'app-off',
      grant_id: GRANT.id,
      requested_tools: ['tool-2'],
    };
    identities['app-off'] = { application: disabledApp, grant: appGrant, request: pending };
    detail = { ...detail, api: catalogEntry({ access_state: 'granted', agents: TOOLS }) };
    await openDetail('Access');
    await screen.findByRole('button', { name: 'Request access' });
    fireEvent.click(screen.getByLabelText('Requesting for'));
    fireEvent.click(await screen.findByRole('option', { name: 'Old worker (disabled)' }));
    expect(await screen.findByText(ACCESS_GRANTED_OLD_WORKER)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Withdraw tool request' })).toBeVisible();

    identities['app-off'] = { application: disabledApp, grant: appGrant, request: null };
    vi.spyOn(accessRequestsApi, 'cancel').mockResolvedValue({
      access_request: { ...pending, status: 'cancelled' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw tool request' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Withdraw tool request' }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole('button', { name: 'Request tools' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Give up access' })).toBeInTheDocument();
  });

  it('offers nothing to an all-tools grant', async () => {
    detail = {
      ...detail,
      api: catalogEntry({ access_state: 'granted', agents: TOOLS }),
      my_grant: GRANT,
    };
    identities.account = { ...NO_ACCESS, grant: GRANT };
    await openDetail('Access');
    await screen.findByText(ACCESS_GRANTED_YOUR_ACCOUNT);
    expect(screen.queryByRole('button', { name: 'Request tools' })).not.toBeInTheDocument();
  });
});

describe('catalog detail state', () => {
  it('labels a revoked request as revoked on the access card, as the server does', async () => {
    const revoked: AccessRequest = { ...REQUEST, status: 'revoked' };
    detail = { ...detail, api: catalogEntry({ access_state: 'revoked' }), my_request: revoked };
    identities.account = { ...NO_ACCESS, request: revoked };
    await openDetail('Access');

    await screen.findByText(LAST_DECISION);
    // The header (account-wide) and the card (this identity) agree.
    expect(screen.queryByText('No access')).not.toBeInTheDocument();
    expect(screen.getAllByText('Revoked').length).toBeGreaterThanOrEqual(2);
  });

  it('keeps the page and a half-written request when a background refetch fails', async () => {
    const { client } = renderPage(<CatalogDetailPage />);
    await screen.findByRole('heading', { name: API.name });
    selectTab('Access');
    await screen.findByLabelText(WHY_DO_YOU_NEED_ACCESS);
    changeField(WHY_DO_YOU_NEED_ACCESS, 'Half-written justification');

    vi.mocked(catalogApi.detail).mockRejectedValue(new Error('Bad gateway'));
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.catalog.detail('billing') });
    });

    expect(await screen.findByText(API_COULD_NOT_REFRESHED)).toBeInTheDocument();
    expect(screen.queryByText('API not found')).not.toBeInTheDocument();
    expect(screen.getByLabelText(WHY_DO_YOU_NEED_ACCESS)).toHaveValue('Half-written justification');
  });
});
