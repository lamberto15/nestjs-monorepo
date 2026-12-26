import { z } from 'zod';
import { type ListExporter, ListExporters } from './list-exporters.js';

const exporter = (name: string): ListExporter => ({
  name,
  label: name,
  subject: 'Visit',
  columns: [{ key: 'at' }],
  filters: z.object({}),
  // eslint-disable-next-line @typescript-eslint/require-await
  async *pages() {
    yield [];
  },
});

const load = (...found: ListExporter[]) => {
  const exporters = new ListExporters(
    { getProviders: () => found.map((instance) => ({ instance })) } as never,
    { find: (name: string) => name === 'orders' || undefined } as never,
    {} as never,
  );
  exporters.onModuleInit();
  return exporters;
};

describe('ListExporters', () => {
  it('finds an export by its name, once however many modules list its provider', () => {
    const visits = exporter('visits');
    const exporters = load(visits, visits, exporter('calls'));
    expect(exporters.all().map(({ name }) => name)).toEqual([
      'visits',
      'calls',
    ]);
    expect(exporters.find('visits')).toBe(visits);
    expect(exporters.find('orders')).toBeUndefined();
  });

  it.each([
    ['another export', [exporter('visits'), exporter('visits')]],
    ['a record', [exporter('orders')]],
    ['the export of a tenant', [exporter('tenant')]],
  ])('refuses the name of %s', (_, found) => {
    expect(() => load(...found)).toThrow(/Two exports are named/);
  });
});
