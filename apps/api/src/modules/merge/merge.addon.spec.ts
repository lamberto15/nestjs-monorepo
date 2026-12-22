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

  it('gives the field its default rule matches by, the first string, an index', async () => {
    const tree = await runner.runSchematic(
      'feature',
      {
        name: 'invoices',
        fields: 'note:text?,code:string?,title:string',
        addons: 'merge',
        skipImport: true,
      },
      empty(),
    );
    const record = tree.readContent('/src/features/invoices/invoice.record.ts');
    expect(record.match(/\w+: field\S*\.matchable\(\)/g)).toEqual([
      expect.stringMatching(/^code: /),
    ]);
  });
});
