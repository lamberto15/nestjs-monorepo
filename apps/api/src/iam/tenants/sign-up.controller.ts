import { Body, Controller, HttpCode, Ip, Post } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiForbiddenResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { minutes, Throttle } from '@nestjs/throttler';
import type { z } from 'zod';
import { signedUpSchema, signUpSchema } from './tenants.schemas.js';
import { AddressThrottle } from '../auth/address-throttle.guard.js';
import { Captcha } from '../captcha/captcha.decorator.js';
import { SignUpService } from './sign-up.service.js';

/** Self sign-up (AUTH_SIGN_UP). */
@ApiTags('auth')
@Controller('auth')
export class SignUpController {
  constructor(private readonly signUps: SignUpService) {}

  // Five per address and email every 15 minutes, and bot protection; and
  // five per email from everywhere, so the mail a taken address's owner
  // gets can't flood their mailbox. And ten a minute per address whatever
  // the emails: each makes an account and mails an address the caller
  // chose, so a script must not turn the app into a mailer.
  @Public()
  @Throttle({ default: { limit: 10, ttl: minutes(1) } })
  @AddressThrottle({
    name: 'sign-up',
    limit: 5,
    ttl: minutes(15),
    perEmail: true,
    perAccount: { limit: 5, ttl: minutes(15) },
  })
  @Captcha({ action: 'sign-up', count: 'requests' })
  @Post('sign-up')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Create an account (AUTH_SIGN_UP=on); it signs in once its address is verified',
    description:
      'Verify first: no session is made, and the password signs in only after the address is proved (until then it is refused as a wrong one). The account has no tenant (a tenant invites it); with TENANCY=single it joins the one tenant; with TENANT_SIGN_UP it makes a tenant (`tenantName`) and is its administrator. Always 202: the answer reveals nothing. An address that has an account is left as it is and its owner mailed instead of the verification link.',
  })
  @ApiAcceptedResponse({ standardSchema: signedUpSchema })
  @ApiBadRequestResponse({
    description: '`password_breached`: the password is in known data breaches.',
  })
  @ApiForbiddenResponse({ description: '`sign_up_closed`: AUTH_SIGN_UP=off.' })
  async signUp(
    @Body({ schema: signUpSchema }) body: z.infer<typeof signUpSchema>,
    @Ip() ip: string,
  ) {
    await this.signUps.signUp(
      {
        email: body.email,
        name: body.name,
        password: body.password,
        locale: body.locale ?? null,
        timezone: body.timezone ?? null,
        tenantName: body.tenantName,
      },
      ip,
    );
    return { accepted: true as const };
  }
}
