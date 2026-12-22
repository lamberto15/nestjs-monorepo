import { empty, runner } from '../../../test/schematic.js';

/** What `--addons merge` asks of a generated feature (merge.addon.js). */
describe('the merge add-on of the feature generator', () => {
  it('refuses a feature without the recycle bin', async () => {
    await expect(
      runner.runSchematic(
        'feature',
        {
          name: 'invoices',
          fields: 'title:string',
          addons: 'merge',
          softDelete: false,
          skipImport: true,
        },
        empty(),
      ),
    ).rejects.toThrow('recycle bin');
  });

  it('finds duplicates by the field its form warns by, the title, and gives it an index', async () => {
    const tree = await runner.runSchematic(
      'feature',
      {
        name: 'invoices',
        fields: 'note:text?,code:string?,title:string',
        addons: 'merge',
        skipImport: true,
        webRoot: 'web',
      },
      empty(),
    );
    const at = (file: string) =>
      tree.readContent('/src/features/invoices/' + file);
    expect(at('invoices.module.ts')).toContain(
      "MergeModule.forRecord(INVOICE, { duplicates: [['title']] })",
    );
    expect(
      at('invoice.record.ts').match(/\w+: field\S*\.matchable\(\)/g),
    ).toEqual([expect.stringMatching(/^title: /)]);
    expect(
      tree.readContent('/web/features/invoices/invoice-form.tsx'),
    ).toContain('values={{ title }}');
  });
});
