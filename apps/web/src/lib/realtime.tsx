import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createRealtime,
  type Realtime,
  type RealtimeEvents,
} from '@nestjs-monorepo/api-client';
import {
  createContext,
  useContext,
  useEffect,
  useCallback,
  useRef,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useFeature } from '@/lib/features';
import { meQuery, sessionIdentity } from '@/lib/session';

/** Refetched on every reconnect, besides the notifications and the panels. */
const reconnectKeys = [
  // capability:data-transfer begin
  ['data', 'transfers'],
  // capability:data-transfer end
  // capability:bulk begin
  ['data', 'bulk-runs'],
  // capability:bulk end
  // capability:approvals begin
  ['approvals'],
  // capability:approvals end
] as const;

/** A job query (transfer, bulk run) whose data says it ended. */
const hasEnded = (data: unknown) => {
  const status = (data as { status?: unknown } | undefined)?.status;
  return status === 'completed' || status === 'failed';
};

const RealtimeContext = createContext<Realtime | undefined>(undefined);

/**
 * The longest base of a pause between two tries. A connection that held for
 * longer than this was a good one: the next pause is short again.
 */
const LONGEST_PAUSE = 60_000;

/** Unless it is connected, connecting, or socket.io tries again by itself. */
function connect({ socket }: Realtime) {
  if (!socket.active) {
    socket.connect();
  }
}

/**
 * One socket per session identity (apps/api/src/modules/realtime/README.md,
 * "Connecting"), only when the deployment has `realtime` on. Mounted inside
 * the `_app` layout, so it ends with the session. The API ends a socket with
 * the cookie that opened it: a re-authentication or a new password, here or in
 * another tab, makes a new one, and the socket connects again with that. On
 * every reconnect the notifications and the record panels' queries are
 * refetched: events sent while offline are lost.
 * Other features read the socket with `useRealtime` / `useRealtimeEvent`.
 */
export function RealtimeProvider(props: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const enabled = useFeature('realtime');
  const { data: me, dataUpdatedAt: meReadAt } = useQuery(meQuery);
  const identity = sessionIdentity(me);
  const active = enabled && identity !== null;
  // Made (not yet connected) per session identity; the effect connects it.
  const realtime = useMemo(
    () =>
      active
        ? // Same origin (Vite's proxy, Caddy): the __Host-sid cookie rides along.
          createRealtime({
            url: globalThis.location.origin,
            socket: { autoConnect: false },
          })
        : undefined,
    // The identity this socket belongs to.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [active, identity],
  );

  useEffect(() => {
    if (!realtime) {
      return;
    }
    const { socket } = realtime;
    let connectedAt = 0;
    let tries = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // socket.io leaves alone what the API ended or refused (`active`).
    const tryLater = () => {
      const pause = Math.min(1_000 * 2 ** tries, LONGEST_PAUSE);
      tries += 1;
      clearTimeout(retry);
      // At random up to twice that: not every browser at the same moment.
      retry = setTimeout(() => connect(realtime), pause * (1 + Math.random()));
    };
    const onDisconnect = (reason: string) => {
      if (reason === 'io server disconnect') {
        if (Date.now() - connectedAt > LONGEST_PAUSE) {
          tries = 0;
        }
        tryLater();
      }
    };
    const onRefused = (error: Error & { data?: { code?: string } }) => {
      // "unauthorized" is an answer: nobody is signed in, or see below.
      if (!socket.active && error.data?.code !== 'unauthorized') {
        tryLater();
      }
    };
    const onConnect = () => {
      if (connectedAt > 0) {
        void queryClient.invalidateQueries({ queryKey: ['notifications'] });
        // components/records/panels (panelKeys): their comments and files.
        void queryClient.invalidateQueries({ queryKey: ['panels'] });
        // Jobs and approvals that ended while offline: their events are lost
        // (features/transfer, features/bulk, features/approvals).
        for (const queryKey of reconnectKeys) {
          void queryClient.invalidateQueries({ queryKey });
        }
        // The jobs on screen, except those already over (nothing to learn).
        for (const queryKey of [
          // capability:data-transfer begin
          ['data', 'transfer'],
          // capability:data-transfer end
          // capability:bulk begin
          ['bulk'],
          // capability:bulk end
        ]) {
          void queryClient.invalidateQueries({
            queryKey,
            predicate: ({ queryKey: key, state }) =>
              // ['data','transfer',id,'errors'] is a report file, not a job.
              key[3] !== 'errors' && !hasEnded(state.data),
          });
        }
      }
      connectedAt = Date.now();
    };
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onRefused);
    return () => {
      clearTimeout(retry);
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onRefused);
      realtime.close();
    };
  }, [realtime, queryClient]);

  // The first try, and one more each time `me` is read anew: a user who must
  // do something first (set two-factor up) keeps the session, is refused as
  // "unauthorized" until then, and has done it when `me` is read again.
  useEffect(() => {
    if (realtime) {
      connect(realtime);
    }
  }, [realtime, meReadAt]);

  return (
    <RealtimeContext.Provider value={realtime}>
      {props.children}
    </RealtimeContext.Provider>
  );
}

/** The signed-in session's socket; undefined while connecting or when `realtime` is off. */
export function useRealtime(): Realtime | undefined {
  return useContext(RealtimeContext);
}

/**
 * Listens to one of the API's events (`RealtimeEvents`) while mounted. The
 * handler may change on every render; the subscription follows the socket.
 */
export function useRealtimeEvent<E extends keyof RealtimeEvents>(
  event: E,
  handler: RealtimeEvents[E],
) {
  const realtime = useRealtime();
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });
  useEffect(() => {
    if (!realtime) {
      return;
    }
    const forward = ((...args: unknown[]) =>
      (latest.current as (...a: unknown[]) => void)(
        ...args,
      )) as RealtimeEvents[E];
    return realtime.on(event, forward);
  }, [realtime, event]);
}

/**
 * Whether the socket is connected right now: false while it connects, after
 * it drops (until it is back) and when `realtime` is off. A query that
 * polls only as a fallback asks this (`useLivePoll`).
 */
export function useRealtimeConnected(): boolean {
  const realtime = useRealtime();
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!realtime) {
        return () => undefined;
      }
      realtime.socket.on('connect', notify);
      realtime.socket.on('disconnect', notify);
      return () => {
        realtime.socket.off('connect', notify);
        realtime.socket.off('disconnect', notify);
      };
    },
    [realtime],
  );
  return useSyncExternalStore(subscribe, () => !!realtime?.socket.connected);
}

/**
 * Without realtime nothing pushes: a page that is open and watched (an inbox)
 * asks again this often. Not for the signed-in layout, which stays mounted
 * on an unattended tab: a timer there would keep the session alive
 * (`useRefreshOnInput`).
 */
export const pollInterval = 60_000;

/** A job as a poll sees it: its id and the status last read (if any). */
export interface PolledJob {
  id: string;
  status?: string;
}

/**
 * The polling of queries that realtime events settle (an export, a bulk
 * run): `interval(jobs)` is for `refetchInterval`. `fast` ms without a
 * connected socket (switched off, connecting, dropped); with one, `false`:
 * the events carry the progress (`data.progress`, `bulk.progress`) and the
 * end (`*.finished`, `*.failed`). After `push(id)` (the end event for that
 * job arrived) the job is polled `fast` until it has ended, as the event is
 * sent just before the queue marks the job done, so the refetch it causes
 * may still see it running.
 */
export function useLivePoll(fast: number) {
  const connected = useRealtimeConnected();
  const [pushed, setPushed] = useState<ReadonlySet<string>>(new Set());
  return {
    interval: (jobs: readonly PolledJob[]): number | false =>
      !connected || jobs.some((job) => pushed.has(job.id)) ? fast : false,
    push: (id: string) => setPushed((current) => new Set(current).add(id)),
  };
}

/**
 * A job's counters as a progress event reports them, applied to the query
 * data (a transfer, a bulk run, or an item of a list): a job already over is
 * left as it is (a late event must not undo its end).
 */
export function withProgress<
  T extends { status: string; progress: Record<string, number> },
>(job: T, progress: Record<string, number | undefined>): T {
  if (job.status === 'completed' || job.status === 'failed') {
    return job;
  }
  const counters = Object.fromEntries(
    Object.entries(progress).filter(([, value]) => value !== undefined),
  ) as Record<string, number>;
  return {
    ...job,
    status: 'running',
    progress: { ...job.progress, ...counters },
  };
}
