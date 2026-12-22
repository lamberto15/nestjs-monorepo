import { getQueueToken } from '@nestjs/bullmq';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TransactionHost } from '@nestjs-cls/transactional';
import { httpConfig } from '../../core/http/http.config.js';
import { EncryptionService } from '../../core/encryption/encryption.service.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { RolesService } from '../access/roles.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { UserPrincipal } from '../auth/principal.js';
import { SsoAccounts } from './sso-accounts.service.js';
import { SsoConnectionsRepository } from './sso-connections.repository.js';
import { SsoConnectionsService } from './sso-connections.service.js';
import { SsoPolicyService } from './sso-policy.service.js';
import { ssoConfig } from './sso.config.js';
import { SSO_QUEUE } from './sso.queue.js';

/** SsoConnectionsService's rules on a stubbed repository: no database. */
describe('SsoConnectionsService', () => {
  const repository = {
    findById: vi.fn(),
    lockEnabled: vi.fn(),
    heldRoleIds: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    roleMappingsOf: vi.fn(),
    roleMappingsOfAll: vi.fn(),
    deleteRoleMappings: vi.fn(),
    insertRoleMappings: vi.fn(),
    deleteIdentities: vi.fn(),
  };
  const roles = { checkRoleGrant: vi.fn() };
  const audit = { record: vi.fn() };
  const queue = { add: vi.fn() };
  const accounts = { endSessions: vi.fn() };
  const policy = { assertWayInRemains: vi.fn() };
  const actor = { kind: 'user', id: 'user-1' } as UserPrincipal;
  const oidc = {
    id: 'c1',
    tenantId: 't1',
    name: 'Okta',
    protocol: 'oidc',
    enabled: true,
    jitProvisioning: false,
    groupsAttribute: null,
    issuer: 'https://idp.example.com',
    clientId: 'client',
    clientSecret: 'encrypted',
    spPrivateKey: null,
    spCertificate: null,
    idpCertificates: [],
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const saml = {
    ...oidc,
    protocol: 'saml',
    issuer: null,
    idpEntityId: 'urn:idp',
    idpSsoUrl: 'https://idp.example.com/sso',
  };
  const mapping = { subject: 'id', email: 'mail', emailVerified: 'never' };
  const oauth2 = {
    ...oidc,
    protocol: 'oauth2',
    issuer: null,
    userinfoEndpoint: 'https://idp.example.com/me',
    scopes: ['profile'],
    mapping,
  };
  let service: SsoConnectionsService;

  beforeEach(async () => {
    vi.resetAllMocks();
    repository.roleMappingsOfAll.mockResolvedValue([]);
    repository.lockEnabled.mockResolvedValue(['c1']);
    repository.heldRoleIds.mockResolvedValue(['held']);
    const moduleRef = await Test.createTestingModule({
      providers: [
        SsoConnectionsService,
        { provide: SsoConnectionsRepository, useValue: repository },
        { provide: RolesService, useValue: roles },
        { provide: AuditService, useValue: audit },
        { provide: SsoAccounts, useValue: accounts },
        { provide: SsoPolicyService, useValue: policy },
        { provide: Tenancy, useValue: { tenantId: () => 't1' } },
        { provide: getQueueToken(SSO_QUEUE), useValue: queue },
        {
          provide: EncryptionService,
          useValue: { encrypt: (_: unknown, value: string) => `enc:${value}` },
        },
        { provide: ssoConfig.KEY, useValue: { allowLoopback: false } },
        { provide: httpConfig.KEY, useValue: { appUrl: 'https://app.test' } },
        // The transaction is the repository's ambient one: here, none.
        {
          provide: TransactionHost,
          useValue: { withTransaction: (work: () => unknown) => work() },
        },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    service = moduleRef.get(SsoConnectionsService);
  });

  it('answers 404 for a connection the tenant does not have', async () => {
    repository.findById.mockResolvedValue(undefined);
    await expect(service.get('c9')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('never shows the client secret, and gives the URLs under APP_URL', async () => {
    repository.findById.mockResolvedValue(oidc);
    repository.roleMappingsOfAll.mockResolvedValue([
      { connectionId: 'c1', group: 'admins', roleId: 'r1' },
      { connectionId: 'c1', group: null, roleId: 'r2' },
    ]);
    const view = await service.get('c1');
    expect(JSON.stringify(view)).not.toContain('encrypted');
    expect(view.loginUrl).toBe('https://app.test/v1/auth/sso/t1/c1/login');
    expect(view.roleMappings).toEqual([{ group: 'admins', roleId: 'r1' }]);
    expect(view.defaultRoleIds).toEqual(['r2']);
  });

  it('creates an OIDC connection with its secret encrypted, audited, then queues discovery', async () => {
    repository.insert.mockImplementation((values: object) =>
      Promise.resolve({ ...oidc, ...values }),
    );
    repository.findById.mockResolvedValue(oidc);
    await service.create(actor, {
      protocol: 'oidc',
      name: 'Okta',
      issuer: 'https://idp.example.com',
      clientId: 'client',
      clientSecret: 'secret',
    } as never);
    expect(repository.insert).toHaveBeenCalledWith(
      expect.objectContaining({ clientSecret: 'enc:secret', enabled: false }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({ action: 'sso.connection-created' }),
    );
    expect(queue.add).toHaveBeenCalledWith(
      'oidc-discovery',
      expect.objectContaining({ connectionId: 'c1' }),
    );
  });

  it('answers 409 for a name taken (the unique index)', async () => {
    repository.insert.mockRejectedValue(
      Object.assign(new Error('duplicate'), { code: '23505' }),
    );
    await expect(
      service.create(actor, {
        protocol: 'oidc',
        name: 'Okta',
        issuer: 'https://idp.example.com',
        clientId: 'client',
        clientSecret: 'secret',
      } as never),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('refuses an http:// issuer without SSO_ALLOW_LOOPBACK', async () => {
    await expect(
      service.create(actor, {
        protocol: 'oidc',
        name: 'Okta',
        issuer: 'http://idp.example.com',
        clientId: 'client',
        clientSecret: 'secret',
      } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repository.insert).not.toHaveBeenCalled();
  });

  it("refuses a change naming another protocol's field, and writes nothing", async () => {
    repository.findById.mockResolvedValue(oidc);
    await expect(
      service.update(actor, undefined, 'c1', {
        idpSsoUrl: 'https://x',
      } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    // Its column holds that value on every connection: still not its field.
    repository.findById.mockResolvedValue({
      ...oidc,
      allowIdpInitiated: false,
    });
    await expect(
      service.update(actor, undefined, 'c1', { allowIdpInitiated: false }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repository.update).not.toHaveBeenCalled();
  });

  it("checks the members' roles and the mapped ones when the IdP itself changes", async () => {
    repository.findById.mockResolvedValue(oidc);
    repository.roleMappingsOf.mockResolvedValue([
      { group: 'admins', roleId: 'r1' },
    ]);
    roles.checkRoleGrant.mockRejectedValue(new BadRequestException());
    await expect(
      service.update(actor, undefined, 'c1', { clientId: 'other' } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(roles.checkRoleGrant).toHaveBeenCalledWith(actor, ['held', 'r1']);
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('leaves out what is sent again as it is, and asks for no role', async () => {
    repository.findById.mockResolvedValue(oauth2);
    repository.update.mockResolvedValue(oauth2);
    await service.update(actor, undefined, 'c1', {
      name: 'Lark',
      enabled: true,
      clientId: 'client',
      scopes: ['profile'],
      // jsonb keeps no key order.
      mapping: { emailVerified: 'never', email: 'mail', subject: 'id' },
    });
    expect(repository.update).toHaveBeenCalledWith('c1', {
      name: 'Lark',
      updatedAt: expect.any(Date),
    });
    expect(roles.checkRoleGrant).not.toHaveBeenCalled();
  });

  it.each([
    [1, 'another issuer', oidc, { issuer: 'https://other.example.com' }],
    [0, 'its issuer with a slash', oidc, { issuer: `${oidc.issuer}/` }],
    [0, 'a new client', oidc, { clientId: 'new', clientSecret: 'new' }],
    [1, 'another entity ID', saml, { idpEntityId: 'urn:other' }],
    [0, 'a new address', saml, { idpSsoUrl: 'https://new.example.com/sso' }],
    [0, 'a new certificate', saml, { idpCertificates: ['PEM'] }],
    [1, 'another host', oauth2, { userinfoEndpoint: 'https://b.example/me' }],
    [
      0,
      'a new path on its host',
      oauth2,
      { userinfoEndpoint: 'https://idp.example.com/v2/me' },
    ],
    [1, 'another subject', oauth2, { mapping: { ...mapping, subject: 'no' } }],
    [0, 'another name', oauth2, { mapping: { ...mapping, name: 'nick' } }],
  ])(
    'unlinks people (%i) for %s: only another provider names other people',
    async (times, _, before, changes) => {
      repository.findById.mockResolvedValue(before);
      repository.roleMappingsOf.mockResolvedValue([]);
      repository.update.mockResolvedValue({ ...before, ...changes });
      await service.update(actor, undefined, 'c1', changes as never);
      expect(repository.deleteIdentities).toHaveBeenCalledTimes(times);
    },
  );

  it('ends the sessions a connection signed in once it is turned off', async () => {
    repository.findById.mockResolvedValue(oidc);
    repository.update.mockResolvedValue({ ...oidc, enabled: false });
    await service.update(actor, undefined, 'c1', { enabled: false } as never);
    expect(accounts.endSessions).toHaveBeenCalledWith('c1');
  });

  it('answers 404 for deleting a connection that is not there, and audits nothing', async () => {
    repository.delete.mockResolvedValue(undefined);
    await expect(service.remove(actor, undefined, 'c9')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(audit.record).not.toHaveBeenCalled();
    expect(accounts.endSessions).not.toHaveBeenCalled();
  });
});
