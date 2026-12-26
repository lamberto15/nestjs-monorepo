// The `journal` add-on of the feature generator (apps/api/schematics/feature,
// which finds every src/modules/*/*.addon.js): what `--addons journal` adds to a
// generated feature. Deleting this module takes the add-on out of the generator.

export default {
  order: 42,
  about: 'what happened to a record (calls, messages, statuses), split by month',
  imports: { JournalModule: 'modules/journal/journal.module.js' },
  call: (c) => `JournalModule.forRecord(${c.R})`,
  test: (c) => `
it('journal: an entry is added and listed', async () => {
  const item = await create();
  const added = await call('POST', \`${c.url}/\${item.id}/journal\`, ${c.writer}, { kind: 'call', text: 'No answer' });
  expect(added.statusCode, added.body).toBe(201);
  const listed = await call('GET', \`${c.url}/\${item.id}/journal\`, ${c.writer});
  expect(listed.json().items).toMatchObject([{ kind: 'call', text: 'No answer' }]);
});`,
  routes: ['journal'],
};
