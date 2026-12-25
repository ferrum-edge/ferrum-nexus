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

/**
 * In-app notifications, polled so an open list stays roughly live.
 *
 * A caller that turns `enabled` on and off passes `staleTime: 0`, so enabling
 * it always loads the list instead of showing one from up to 10 s before.
 */
export function useNotifications(
  query: ListNotificationsQuery = {},
  enabled = true,
  staleTime = NOTIFICATION_POLL_MS / 2,
): UseQueryResult<ListNotificationsResponse> {
  return useQuery({
    queryKey: queryKeys.notifications.list(query),
    queryFn: () => notificationsApi.list(query),
    enabled,
    refetchInterval: NOTIFICATION_POLL_MS,
    staleTime,
  });
}

/**
 * The unread count alone: what the bell polls while its menu is closed.
 * Always stale, so closing the menu refreshes it at once and the badge is
 * never older than one poll interval.
 */
export function useUnreadNotificationCount(
  enabled = true,
): UseQueryResult<UnreadNotificationCountResponse> {
  return useQuery({
    queryKey: queryKeys.notifications.unreadCount,
    queryFn: () => notificationsApi.unreadCount(),
    enabled,
    refetchInterval: NOTIFICATION_POLL_MS,
    staleTime: 0,
  });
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
    onSuccess: async ({ unread_count }) => {
      // Drop a count read that started before the write, then show the
      // response's count at once. The refetch settles two overlapping marks
      // whose responses arrived out of order.
      await queryClient.cancelQueries({ queryKey: queryKeys.notifications.unreadCount });
      queryClient.setQueryData<UnreadNotificationCountResponse>(
        queryKeys.notifications.unreadCount,
        { unread_count },
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all });
    },
  });
}
