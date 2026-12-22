import { createHash } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { TokenService } from '@nestjs/authentication';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { JwtAuth } from '../auth/jwt-auth.provider.js';
import type { UserPrincipal } from '../auth/principal.js';
import { UsersRepository } from '../auth/users.repository.js';
import { OidcAccounts } from './account.handlers.js';
import { AccountWork } from './account-work.js';
import { NativeHandoffs } from './native-handoff.js';
import { NativeSignIn } from './native-sign-in.service.js';

describe('NativeSignIn', () => {
  it('links no provider for an app whose sign-in was ended meanwhile', async () => {
    const codeVerifier = 'a verifier';
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');
    const account = {
      purpose: 'link',
      provider: 'google',
      sid: 's1',
      identity: { subject: 'g1' },
    };
    const accounts = { linkNative: vi.fn() };
    const jwtAuth = { familyRevoked: vi.fn() };
    const moduleRef = await Test.createTestingModule({
      providers: [
        NativeSignIn,
        {
          provide: NativeHandoffs,
          useValue: {
            takeCode: async () => ({
              handoff: { userId: 'u1', codeChallenge, account },
            }),
          },
        },
        { provide: OidcAccounts, useValue: accounts },
        { provide: JwtAuth, useValue: jwtAuth },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    const complete = () =>
      moduleRef
        .get(NativeSignIn)
        .complete(
          { kind: 'user', id: 'u1' } as UserPrincipal,
          { sub: 'u1', sid: 's1', auth_time: Math.floor(Date.now() / 1000) },
          { code: 'c', codeVerifier, secondFactor: {} },
        );

    jwtAuth.familyRevoked.mockResolvedValue(true);
    await expect(complete()).rejects.toBeInstanceOf(UnauthorizedException);
    expect(accounts.linkNative).not.toHaveBeenCalled();

    jwtAuth.familyRevoked.mockResolvedValue(false);
    await expect(complete()).resolves.toEqual({
      purpose: 'link',
      provider: 'google',
    });
    expect(accounts.linkNative).toHaveBeenCalledOnce();
  });

  it('keeps how an app signed in through SSO when it steps up through a provider', async () => {
    const codeVerifier = 'a verifier';
    const handoff = {
      userId: 'u1',
      method: 'oidc:google',
      codeChallenge: createHash('sha256')
        .update(codeVerifier)
        .digest('base64url'),
      account: { purpose: 'reauthenticate', provider: 'google', sid: 's1' },
    };
    const tokens = { issue: vi.fn() };
    const moduleRef = await Test.createTestingModule({
      providers: [
        NativeSignIn,
        {
          provide: NativeHandoffs,
          useValue: { takeCode: async () => ({ handoff }) },
        },
        { provide: JwtAuth, useValue: { familyRevoked: async () => false } },
        { provide: TokenService, useValue: tokens },
        { provide: EventEmitter2, useValue: { emitAsync: vi.fn() } },
        { provide: UsersRepository, useValue: { findActive: vi.fn() } },
        { provide: AccountWork, useValue: { run: vi.fn() } },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    await moduleRef
      .get(NativeSignIn)
      .complete(
        { kind: 'user', id: 'u1' } as UserPrincipal,
        { sub: 'u1', sid: 's1', method: 'sso:c1' },
        { code: 'c', codeVerifier, secondFactor: {} },
      );
    expect(tokens.issue).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({
        claims: expect.objectContaining({ method: 'sso:c1' }),
      }),
    );
  });
});
