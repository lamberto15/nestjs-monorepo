import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ApplicationConfig,
  DiscoveryService,
  MetadataScanner,
} from '@nestjs/core';
import { METHOD_METADATA } from '@nestjs/common/constants.js';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { getColumns, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { signedInUser } from '../test/auth.js';
import { bootModules } from '../test/boot.js';
import { encryptedColumn } from './core/encryption/encrypted-columns.js';
import { EncryptionService } from './core/encryption/encryption.service.js';
import { ApiCatalogService } from './core/http/api-catalog.service.js';
import { buildOpenApiDocument } from './core/http/openapi.js';
import { PermissionCatalog } from './iam/access/permission-catalog.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.OUTBOX_RELAY = 'off';
  process.env.WEBHOOKS_WORKER = 'off';
  process.env.DATA_ENCRYPTION_KEYS =
    'ZmFrZS10ZXN0LWtleS1mb3ItdGhlLWFwcC1lMmUtMDE=';
  process.env.BLIND_INDEX_KEYS = 'ZmFrZS10ZXN0LWluZGV4LWtleS1hcHAtZTJlLTAx';
  process.env.REDIS_PREFIX = `test-app-${process.pid}-${Date.now()}`;
});

/**
 * Every other e2e test boots one module. This one boots them all, as
 * main.ts does: what only shows with every module together (the order of
 * the global guards and interceptors, two modules claiming one route or
 * one permission subject) fails here, at start.
 */
describe('the whole app (e2e)', () => {
  let app: NestNodeApplication;

  beforeAll(async () => {
    const { AppModule } = await import('./app.module.js');
    app = await bootModules(AppModule);
  });

  afterAll(() => app?.close());

  it('starts, answers /health, and asks every other route for credentials', async () => {
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/v1/access/roles' })).statusCode).toBe(
      401,
    );
  });

  // Every other spec boots auth with one module; only here does a request
  // pass every global guard of every module, in their real order.
  it('answers a signed-in member through every global guard', async () => {
    const { headers, email } = await signedInUser(app);
    const response = await app.inject({ url: '/v1/auth/me', headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ user: { email } });
  });

  // app.module.ts: the rate limit, then who is calling (AuthModule), then
  // what they may do (AccessModule's AuthorizationGuard), then the guards
  // that need both. A module that imports AccessModule listed above
  // AuthModule would put the permission check before the principal it needs.
  it('runs the global guards in order: rate limit, principal, then permissions', () => {
    const names = app
      .get(ApplicationConfig)
      .getGlobalGuards()
      .map((guard) => guard.constructor.name);
    expect(names).toEqual([
      'ScaledThrottlerGuard',
      // nestjs-cls's pass-through (a plain object: the middleware sets the context).
      'Object',
      'PrincipalGuard',
      'UserThrottlerGuard',
      'MfaEnrollmentGuard',
      'OnboardingGuard',
      'AuthorizationGuard',
      'CaptchaGuard',
      'SsoRequiredGuard',
      'ModeGuard',
    ]);
  });

  // Idempotency's boot warning lists the global interceptors outside it.
  // Only these may be: the request's language (I18nInterceptor), the trace
  // around everything (NestrixInterceptor, core/observability),
  // nestjs-cls's pass-through (a plain object: its interceptor is off, the
  // middleware sets the context) and the response's schema
  // (ResponseSchemaInterceptor, core/http: it only shapes, so a replay is
  // shaped as the first answer was). Anything else would also see replays.
  it('runs idempotency inside only the interceptors that set context or trace', () => {
    // By name, as the warning prints them: @nestjs/idempotency doesn't
    // export its interceptor's class.
    const names = app
      .get(ApplicationConfig)
      .getGlobalInterceptors()
      .map((interceptor) => interceptor.constructor.name);
    const position = names.indexOf('IdempotencyInterceptor');
    expect(position).toBeGreaterThan(0);
    // In any order: Nestrix's comes first when it is on.
    expect(names.slice(0, position).sort()).toEqual([
      'I18nInterceptor',
      'NestrixInterceptor',
      'Object',
      'ResponseSchemaInterceptor',
    ]);
  });

  // A subject two modules add to has its label in one of them: only the
  // whole app shows that none of them wrote it (a 500 on GET /v1/access/catalog).
  it('has a text for every permission and system job of every module', () => {
    const catalog = app.get(PermissionCatalog, { strict: false });
    expect(() => [catalog.view(), catalog.systemJobsView()]).not.toThrow();
  });

  // What a key rotation doesn't know of, it doesn't move, and then says the
  // old key may leave while something still needs it.
  it('has a key rotation know everything stored under the data keys, once', async () => {
    const root = import.meta.dirname;
    const encryption = app.get(EncryptionService, { strict: false });
    const declared = new Set<string>();
    // The tables a removed module left (`src/removed`) have nobody to declare theirs.
    for (const file of globSync('**/*.tables.ts', {
      cwd: root,
      exclude: ['removed'],
    })) {
      const tables = Object.values((await import(join(root, file))) as object);
      for (const table of tables.filter((value) => is(value, PgTable))) {
        for (const column of Object.values(getColumns(table))) {
          try {
            declared.add(encryptedColumn(column).name);
          } catch {
            // Not an encrypted column.
          }
        }
      }
    }
    expect(
      encryption
        .columns()
        .map(({ name }) => name)
        .sort(),
    ).toEqual([...declared].sort());

    // A folder that hands the keys to a package says what the package stores.
    const files = globSync('**/*.ts', { cwd: root }).filter(
      (file) =>
        !file.startsWith('core/encryption/') && !file.endsWith('spec.ts'),
    );
    const foldersWith = (code: RegExp) =>
      files
        .filter((file) => code.test(readFileSync(join(root, file), 'utf8')))
        .map(dirname);
    const stores = foldersWith(/^@SealedStore\(/m);
    expect(encryption.stores()).toHaveLength(stores.length);
    expect(
      foldersWith(/\.dataKeys/).filter((folder) => !stores.includes(folder)),
    ).toEqual([]);
  });

  // @nestjs/authorization refuses a route that declares nothing, at run
  // time; this says which, before anyone calls one. The keys are the
  // packages' (a registry symbol for @Public(), as they document).
  it('has every route declare who may call it: @Can(), @Can.Anyone() or @Public()', () => {
    const declares = (target: object) =>
      Reflect.getMetadata('authorization:can', target) !== undefined ||
      Reflect.getMetadata('authorization:can-anyone', target) !== undefined ||
      Reflect.getMetadata(
        Symbol.for('@nestjs/authentication:public'),
        target,
      ) === true;
    const scanner = new MetadataScanner();
    const undeclared = app
      .get(DiscoveryService)
      .getControllers()
      .flatMap(({ metatype, instance }) => {
        if (!metatype || !instance) return [];
        const prototype = Object.getPrototypeOf(instance) as object;
        return scanner
          .getAllMethodNames(prototype)
          .map((name) => (prototype as Record<string, object>)[name]!)
          .filter(
            (handler) =>
              Reflect.getMetadata(METHOD_METADATA, handler) !== undefined &&
              !declares(handler) &&
              !declares(metatype),
          )
          .map((handler) => `${metatype.name}.${(handler as () => void).name}`);
      });
    expect(undeclared).toEqual([]);
  });

  // The typed client and whoever reads the document learn from `security`
  // that a route wants a sign-in: it must agree with @Public().
  it('documents security on every route that needs a sign-in, and only there', () => {
    const controllers = new Map(
      app
        .get(DiscoveryService)
        .getControllers()
        .flatMap(({ metatype }) =>
          metatype ? [[metatype.name, metatype]] : [],
        ),
    );
    const isPublic = (target: object) =>
      Reflect.getMetadata(
        Symbol.for('@nestjs/authentication:public'),
        target,
      ) as boolean | undefined;
    const wrong = Object.entries(buildOpenApiDocument(app).paths).flatMap(
      ([path, item]) =>
        Object.entries(
          item as Record<string, { operationId: string; security?: unknown[] }>,
        ).flatMap(([method, { operationId, security }]) => {
          // Swagger's operationId: <Controller>_<method>_v1.
          const [owner, name] = operationId.split('_') as [string, string];
          const controller = controllers.get(owner)!;
          const handler = (controller.prototype as Record<string, object>)[
            name
          ]!;
          const open = isPublic(handler) ?? isPublic(controller) ?? false;
          // `optional`: a guest is as welcome as a signed-in caller.
          const optional = [controller, handler].some(
            (target) =>
              (
                Reflect.getMetadata('authentication:route', target) as
                  { optional?: boolean } | undefined
              )?.optional,
          );
          return optional || open === !security?.length
            ? []
            : [`${method.toUpperCase()} ${path}`];
        }),
    );
    expect(wrong).toEqual([]);
  });

  // Agents (the assistant, MCP) may call every documented route that is not
  // denied (api-catalog.service.ts) and not marked @AgentExclude(). The
  // writes of iam/ and modules/ops an agent may call are listed here, so a
  // new one is a decision someone made, in this list's diff.
  it('lists the write routes of iam and ops that agents may call', () => {
    const controllers = new Set(
      globSync(['iam/**/*.ts', 'modules/ops/**/*.ts'], {
        cwd: import.meta.dirname,
      })
        .filter((file) => !file.endsWith('spec.ts'))
        .flatMap((file) =>
          [
            ...readFileSync(join(import.meta.dirname, file), 'utf8').matchAll(
              /@Controller\([\s\S]*?export class (\w+)/g,
            ),
          ].map((match) => match[1]!),
        ),
    );
    const catalog = app.get(ApiCatalogService, { strict: false });
    const callable = Object.entries(buildOpenApiDocument(app).paths).flatMap(
      ([path, item]) =>
        (['post', 'put', 'patch', 'delete'] as const)
          .filter((method) => {
            // Swagger's operationId: <Controller>_<method>_v1.
            const owner = item[method]?.operationId?.split('_')[0];
            return (
              owner && controllers.has(owner) && catalog.match(method, path)
            );
          })
          .map((method) => `${method.toUpperCase()} ${path}`),
    );
    expect(callable.sort()).toEqual([
      'DELETE /v1/access/clients/{id}',
      'DELETE /v1/access/clients/{id}/keys/{keyId}',
      'DELETE /v1/access/invitations/{id}',
      'DELETE /v1/access/organizational-units/{id}',
      'DELETE /v1/access/organizational-units/{id}/members/{userId}',
      'DELETE /v1/access/roles/{id}',
      'DELETE /v1/account/consents/{kind}',
      'DELETE /v1/branding/domains/{id}',
      'DELETE /v1/sso/connections/{id}',
      'DELETE /v1/sso/domains/{id}',
      'DELETE /v1/sso/exemptions/{userId}',
      'DELETE /v1/tenants/{id}/deletion',
      'PATCH /v1/access/auth-policy',
      'PATCH /v1/access/clients/{id}',
      'PATCH /v1/access/invitations/{id}',
      'PATCH /v1/access/organizational-units/{id}',
      'PATCH /v1/access/organizational-units/{id}/members/{userId}',
      'PATCH /v1/access/roles/{id}',
      'PATCH /v1/access/users/{id}',
      'PATCH /v1/sso/connections/{id}',
      'POST /v1/access/invitations/{id}/resend',
      'POST /v1/access/invitations/{id}/send',
      'POST /v1/access/organizational-units',
      'POST /v1/access/organizational-units/{id}/impact',
      'POST /v1/access/organizational-units/{id}/members',
      'POST /v1/access/organizational-units/{id}/members/{userId}/impact',
      'POST /v1/access/roles',
      'POST /v1/access/users',
      'POST /v1/account/consents',
      'POST /v1/branding/domains',
      'POST /v1/branding/domains/{id}/verify',
      'POST /v1/legal-holds',
      'POST /v1/ops/backlog/preview',
      'POST /v1/ops/diagnostics/{check}/test',
      'POST /v1/sso/connections',
      'POST /v1/sso/connections/{id}/refresh',
      'POST /v1/sso/domains',
      'POST /v1/sso/domains/{id}/verify',
      'POST /v1/sso/saml/metadata',
      'PUT /v1/access/auth-policy/platform',
      'PUT /v1/access/auth-policy/units/{unitId}',
      'PUT /v1/sso/exemptions/{userId}',
      'PUT /v1/sso/policy',
    ]);
  });

  // A push registration and an SMS number name where the person's
  // notifications go: a prompt-injected agent must not be able to point them
  // elsewhere.
  it('keeps push device registrations and the SMS number away from agents', () => {
    const catalog = app.get(ApiCatalogService, { strict: false });
    for (const path of [
      '/v1/devices',
      '/v1/messaging/devices',
      '/v1/messaging/phone',
    ]) {
      expect(catalog.match('put', path)).toBeNull();
    }
  });
});
