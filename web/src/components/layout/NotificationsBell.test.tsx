import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ListNotificationsResponse,
  MarkNotificationsReadResponse,
  Notification,
  UnreadNotificationCountResponse,
} from '@ferrum-nexus/shared';
import { CREATED_AT } from '../../../test/fixtures';
import { clearClients, deferred, renderPage } from '../../../test/helpers';
import { queryKeys } from '../../hooks/keys';
import { NOTIFICATION_POLL_MS } from '../../hooks/useNotifications';
import { notificationsApi } from '../../lib/api';
import { NotificationsBell } from './NotificationsBell';

const BELL = /^Notifications/;

vi.mock('@tanstack/react-router', async () => {
  const { TestLink } = await import('../../../test/helpers');
  return { Link: TestLink, useNavigate: () => vi.fn() };
});

// Radix positions an open menu with layout measurements jsdom cannot answer,
// and opening it there never settles. The bell's own behaviour is what this
// file covers, so the menu primitives render their content in place, and a
// click on the trigger opens and closes it.
vi.mock('@radix-ui/react-dropdown-menu', async () => {
  const { cloneElement, createContext, useContext } = await import('react');
  const Menu = createContext({ open: false, toggle: (): void => undefined });
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Root: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      children?: ReactNode;
    }) => (
      <Menu.Provider value={{ open, toggle: () => onOpenChange(!open) }}>{children}</Menu.Provider>
    ),
    Trigger: ({ children }: { children: ReactElement<{ onClick?: () => void }> }) =>
      cloneElement(children, { onClick: useContext(Menu).toggle }),
    Portal: Pass,
    Content: ({ children }: { children?: ReactNode }) =>
      useContext(Menu).open ? <div role="menu">{children}</div> : null,
    Item: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) =>
      onSelect ? (
        <div role="menuitem" onClick={onSelect}>
          {children}
        </div>
      ) : (
        <>{children}</>
      ),
  };
});

let notifications: Notification[];

const unreadCount = (): number =>
  notifications.filter((notification) => notification.read_at === null).length;

const bell = (): HTMLElement => screen.getByRole('button', { name: BELL });

/** Advance the fake clock and let whatever it started settle. */
const tick = (ms: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  notifications = Array.from({ length: 2 }, (_, index) => ({
    id: `notification-${index + 1}`,
    user_id: 'user-1',
    type: 'message_received' as const,
    title: `Notification ${index + 1}`,
    body: `Message ${index + 1}`,
    link: null,
    read_at: null,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  }));
  vi.spyOn(notificationsApi, 'list').mockImplementation(async () => ({
    items: notifications,
    total: notifications.length,
    unread_count: unreadCount(),
  }));
  vi.spyOn(notificationsApi, 'unreadCount').mockImplementation(async () => ({
    unread_count: unreadCount(),
  }));
  vi.spyOn(notificationsApi, 'markRead').mockImplementation(async (body) => {
    const before = unreadCount();
    notifications = notifications.map((item) =>
      body.all || body.ids?.includes(item.id) ? { ...item, read_at: CREATED_AT } : item,
    );
    return { updated: before - unreadCount(), unread_count: unreadCount() };
  });
});

afterEach(() => {
  cleanup();
  clearClients();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('notifications bell', () => {
  it('links the preview to the full inbox and marks all read', async () => {
    renderPage(<NotificationsBell />);
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications, 2 unread' }));
    expect(await screen.findByText('Notification 1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View all' })).toHaveAttribute(
      'href',
      '/notifications',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(notificationsApi.markRead).toHaveBeenCalledWith({ all: true }));
    expect(await screen.findByRole('button', { name: 'Notifications' })).toBeInTheDocument();
    expect(await screen.findByText('All caught up')).toBeInTheDocument();
  });

  it('polls only the count while closed and only the list while open', async () => {
    vi.useFakeTimers();
    const { unmount } = renderPage(<NotificationsBell />);
    await tick(5);
    expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(1);

    // The badge picks up a new notification at the next poll.
    notifications = [...notifications, { ...notifications[0]!, id: 'notification-3' }];
    await tick(NOTIFICATION_POLL_MS);
    expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(2);
    expect(notificationsApi.list).not.toHaveBeenCalled();
    expect(bell()).toHaveAccessibleName('Notifications, 3 unread');

    // Opening loads the list at once, and says so rather than "nothing here".
    fireEvent.click(bell());
    expect(screen.queryByText('Nothing here yet')).not.toBeInTheDocument();
    expect(bell()).toHaveAccessibleName('Notifications, 3 unread');
    await tick(5);
    expect(notificationsApi.list).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Notification 2')).toBeInTheDocument();
    await tick(NOTIFICATION_POLL_MS);
    expect(notificationsApi.list).toHaveBeenCalledTimes(2);
    expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(2);

    // Closing reads the count at once, then polls it again.
    fireEvent.click(bell());
    await tick(NOTIFICATION_POLL_MS + 5);
    expect(notificationsApi.list).toHaveBeenCalledTimes(2);
    expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(4);

    // Reopening soon after still loads the list again.
    fireEvent.click(bell());
    await tick(5);
    fireEvent.click(bell());
    await tick(5);
    fireEvent.click(bell());
    await tick(5);
    expect(notificationsApi.list).toHaveBeenCalledTimes(4);

    // Signing out unmounts the header.
    unmount();
    vi.mocked(notificationsApi.list).mockClear();
    vi.mocked(notificationsApi.unreadCount).mockClear();
    await tick(NOTIFICATION_POLL_MS * 2);
    expect(notificationsApi.list).not.toHaveBeenCalled();
    expect(notificationsApi.unreadCount).not.toHaveBeenCalled();
  });

  it('agrees with a list that shows a notification newer than the count', async () => {
    const arrived = notifications.slice(0, 1);
    notifications = [];
    renderPage(<NotificationsBell />);
    await waitFor(() => expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    expect(bell()).toHaveAccessibleName('Notifications');

    // It arrives after the count was read and before the menu opens. The list
    // counts every unread notification, not only the rows on its page.
    notifications = arrived;
    vi.mocked(notificationsApi.list).mockResolvedValueOnce({
      items: arrived,
      total: 12,
      unread_count: 12,
    });
    fireEvent.click(bell());
    expect(await screen.findByText('Notification 1')).toBeInTheDocument();
    expect(await screen.findByText('12 unread')).toBeInTheDocument();
    expect(bell()).toHaveAccessibleName('Notifications, 12 unread');
    expect(screen.queryByText('All caught up')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeEnabled();
    expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(1);
  });

  it('keeps the count from the list on closing, whatever the count read does', async () => {
    const old = deferred<UnreadNotificationCountResponse>();
    vi.mocked(notificationsApi.unreadCount).mockReturnValueOnce(old.promise);
    renderPage(<NotificationsBell />);
    await waitFor(() => expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(1));
    fireEvent.click(bell());
    expect(await screen.findByText('2 unread')).toBeInTheDocument();
    // A count read from before the menu opened answers late.
    await act(async () => old.resolve({ unread_count: 0 }));
    expect(bell()).toHaveAccessibleName('Notifications, 2 unread');

    vi.mocked(notificationsApi.unreadCount).mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(bell());
    expect(bell()).toHaveAccessibleName('Notifications, 2 unread');
    await waitFor(() => expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(2));
    await act(async () => undefined);
    expect(bell()).toHaveAccessibleName('Notifications, 2 unread');
  });

  it('drops a list still loading when the menu closes', async () => {
    const late = deferred<ListNotificationsResponse>();
    vi.mocked(notificationsApi.list).mockReturnValueOnce(late.promise);
    renderPage(<NotificationsBell />);
    await screen.findByRole('button', { name: 'Notifications, 2 unread' });
    const old: ListNotificationsResponse = { items: notifications, total: 2, unread_count: 2 };
    fireEvent.click(bell());
    await waitFor(() => expect(notificationsApi.list).toHaveBeenCalledTimes(1));
    notifications = notifications.map((item) => ({ ...item, read_at: CREATED_AT }));
    fireEvent.click(bell());
    expect(await screen.findByRole('button', { name: 'Notifications' })).toBeInTheDocument();
    await act(async () => late.resolve(old));
    expect(bell()).toHaveAccessibleName('Notifications');
  });

  it('updates the badge and the list after reading one notification', async () => {
    renderPage(<NotificationsBell />);
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications, 2 unread' }));
    fireEvent.click(await screen.findByText('Notification 1'));
    await waitFor(() =>
      expect(notificationsApi.markRead).toHaveBeenCalledWith({ ids: ['notification-1'] }),
    );
    // Choosing an item closes the menu.
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }));
    expect(await screen.findByText('1 unread')).toBeInTheDocument();
  });

  it('keeps the known count on the badge when the list cannot be loaded', async () => {
    vi.mocked(notificationsApi.list).mockRejectedValue(new Error('offline'));
    renderPage(<NotificationsBell />);
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications, 2 unread' }));
    expect(await screen.findByText('Notifications unavailable')).toBeInTheDocument();
    expect(bell()).toHaveAccessibleName('Notifications, 2 unread');
    expect(screen.getByText('2 unread')).toBeInTheDocument();
  });

  it('ignores a list read from before a mark, and an old list shown on reopening', async () => {
    notifications = notifications.slice(0, 1);
    const old: ListNotificationsResponse = { items: notifications, total: 1, unread_count: 1 };
    const { client } = renderPage(<NotificationsBell />);
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }));
    await screen.findByText('Notification 1');
    fireEvent.click(bell());

    // Reopened, the cached row is chosen while the list is still loading.
    const late = deferred<ListNotificationsResponse>();
    vi.mocked(notificationsApi.list).mockReturnValueOnce(late.promise);
    fireEvent.click(bell());
    fireEvent.click(screen.getByText('Notification 1'));
    expect(await screen.findByRole('button', { name: 'Notifications' })).toBeInTheDocument();
    await act(async () => late.resolve(old));
    expect(bell()).toHaveAccessibleName('Notifications');
    const state = client.getQueryState(queryKeys.notifications.list({ limit: 10 }));
    expect(state).toMatchObject({ status: 'success', fetchStatus: 'idle', error: null });

    // The old row is still cached. Showing it does not bring the badge back.
    const fresh = deferred<ListNotificationsResponse>();
    vi.mocked(notificationsApi.list).mockReturnValueOnce(fresh.promise);
    fireEvent.click(bell());
    expect(screen.getByText('Notification 1')).toBeInTheDocument();
    expect(bell()).toHaveAccessibleName('Notifications');
    expect(screen.getByText('All caught up')).toBeInTheDocument();
    await act(async () => fresh.resolve({ items: notifications, total: 1, unread_count: 0 }));
    expect(bell()).toHaveAccessibleName('Notifications');
  });

  it('shows no error after a mark drops the first list read', async () => {
    renderPage(<NotificationsBell />);
    await screen.findByRole('button', { name: 'Notifications, 2 unread' });
    vi.mocked(notificationsApi.list).mockReturnValueOnce(new Promise(() => undefined));
    fireEvent.click(bell());
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    fireEvent.click(bell());
    expect(await screen.findByRole('button', { name: 'Notifications' })).toBeInTheDocument();
    fireEvent.click(bell());
    expect(await screen.findByText('Notification 1')).toBeInTheDocument();
    expect(screen.queryByText('Notifications unavailable')).not.toBeInTheDocument();
  });

  it('settles two overlapping marks whose responses arrive out of order', async () => {
    const answers = [
      deferred<MarkNotificationsReadResponse>(),
      deferred<MarkNotificationsReadResponse>(),
    ];
    let marks = 0;
    vi.mocked(notificationsApi.markRead).mockImplementation((body) => {
      notifications = notifications.map((item) =>
        body.ids?.includes(item.id) ? { ...item, read_at: CREATED_AT } : item,
      );
      return answers[marks++]!.promise;
    });
    renderPage(<NotificationsBell />);
    await screen.findByRole('button', { name: 'Notifications, 2 unread' });
    for (const title of ['Notification 1', 'Notification 2']) {
      fireEvent.click(bell());
      fireEvent.click(await screen.findByText(title));
    }
    await waitFor(() => expect(notificationsApi.markRead).toHaveBeenCalledTimes(2));

    await act(async () => answers[1]!.resolve({ updated: 1, unread_count: 0 }));
    expect(await screen.findByRole('button', { name: 'Notifications' })).toBeInTheDocument();
    // The first response is older than the badge, and only causes another read.
    vi.mocked(notificationsApi.unreadCount).mockClear();
    vi.mocked(notificationsApi.unreadCount).mockReturnValueOnce(new Promise(() => undefined));
    await act(async () => answers[0]!.resolve({ updated: 1, unread_count: 1 }));
    await waitFor(() => expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(1));
    expect(bell()).toHaveAccessibleName('Notifications');
  });

  it('never shows the count of an account that signed out during a mark', async () => {
    const answer = deferred<MarkNotificationsReadResponse>();
    vi.mocked(notificationsApi.markRead).mockReturnValue(answer.promise);
    const { client, rerender } = renderPage(<NotificationsBell />);
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications, 2 unread' }));
    fireEvent.click(await screen.findByText('Notification 1'));
    await waitFor(() => expect(notificationsApi.markRead).toHaveBeenCalledTimes(1));

    // Sign-out unmounts the header and clears the session's cache.
    rerender(<p>Signed out</p>);
    client.removeQueries({ queryKey: queryKeys.notifications.all });
    client.getMutationCache().clear();

    // The next account's own reads, before and after the late response.
    const dropped = deferred<UnreadNotificationCountResponse>();
    const own = deferred<UnreadNotificationCountResponse>();
    vi.mocked(notificationsApi.unreadCount)
      .mockClear()
      .mockReturnValueOnce(dropped.promise)
      .mockReturnValueOnce(own.promise);
    rerender(<NotificationsBell />);
    await waitFor(() => expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(1));
    await act(async () => answer.resolve({ updated: 1, unread_count: 1 }));
    await waitFor(() => expect(notificationsApi.unreadCount).toHaveBeenCalledTimes(2));
    expect(client.getQueryData(queryKeys.notifications.unreadCount)).toBeUndefined();
    await act(async () => own.resolve({ unread_count: 5 }));
    expect(
      await screen.findByRole('button', { name: 'Notifications, 5 unread' }),
    ).toBeInTheDocument();
  });
});
