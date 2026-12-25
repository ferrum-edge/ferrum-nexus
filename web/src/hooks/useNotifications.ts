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

/** The unread count alone, polled for the header bell's badge. */
export function useUnreadNotificationCount(): UseQueryResult<UnreadNotificationCountResponse> {
  return useQuery({
    queryKey: queryKeys.notifications.unreadCount,
    queryFn: () => notificationsApi.unreadCount(),
    refetchInterval: NOTIFICATION_POLL_MS,
    staleTime: NOTIFICATION_POLL_MS / 2,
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
    onSuccess: async () => {
      // A read that started before the write may answer with the old state, so
      // drop those and read again. The response's own count is not cached: it
      // may arrive out of order, or after another account has signed in.
      await queryClient.cancelQueries({ queryKey: queryKeys.notifications.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all });
    },
  });
}
