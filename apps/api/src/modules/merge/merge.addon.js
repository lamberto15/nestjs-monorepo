// The `merge` add-on of the feature generator (apps/api/schematics/feature,
// which finds every src/modules/*/*.addon.js): what `--addons merge` adds to a
// generated feature. Deleting this module takes the add-on out of the generator.
import { titleField } from '../../../schematics/feature/kit.js';

export default {
  order: 140,
  about: 'find duplicates and merge them (needs the recycle bin)',
  check: (c) => {
    if (!c.softDelete)
      throw new Error(
        '--addons merge: a merged duplicate goes to the recycle bin; keep --soft-delete.',
      );
    if (!titleField(c.fields))
      throw new Error(
        '--addons merge: the feature needs a required string field to find duplicates by.',
      );
  },
  matches: true,
  imports: { MergeModule: 'modules/merge/merge.module.js' },
  call: (c) =>
    `MergeModule.forRecord(${c.R}, { duplicates: [['${titleField(c.fields).name}']] })`,
  comment:
    'Business logic: the fields duplicates match by. The web form sends the same ones (DuplicatesWarning).',
  test: (c) => {
    const title = titleField(c.fields).name;
    return `
it('merge: finds a record by the ${title} a form sends', async () => {
  const item = await create();
  const duplicates = await call('POST', '${c.url}/duplicates', ${c.writer}, { values: { ${title}: item.${title} } });
  expect(duplicates.statusCode, duplicates.body).toBe(200);
  expect(duplicates.json().items.map((row: { id: string }) => row.id)).toContain(item.id);
});`;
  },
  routes: ['duplicates', 'merge'],
};
