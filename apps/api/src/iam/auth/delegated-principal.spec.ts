import { Controller, type ExecutionContext, Get } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Can } from '@nestjs/authorization';
import { NodeAdapter } from '@nestjs/platform-node';
import { Test } from '@nestjs/testing';
import { buildOpenApiDocument } from '../../core/http/openapi.js';
import {
  AllowDelegated,
  type DelegatedPrincipalDeclaration,
  DelegatedPrincipalTypes,
} from './delegated-principal.js';
import { delegatedPrincipal } from './principal.js';

class Policy {
  use() {
    return true;
  }
}

class Routes {
  @Can.Anyone()
  anyone() {}

  @Can(Policy, 'use')
  policy() {}

  @AllowDelegated('kiosk')
  @Can(Policy, 'use')
  named() {}
}

@Can.Anyone()
class AnyoneRoutes {
  plain() {}

  @Can(Policy, 'use')
  policy() {}
}

const kiosk = delegatedPrincipal('kiosk', {
  subject: 'k1',
  name: 'Kiosk 1',
  tenantId: 't1',
  clientId: 'c1',
});

function types(...declarations: DelegatedPrincipalDeclaration[]) {
  const found = new DelegatedPrincipalTypes(
    {
      getProviders: () => declarations.map((declaration) => ({ declaration })),
      getMetadataByDecorator: (
        _decorator: unknown,
        wrapper: { declaration: DelegatedPrincipalDeclaration },
      ) => wrapper.declaration,
    } as never,
    new Reflector(),
  );
  found.onModuleInit();
  return found;
}

const route = (target: { prototype: object }, method: string) =>
  ({
    getHandler: () => (target.prototype as Record<string, unknown>)[method],
    getClass: () => target,
  }) as ExecutionContext;

describe('AllowDelegated', () => {
  it("documents the type's own credential on its routes, and only there", async () => {
    @Controller()
    class Menu {
      @Get('menu')
      @AllowDelegated('kiosk')
      menu() {}

      @Get('other')
      other() {}
    }
    const module = await Test.createTestingModule({
      controllers: [Menu],
    }).compile();
    const document = buildOpenApiDocument(
      module.createNestApplication(new NodeAdapter()),
    );
    expect(document.components?.securitySchemes?.['kiosk-token']).toMatchObject(
      { type: 'http', scheme: 'bearer' },
    );
    expect(document.paths['/menu']?.get?.security).toEqual([
      { 'kiosk-token': [] },
    ]);
    expect(document.paths['/other']?.get?.security).toBeUndefined();
  });
});

describe('DelegatedPrincipalTypes', () => {
  it('admits a delegated principal only where a route names its type', () => {
    const declared = types({ type: 'kiosk' });
    const declaration = declared.declarationOf(kiosk)!;
    expect(declared.admits(kiosk, declaration, route(Routes, 'named'))).toBe(
      true,
    );
    for (const [target, method] of [
      [Routes, 'anyone'],
      [Routes, 'policy'],
      [AnyoneRoutes, 'plain'],
    ] as const) {
      expect(
        declared.admits(kiosk, declaration, route(target, method)),
        method,
      ).toBe(false);
    }
  });

  it("opens @Can.Anyone() routes (the package's metadata) with `anyone`, never a policy's", () => {
    const declared = types({ type: 'kiosk', anyone: true });
    const declaration = declared.declarationOf(kiosk)!;
    const admits = (target: { prototype: object }, method: string) =>
      declared.admits(kiosk, declaration, route(target, method));
    expect(admits(Routes, 'anyone')).toBe(true);
    expect(admits(AnyoneRoutes, 'plain')).toBe(true);
    expect(admits(Routes, 'policy')).toBe(false);
    expect(admits(AnyoneRoutes, 'policy')).toBe(false);
  });

  it('knows no undeclared type, nor an id that is not of its type', () => {
    const declared = types({ type: 'kiosk' });
    expect(
      declared.declarationOf({ ...kiosk, type: 'device', id: 'device:k1' }),
    ).toBeUndefined();
    expect(declared.declarationOf({ ...kiosk, id: 'device:k1' })).toBe(
      undefined,
    );
  });

  it('fails the boot on a type declared twice', () => {
    expect(() => types({ type: 'kiosk' }, { type: 'kiosk' })).toThrow(
      /declared twice/,
    );
  });
});
