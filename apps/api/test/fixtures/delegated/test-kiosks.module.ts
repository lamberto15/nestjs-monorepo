import { randomBytes } from 'node:crypto';
import {
  Body,
  Controller,
  type ExecutionContext,
  Get,
  HttpCode,
  Injectable,
  Module,
  Post,
} from '@nestjs/common';
import {
  AuthenticationError,
  AuthenticationProvider,
  AuthenticationRegistry,
  CurrentUser,
} from '@nestjs/authentication';
import { Can, Policy } from '@nestjs/authorization';
import { AccessModule } from '../../../src/iam/access/access.module.js';
import { AccessService } from '../../../src/iam/access/access.service.js';
import { AuditModule } from '../../../src/iam/audit/audit.module.js';
import { AuditService } from '../../../src/iam/audit/audit.service.js';
import {
  type Client,
  ClientOnly,
  CurrentClient,
} from '../../../src/iam/auth/client-only.decorator.js';
import {
  AllowDelegated,
  DelegatedPrincipals,
} from '../../../src/iam/auth/delegated-principal.js';
import {
  delegatedPrincipal,
  type DelegatedPrincipal,
  principalKey,
  type Principal,
  type RequestPrincipal,
} from '../../../src/iam/auth/principal.js';

/** The header the fixture's tokens travel in. */
export const KIOSK_TOKEN_HEADER = 'x-kiosk-token';

/**
 * What a module declaring a delegated principal writes, at its smallest:
 * an API client asks for a token for one of its kiosks (`POST
 * /test-kiosks/tokens`), and the token then acts as that kiosk. Tokens live
 * in memory here; a real module keeps them short-lived, in its own table or
 * signed, and checks on every request that the client is still active.
 *
 * Two types: `kiosk` with the defaults (only its own routes, no tenant
 * room), `device` opting in to every `@Can.Anyone()` route and the tenant
 * room. A `ghost` token's type is declared by nobody.
 */
@Injectable()
class KioskTokens {
  private readonly tokens = new Map<string, DelegatedPrincipal>();

  issue(client: Client, type: string, subject: string) {
    const token = randomBytes(24).toString('base64url');
    this.tokens.set(
      token,
      delegatedPrincipal(type, {
        subject,
        name: `${type} ${subject}`,
        tenantId: client.tenantId,
        clientId: client.id,
      }),
    );
    return token;
  }

  find(token: string) {
    return this.tokens.get(token);
  }
}

/** The verifier: a credential provider of @nestjs/authentication, declaring its type. */
@Injectable()
@DelegatedPrincipals({ type: 'kiosk' })
class KioskTokenAuth extends AuthenticationProvider<RequestPrincipal> {
  constructor(
    private readonly tokens: KioskTokens,
    registry: AuthenticationRegistry,
  ) {
    super();
    registry.registerProvider(this, { order: 10 });
  }

  async authenticate(context: ExecutionContext) {
    const token = this.header(context, KIOSK_TOKEN_HEADER);
    if (!token) return null;
    const user = this.tokens.find(token);
    if (!user) throw new AuthenticationError('Invalid or expired token');
    return { user };
  }
}

/** The second type's declaration: it opts in to what `kiosk` is kept from. */
@Injectable()
@DelegatedPrincipals({ type: 'device', anyone: true, tenantRoom: true })
class DeviceDeclaration {}

/** The module's own policy: what its principals may do is its own rule. */
@Policy()
class KioskPolicy {
  use(user: Principal | null) {
    return user?.kind === 'delegated';
  }
}

@Controller('test-kiosks')
class KiosksController {
  constructor(
    private readonly tokens: KioskTokens,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  @Post('tokens')
  @ClientOnly()
  @HttpCode(201)
  issue(
    @CurrentClient() client: Client,
    @Body() body: { type: string; subject: string },
  ) {
    return { token: this.tokens.issue(client, body.type, body.subject) };
  }

  /** The module's own route: open to its types, then its policy decides. */
  @Get('own')
  @AllowDelegated('kiosk', 'device')
  @Can(KioskPolicy, 'use')
  async own(@CurrentUser() user: RequestPrincipal) {
    await this.audit.record(user, {
      action: 'kiosk.used',
      targetType: 'kiosk',
      targetId: user.id,
    });
    return {
      key: principalKey(user),
      tenantId: user.tenantId,
      permissions: await this.access.permissions(user),
    };
  }

  /** As another module's route for whoever signed in. */
  @Get('anyone')
  @Can.Anyone()
  anyone(@CurrentUser() user: RequestPrincipal) {
    return { key: principalKey(user) };
  }

  /** The module's policy, on a route that doesn't name the types: refused before it runs. */
  @Get('unnamed')
  @Can(KioskPolicy, 'use')
  unnamed() {
    return { ok: true };
  }
}

@Module({
  imports: [AccessModule, AuditModule],
  controllers: [KiosksController],
  providers: [KioskTokens, KioskTokenAuth, DeviceDeclaration, KioskPolicy],
})
export class TestKiosksModule {}
