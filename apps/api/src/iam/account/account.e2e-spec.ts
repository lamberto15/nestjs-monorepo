import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SessionService, TokenService } from '@nestjs/authentication';
import { getDrizzleToken } from '@nestjs/drizzle';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InMemoryMailTransport, MailTransport } from '@nestjs/mail';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { Queue } from 'bullmq';
import { eq, inArray } from 'drizzle-orm';
import { accessModules } from '../../../test/access.js';
import { browser, CheapPasswordsModule, totp } from '../../../test/account.js';
import { createUser } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import type { Database } from '../../core/database/database.js';
import { MAIL_QUEUE } from '../../core/mail/mail.queue.js';
import { SharedOutboxModule } from '../../core/outbox/outbox.module.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AuditListeners } from '../audit/audit.listeners.js';
import { auditLog } from '../audit/audit.tables.js';
import { AUTH_EVENTS } from '../auth/auth.events.js';
import { sessions, users } from '../auth/auth.tables.js';
import { tokenClaims } from '../auth/authentication-method.js';
import { DrizzleAuthenticationStore } from '../auth/drizzle-authentication.store.js';
import { passwordSha1 } from '../auth/password-sha1.js';
import { SignUpService } from '../tenants/sign-up.service.js';
import { TenantsModule } from '../tenants/tenants.module.js';
import { AccountModule } from './account.module.js';
import { BreachedPasswordsService } from './breached-passwords.service.js';
import { SignInPasswordCheck } from './sign-in-password-check.js';
import { mfaAuthenticators, userIdentities } from './account.tables.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    MAIL_TRANSPORT: 'memory',
    APP_ROLE: 'all',
    REDIS_PREFIX: `test-account-${process.pid}-${Date.now()}`,
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    PASSWORD_BREACH_CHECK: 'off',
    PASSWORD_HISTORY: '3',
    AUTH_MAGIC_LINK: 'on',
    WEB_URL: 'https://web.example.com',
    AUTH_SIGN_UP: 'on',
    TENANT_SIGN_UP: 'on',
    NATIVE_REDIRECT_URIS: 'com.example.app:/auth',
    // A provider whose start needs no network (OAuth 2.0, no discovery).
    GITHUB_CLIENT_ID: 'github-client',
    GITHUB_CLIENT_SECRET: 'github-secret',
  });
});

const newPassword = () => `new ${randomBytes(12).toString('hex')} pass`;

describe('account (e2e)', () => {
  let app: NestNodeApplication;
  let mailbox: InMemoryMailTransport;
  let db: Database;

  beforeAll(async () => {
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      AccountModule,
      CheapPasswordsModule,
      // The sign-up route (iam/tenants), whose event this module answers.
      SharedOutboxModule,
      TenantsModule,
    );
    mailbox = app.get(MailTransport) as InMemoryMailTransport;
    db = app.get<Database>(getDrizzleToken());
  });

  afterAll(async () => {
    await app
      ?.get<Queue>(`BullQueue_${MAIL_QUEUE}`)
      .obliterate({ force: true });
    await app?.close();
  });

  /** The token in the link of the mail sent to `to` about `path`. */
  async function tokenMailed(to: string, path: string) {
    let token: string | undefined;
    await vi.waitFor(
      () => {
        const mail = [...mailbox.mails]
          .reverse()
          .find(
            (m) =>
              m.to.some((a) => a.address === to) &&
              m.html?.includes(`https://web.example.com${path}?token=`),
          );
        token = mail?.html?.match(/token=([\w-]+)/)?.[1];
        expect(token).toBeDefined();
      },
      { timeout: 15_000 },
    );
    return token!;
  }

  /** The subjects of the mails sent to `to`. */
  const subjectsTo = (to: string) =>
    mailbox.mails
      .filter((mail) => mail.to.some((a) => a.address === to))
      .map((mail) => mail.subject);

  /** The account's audit entries, in no tenant. */
  async function entriesOf(userId: string) {
    await app.get(AuditListeners).settled();
    return app
      .get(Tenancy)
      .run(null, () =>
        db.select().from(auditLog).where(eq(auditLog.targetId, userId)),
      );
  }

  /** GitHub, standing in: its account `id`, with `email` as its verified address. */
  const github = (email: string, id: string = randomUUID()) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const { pathname } = new URL(input as string | URL);
      return Response.json(
        pathname.endsWith('/access_token')
          ? { access_token: 'token', token_type: 'bearer' }
          : pathname.endsWith('/emails')
            ? [{ email, primary: true, verified: true }]
            : { id, login: 'other' },
      );
    });

  async function signedIn() {
    const created = await createUser(app);
    const agent = browser(app);
    const response = await agent.post('/v1/auth/sign-in', {
      email: created.email,
      password: created.password,
    });
    expect(response.statusCode).toBe(200);
    return { ...created, agent };
  }

  it("marks a token client's sign-ins in the tenant's log, a refused one too", async () => {
    const { email, password, tenantId, user } = await createUser(app);
    for (const tried of [password, 'not the password']) {
      await browser(app).post('/v1/auth/token', { email, password: tried });
    }
    await app.get(AuditListeners).settled();
    const logged = await app
      .get(Tenancy)
      .run(tenantId, () =>
        db.select().from(auditLog).where(eq(auditLog.targetId, user.id)),
      );
    expect(logged.map((entry) => [entry.action, entry.details?.via])).toEqual(
      expect.arrayContaining([
        ['member.signed-in', 'token'],
        ['member.sign-in-failed', 'token'],
      ]),
    );
  });

  it('resets a forgotten password once, signing the account out everywhere', async () => {
    const user = await signedIn();
    // The same answer with or without an account.
    const nobody = await browser(app).post('/v1/auth/password/forgot', {
      email: `nobody-${randomUUID()}@example.com`,
    });
    expect(nobody.statusCode).toBe(202);
    const asked = await browser(app).post('/v1/auth/password/forgot', {
      email: user.email,
    });
    expect(asked.statusCode).toBe(202);
    const token = await tokenMailed(user.email, '/reset-password');

    const password = newPassword();
    const anonymous = browser(app);
    expect(
      (await anonymous.post('/v1/auth/password/reset', { token, password }))
        .statusCode,
    ).toBe(204);
    expect(
      (
        await anonymous.post('/v1/auth/password/reset', {
          token,
          password: newPassword(),
        })
      ).statusCode,
    ).toBe(400);
    expect((await user.agent.get('/v1/auth/sessions')).statusCode).toBe(401);
    expect(
      (
        await browser(app).post('/v1/auth/sign-in', {
          email: user.email,
          password: user.password,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await browser(app).post('/v1/auth/sign-in', {
          email: user.email,
          password,
        })
      ).statusCode,
    ).toBe(200);
  });

  // The mailer refuses a line break in a header: left in the name, no link would ever reach them.
  it('mails a reset link to a person whose name holds a line break, the name on one line', async () => {
    const user = await createUser(app, { name: 'Ada\r\nBcc: eve@example.com' });
    const asked = await browser(app).post('/v1/auth/password/forgot', {
      email: user.email,
    });
    expect(asked.statusCode).toBe(202);
    await tokenMailed(user.email, '/reset-password');
    const mail = mailbox.mails.find((m) =>
      m.to.some((a) => a.address === user.email),
    );
    expect(mail!.to).toEqual([
      { name: 'Ada Bcc: eve@example.com', address: user.email },
    ]);
    expect(mail!.bcc).toEqual([]);
  });

  it('changes a password with the current one, keeping only this browser signed in', async () => {
    const user = await signedIn();
    const other = browser(app);
    await other.post('/v1/auth/sign-in', {
      email: user.email,
      password: user.password,
    });
    const wrong = await user.agent.post('/v1/auth/password/change', {
      currentPassword: randomUUID(),
      newPassword: newPassword(),
    });
    expect(wrong.statusCode).toBe(403);
    // The same password again: one of the account's last.
    const reused = await user.agent.post('/v1/auth/password/change', {
      currentPassword: user.password,
      newPassword: user.password,
    });
    expect(reused.statusCode).toBe(422);
    const changed = await user.agent.post('/v1/auth/password/change', {
      currentPassword: user.password,
      newPassword: newPassword(),
    });
    expect(changed.statusCode).toBe(204);
    expect((await user.agent.get('/v1/auth/sessions')).statusCode).toBe(200);
    expect((await other.get('/v1/auth/sessions')).statusCode).toBe(401);
    const audited = await app
      .get(Tenancy)
      .run(null, () =>
        db
          .select({ action: auditLog.action })
          .from(auditLog)
          .where(eq(auditLog.targetId, user.user.id)),
      );
    expect(audited.map((row) => row.action)).toContain('auth.password-changed');
  });

  it('refuses a password change that a reset overtook: the reset stands', async () => {
    const user = await signedIn();
    await browser(app).post('/v1/auth/password/forgot', { email: user.email });
    const token = await tokenMailed(user.email, '/reset-password');
    const password = newPassword();
    // Between the change's check of the current password and its write.
    const midway = vi
      .spyOn(app.get(BreachedPasswordsService), 'assertNotBreached')
      .mockImplementationOnce(async () => {
        const reset = await browser(app).post('/v1/auth/password/reset', {
          token,
          password,
        });
        expect(reset.statusCode).toBe(204);
      });
    const changed = await user.agent.post('/v1/auth/password/change', {
      currentPassword: user.password,
      newPassword: newPassword(),
    });
    midway.mockRestore();
    expect(changed.statusCode, changed.body).toBe(403);
    const signIn = await browser(app).post('/v1/auth/sign-in', {
      email: user.email,
      password,
    });
    expect(signIn.statusCode).toBe(200);
  });

  it('verifies an address with the link the user asks for', async () => {
    const user = await signedIn();
    await db
      .update(users)
      .set({ emailVerified: false })
      .where(eq(users.id, user.user.id));
    expect(
      (await user.agent.post('/v1/auth/email/verification')).statusCode,
    ).toBe(202);
    const token = await tokenMailed(user.email, '/verify-email');
    expect(
      (
        await browser(app).post('/v1/auth/email/verify', {
          token: randomUUID(),
        })
      ).statusCode,
    ).toBe(400);
    // A password chosen before the address was proved goes along.
    const withoutPassword = await browser(app).post('/v1/auth/email/verify', {
      token,
    });
    expect(withoutPassword.statusCode).toBe(400);
    const verified = await browser(app).post('/v1/auth/email/verify', {
      token,
      password: user.password,
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toEqual({ email: user.email, emailVerified: true });
  });

  it('mails a sign-up its verification link; its password signs in once proved', async () => {
    const email = `signup-${randomUUID()}@example.com`;
    const password = newPassword();
    const signedUp = await browser(app).post('/v1/auth/sign-up', {
      email,
      name: 'Ada',
      password,
    });
    expect(signedUp.statusCode, signedUp.body).toBe(202);
    expect(signedUp.json()).toEqual({ accepted: true });
    const early = await browser(app).post('/v1/auth/sign-in', {
      email,
      password,
    });
    expect(early.statusCode).toBe(401);
    const token = await tokenMailed(email, '/verify-email');
    const verified = await browser(app).post('/v1/auth/email/verify', {
      token,
      password,
    });
    expect(verified.statusCode).toBe(200);
    expect(
      (await browser(app).post('/v1/auth/sign-in', { email, password }))
        .statusCode,
    ).toBe(200);
  });

  it('refuses a sign-up address longer than mail allows, before storing it', async () => {
    // Random, so the index can't compress it under its row size.
    const local = randomBytes(1500).toString('hex');
    const refused = await browser(app, '203.0.113.62').post(
      '/v1/auth/sign-up',
      {
        email: `${local}@example.com`,
        name: 'Ada',
        password: newPassword(),
      },
    );
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json().code).toBe('validation_failed');
  });

  it('refuses a flood of sign-ups from one address, whatever the emails', async () => {
    const script = browser(app, '203.0.113.64');
    const signUp = () =>
      script.post('/v1/auth/sign-up', {
        email: `flood-${randomUUID()}@example.com`,
        name: 'Bot',
        password: newPassword(),
      });
    for (let i = 0; i < 10; i++) {
      expect((await signUp()).statusCode).toBe(202);
    }
    expect((await signUp()).statusCode).toBe(429);
  });

  it('mails an address nobody proved nothing its sign-up typed', async () => {
    const email = `signup-${randomUUID()}@example.com`;
    const signUp = () =>
      browser(app).post('/v1/auth/sign-up', {
        email,
        name: 'Claim your prize at evil.example',
        password: newPassword(),
        tenantName: 'evil.example',
      });
    expect((await signUp()).statusCode).toBe(202);
    await tokenMailed(email, '/verify-email');
    // The address is taken now: the next one tells its "owner".
    expect((await signUp()).statusCode).toBe(202);
    await browser(app).post('/v1/auth/password/forgot', { email });
    await tokenMailed(email, '/reset-password');
    await vi.waitFor(() => expect(subjectsTo(email)).toHaveLength(3), {
      timeout: 15_000,
    });
    const mails = mailbox.mails.filter((mail) =>
      mail.to.some((to) => to.address === email),
    );
    expect(JSON.stringify(mails)).not.toContain('evil.example');
  });

  it('answers a sign-up with a taken address as any other, and mails its owner instead', async () => {
    const owner = await createUser(app);
    const password = newPassword();
    const again = await browser(app).post('/v1/auth/sign-up', {
      email: owner.email.toUpperCase(),
      name: 'Mallory',
      password,
    });
    expect(again.statusCode, again.body).toBe(202);
    expect(again.json()).toEqual({ accepted: true });
    // Nor does a sign-in with the password just chosen tell the two apart.
    const free = `signup-${randomUUID()}@example.com`;
    await browser(app).post('/v1/auth/sign-up', {
      email: free,
      name: 'Mallory',
      password,
    });
    await app.get(SignUpService).settled();
    const signInTo = async (email: string) => ({
      ...(
        await browser(app).post('/v1/auth/sign-in', { email, password })
      ).json(),
      requestId: undefined,
    });
    expect(await signInTo(free)).toEqual(await signInTo(owner.email));
    const toOwner = () =>
      mailbox.mails.filter((m) => m.to.some((a) => a.address === owner.email));
    await vi.waitFor(
      () =>
        expect(toOwner().map((m) => m.subject)).toContain(
          'Someone tried to sign up with your address',
        ),
      { timeout: 15_000 },
    );
    // Nothing changed: no verification link, the password still signs in.
    expect(toOwner().some((m) => m.html?.includes('/verify-email'))).toBe(
      false,
    );
    expect(
      (
        await browser(app).post('/v1/auth/sign-in', {
          email: owner.email,
          password: owner.password,
        })
      ).statusCode,
    ).toBe(200);
  });

  it('turns on two-factor: a sign-in then needs a code, stored encrypted', async () => {
    const user = await signedIn();
    const enrollment = await user.agent.post('/v1/auth/mfa/enroll');
    expect(enrollment.statusCode).toBe(200);
    const { secret, uri } = enrollment.json<{ secret: string; uri: string }>();
    expect(uri).toMatch(/^otpauth:\/\/totp\//);
    const [stored] = await db
      .select({ secret: mfaAuthenticators.secret })
      .from(mfaAuthenticators)
      .where(eq(mfaAuthenticators.id, user.user.id));
    expect(stored?.secret).toBeTruthy();
    expect(stored?.secret).not.toContain(secret);

    expect(
      (await user.agent.post('/v1/auth/mfa/confirm', { code: '000000' }))
        .statusCode,
    ).toBe(400);
    const confirmed = await user.agent.post('/v1/auth/mfa/confirm', {
      code: totp(secret),
    });
    expect(confirmed.statusCode).toBe(200);
    const codes = confirmed.json<{ recoveryCodes: string[] }>().recoveryCodes;
    expect(codes).toHaveLength(10);

    const second = browser(app);
    const pending = await second.post('/v1/auth/sign-in', {
      email: user.email,
      password: user.password,
    });
    expect(pending.json()).toEqual({ signedIn: false, mfaRequired: true });
    expect((await second.get('/v1/auth/sessions')).statusCode).toBe(401);
    expect(
      (await second.post('/v1/auth/mfa/verify', { code: '123456' })).statusCode,
    ).toBe(401);
    const verified = await second.post('/v1/auth/mfa/verify', {
      recoveryCode: codes[0],
    });
    expect(verified.statusCode).toBe(200);
    expect((await second.get('/v1/auth/sessions')).statusCode).toBe(200);

    // Token clients need a code too.
    const noCode = await browser(app).post('/v1/auth/token', {
      email: user.email,
      password: user.password,
    });
    expect(noCode.statusCode).toBe(401);
    expect(noCode.body).toContain('mfa_required');
    const withCode = await browser(app).post('/v1/auth/token', {
      email: user.email,
      password: user.password,
      recoveryCode: codes[1],
    });
    expect(withCode.statusCode).toBe(200);
  });

  it('turns on two-factor: the other browsers and the apps signed in without it are signed out', async () => {
    const user = await signedIn();
    const credentials = { email: user.email, password: user.password };
    const other = browser(app);
    expect((await other.post('/v1/auth/sign-in', credentials)).statusCode).toBe(
      200,
    );
    const { refreshToken } = (
      await browser(app).post('/v1/auth/token', credentials)
    ).json<{ refreshToken: string }>();

    const { secret } = (await user.agent.post('/v1/auth/mfa/enroll')).json<{
      secret: string;
    }>();
    expect(
      (await user.agent.post('/v1/auth/mfa/confirm', { code: totp(secret) }))
        .statusCode,
    ).toBe(200);
    expect((await user.agent.get('/v1/auth/sessions')).statusCode).toBe(200);
    expect((await other.get('/v1/auth/sessions')).statusCode).toBe(401);
    expect(
      (await browser(app).post('/v1/auth/token/refresh', { refreshToken }))
        .statusCode,
    ).toBe(401);
  });

  it('turns on two-factor: ends the sessions acting as the user or the user acts in, not an administrator’s own', async () => {
    const user = await signedIn();
    const admin = await signedIn();
    /** As iam/impersonation makes one: stored under the member, with the administrator's second factor. */
    const actingAs = async (memberId: string, by: { id: string }) => {
      const { session } = await app.get(SessionService).create(memberId, {
        mfa: 'verified',
        metadata: { method: 'impersonation', impersonator: { id: by.id } },
      });
      return session.id;
    };
    const acting = [
      await actingAs(user.user.id, admin.user),
      await actingAs((await createUser(app)).user.id, user.user),
    ];

    const { secret } = (await user.agent.post('/v1/auth/mfa/enroll')).json<{
      secret: string;
    }>();
    expect(
      (await user.agent.post('/v1/auth/mfa/confirm', { code: totp(secret) }))
        .statusCode,
    ).toBe(200);
    expect(
      await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(inArray(sessions.id, acting)),
    ).toEqual([]);
    expect((await user.agent.get('/v1/auth/sessions')).statusCode).toBe(200);
    expect((await admin.agent.get('/v1/auth/sessions')).statusCode).toBe(200);
  });

  it('turns off two-factor: the other browsers and the apps are signed out, though they gave a code', async () => {
    const user = await signedIn();
    const credentials = { email: user.email, password: user.password };
    const { secret } = (await user.agent.post('/v1/auth/mfa/enroll')).json<{
      secret: string;
    }>();
    const [first, second] = (
      await user.agent.post('/v1/auth/mfa/confirm', { code: totp(secret) })
    ).json<{ recoveryCodes: string[] }>().recoveryCodes;
    const phone = browser(app);
    await phone.post('/v1/auth/sign-in', credentials);
    expect(
      (await phone.post('/v1/auth/mfa/verify', { recoveryCode: first }))
        .statusCode,
    ).toBe(200);
    const { refreshToken } = (
      await browser(app).post('/v1/auth/token', {
        ...credentials,
        recoveryCode: second,
      })
    ).json<{ refreshToken: string }>();

    expect((await user.agent.delete('/v1/auth/mfa')).statusCode).toBe(204);
    expect((await user.agent.get('/v1/auth/sessions')).statusCode).toBe(200);
    expect((await phone.get('/v1/auth/sessions')).statusCode).toBe(401);
    expect(
      (await browser(app).post('/v1/auth/token/refresh', { refreshToken }))
        .statusCode,
    ).toBe(401);
  });

  it('takes a second-factor code from a sign-in that waits for one only: an old session stays old', async () => {
    const user = await signedIn();
    const { secret } = (await user.agent.post('/v1/auth/mfa/enroll')).json<{
      secret: string;
    }>();
    const [code] = (
      await user.agent.post('/v1/auth/mfa/confirm', { code: totp(secret) })
    ).json<{ recoveryCodes: string[] }>().recoveryCodes;
    const [session] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, user.user.id));
    await db
      .update(sessions)
      .set({
        metadata: {
          ...session!.metadata,
          authenticatedAt: new Date(Date.now() - 3_600_000).toISOString(),
        },
      })
      .where(eq(sessions.id, session!.id));

    const verified = await user.agent.post('/v1/auth/mfa/verify', {
      recoveryCode: code,
    });
    expect(verified.statusCode).toBe(401);
    // Signed in as before, the code unspent.
    expect((await user.agent.get('/v1/auth/mfa')).json()).toEqual({
      enabled: true,
      remainingRecoveryCodes: 10,
    });
    const off = await user.agent.delete('/v1/auth/mfa');
    expect(off.statusCode).toBe(403);
    expect(off.json()).toMatchObject({ code: 'reauthentication_required' });
  });

  it('records wrong codes, one entry for a lockout however often it is tried, and a recovery code used', async () => {
    const user = await signedIn();
    const { secret } = (await user.agent.post('/v1/auth/mfa/enroll')).json<{
      secret: string;
    }>();
    const [recoveryCode] = (
      await user.agent.post('/v1/auth/mfa/confirm', { code: totp(secret) })
    ).json<{ recoveryCodes: string[] }>().recoveryCodes;
    const guessing = browser(app, '203.0.113.70');
    const credentials = { email: user.email, password: user.password };
    await guessing.post('/v1/auth/sign-in', credentials);
    expect(
      (await guessing.post('/v1/auth/mfa/verify', { recoveryCode })).statusCode,
    ).toBe(200);

    await guessing.post('/v1/auth/sign-in', credentials);
    for (let i = 0; i < 8; i++) {
      expect(
        (await guessing.post('/v1/auth/mfa/verify', { code: '000000' }))
          .statusCode,
      ).toBe(401);
    }
    const entries = (await entriesOf(user.user.id)).filter(({ action }) =>
      action.startsWith('auth.mfa-'),
    );
    expect(entries.map(({ action }) => action).sort()).toEqual([
      'auth.mfa-enabled',
      ...Array.from({ length: 4 }, () => 'auth.mfa-failed'),
      'auth.mfa-locked',
      'auth.mfa-recovery-code-used',
    ]);
    expect(
      entries.find(({ action }) => action === 'auth.mfa-failed'),
    ).toMatchObject({
      actor: `user:${user.user.id}`,
      details: { method: 'totp' },
      ip: '203.0.113.70',
    });
  });

  it('mails the owner about new recovery codes, five times in 15 minutes at most', async () => {
    const user = await signedIn();
    const { secret } = (await user.agent.post('/v1/auth/mfa/enroll')).json<{
      secret: string;
    }>();
    await user.agent.post('/v1/auth/mfa/confirm', { code: totp(secret) });
    for (let i = 0; i < 5; i++) {
      const made = await user.agent.post('/v1/auth/mfa/recovery-codes');
      expect(made.statusCode, made.body).toBe(200);
    }
    const flood = await user.agent.post('/v1/auth/mfa/recovery-codes');
    expect(flood.statusCode).toBe(429);
    await vi.waitFor(
      () =>
        expect(
          subjectsTo(user.email).filter(
            (subject) => subject === 'New recovery codes for your account',
          ),
        ).toHaveLength(5),
      { timeout: 15_000 },
    );
  });

  it('never turns on two-factor with a token whose sign-in a password change ended', async () => {
    const user = await signedIn();
    const { accessToken } = (
      await browser(app).post('/v1/auth/token', {
        email: user.email,
        password: user.password,
      })
    ).json<{ accessToken: string }>();
    const bearer = { authorization: `Bearer ${accessToken}` };
    const enrollment = await browser(app).post(
      '/v1/auth/mfa/enroll',
      {},
      bearer,
    );
    expect(enrollment.statusCode).toBe(200);
    const password = newPassword();
    const changed = await user.agent.post('/v1/auth/password/change', {
      currentPassword: user.password,
      newPassword: password,
    });
    expect(changed.statusCode).toBe(204);

    const confirmed = await browser(app).post(
      '/v1/auth/mfa/confirm',
      { code: totp(enrollment.json<{ secret: string }>().secret) },
      bearer,
    );
    expect(confirmed.statusCode).toBe(401);
    const back = await browser(app).post('/v1/auth/sign-in', {
      email: user.email,
      password,
    });
    expect(back.json()).toEqual({ signedIn: true, mfaRequired: false });
  });

  it('refuses the step-up of an app whose sign-in was ended: a code alone is no way back in', async () => {
    const user = await signedIn();
    const { secret } = (await user.agent.post('/v1/auth/mfa/enroll')).json<{
      secret: string;
    }>();
    const [first, second] = (
      await user.agent.post('/v1/auth/mfa/confirm', { code: totp(secret) })
    ).json<{ recoveryCodes: string[] }>().recoveryCodes;
    const phone = browser(app);
    const { accessToken } = (
      await phone.post('/v1/auth/token', {
        email: user.email,
        password: user.password,
        recoveryCode: first,
      })
    ).json<{ accessToken: string }>();
    // As an account that signs in with a provider: a step-up asks its code only.
    await db
      .update(users)
      .set({ passwordHash: null })
      .where(eq(users.id, user.user.id));
    await user.agent.post('/v1/auth/sign-out-everywhere');

    const stepUp = await phone.post(
      '/v1/auth/reauthenticate',
      { recoveryCode: second },
      { authorization: `Bearer ${accessToken}` },
    );
    expect(stepUp.statusCode, stepUp.body).toBe(401);
  });

  it('keeps how an app signed in through SSO when it steps up with a password', async () => {
    const user = await createUser(app);
    const connection = randomUUID();
    const method = `sso:${connection}`;
    // As a native app's handoff issues them.
    const { accessToken } = await app.get(TokenService).issue(user.user.id, {
      method,
      claims: tokenClaims([], new Date(), null, { method }),
    });
    const phone = browser(app);
    const stepUp = await phone.post(
      '/v1/auth/reauthenticate',
      { password: user.password },
      { authorization: `Bearer ${accessToken}` },
    );
    expect(stepUp.statusCode, stepUp.body).toBe(200);
    const { tokens } = stepUp.json<{ tokens: { accessToken: string } }>();
    const me = await phone.get('/v1/auth/me', {
      authorization: `Bearer ${tokens.accessToken}`,
    });
    // What "SSO required" reads (iam/sso).
    expect(me.json().authentication).toMatchObject({
      method: 'sso',
      provider: connection,
    });
  });

  it('lets six accounts behind one address finish their sign-ins: the limits are per account', async () => {
    const office = '203.0.113.60';
    for (let i = 0; i < 6; i++) {
      const user = await signedIn();
      const { secret } = (await user.agent.post('/v1/auth/mfa/enroll')).json<{
        secret: string;
      }>();
      const [first, second] = (
        await user.agent.post('/v1/auth/mfa/confirm', { code: totp(secret) })
      ).json<{ recoveryCodes: string[] }>().recoveryCodes;
      const credentials = { email: user.email, password: user.password };

      const desk = browser(app, office);
      expect((await desk.post('/v1/auth/sign-in', credentials)).json()).toEqual(
        { signedIn: false, mfaRequired: true },
      );
      const verified = await desk.post('/v1/auth/mfa/verify', {
        recoveryCode: first,
      });
      expect(verified.statusCode, verified.body).toBe(200);

      // A token client asks twice: without the code, then with it.
      const phone = browser(app, office);
      const asked = await phone.post('/v1/auth/token', credentials);
      expect(asked.statusCode).toBe(401);
      expect(asked.body).toContain('mfa_required');
      const issued = await phone.post('/v1/auth/token', {
        ...credentials,
        recoveryCode: second,
      });
      expect(issued.statusCode, issued.body).toBe(200);

      const link = await desk.post('/v1/auth/magic-link', {
        email: user.email,
      });
      expect(link.statusCode, link.body).toBe(202);
    }
    // The link's limit still holds for one address and email.
    const asking = browser(app, office);
    const email = `nobody-${randomUUID()}@example.com`;
    for (let i = 0; i < 5; i++) {
      expect(
        (await asking.post('/v1/auth/magic-link', { email })).statusCode,
      ).toBe(202);
    }
    expect(
      (await asking.post('/v1/auth/magic-link', { email })).statusCode,
    ).toBe(429);
  });

  it('refuses a flood of link requests from one address, whatever the emails', async () => {
    const flooding = browser(app, '203.0.113.63');
    const ask = () =>
      flooding.post('/v1/auth/magic-link', {
        email: `nobody-${randomUUID()}@example.com`,
      });
    for (let i = 0; i < 30; i++) {
      expect((await ask()).statusCode).toBe(202);
    }
    expect((await ask()).statusCode).toBe(429);
  });

  it('limits reset links per mailbox, whoever asks and with or without an account, not per office', async () => {
    const ask = (host: number, email: string) =>
      browser(app, `198.51.100.${host}`).post('/v1/auth/password/forgot', {
        email,
      });
    const nobody = () => `nobody-${randomUUID()}@example.com`;
    for (const email of [(await createUser(app)).email, nobody()]) {
      for (let host = 1; host <= 5; host++) {
        expect((await ask(host, email)).statusCode).toBe(202);
      }
      expect((await ask(6, email)).statusCode).toBe(429);
    }
    for (let i = 0; i < 6; i++) {
      expect((await ask(7, nobody())).statusCode).toBe(202);
    }
  });

  it("counts a token client's failed sign-ins with the browser's, 30 a minute per address", async () => {
    const guessing = browser(app, '203.0.113.65');
    const guess = (route: string) =>
      guessing.post(route, {
        email: `nobody-${randomUUID()}@example.com`,
        password: 'wrong',
      });
    for (let i = 0; i < 15; i++) {
      expect((await guess('/v1/auth/sign-in')).statusCode).toBe(401);
      expect((await guess('/v1/auth/token')).statusCode).toBe(401);
    }
    const limited = await guess('/v1/auth/token');
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: 'rate_limited' });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('lets an office behind one address start its provider sign-ins, and still refuses a flood from it', async () => {
    const office = '203.0.113.61';
    const start = () =>
      browser(app, office).get('/v1/auth/oidc/github/login?redirectTo=/');
    // Past the 20 the address once had for 15 minutes; 30 a minute now.
    for (let i = 0; i < 30; i++) {
      const started = await start();
      expect(started.statusCode, started.body).toBe(302);
      expect(started.headers.location).toMatch(
        /^https:\/\/github\.com\/login\/oauth\/authorize\?/,
      );
    }
    expect((await start()).statusCode).toBe(429);
  });

  it("signs an app in through the phone's browser, which stays signed in as it was", async () => {
    const { agent: phone, user: before } = await signedIn();
    const other = await createUser(app);
    const codeVerifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({
      redirectUri: 'com.example.app:/auth',
      codeChallenge: createHash('sha256')
        .update(codeVerifier)
        .digest('base64url'),
    });
    const started = await phone.get(`/v1/auth/oidc/github/login?${query}`);
    const state = new URL(started.headers.location as string).searchParams.get(
      'state',
    );
    const callback = `/v1/auth/oidc/github/callback?code=c&state=${state}`;
    const landed = async (agent: ReturnType<typeof browser>) => {
      const { headers, body } = await agent.get(callback);
      expect(headers.location, body).toMatch(/^com\.example\.app:\/auth\?/);
      expect(headers['cache-control']).toBe('no-store');
      return new URL(headers.location as string).searchParams;
    };
    const provider = github(other.email);
    // Only in the browser that started it.
    expect((await landed(browser(app))).get('error')).toBe('sign_in_failed');
    const handoffCode = (await landed(phone)).get('code');
    provider.mockRestore();

    const exchanged = await browser(app).post('/v1/auth/token/exchange', {
      handoffCode,
      codeVerifier,
    });
    expect(exchanged.statusCode, exchanged.body).toBe(200);
    const inApp = await browser(app).get('/v1/auth/me', {
      authorization: `Bearer ${exchanged.json().accessToken}`,
    });
    expect(inApp.json().user.id).toBe(other.user.id);
    const inBrowser = await phone.get('/v1/auth/me');
    expect(inBrowser.statusCode, inBrowser.body).toBe(200);
    expect(inBrowser.json().user.id).toBe(before.id);
    // The package's own sign-in left no session behind.
    expect(await app.get(SessionService).list(other.user.id)).toEqual([]);
  });

  it.each(['off', 'on'])(
    'keeps the SSO sign-in of a browser that steps up through a provider, and its end (two-factor %s)',
    async (twoFactor) => {
      const { agent, user, email } = await signedIn();
      let recoveryCode: string | undefined;
      if (twoFactor === 'on') {
        const { secret } = (await agent.post('/v1/auth/mfa/enroll')).json<{
          secret: string;
        }>();
        const confirmed = await agent.post('/v1/auth/mfa/confirm', {
          code: totp(secret),
        });
        [recoveryCode] = confirmed.json<{
          recoveryCodes: string[];
        }>().recoveryCodes;
      }
      const subject = randomUUID();
      await db
        .insert(userIdentities)
        .values({ provider: 'github', subject, userId: user.id, email });
      // As iam/sso signs a browser in, an hour ago.
      const mine = eq(sessions.userId, user.id);
      const [signedInHere] = await db.select().from(sessions).where(mine);
      const anHourAgo = (at: Date) => new Date(at.getTime() - 3_600_000);
      const sso = {
        createdAt: anHourAgo(signedInHere!.createdAt),
        expiresAt: anHourAgo(signedInHere!.expiresAt),
        metadata: {
          ...signedInHere!.metadata,
          method: 'sso',
          provider: randomUUID(),
          authenticatedAt: anHourAgo(signedInHere!.createdAt).toISOString(),
        },
      };
      await db.update(sessions).set(sso).where(mine);

      const started = await agent.get(
        '/v1/auth/oidc/github/login?reauthenticate=true',
      );
      const state = new URL(
        started.headers.location as string,
      ).searchParams.get('state');
      const provider = github(email, subject);
      const landed = await agent.get(
        `/v1/auth/oidc/github/callback?code=c&state=${state}`,
      );
      provider.mockRestore();
      expect(landed.headers.location, landed.body).toBe(
        'https://web.example.com/',
      );
      if (recoveryCode) {
        const [pending] = await db.select().from(sessions).where(mine);
        expect(pending!.mfa).toBe('pending');
        // The minutes a code is waited for, not the sign-in's hours.
        expect(pending!.expiresAt.getTime()).toBeLessThan(
          sso.expiresAt.getTime(),
        );
        const verified = await agent.post('/v1/auth/mfa/verify', {
          recoveryCode,
        });
        expect(verified.statusCode, verified.body).toBe(200);
      }

      expect((await agent.get('/v1/auth/me')).statusCode).toBe(200);
      const [now] = await db.select().from(sessions).where(mine);
      expect(now).toMatchObject({
        createdAt: sso.createdAt,
        expiresAt: sso.expiresAt,
        metadata: { method: 'sso', provider: sso.metadata.provider },
      });
      expect(now!.metadata!.authenticatedAt).not.toBe(
        sso.metadata.authenticatedAt,
      );
      // The log names the provider that was asked.
      const logged = await app.get(Tenancy).run(null, () =>
        db
          .select({ action: auditLog.action, details: auditLog.details })
          .from(auditLog)
          .where(eq(auditLog.actor, `user:${user.id}`)),
      );
      expect(logged).toEqual(
        expect.arrayContaining([
          {
            action: 'auth.signed-in',
            details: expect.objectContaining({ method: 'oidc:github' }),
          },
          {
            action: 'auth.reauthenticated',
            details: { method: 'oidc', provider: 'github' },
          },
        ]),
      );
    },
  );

  it('lists browsers and apps, and signs one out', async () => {
    const user = await signedIn();
    const issued = await browser(app).post(
      '/v1/auth/token',
      { email: user.email, password: user.password },
      { 'user-agent': 'NestJSMobile/1.0.0 (iPhone 17 Pro; iOS 26.5)' },
    );
    expect(issued.statusCode).toBe(200);
    const tokens = issued.json<{ accessToken: string; refreshToken: string }>();
    type Item = {
      id: string;
      kind: string;
      device: string | null;
      current: boolean;
    };
    const listed = (await user.agent.get('/v1/auth/sessions')).json<{
      items: Item[];
    }>().items;
    expect(listed.filter((item) => item.kind === 'browser')).toHaveLength(1);
    const appSession = listed.find((item) => item.kind === 'app');
    expect(appSession).toMatchObject({
      device: 'NestJSMobile on iOS',
      current: false,
    });
    const fromApp = (
      await browser(app).get('/v1/auth/sessions', {
        authorization: `Bearer ${tokens.accessToken}`,
      })
    ).json<{ items: Item[] }>().items;
    expect(fromApp.find((item) => item.id === appSession!.id)?.current).toBe(
      true,
    );

    expect(
      (await user.agent.delete(`/v1/auth/sessions/${appSession!.id}`))
        .statusCode,
    ).toBe(204);
    expect(
      (
        await browser(app).post('/v1/auth/token/refresh', {
          refreshToken: tokens.refreshToken,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (await user.agent.delete(`/v1/auth/sessions/${randomUUID()}`)).statusCode,
    ).toBe(404);
    expect(
      (await user.agent.post('/v1/auth/sign-out-everywhere')).statusCode,
    ).toBe(204);
    expect((await user.agent.get('/v1/auth/sessions')).statusCode).toBe(401);
  });

  it('rotates refresh tokens and revokes a family on reuse', async () => {
    const user = await createUser(app);
    const issued = await browser(app).post('/v1/auth/token', {
      email: user.email,
      password: user.password,
    });
    expect(issued.json()).toMatchObject({ expiresIn: 900 });
    const first = issued.json<{ refreshToken: string }>().refreshToken;
    const refreshed = await browser(app).post('/v1/auth/token/refresh', {
      refreshToken: first,
    });
    expect(refreshed.statusCode).toBe(200);
    const second = refreshed.json<{ refreshToken: string }>().refreshToken;
    expect(
      (
        await browser(app).post('/v1/auth/token/refresh', {
          refreshToken: first,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await browser(app).post('/v1/auth/token/refresh', {
          refreshToken: second,
        })
      ).statusCode,
    ).toBe(401);
  });

  it('records a refresh token used twice and mails the owner, once per sign-in', async () => {
    const user = await createUser(app);
    const { refreshToken } = (
      await browser(app).post('/v1/auth/token', {
        email: user.email,
        password: user.password,
      })
    ).json<{ refreshToken: string }>();
    const refresh = () =>
      browser(app).post('/v1/auth/token/refresh', { refreshToken });
    expect((await refresh()).statusCode).toBe(200);
    // As two requests at the same moment: each looks before the other ends the sign-in, so each reports it.
    const looks = vi
      .spyOn(app.get(DrizzleAuthenticationStore), 'isRefreshTokenFamilyRevoked')
      .mockResolvedValue(false);
    expect((await refresh()).statusCode).toBe(401);
    expect((await refresh()).statusCode).toBe(401);
    looks.mockRestore();
    const reused = (await entriesOf(user.user.id)).filter(
      ({ action }) => action === 'auth.refresh-token-reused',
    );
    expect(reused).toHaveLength(1);
    expect(reused[0]).toMatchObject({ actor: `user:${user.user.id}` });
    const told = () =>
      subjectsTo(user.email).filter(
        (subject) => subject === 'An app was signed out of your account',
      );
    await vi.waitFor(() => expect(told()).toHaveLength(1), { timeout: 15_000 });
    // A second one would have come before a mail asked for only now.
    await browser(app).post('/v1/auth/password/forgot', { email: user.email });
    await tokenMailed(user.email, '/reset-password');
    expect(told()).toHaveLength(1);
  });

  it('signs in by email link, in the browser that asked for it only', async () => {
    const user = await createUser(app);
    const asking = browser(app);
    expect(
      (
        await asking.post('/v1/auth/magic-link', {
          email: user.email,
          redirectTo: '/inbox',
        })
      ).statusCode,
    ).toBe(202);
    expect(
      (
        await asking.post('/v1/auth/magic-link', {
          email: `nobody-${randomUUID()}@example.com`,
        })
      ).statusCode,
    ).toBe(202);
    const token = await tokenMailed(user.email, '/magic-link');
    expect(
      (await browser(app).post('/v1/auth/magic-link/verify', { token }))
        .statusCode,
    ).toBe(401);
    const signedInByLink = await asking.post('/v1/auth/magic-link/verify', {
      token,
    });
    expect(signedInByLink.statusCode).toBe(200);
    expect(signedInByLink.json()).toEqual({
      signedIn: true,
      mfaRequired: false,
      redirectTo: '/inbox',
    });
    expect((await asking.get('/v1/auth/sessions')).statusCode).toBe(200);
  });

  it("hands a native app's email link to it: a code its verifier exchanges once, with its second factor", async () => {
    const user = await signedIn();
    const enrollment = await user.agent.post('/v1/auth/mfa/enroll');
    const { secret } = enrollment.json<{ secret: string }>();
    const confirmed = await user.agent.post('/v1/auth/mfa/confirm', {
      code: totp(secret),
    });
    // The code's time step is spent: the exchange sends recovery codes.
    const [first, second] = confirmed.json<{ recoveryCodes: string[] }>()
      .recoveryCodes;

    const codeVerifier = randomBytes(32).toString('base64url');
    const handoff = {
      redirectUri: 'com.example.app:/auth',
      codeChallenge: createHash('sha256')
        .update(codeVerifier)
        .digest('base64url'),
      state: 'app-state',
    };
    expect(
      (
        await browser(app).post('/v1/auth/magic-link', {
          email: user.email,
          handoff: { ...handoff, redirectUri: 'com.attacker.app:/auth' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await browser(app).post('/v1/auth/magic-link', {
          email: user.email,
          handoff,
        })
      ).statusCode,
    ).toBe(202);
    const token = await tokenMailed(user.email, '/magic-link');

    // Found only with what the app asked for, and never as a browser session.
    const page = browser(app);
    expect(
      (
        await page.post('/v1/auth/magic-link/handoff', {
          token,
          ...handoff,
          state: 'another',
        })
      ).statusCode,
    ).toBe(401);
    const handedOff = await page.post('/v1/auth/magic-link/handoff', {
      token,
      ...handoff,
    });
    expect(handedOff.statusCode).toBe(200);
    const redirect = new URL(
      handedOff.json<{ redirectUri: string }>().redirectUri,
    );
    expect(`${redirect.protocol}${redirect.pathname}`).toBe(
      'com.example.app:/auth',
    );
    expect(redirect.searchParams.get('state')).toBe('app-state');
    const handoffCode = redirect.searchParams.get('code')!;
    expect((await page.get('/v1/auth/sessions')).statusCode).toBe(401);

    // Two-factor on: asked for, and the code still works for the retry.
    const noCode = await browser(app).post('/v1/auth/token/exchange', {
      handoffCode,
      codeVerifier,
    });
    expect(noCode.statusCode).toBe(401);
    expect(noCode.body).toContain('mfa_required');
    const exchanged = await browser(app).post('/v1/auth/token/exchange', {
      handoffCode,
      codeVerifier,
      recoveryCode: first,
    });
    expect(exchanged.statusCode).toBe(200);
    expect(exchanged.json()).toMatchObject({
      accessToken: expect.any(String),
      refreshToken: expect.any(String),
    });
    expect(
      (
        await browser(app).post('/v1/auth/token/exchange', {
          handoffCode,
          codeVerifier,
          recoveryCode: second,
        })
      ).statusCode,
    ).toBe(401);
  });

  it("spends a native app's link code presented with another verifier", async () => {
    const user = await createUser(app);
    const codeVerifier = randomBytes(32).toString('base64url');
    const handoff = {
      redirectUri: 'com.example.app:/auth',
      codeChallenge: createHash('sha256')
        .update(codeVerifier)
        .digest('base64url'),
    };
    await browser(app).post('/v1/auth/magic-link', {
      email: user.email,
      handoff,
    });
    const token = await tokenMailed(user.email, '/magic-link');
    const handedOff = await browser(app).post('/v1/auth/magic-link/handoff', {
      token,
      ...handoff,
    });
    const handoffCode = new URL(
      handedOff.json<{ redirectUri: string }>().redirectUri,
    ).searchParams.get('code')!;
    expect(
      (
        await browser(app).post('/v1/auth/token/exchange', {
          handoffCode,
          codeVerifier: randomBytes(32).toString('base64url'),
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await browser(app).post('/v1/auth/token/exchange', {
          handoffCode,
          codeVerifier,
        })
      ).statusCode,
    ).toBe(401);
  });

  it("re-checks a sign-in's stored password: a breached one is audited and its owner mailed, once per password", async () => {
    const breached = app.get(BreachedPasswordsService);
    vi.spyOn(breached, 'enabled', 'get').mockReturnValue(true);
    const lookup = vi.spyOn(breached, 'isBreachedIn').mockResolvedValue(true);
    const emitted = vi.spyOn(app.get(EventEmitter2), 'emitAsync');
    try {
      const created = await createUser(app);
      // Two sign-ins with the same password: checked once.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const signedIn = await browser(app).post('/v1/auth/sign-in', {
          email: created.email,
          password: created.password,
        });
        expect(signedIn.statusCode, signedIn.body).toBeLessThan(300);
      }
      await app.get(SignInPasswordCheck).settled();

      // The event carries the password's SHA-1, never the password.
      const verified = emitted.mock.calls.filter(
        ([name]) => name === AUTH_EVENTS.passwordVerified,
      );
      expect(verified).toHaveLength(2);
      expect(verified[0]![1]).toMatchObject({
        passwordSha1: passwordSha1(created.password),
      });
      expect(JSON.stringify(verified)).not.toContain(created.password);
      expect(lookup).toHaveBeenCalledOnce();
      const audited = await app
        .get(Tenancy)
        .run(null, () =>
          db
            .select({ action: auditLog.action })
            .from(auditLog)
            .where(eq(auditLog.targetId, created.user.id)),
        );
      expect(
        audited.filter((entry) => entry.action === 'auth.password-breached'),
      ).toHaveLength(1);
      await vi.waitFor(
        () =>
          expect(
            mailbox.mails.some(
              (mail) =>
                mail.to.some((to) => to.address === created.email) &&
                mail.subject === 'Your password appeared in a data breach',
            ),
          ).toBe(true),
        { timeout: 15_000 },
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});
