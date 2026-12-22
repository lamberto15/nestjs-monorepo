import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Ip,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import {
  CurrentSession,
  CurrentUser,
  MfaAlreadyEnrolledError,
  MfaService,
  type SessionRecord,
} from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { minutes } from '@nestjs/throttler';
import { t } from '@nestjs/i18n';
import { z } from 'zod';
import { AllowInMaintenance } from '../../core/http/maintenance.js';
import type { UserPrincipal } from '../auth/principal.js';
import { RequiresSwitch } from '../auth/deployment-switch.js';
import { RecentAuthentication } from '../auth/recent-authentication.js';
import { SessionOnly, UserOnly } from '../auth/user-only.decorator.js';
import { UserThrottle } from '../auth/user-throttle.guard.js';
import { Captcha } from '../captcha/captcha.decorator.js';
import { DuringMfaEnrollment } from '../auth/mfa-enrollment.guard.js';
import { DuringOnboarding } from '../auth/onboarding.js';
import {
  notWhileImpersonating,
  signedInSchema,
  totpCode,
  verifiedEmailOnly,
} from './account.schemas.js';
import { AccountService } from './account.service.js';

const codeSchema = z.object({ code: totpCode });
const verifySchema = z
  .object({
    code: totpCode.optional(),
    recoveryCode: z.string().min(1).max(64).optional(),
  })
  .refine((body) => !!body.code !== !!body.recoveryCode, {
    message: 'Send a code or a recoveryCode.',
  });
const statusSchema = z.object({
  enabled: z.boolean(),
  remainingRecoveryCodes: z.number().int(),
});
const enrollmentSchema = z.object({
  secret: z.string().describe('Base32, for typing into the app by hand.'),
  uri: z.string().describe('otpauth:// URI: show it as a QR code.'),
});
const recoveryCodesSchema = z.object({
  recoveryCodes: z
    .array(z.string())
    .describe('Shown once: each one signs in once in place of a code.'),
});

/**
 * Two-factor authentication with an authenticator app (TOTP) and recovery
 * codes (MfaService). Enroll, confirm with a first code: from then on, a
 * sign-in asks for a code (POST /auth/mfa/verify). Changing or removing it
 * needs a session that passed the second factor; setting it up, new recovery
 * codes and turning it off want a recent sign-in (`@RecentAuthentication()`).
 */
@ApiTags('account')
@ApiCookieAuth('user-session')
@ApiBearerAuth('user-token')
@DuringMfaEnrollment()
@DuringOnboarding()
@Controller('auth/mfa')
export class MfaController {
  constructor(
    private readonly mfa: MfaService,
    private readonly account: AccountService,
  ) {}

  @Can.Anyone()
  @UserOnly()
  @Get()
  @ApiOperation({ summary: 'Whether two-factor is on' })
  @ApiOkResponse({ standardSchema: statusSchema })
  async status(@CurrentUser() user: UserPrincipal) {
    return {
      enabled: await this.mfa.isEnrolled(user.id),
      remainingRecoveryCodes: await this.mfa.remainingRecoveryCodes(user.id),
    };
  }

  // A stolen session must not put its own authenticator on the account (and lock its owner out).
  @Can.Anyone()
  @UserOnly()
  @RecentAuthentication()
  @Post('enroll')
  @RequiresSwitch('account.mfa', 'AUTH_MFA')
  @HttpCode(200)
  @ApiOperation({ summary: 'Start setting up an authenticator app' })
  @ApiOkResponse({ standardSchema: enrollmentSchema })
  @ApiConflictResponse({
    description: 'Two-factor is already on: turn it off first.',
  })
  async enroll(@CurrentUser() user: UserPrincipal) {
    notWhileImpersonating(user);
    verifiedEmailOnly(user);
    try {
      return await this.mfa.enroll(user.id, user.email);
    } catch (error) {
      if (error instanceof MfaAlreadyEnrolledError) {
        throw new ConflictException(t('account.mfaAlreadyOn'));
      }
      throw error;
    }
  }

  @Can.Anyone()
  @UserOnly()
  @RecentAuthentication()
  @Post('confirm')
  @RequiresSwitch('account.mfa', 'AUTH_MFA')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Turn two-factor on with a first code from the app',
    description:
      'Returns the recovery codes, once. Every other session and every token client is signed out; this browser keeps its session, under a new id, and counts as verified.',
  })
  @ApiOkResponse({ standardSchema: recoveryCodesSchema })
  @ApiForbiddenResponse({ description: '`not_while_impersonating`.' })
  async confirm(
    @CurrentUser() user: UserPrincipal,
    @CurrentSession() session: SessionRecord | undefined,
    @Body({ schema: codeSchema }) body: z.infer<typeof codeSchema>,
    @Ip() ip: string,
  ) {
    notWhileImpersonating(user);
    return {
      recoveryCodes: await this.account.enableMfa(user, session, body.code, ip),
    };
  }

  // Each batch mails the owner: limited, so a stolen session can't bury them in mail.
  @Can.Anyone()
  @UserOnly({ mfa: true })
  @RecentAuthentication()
  @UserThrottle({ limit: 5, ttl: minutes(15) })
  @Post('recovery-codes')
  @HttpCode(200)
  @ApiOperation({ summary: 'New recovery codes (the old ones stop working)' })
  @ApiOkResponse({ standardSchema: recoveryCodesSchema })
  @ApiTooManyRequestsResponse({
    description: 'More than 5 times for this account in 15 minutes.',
  })
  async recoveryCodes(@CurrentUser() user: UserPrincipal, @Ip() ip: string) {
    notWhileImpersonating(user);
    return { recoveryCodes: await this.account.newRecoveryCodes(user, ip) };
  }

  @Can.Anyone()
  @UserOnly({ mfa: true })
  @RecentAuthentication()
  @Delete()
  @HttpCode(204)
  @ApiOperation({
    summary: 'Turn two-factor off',
    description:
      'Every other session and every token client is signed out; this browser keeps its session.',
  })
  @ApiNoContentResponse()
  async disable(
    @CurrentUser() user: UserPrincipal,
    @CurrentSession() session: SessionRecord | undefined,
    @Ip() ip: string,
  ) {
    notWhileImpersonating(user);
    await this.account.disableMfa(user, session, ip);
  }

  // The pending session of a sign-in counts as nobody signed in. A user here
  // is signed in already: refused, a code alone is no step-up.
  // A wrong code is a failed sign-in for bot protection: counted on the
  // address and on the pending session's account, and challenged the same way.
  // No limit per address: MfaService locks the account after five wrong
  // codes, and one shared by an office's people would refuse the sixth.
  @SessionOnly({ optional: true })
  @Can.Anyone()
  @Captcha({ action: 'sign-in', count: 'failures', account: 'session' })
  @Post('verify')
  @AllowInMaintenance()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Finish a sign-in with two-factor: a code from the app',
    description:
      'Or a recovery code (each works once). The pending session becomes a signed-in one, under a new id (the cookie changes). Wrong codes count towards a lockout.',
  })
  @ApiOkResponse({ standardSchema: signedInSchema })
  @ApiUnauthorizedResponse({
    description: 'No pending sign-in on this browser, or a wrong code.',
  })
  async verify(
    @CurrentUser() user: UserPrincipal | null,
    @Body({ schema: verifySchema }) body: z.infer<typeof verifySchema>,
  ) {
    if (!(await this.account.completeMfa(user, body))) {
      throw new UnauthorizedException(t('account.invalidCode'));
    }
    return { signedIn: true, mfaRequired: false };
  }
}
