import { empty, runner } from '../../../test/schematic.js';

/** What `--addons data-quality` adds to a generated feature (data-quality.addon.js). */
describe('the data-quality add-on of the feature generator', () => {
  it('gives the first string field an index to look duplicates up by', async () => {
    const record = async (addons: string) =>
      (
        await runner.runSchematic(
          'feature',
          {
            name: 'invoices',
            fields: 'title:string,code:string',
            addons,
            skipImport: true,
          },
          empty(),
        )
      ).readContent('/src/features/invoices/invoice.record.ts');
    expect(
      (await record('data-quality')).match(/\w+: field\S*\.matchable\(\)/g),
    ).toEqual([expect.stringMatching(/^title: /)]);
    // A column nothing reads is not written.
    expect(await record('tags')).not.toContain('matchable');
  });
});
