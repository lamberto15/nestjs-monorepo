import { http, HttpResponse } from 'msw/http';
import { problem, server } from '@/test/server';
import { useSignedIn } from '@/test/signed-in';
import { unitsHandler } from '@/test/people';
import type { RetentionRule, RetentionUnitRule } from '../api';

// The retention API in memory (msw): the list and the set, recording what the
// page sent. Days below the rule's minimum are a 400, as the API's.

export const rule = (over: Partial<RetentionRule> = {}): RetentionRule => ({
  name: 'note',
  label: 'Notes',
  subject: 'Note',
  action: 'purge',
  defaultDays: 730,
  minDays: 30,
  enabled: false,
  days: 730,
  lastRunAt: null,
  lastCount: null,
  supportsUnits: false,
  ...over,
});

export const SALES = '0199a000-0000-7000-8000-000000000001';
export const SUPPORT = '0199a000-0000-7000-8000-000000000002';

export const unitRule = (
  over: Partial<RetentionUnitRule> = {},
): RetentionUnitRule => ({
  rule: 'note',
  unitId: SALES,
  enabled: true,
  days: 90,
  lastRunAt: null,
  lastCount: null,
  ...over,
});

export function useRetentionApi(options: {
  can: string[];
  rules?: RetentionRule[];
  /** How many old records each rule keeps because another one needs them. */
  referenced?: number;
  /** Units with their own rule, of every rule that supports them. */
  units?: RetentionUnitRule[];
}) {
  let units = options.units ?? [];
  let rules = options.rules ?? [
    rule(),
    rule({
      name: 'contact',
      label: 'Contacts',
      subject: 'Contact',
      action: 'anonymise',
      enabled: true,
      days: 365,
      lastRunAt: '2026-10-19T04:10:00.000Z',
      lastCount: 12,
    }),
  ];
  const calls = {
    reads: 0,
    put: [] as { name: string; body: Record<string, unknown> }[],
    previews: [] as string[],
    unitPut: [] as { unitId: string; body: Record<string, unknown> }[],
    unitDelete: [] as string[],
  };
  useSignedIn(options.can);
  server.use(
    http.get('/v1/retention/rules', () => {
      calls.reads += 1;
      return HttpResponse.json({ items: rules, nextCursor: null });
    }),
    http.get('/v1/retention/rules/:name/preview', ({ params, request }) => {
      const query = new URL(request.url).searchParams;
      if (query.has('unitId')) calls.previews.push(query.toString());
      return HttpResponse.json({
        name: params.name,
        days: Number(query.get('days') ?? 730),
        before: '2024-12-22T00:00:00.000Z',
        due: query.has('unitId') ? 4 : 0,
        held: query.has('unitId') ? 1 : 0,
        referenced: options.referenced ?? 0,
      });
    }),
    unitsHandler([
      { id: SALES, name: 'Sales' },
      { id: SUPPORT, name: 'Support' },
    ]),
    http.get('/v1/retention/rules/:name/units', () =>
      HttpResponse.json({ items: units, nextCursor: null }),
    ),
    http.put(
      '/v1/retention/rules/:name/units/:unitId',
      async ({ params, request }) => {
        const unitId = params.unitId as string;
        const body = (await request.json()) as {
          enabled: boolean;
          days: number;
        };
        calls.unitPut.push({ unitId, body });
        const saved = unitRule({ unitId, ...body });
        units = [...units.filter((u) => u.unitId !== unitId), saved];
        return HttpResponse.json(saved);
      },
    ),
    http.delete('/v1/retention/rules/:name/units/:unitId', ({ params }) => {
      calls.unitDelete.push(params.unitId as string);
      units = units.filter((u) => u.unitId !== params.unitId);
      return new HttpResponse(null, { status: 204 });
    }),
    http.put('/v1/retention/rules/:name', async ({ params, request }) => {
      const body = (await request.json()) as {
        enabled: boolean;
        days?: number;
      };
      calls.put.push({ name: params.name as string, body });
      const found = rules.find((r) => r.name === params.name);
      if (!found) return problem(404, 'not_found');
      if (body.days !== undefined && body.days < found.minDays) {
        return problem(400, 'validation_failed');
      }
      const saved = { ...found, ...body, days: body.days ?? found.days };
      rules = rules.map((r) => (r.name === saved.name ? saved : r));
      return HttpResponse.json(saved);
    }),
  );
  return { calls };
}
