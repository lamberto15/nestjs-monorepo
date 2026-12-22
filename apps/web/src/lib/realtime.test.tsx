import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealtimeProvider } from '@/lib/realtime';
import { featuresQuery, meQuery } from '@/lib/session';
import { createFakeRealtime, type FakeRealtime } from '@/test/fake-realtime';
import { allFeatures, signedInUser } from '@/test/server';

let socket: FakeRealtime;
vi.mock('@nestjs-monorepo/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nestjs-monorepo/api-client')>()),
  createRealtime: vi.fn(() => (socket = createFakeRealtime())),
}));

/** A signed-in user's provider, its socket connecting. */
function mount() {
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, signedInUser);
  client.setQueryData(featuresQuery.queryKey, {
    ...allFeatures,
    realtime: true,
  });
  return render(
    <QueryClientProvider client={client}>
      <RealtimeProvider>page</RealtimeProvider>
    </QueryClientProvider>,
  );
}

const emit = (...event: [string, ...unknown[]]) =>
  act(() => socket.emit(...event));
const wait = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

describe('a socket the API ended or refused', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // The pause is 1 to 2 times its base: 1.5 times here.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('connects again after a pause, a longer one when it ends at once', () => {
    mount();
    emit('connect');
    // As when the session gets a new cookie: a re-authentication, a password.
    emit('disconnect', 'io server disconnect');
    wait(1_499);
    expect(socket.connects).toBe(1);
    wait(1);
    expect(socket.connects).toBe(2);

    emit('connect');
    emit('disconnect', 'io server disconnect');
    wait(2_999);
    expect(socket.connects).toBe(2);
    wait(1);
    expect(socket.connects).toBe(3);

    // It held: the next end is a new one.
    emit('connect');
    wait(5 * 60_000);
    emit('disconnect', 'io server disconnect');
    wait(1_500);
    expect(socket.connects).toBe(4);
  });

  it('tries again when the API could not tell, not when it said no', () => {
    const refused = (code: string) =>
      Object.assign(new Error(code), { data: { code } });
    mount();
    emit('connect_error', refused('unavailable'));
    wait(1_500);
    expect(socket.connects).toBe(2);
    emit('connect_error', refused('unauthorized'));
    wait(10 * 60_000);
    expect(socket.connects).toBe(2);
  });

  it('stays closed once the page of the signed-in user is gone', () => {
    const { unmount } = mount();
    emit('connect');
    emit('disconnect', 'io server disconnect');
    unmount();
    wait(10 * 60_000);
    expect(socket.connects).toBe(1);
  });
});
