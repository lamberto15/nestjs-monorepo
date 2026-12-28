import { TransactionHost } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { z } from 'zod';
import { normalizers } from '../../core/encryption/data-cipher.js';
import { Secrets } from '../../core/secrets/secrets.service.js';
import * as scope from '../../core/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { Principal } from '../auth/principal.js';
import {
  ExternalPersonalData,
  type ExternalPersonalDataSection,
} from './personal-data.js';
import { PersonalDataService } from './personal-data.service.js';

const actor = { kind: 'user', id: 'u1' } as Principal;
const RAW = '+49 (30) 123-456';
const PHONE = '+4930123456';

/** Written before the route: the normalised value only. */
@ExternalPersonalData({ name: 'calls', kinds: ['phone', 'extension'] })
@Injectable()
class CallsSection implements ExternalPersonalDataSection {
  erase = vi.fn(async (_subject: { value: string }) => 1);
}

@ExternalPersonalData({
  name: 'contacts',
  kinds: { phone: normalizers.phone, code: normalizers.exact },
  options: { removeOptOut: z.boolean().default(false) },
})
@Injectable()
class ContactsSection implements ExternalPersonalDataSection {
  erase = vi.fn(async () => 2);
}

@ExternalPersonalData({
  name: 'other-contacts',
  kinds: { phone: (value) => value },
})
@Injectable()
class OtherwiseNormalised implements ExternalPersonalDataSection {
  async erase() {}
}

/** The erasure of someone who has no account, on stubbed stores: no database. */
describe('PersonalDataService, external subjects', () => {
  const audit = { record: vi.fn() };

  const boot = async (...sections: (new () => unknown)[]) => {
    const moduleRef = await Test.createTestingModule({
      imports: [DiscoveryModule],
      providers: [
        PersonalDataService,
        ...sections,
        { provide: AuditService, useValue: audit },
        {
          provide: Secrets,
          useValue: { loadOrCreate: async () => 'c2VjcmV0' },
        },
        {
          provide: TransactionHost,
          useValue: { withTransaction: (work: () => unknown) => work() },
        },
      ],
    })
      .useMocker(() => ({ deleteSubject: vi.fn(), publish: vi.fn() }))
      .compile();
    await moduleRef.get(PersonalDataService).onModuleInit();
    return moduleRef;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(scope, 'currentTenantScope').mockReturnValue({
      tenantId: 't1',
      acrossTenants: false,
    });
  });

  it('hands each section the normalised value, the one given and its own options', async () => {
    const app = await boot(CallsSection, ContactsSection);
    const service = app.get(PersonalDataService);
    await service.eraseAsGiven(actor, {
      kind: 'phone',
      value: RAW,
      options: { removeOptOut: true },
    });
    const subject = {
      kind: 'phone',
      value: PHONE,
      key: service.subjectKey('phone', PHONE),
      tenantId: 't1',
    };
    expect(app.get(CallsSection).erase).toHaveBeenCalledWith(subject, {
      raw: RAW,
      options: {},
    });
    expect(app.get(ContactsSection).erase).toHaveBeenCalledWith(subject, {
      raw: RAW,
      options: { removeOptOut: true },
    });
    const [, entry] = audit.record.mock.calls[0]!;
    expect(entry.details).toMatchObject({
      kind: 'phone',
      options: ['removeOptOut'],
      sections: { calls: 1, contacts: 2 },
    });
    expect(JSON.stringify(entry)).not.toMatch(/30.*123/);
  });

  it('keeps the call without options as it was', async () => {
    const app = await boot(CallsSection, ContactsSection);
    await app
      .get(PersonalDataService)
      .eraseSubject(actor, { kind: 'phone', value: PHONE });
    expect(app.get(ContactsSection).erase).toHaveBeenCalledWith(
      expect.objectContaining({ value: PHONE }),
      { raw: PHONE, options: { removeOptOut: false } },
    );
  });

  it.each([
    ['one no section declares', 'phone', { removeOptout: true }],
    ['a value its schema refuses', 'phone', { removeOptOut: 'yes' }],
    ["another kind's", 'extension', { removeOptOut: true }],
  ])('refuses an option: %s', async (_, kind, options) => {
    const app = await boot(CallsSection, ContactsSection);
    await expect(
      app
        .get(PersonalDataService)
        .eraseSubject(actor, { kind, value: PHONE, options }),
    ).rejects.toMatchObject({
      response: {
        code: 'validation_failed',
        errors: [{ path: `options.${Object.keys(options)[0]}` }],
      },
    });
    expect(app.get(CallsSection).erase).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it.each([
    ['a kind no section declares', 'passport', 'unknown_subject_kind'],
    ['a kind with no normalizer', 'extension', 'unknown_subject_kind'],
    ['a value its normalizer refuses', 'phone', 'validation_failed'],
    ['a value that normalises to nothing', 'code', 'validation_failed'],
  ])('refuses %s as given', async (_, kind, code) => {
    const app = await boot(CallsSection, ContactsSection);
    await expect(
      app.get(PersonalDataService).eraseAsGiven(actor, { kind, value: ' ' }),
    ).rejects.toMatchObject({ response: { code } });
    expect(app.get(CallsSection).erase).not.toHaveBeenCalled();
  });

  it('refuses to start with two normalizers of one kind', async () => {
    await expect(boot(ContactsSection, OtherwiseNormalised)).rejects.toThrow(
      /normalises "phone" with another function/,
    );
  });
});
