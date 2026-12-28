import { globSync } from 'node:fs';
import { join } from 'node:path';
import type { DiscoveryService } from '@nestjs/core';
import type { I18nService } from '@nestjs/i18n';
import { ModuleCatalogLoader } from './core/i18n/catalog.loader.js';
import {
  PermissionCatalog,
  PermissionsRegistration,
} from './iam/access/permission-catalog.js';

/** The declarations of every module, by where they are written: `<name>.permissions.ts`, and jobs' `<name>.jobs.ts`. */
async function declarations() {
  const files = globSync('**/*.{permissions,jobs}.ts', {
    cwd: import.meta.dirname,
    exclude: ['removed'],
  });
  const exported = await Promise.all(
    files.map(async (file) =>
      Object.entries((await import(join(import.meta.dirname, file))) as object),
    ),
  );
  return exported
    .flat()
    .flatMap(([name, value]) => (name.endsWith('_PERMISSIONS') ? [value] : []));
}

// app.module.e2e-spec.ts asks the same of the whole app, a custom module's
// too; this says it without a database, before the push.
it('has a text for every permission and system job a module declares', async () => {
  const { en } = await new ModuleCatalogLoader(import.meta.dirname, [
    'en',
  ]).load();
  const exists = (key: string) =>
    typeof key
      .split('.')
      .reduce<unknown>(
        (at, part) => (at as Record<string, unknown> | undefined)?.[part],
        en,
      ) === 'string';
  const missing = new Set<string>();
  const found = await declarations();
  const catalog = new PermissionCatalog(
    {
      getProviders: () =>
        found.map((definition) => ({
          instance: new PermissionsRegistration(definition),
        })),
    } as unknown as DiscoveryService,
    {
      exists,
      translate: (key: string) => {
        if (!exists(key)) missing.add(key);
        return key;
      },
    } as unknown as I18nService,
  );
  catalog.onModuleInit();
  catalog.view();
  catalog.systemJobsView();
  expect(catalog.subjects).toHaveProperty('Access');
  expect([...missing]).toEqual([]);
});
