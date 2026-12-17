import { empty, runner } from '../../../test/schematic.js';

/** What `--addons data-transfer` and `--embed-in` add to a generated feature (data-transfer.addon.js). */
describe('the data-transfer add-on of the feature generator', () => {
  it('writes DataTransferModule.forRecord() without options by default', async () => {
    const tree = await runner.runSchematic(
      'feature',
      {
        name: 'invoices',
        fields: 'title:string',
        addons: 'data-transfer',
        skipImport: true,
      },
      empty(),
    );
    const mod = tree.readContent('/src/features/invoices/invoices.module.ts');
    expect(mod).toContain('DataTransferModule.forRecord(INVOICE)');
    expect(mod).not.toContain('embedIn');
  });

  it('wires embedIn into the module, e2e boot, and README when --embed-in is given', async () => {
    const tree = await runner.runSchematic(
      'feature',
      {
        name: 'invoice-lines',
        fields: 'item:string,qty:int,invoiceId:ref(invoices)?',
        embedIn: 'invoiceId:lines',
        skipImport: true,
      },
      empty(),
    );
    const mod = tree.readContent(
      '/src/features/invoice-lines/invoice-lines.module.ts',
    );
    expect(mod).toMatch(
      /DataTransferModule\.forRecord\(INVOICE_LINE,\s*\{\s*embedIn:\s*\{\s*field:\s*'invoiceId',\s*prefix:\s*'lines',?\s*\},?\s*\}\)/,
    );

    const e2e = tree.readContent(
      '/src/features/invoice-lines/invoice-lines.e2e-spec.ts',
    );
    expect(e2e).toContain(
      "import { InvoicesModule } from '../invoices/invoices.module.js';",
    );
    expect(e2e).toMatch(/InvoicesModule,\s*InvoiceLinesModule/);
    expect(e2e).toContain('data transfer: embeds lines in invoices');

    const readme = tree.readContent('/src/features/invoice-lines/README.md');
    expect(readme).toContain('Embedded in `invoices`');
    expect(readme).toContain('`lines.*`');
  });

  it.each([
    ['invoiceId', 'expected <parentField>:<prefix>'],
    ['invoiceId:', 'expected <parentField>:<prefix>'],
    ['item:lines', 'not a ref(<feature>) field'],
    ['missingId:lines', 'not a ref(<feature>) field'],
    ['invoiceId:custom', 'not a valid column prefix'],
    ['invoiceId:bad.prefix', 'not a valid column prefix'],
    ['invoiceId:id', 'not a valid column prefix'],
  ])('refuses invalid --embed-in "%s"', async (embedIn, message) => {
    await expect(
      runner.runSchematic(
        'feature',
        {
          name: 'invoice-lines',
          fields: 'item:string,invoiceId:ref(invoices)?',
          addons: 'data-transfer',
          embedIn,
          skipImport: true,
        },
        empty(),
      ),
    ).rejects.toThrow(message);
  });

  it('refuses self-embedding via --embed-in', async () => {
    await expect(
      runner.runSchematic(
        'feature',
        {
          name: 'invoice-lines',
          fields: 'item:string,parentId:ref(invoice-lines)?',
          embedIn: 'parentId:children',
          skipImport: true,
        },
        empty(),
      ),
    ).rejects.toThrow('cannot embed a record in itself');
  });
});
