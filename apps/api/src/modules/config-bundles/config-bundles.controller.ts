import {
  applyDecorators,
  Body,
  Controller,
  Get,
  HttpCode,
  Ip,
  Post,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { minutes } from '@nestjs/throttler';
import type { z } from 'zod';
import { JsonBodyLimit } from '../../core/http/body-limit.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { RecentAuthentication } from '../../iam/auth/recent-authentication.js';
import { UserOnly } from '../../iam/auth/user-only.decorator.js';
import { UserThrottle } from '../../iam/auth/user-throttle.guard.js';
import { ConfigBundlePolicy } from './config-bundles.policy.js';
import {
  appliedSchema,
  applyBodySchema,
  configBundleSchema,
  previewBodySchema,
  previewSchema,
} from './config-bundles.schemas.js';
import { ConfigBundlesService } from './config-bundles.service.js';

/**
 * A route that takes a bundle. The 100 KB of every other route hold about
 * fifteen full roles. A bundle's 200, of 100 permissions each, are some 2 MB:
 * the rest is for the settings, and for a file sent as it was indented. One
 * of 4 MB takes up to half a second to check, hence the limit.
 */
const TakesBundle = () =>
  applyDecorators(
    JsonBodyLimit('4mb'),
    UserThrottle({ limit: 10, ttl: minutes(1) }),
    ApiPayloadTooLargeResponse({
      description: 'payload_too_large: the body is over 4 MB.',
    }),
    ApiTooManyRequestsResponse({
      description: 'rate_limited: more than 10 a minute from one user.',
    }),
  );

/**
 * Promoting configuration: export this tenant's configuration as a
 * checksummed bundle, preview it in another environment's tenant, apply it
 * there. In the caller's tenant.
 */
@ApiTags('config-bundles')
@ApiCookieAuth('user-session')
@ApiBearerAuth('user-token')
@ApiUnauthorizedResponse({ description: 'No session.' })
@ApiForbiddenResponse({ description: 'Not allowed by your permissions.' })
@UserOnly()
@Controller('config-bundles')
export class ConfigBundlesController {
  constructor(private readonly bundles: ConfigBundlesService) {}

  @Get('export')
  @Can(ConfigBundlePolicy, 'export')
  @ApiOperation({
    summary: "This tenant's configuration as a bundle",
    description:
      'One section per module that has configuration to carry (settings, roles…), by stable references, with a SHA-256 checksum. No secrets, users, grants, API clients or records.',
  })
  @ApiOkResponse({ standardSchema: configBundleSchema })
  export() {
    return this.bundles.export();
  }

  @Post('preview')
  @TakesBundle()
  @Can(ConfigBundlePolicy, 'apply')
  @HttpCode(200)
  @ApiOperation({
    summary: 'What applying a bundle here would change (a dry run)',
    description:
      'Validates the bundle against this deployment (format, checksum, each section by its module) and diffs it against this tenant. Changes nothing. Hand `targetVersion` to apply.',
  })
  @ApiOkResponse({ standardSchema: previewSchema })
  preview(
    @Body({ schema: previewBodySchema })
    body: z.infer<typeof previewBodySchema>,
  ) {
    return this.bundles.preview(body.bundle);
  }

  // It changes roles, whose own routes ask for one too.
  @RecentAuthentication()
  @Post('apply')
  @TakesBundle()
  @Can(ConfigBundlePolicy, 'apply')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Apply a previewed bundle to this tenant, all or nothing',
    description:
      "Section by section, in one transaction, each through its module's own checks and audit entries, plus one config-bundle.applied entry. Additive: nothing the bundle lacks is removed.",
  })
  @ApiOkResponse({ standardSchema: appliedSchema })
  @ApiBadRequestResponse({
    description:
      'validation_failed: the bundle is invalid here (the preview lists why).',
  })
  @ApiConflictResponse({
    description: 'config_changed: the tenant changed since the preview.',
  })
  apply(
    @CurrentUser() user: UserPrincipal,
    @Body({ schema: applyBodySchema }) body: z.infer<typeof applyBodySchema>,
    @Ip() ip: string,
  ) {
    return this.bundles.apply(user, body.bundle, body.targetVersion, ip);
  }
}
