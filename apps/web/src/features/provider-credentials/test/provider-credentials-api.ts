import { http, HttpResponse } from 'msw/http';
import { unitsHandler } from '@/test/people';
import { problem, server } from '@/test/server';
import { useSignedIn } from '@/test/signed-in';
import type { Credential, Provider } from '../queries';

// The provider credentials API in memory (msw), recording what the page sent.

export const SALES = '0199a000-0000-7000-8000-000000000001';
export const SUPPORT = '0199a000-0000-7000-8000-000000000002';
const MAIN = '0199a000-0000-7000-8000-0000000000a1';

const twilio: Provider = {
  kind: 'sms',
  kindLabel: 'Text messages (SMS)',
  key: 'twilio',
  label: 'Twilio',
  checked: true,
  fields: [
    {
      name: 'accountSid',
      title: 'Account SID',
      description: null,
      required: true,
      secret: false,
      options: null,
    },
    {
      name: 'authToken',
      title: 'Auth token',
      description: null,
      required: true,
      secret: true,
      options: null,
    },
  ],
};
const ses: Provider = {
  kind: 'mail',
  kindLabel: 'Email',
  key: 'ses',
  label: 'Amazon SES',
  checked: false,
  fields: [
    {
      name: 'region',
      title: 'Region',
      description: 'Where the account is.',
      required: true,
      secret: false,
      options: ['eu-west-1', 'us-east-1'],
    },
    {
      name: 'secretAccessKey',
      title: 'Secret access key',
      description: null,
      required: true,
      secret: true,
      options: null,
    },
  ],
};

export const credential = (over: Partial<Credential> = {}): Credential => ({
  id: MAIN,
  kind: 'sms',
  provider: 'twilio',
  name: 'Main account',
  fields: { accountSid: 'AC123' },
  hints: { authToken: 'wxyz' },
  isDefault: false,
  unitIds: [],
  lastUsedAt: null,
  lastError: null,
  lastErrorAt: null,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
  ...over,
});

export function useProviderCredentialsApi(options: {
  can: string[];
  items?: Credential[];
  platform?: boolean;
  /** What a save is refused with. */
  refusal?: { status: number; code: string; extra?: object };
  /** What a test is refused with; left out: accepted. */
  tested?: string;
}) {
  let items = options.items ?? [credential()];
  const calls = {
    reads: 0,
    saved: [] as unknown[],
    defaults: [] as { kind: string; body: unknown }[],
    removed: [] as string[],
    tested: [] as string[],
  };
  const refused = () => {
    const { status, code, extra } = options.refusal!;
    return problem(status, code, extra);
  };
  useSignedIn(options.can);
  server.use(
    http.get('/v1/provider-credentials/providers', () =>
      HttpResponse.json({
        items: [ses, twilio],
        nextCursor: null,
        platform: options.platform ?? false,
      }),
    ),
    http.get('/v1/provider-credentials', () => {
      calls.reads += 1;
      return HttpResponse.json({ items, nextCursor: null });
    }),
    unitsHandler([
      { id: SALES, name: 'Sales' },
      { id: SUPPORT, name: 'Support' },
    ]),
    http.post('/v1/provider-credentials', async ({ request }) => {
      calls.saved.push(await request.json());
      if (options.refusal) return refused();
      items = [
        ...items,
        credential({
          id: SALES,
          name: 'New one',
          isDefault: items.length === 0,
        }),
      ];
      return HttpResponse.json(items.at(-1), { status: 201 });
    }),
    http.post('/v1/provider-credentials/:id/test', ({ params }) => {
      calls.tested.push(params.id as string);
      items = items.map((item) =>
        item.id === params.id
          ? {
              ...item,
              lastError: options.tested ?? null,
              lastErrorAt: options.tested ? '2026-12-02T09:00:00.000Z' : null,
            }
          : item,
      );
      return HttpResponse.json(items.find((item) => item.id === params.id));
    }),
    http.patch('/v1/provider-credentials/:id', async ({ request }) => {
      calls.saved.push(await request.json());
      return options.refusal ? refused() : HttpResponse.json(items[0]);
    }),
    http.put(
      '/v1/provider-credentials/defaults/:kind',
      async ({ params, request }) => {
        calls.defaults.push({
          kind: params.kind as string,
          body: await request.json(),
        });
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.delete('/v1/provider-credentials/:id', ({ params }) => {
      calls.removed.push(params.id as string);
      items = items.filter((item) => item.id !== params.id);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return { calls };
}
