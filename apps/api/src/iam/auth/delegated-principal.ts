import {
  type ExecutionContext,
  Injectable,
  type OnModuleInit,
  SetMetadata,
  applyDecorators,
} from '@nestjs/common';
import { DiscoveryService, Reflector } from '@nestjs/core';
import { ApiBearerAuth } from '@nestjs/swagger';
import { openApiAdditions } from '../../core/http/openapi.js';
import type { DelegatedPrincipal } from './principal.js';

/**
 * Where `@Can()` and `@Can.Anyone()` write (@nestjs/authorization's
 * constants, which its entry point doesn't export); delegated-principal.spec.ts
 * checks them against the decorators.
 */
const CAN_METADATA = 'authorization:can';
const CAN_ANYONE_METADATA = 'authorization:can-anyone';

/** What a module says of the delegated principals its verifier returns. */
export interface DelegatedPrincipalDeclaration {
  /** Their type: the first part of their id (`kiosk`). One module per type. */
  type: string;
  /**
   * Whether they also reach every `@Can.Anyone()` route of the app, not only
   * the routes that name their type (`@AllowDelegated()`). Off by default:
   * such a route serves whoever signed in, and checks in its service with
   * roles a delegated principal doesn't have, or not at all.
   */
  anyone?: boolean;
  /**
   * Whether their sockets join the tenant's realtime room
   * (`Realtime.toTenant()`, modules/realtime), as users' and API clients'
   * do. Off by default: what goes to the whole tenant is for its members.
   */
  tenantRoom?: boolean;
}

/**
 * Declares a kind of delegated principal (principal.ts): put it on the
 * module's verifier, the `AuthenticationProvider` (@nestjs/authentication)
 * that checks the module's token and returns `delegatedPrincipal(type, …)`.
 * A delegated principal of a type nobody declares is refused (401), as is
 * one whose id isn't `<type>:<subject>`. Two declarations of one type fail
 * the boot.
 *
 * ```ts
 * @Injectable()
 * @DelegatedPrincipals({ type: 'kiosk' })
 * export class KioskTokenAuth extends AuthenticationProvider<RequestPrincipal> {
 *   constructor(registry: AuthenticationRegistry) {
 *     super();
 *     // Register before JwtAuth (order 100) for custom Bearer tokens, and
 *     // before SessionAuth (order 0) if a page may send both cookie and Bearer.
 *     registry.registerProvider(this, { order: 10 });
 *   }
 *   async authenticate(context: ExecutionContext) { … }
 * }
 * ```
 */
export const DelegatedPrincipals =
  DiscoveryService.createDecorator<DelegatedPrincipalDeclaration>();

const ALLOW_DELEGATED = Symbol('allow-delegated');

/**
 * Lets the delegated principals of these types call the route (or every
 * route of the class); its `@Can()` still decides, with the module's own
 * policy. Any other route refuses them (403 `delegated_principal_refused`).
 * The OpenAPI document names each type's credential, `<type>-token`, on these
 * routes: a bearer token, unless the module describes another under that name
 * (`openApiAdditions.document`).
 */
export const AllowDelegated = (...types: [string, ...string[]]) => {
  for (const type of types) {
    // Here, not where the type is declared: the document is also made with no provider instantiated (openapi-dump.ts).
    openApiAdditions.document.set(`delegated:${type}`, (document) => {
      const schemes = ((document.components ??= {}).securitySchemes ??= {});
      schemes[`${type}-token`] ??= {
        type: 'http',
        scheme: 'bearer',
        description: `The token of a \`${type}\`, a caller with no account.`,
      };
    });
  }
  return applyDecorators(
    SetMetadata(ALLOW_DELEGATED, types),
    ...types.map((type) => ApiBearerAuth(`${type}-token`)),
  );
};

/**
 * The declared types (`@DelegatedPrincipals()`), and the rule of which
 * routes their principals reach. PrincipalGuard asks it on every request of
 * one; modules/realtime asks it for the tenant room.
 */
@Injectable()
export class DelegatedPrincipalTypes implements OnModuleInit {
  private readonly declared = new Map<string, DelegatedPrincipalDeclaration>();

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly reflector: Reflector,
  ) {}

  onModuleInit() {
    for (const wrapper of this.discovery.getProviders({
      metadataKey: DelegatedPrincipals.KEY,
    })) {
      const declaration = this.discovery.getMetadataByDecorator(
        DelegatedPrincipals,
        wrapper,
      );
      if (!declaration) continue;
      const known = this.declared.get(declaration.type);
      if (known && known !== declaration) {
        throw new Error(
          `The delegated principal type \`${declaration.type}\` is declared twice (@DelegatedPrincipals()): keep one.`,
        );
      }
      this.declared.set(declaration.type, declaration);
    }
  }

  /** The principal's declaration, or undefined: an undeclared type, or an id not of its type. */
  declarationOf(
    principal: DelegatedPrincipal,
  ): DelegatedPrincipalDeclaration | undefined {
    return principal.id.startsWith(`${principal.type}:`)
      ? this.declared.get(principal.type)
      : undefined;
  }

  /**
   * Whether the route admits this (declared) principal: it names the type,
   * or the declaration takes `anyone` and the route is `@Can.Anyone()` alone
   * (no `@Can()` of its own: a policy's route it must name).
   */
  admits(
    principal: DelegatedPrincipal,
    declaration: DelegatedPrincipalDeclaration,
    context: ExecutionContext,
  ) {
    const handler = context.getHandler();
    const target = context.getClass();
    const allowed = this.reflector.getAllAndMerge<string[]>(ALLOW_DELEGATED, [
      handler,
      target,
    ]);
    if (allowed.includes(principal.type)) {
      return true;
    }
    if (!declaration.anyone || this.hasCan(handler)) {
      return false;
    }
    // As @nestjs/authorization reads it: the method's @Can.Anyone() lifts
    // the class's @Can(); the class's lifts nothing.
    return (
      this.reflector.get<boolean>(CAN_ANYONE_METADATA, handler) === true ||
      (this.reflector.get<boolean>(CAN_ANYONE_METADATA, target) === true &&
        !this.hasCan(target))
    );
  }

  private hasCan(target: object) {
    return (
      (this.reflector.get<unknown[] | undefined>(CAN_METADATA, target as never)
        ?.length ?? 0) > 0
    );
  }
}
