import {
  unwrap,
  // capability:inbox begin
  type GetResponse,
  // capability:inbox end
} from '@nestjs-monorepo/api-client';
import {
  // capability:inbox begin
  infiniteQueryOptions,
  // capability:inbox end
  // capability:presence begin
  queryOptions,
  // capability:presence end
  // capability:inbox begin
  useMutation,
  // capability:inbox end
  // capability:presence begin
  useQuery,
  // capability:presence end
  useQueryClient,
} from '@tanstack/react-query';
// capability:presence begin
import { useEffect } from 'react';
// capability:presence end
import { api } from '@/lib/api';
// capability:presence begin
import { useAttended } from '@/lib/attended';
import { useRealtimeEvent } from '@/lib/realtime';
// capability:presence end

// capability:inbox begin
/** What waits on the person (apps/api/src/modules/inbox/README.md): `GET /v1/inbox`. */
export type WorkItem = GetResponse<'/v1/inbox'>['items'][number];

export const workQuery = infiniteQueryOptions({
  queryKey: ['work', 'inbox'],
  initialPageParam: undefined as string | undefined,
  queryFn: ({ pageParam }) =>
    unwrap(
      api.GET('/v1/inbox', {
        params: {
          query: { limit: 20, ...(pageParam && { cursor: pageParam }) },
        },
      }),
    ),
  getNextPageParam: (last) => last.nextCursor ?? undefined,
});

/** Dismisses an item that can be dismissed (a mention is marked read). */
export function useDismissWork() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (key: string) =>
      unwrap(api.POST('/v1/inbox/dismiss', { body: { key } })),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: workQuery.queryKey }),
  });
}
// capability:inbox end

// capability:presence begin
/** Beats this often while the page is open; the API forgets a person after 45 seconds. */
export const PRESENCE_BEAT_MS = 15_000;

export const presenceQuery = (subject: string, recordId: string) =>
  queryOptions({
    queryKey: ['work', 'presence', subject, recordId],
    queryFn: () =>
      unwrap(
        api.GET('/v1/presence/{subject}/{recordId}', {
          params: { path: { subject, recordId } },
        }),
      ),
  });

/**
 * Says the person is viewing or editing the record while the page is open and
 * used (a beat every PRESENCE_BEAT_MS, leaving on unmount) and returns the
 * others there. The list refetches when `record.presence` arrives for the record.
 * Advisory: the ETag still guards saving.
 */
export function usePresence(
  subject: string,
  recordId: string,
  mode: 'viewing' | 'editing',
) {
  const queryClient = useQueryClient();
  const query = presenceQuery(subject, recordId);
  const attended = useAttended();
  useEffect(() => {
    if (!attended) return undefined;
    // Made here: a new array at each render would leave and come back each time.
    const { queryKey } = presenceQuery(subject, recordId);
    const beat = () =>
      api
        .PUT('/v1/presence/{subject}/{recordId}', {
          params: { path: { subject, recordId } },
          body: { mode },
        })
        .then((result) => {
          if (result.data) {
            queryClient.setQueryData(queryKey, result.data);
          }
        })
        .catch(() => undefined);
    void beat();
    const timer = setInterval(() => void beat(), PRESENCE_BEAT_MS);
    return () => {
      clearInterval(timer);
      void api
        .DELETE('/v1/presence/{subject}/{recordId}', {
          params: { path: { subject, recordId } },
        })
        .catch(() => undefined);
    };
  }, [attended, queryClient, subject, recordId, mode]);
  useRealtimeEvent('record.presence', (event) => {
    if (event.subject === subject && event.recordId === recordId) {
      void queryClient.invalidateQueries({ queryKey: query.queryKey });
    }
  });
  const others = useQuery({ ...query, staleTime: PRESENCE_BEAT_MS });
  return others.data?.items.filter((person) => !person.self) ?? [];
}
// capability:presence end
