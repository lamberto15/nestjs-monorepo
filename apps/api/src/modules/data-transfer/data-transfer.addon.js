// The `data-transfer` add-on of the feature generator (apps/api/schematics/feature,
// which finds every src/modules/*/*.addon.js): what `--addons data-transfer` adds to a
// generated feature. Deleting this module takes the add-on out of the generator.
import { CORE, ENCRYPTION } from '../../../schematics/feature/kit.js';

const VALID_PREFIX = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const RESERVED_PREFIXES = new Set([
  'id',
  'owner',
  'ownerId',
  'unit',
  'unitId',
  'createdAt',
  'custom',
]);

const pascal = (kebab) =>
  kebab
    .split('-')
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join('');

/** `--embed-in invoiceId:lines`: child ref field and column prefix in parent files. */
function parseEmbedIn(raw, c) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(
      '--embed-in: expected <parentField>:<prefix> (e.g. invoiceId:lines).',
    );
  }
  const [field, prefix] = parts;
  const refField = c.fields.find((f) => f.name === field && f.type === 'ref');
  if (!refField) {
    throw new Error(
      `--embed-in: "${field}" is not a ref(<feature>) field of this record.`,
    );
  }
  if (refField.ref === c.t.plural) {
    throw new Error('--embed-in: cannot embed a record in itself.');
  }
  if (!VALID_PREFIX.test(prefix) || RESERVED_PREFIXES.has(prefix)) {
    throw new Error(`--embed-in: "${prefix}" is not a valid column prefix.`);
  }
  return {
    field,
    prefix,
    parent: refField.ref,
    parentModule: `${pascal(refField.ref)}Module`,
    parentPath: `../${refField.ref}/${refField.ref}.module.js`,
  };
}

export default {
  order: 150,
  about: 'exports to and imports from CSV or Excel',
  imports: {
    DataTransferModule: 'modules/data-transfer/data-transfer.module.js',
  },
  prepare: (c, options) => ({ embedIn: parseEmbedIn(options.embedIn, c) }),
  call: (c) =>
    c.embedIn
      ? `DataTransferModule.forRecord(${c.R}, { embedIn: { field: '${c.embedIn.field}', prefix: '${c.embedIn.prefix}' } })`
      : `DataTransferModule.forRecord(${c.R})`,
  boot: {
    QueuesModule: CORE.QueuesModule,
    StorageModule: 'modules/storage/storage.module.js',
  },
  env: { APP_ROLE: 'all', STORAGE_DRIVER: 'memory', ...ENCRYPTION },
  readme: (c) =>
    c.embedIn
      ? [
          `- Embedded in \`${c.embedIn.parent}\` CSV/Excel exports, imports and templates under \`${c.embedIn.prefix}.*\` (via \`${c.embedIn.field}\`).`,
        ]
      : [],
  test: (c) => `
it('data transfer: gives the file to fill for an import', async () => {
  const template = await call('GET', '/v1/data/imports/${c.t.plural}/template', ${c.writer});
  expect(template.statusCode, template.body).toBe(200);
});${
    c.embedIn
      ? `
it('data transfer: embeds ${c.embedIn.prefix} in ${c.embedIn.parent}', async () => {
  const catalog = await call('GET', '/v1/data', ${c.writer});
  expect(catalog.statusCode, catalog.body).toBe(200);
  const parentImport = catalog
    .json<{ imports: { name: string; children?: { prefix: string; name: string }[] }[] }>()
    .imports.find((i) => i.name === '${c.embedIn.parent}');
  expect(parentImport?.children).toContainEqual({
    prefix: '${c.embedIn.prefix}',
    name: '${c.t.plural}',
  });
});`
      : ''
  }`,
};
