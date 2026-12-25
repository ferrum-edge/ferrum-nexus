import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import type {
  ListNotificationsQuery,
  ListNotificationsResponse,
  MarkNotificationsReadRequest,
  MarkNotificationsReadResponse,
  UnreadNotificationCountResponse,
} from '@ferrum-nexus/shared';
import { notificationsApi } from '../lib/api';
import { queryKeys } from './keys';

/** Poll interval for the header bell. */
export const NOTIFICATION_POLL_MS = 20_000;

/** In-app notifications, polled so an open list stays roughly live. */
export function useNotifications(
  query: ListNotificationsQuery = {},
  enabled = true,
): UseQueryResult<ListNotificationsResponse> {
  return useQuery({
    queryKey: queryKeys.notifications.list(query),
    queryFn: () => notificationsApi.list(query),
    enabled,
    refetchInterval: NOTIFICATION_POLL_MS,
    staleTime: NOTIFICATION_POLL_MS / 2,
  });
}

const BELL_QUERY: ListNotificationsQuery = { limit: 10 };

/**
 * The header bell's unread count and latest notifications. Closed, it polls the
 * count; open, the list, whose response carries the same count and stores it
 * for `count`. Each read drops a running read of the other kind, so an older
 * answer never replaces a newer count. Both are always stale, so opening and
 * closing the menu read at once.
 */
export function useNotificationBell(open: boolean): {
  count: UseQueryResult<UnreadNotificationCountResponse>;
  list: UseQueryResult<ListNotificationsResponse>;
} {
  const queryClient = useQueryClient();
  const listKey = queryKeys.notifications.list(BELL_QUERY);
  const count = useQuery({
    queryKey: queryKeys.notifications.unreadCount,
    queryFn: () => {
      void queryClient.cancelQueries({ queryKey: listKey, exact: true });
      return notificationsApi.unreadCount();
    },
    enabled: !open,
    refetchInterval: NOTIFICATION_POLL_MS,
    staleTime: 0,
  });
  const list = useQuery({
    queryKey: listKey,
    queryFn: async ({ signal }) => {
      void queryClient.cancelQueries({ queryKey: queryKeys.notifications.unreadCount });
      const page = await notificationsApi.list(BELL_QUERY);
      // Aborted by a mark, by closing the menu or by a change of account.
      if (!signal.aborted) {
        queryClient.setQueryData<UnreadNotificationCountResponse>(
          queryKeys.notifications.unreadCount,
          { unread_count: page.unread_count },
        );
      }
      return page;
    },
    enabled: open,
    refetchInterval: NOTIFICATION_POLL_MS,
    staleTime: 0,
  });
  return { count, list };
}

/** Mark specific notifications (or all of them) as read. */
export function useMarkNotificationsRead(): UseMutationResult<
  MarkNotificationsReadResponse,
  Error,
  MarkNotificationsReadRequest
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: MarkNotificationsReadRequest) => notificationsApi.markRead(body),
    onSuccess: async () => {
      // A read that started before the write may answer with the old state, so
      // drop those and read again. The response's own count is not cached: it
      // may arrive out of order, or after another account has signed in.
      await queryClient.cancelQueries({ queryKey: queryKeys.notifications.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all });
    },
  });
}
