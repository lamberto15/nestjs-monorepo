import { z } from 'zod';
import type { DiscoveryService } from '@nestjs/core';
import type { EncryptionService } from '../../core/encryption/encryption.service.js';
import { PermissionCatalog } from '../../iam/access/permission-catalog.js';
import { SettingsCatalog, SettingsRegistration } from './settings.catalog.js';
import { setting } from './settings.types.js';

const permissions = PermissionCatalog.of({
  subjects: {
    Limit: {
      actions: { set: [], edit: ['mine'] },
      conditions: { mine: { where: () => [] } },
    },
  },
});

/** A catalog of one setting naming `action`, as the app's start builds it. */
function start(action: string) {
  const registration = new SettingsRegistration([
    setting({
      key: 'test.limit',
      label: 'Limit',
      schema: z.int(),
      default: 1,
      permission: { subject: 'Limit', action },
    }),
  ]);
  const catalog = new SettingsCatalog(
    {
      getProviders: () => [{ instance: registration }],
    } as unknown as DiscoveryService,
    {} as EncryptionService,
    permissions,
  );
  catalog.onModuleInit();
  return () => catalog.onApplicationBootstrap();
}

describe("a setting's permission at start", () => {
  it('takes a declared action without conditions', () => {
    expect(start('set')).not.toThrow();
  });

  it('stops the start on one that is not declared', () => {
    expect(start('nope')).toThrow(
      'Setting "test.limit": its permission Limit.nope is not declared.',
    );
  });

  it('stops the start on one that takes conditions', () => {
    expect(start('edit')).toThrow(/takes conditions/);
  });
});
