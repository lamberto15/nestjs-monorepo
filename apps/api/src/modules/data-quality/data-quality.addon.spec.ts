import { empty, runner } from '../../../test/schematic.js';

/** What `--addons data-quality` adds to a generated feature (data-quality.addon.js). */
describe('the data-quality add-on of the feature generator', () => {
  // Its generated call has no `duplicates` rule: nothing would read them.
  it('writes no column and index to look duplicates up by', async () => {
    const tree = await runner.runSchematic(
      'feature',
      {
        name: 'invoices',
        fields: 'title:string',
        addons: 'data-quality',
        skipImport: true,
      },
      empty(),
    );
    expect(
      tree.readContent('/src/features/invoices/invoice.record.ts'),
    ).not.toContain('matchable');
  });
});
