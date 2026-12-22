import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useCreateUnit } from '@/lib/create-units';
import { unitsHandler } from '@/test/people';
import { server } from '@/test/server';

const NORTH = { id: 'u1', name: 'North' };
const SOUTH = { id: 'u2', name: 'South' };
const BOTH = [
  { label: 'North', value: 'u1' },
  { label: 'South', value: 'u2' },
];
const NOTHING = { options: [], required: false };

describe('useCreateUnit', () => {
  it.each([
    {
      who: 'limited to several units: one must be chosen',
      units: [NORTH, SOUTH],
      limited: true,
      choice: { options: BOTH, required: true },
    },
    {
      who: 'limited to one: it is sent without asking',
      units: [NORTH],
      limited: true,
      choice: { ...NOTHING, only: 'u1' },
    },
    {
      who: 'who may create anywhere: a choice that may be left out',
      units: [NORTH, SOUTH],
      limited: false,
      choice: { options: BOTH, required: false },
    },
    {
      who: 'who may create anywhere, with a single unit: nothing',
      units: [NORTH],
      limited: false,
      choice: NOTHING,
    },
  ])('someone $who', async ({ units, limited, choice }) => {
    const asked: URLSearchParams[] = [];
    server.use(unitsHandler(units, asked, limited));
    const client = new QueryClient();
    const { result, rerender } = renderHook(
      (props: { on: boolean }) => useCreateUnit('Note', props.on),
      {
        initialProps: { on: true },
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(asked).toHaveLength(1));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(asked[0]?.get('creates')).toBe('Note');
    expect(result.current).toEqual(choice);

    // An edit asks nothing, though the units are known by now.
    rerender({ on: false });
    expect(result.current).toEqual(NOTHING);
  });
});
