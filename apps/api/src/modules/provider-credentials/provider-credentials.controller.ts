import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Ip,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { minutes, Throttle } from '@nestjs/throttler';
import { AgentExclude } from '../../core/http/agent-exclude.decorator.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { RecentAuthentication } from '../../iam/auth/recent-authentication.js';
import { UserOnly } from '../../iam/auth/user-only.decorator.js';
import { ProviderCredentialPolicy } from './provider-credentials.policy.js';
import {
  type CreateProviderCredential,
  createProviderCredentialSchema,
  credentialProviderListSchema,
  providerCredentialListSchema,
  providerCredentialSchema,
  type SetCredentialDefault,
  setCredentialDefaultSchema,
  type UpdateProviderCredential,
  updateProviderCredentialSchema,
} from './provider-credentials.schemas.js';
import { ProviderCredentialsService } from './provider-credentials.service.js';

/** Saving asks the provider: a few a minute, or this route tries stolen keys for someone. */
const CheckedWrite = () =>
  Throttle({ default: { limit: 10, ttl: minutes(1) } });

/**
 * A tenant's credentials of outside providers (README.md): people only,
 * never while acting as someone else, and no answer holds a secret.
 */
@ApiTags('provider credentials')
@ApiCookieAuth('user-session')
@ApiBearerAuth('user-token')
@ApiUnauthorizedResponse({ description: 'No session.' })
@ApiForbiddenResponse({ description: 'Not allowed by your permissions.' })
@UserOnly()
@AgentExclude() // Secrets are typed here: never through an agent.
@Controller('provider-credentials')
export class ProviderCredentialsController {
  constructor(private readonly credentials: ProviderCredentialsService) {}

  @Get('providers')
  @Can(ProviderCredentialPolicy, 'read')
  @ApiOperation({
    summary: 'The providers a credential can be kept for, and what each asks',
  })
  @ApiOkResponse({ standardSchema: credentialProviderListSchema })
  providers() {
    return this.credentials.listProviders();
  }

  @Get()
  @Can(ProviderCredentialPolicy, 'read')
  @ApiOperation({
    summary: "The tenant's provider credentials (never their secrets)",
    description:
      'With where each is used, when it last was, and why its last use failed.',
  })
  @ApiOkResponse({ standardSchema: providerCredentialListSchema })
  list() {
    return this.credentials.list();
  }

  @Post()
  @CheckedWrite()
  @Can(ProviderCredentialPolicy, 'update')
  @RecentAuthentication()
  @ApiOperation({
    summary: 'Save a credential, once its provider accepts it',
    description:
      "The first of its kind becomes the tenant's default, used from the next message. Another is used once it is a default (`PUT /v1/provider-credentials/defaults/{kind}`) or a record chooses it. Audited without its values.",
  })
  @ApiCreatedResponse({ standardSchema: providerCredentialSchema })
  @ApiBadRequestResponse({ description: 'The fields do not fit the provider.' })
  @ApiConflictResponse({ description: 'credential_name_taken' })
  @ApiUnprocessableEntityResponse({
    description: 'credential_refused: the provider said no.',
  })
  @ApiBadGatewayResponse({
    description: 'credential_check_failed: the provider could not be asked.',
  })
  create(
    @CurrentUser() user: UserPrincipal,
    @Body({ schema: createProviderCredentialSchema })
    body: CreateProviderCredential,
    @Ip() ip: string,
  ) {
    return this.credentials.create(user, body, ip);
  }

  @Post(':id/test')
  @HttpCode(200)
  @CheckedWrite()
  @Can(ProviderCredentialPolicy, 'update')
  @ApiOperation({
    summary: 'Ask the provider whether it still accepts a credential',
    description:
      'The answer is kept on the credential: `lastError` says why it was refused, and is null when it was accepted.',
  })
  @ApiOkResponse({ standardSchema: providerCredentialSchema })
  @ApiNotFoundResponse()
  @ApiUnprocessableEntityResponse({
    description: 'credential_not_checkable: the provider has no way to ask.',
  })
  @ApiBadGatewayResponse({
    description:
      'credential_check_failed: the provider could not be asked. Nothing is kept.',
  })
  test(@Param('id', ParseUUIDPipe) id: string) {
    return this.credentials.test(id);
  }

  @Put('defaults/:kind')
  @HttpCode(204)
  @Can(ProviderCredentialPolicy, 'update')
  @RecentAuthentication()
  @ApiOperation({
    summary: 'Which credential a kind goes through, in the tenant or a unit',
    description:
      "Counts from the next message. With `credentialId: null` the next in line is used: the tenant's for a unit, the platform's for a tenant.",
  })
  @ApiNoContentResponse()
  @ApiNotFoundResponse()
  @ApiUnprocessableEntityResponse({
    description: 'unit_not_found, or credential_wrong_kind.',
  })
  setDefault(
    @CurrentUser() user: UserPrincipal,
    @Param('kind') kind: string,
    @Body({ schema: setCredentialDefaultSchema }) body: SetCredentialDefault,
    @Ip() ip: string,
  ) {
    return this.credentials.setDefault(user, kind, body, ip);
  }

  @Patch(':id')
  @CheckedWrite()
  @Can(ProviderCredentialPolicy, 'update')
  @RecentAuthentication()
  @ApiOperation({
    summary: 'Rename a credential, or replace its fields',
    description:
      'New fields are checked with the provider and count from the next message.',
  })
  @ApiOkResponse({ standardSchema: providerCredentialSchema })
  @ApiBadRequestResponse({ description: 'The fields do not fit the provider.' })
  @ApiNotFoundResponse()
  @ApiConflictResponse({ description: 'credential_name_taken' })
  @ApiUnprocessableEntityResponse({
    description: 'credential_refused: the provider said no.',
  })
  @ApiBadGatewayResponse({
    description: 'credential_check_failed: the provider could not be asked.',
  })
  update(
    @CurrentUser() user: UserPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: updateProviderCredentialSchema })
    body: UpdateProviderCredential,
    @Ip() ip: string,
  ) {
    return this.credentials.update(user, id, body, ip);
  }

  @Delete(':id')
  @HttpCode(204)
  @Can(ProviderCredentialPolicy, 'update')
  @RecentAuthentication()
  @ApiOperation({
    summary: 'Delete a credential nothing uses',
    description:
      'A default, or one a record chose, is refused (409): choose another there first. Revoke the key at the provider too.',
  })
  @ApiNoContentResponse()
  @ApiNotFoundResponse()
  @ApiConflictResponse({ description: 'credential_in_use' })
  async remove(
    @CurrentUser() user: UserPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Ip() ip: string,
  ) {
    await this.credentials.remove(user, id, ip);
  }
}
