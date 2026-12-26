import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Ip,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { MagicLinkService, Public } from '@nestjs/authentication';
import { t } from '@nestjs/i18n';
import {
  ApiAcceptedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { minutes, Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { AllowInMaintenance } from '../../core/http/maintenance.js';
import { AddressThrottle } from '../auth/address-throttle.guard.js';
import { RequiresSwitch } from '../auth/deployment-switch.js';
import { Captcha } from '../captcha/captcha.decorator.js';
import { AccountService } from './account.service.js';
import { codeChallenge } from './native-redirect.js';
import {
  acceptedSchema,
  email,
  redirectTo,
  signedInSchema,
  token,
} from './account.schemas.js';

/** A native app's request (RFC 8252 with PKCE): the package checks it against NATIVE_REDIRECT_URIS. */
const handoff = z
  .object({
    redirectUri: z
      .string()
      .max(2048)
      .describe(
        'One of NATIVE_REDIRECT_URIS, where the link ends with `?code=` (and `state`).',
      ),
    codeChallenge,
    state: z
      .string()
      .max(512)
      .optional()
      .describe("The app's own value, returned with the code."),
  })
  .optional()
  .describe(
    "A native app's: the link opens WEB_URL/magic-link with `redirect_uri`, `code_challenge` and `state`, and ends in the app with a code for POST /auth/token/exchange, instead of a session in the browser.",
  );
const requestSchema = z.object({ email, redirectTo, handoff });
const consumeSchema = z.object({ token });
const handoffSchema = z.object({
  token,
  redirectUri: z.string().max(2048).describe("The link's `redirect_uri`."),
  codeChallenge: codeChallenge.describe("The link's `code_challenge`."),
  state: z.string().max(512).optional().describe("The link's `state`."),
});
const handoffRedirectSchema = z.object({
  redirectUri: z
    .string()
    .describe(
      "Where to send the browser: the app's redirect URI with a one-time `code` (and `state`), for POST /auth/token/exchange.",
    ),
});

/**
 * Passwordless sign-in (AUTH_MAGIC_LINK=on, else 404 `feature_off`): a link by email, for accounts
 * whose address is verified. It works once, for 15 minutes, in the browser
 * that asked for it (a cookie binds them).
 */
@ApiTags('auth')
@Public()
@RequiresSwitch('account.magicLink', 'AUTH_MAGIC_LINK')
@Controller('auth/magic-link')
export class MagicLinkController {
  constructor(
    private readonly magicLinks: MagicLinkService,
    private readonly account: AccountService,
  ) {}

  // Per address and email: an office's people each ask for their own link.
  // And 30 a minute per address whatever the emails: each request stores a
  // link (at most 100,000 pending, account.stores.ts), so a flood of new
  // emails would push everyone else's out before they are opened.
  @Throttle({ default: { limit: 30, ttl: minutes(1) } })
  @AddressThrottle({
    name: 'magic-link',
    limit: 5,
    ttl: minutes(15),
    perEmail: true,
  })
  @Captcha({ action: 'magic-link', count: 'requests' })
  @Post()
  @HttpCode(202)
  @ApiOperation({
    summary: 'Email a sign-in link',
    description:
      'Always 202: the answer reveals nothing. The link opens WEB_URL/magic-link?token=…, which POSTs to /auth/magic-link/verify from the same browser; with `handoff`, to /auth/magic-link/handoff from any. 400 for a `handoff` not allowed.',
  })
  @ApiAcceptedResponse({ standardSchema: acceptedSchema })
  async request(
    @Body({ schema: requestSchema }) body: z.infer<typeof requestSchema>,
  ) {
    await this.magicLinks.create(body.email, {
      redirectTo: body.redirectTo,
      handoff: body.handoff,
    });
    return { accepted: true as const };
  }

  // Only the link already mailed: asking for one needs the mail queue, paused while restricted.
  // The token is 256 random bits: only the global limit per address.
  @AllowInMaintenance()
  @Post('verify')
  @HttpCode(200)
  @ApiOperation({
    summary: "Sign in with the link's token: sets the session cookie",
  })
  @ApiOkResponse({ standardSchema: signedInSchema })
  @ApiUnauthorizedResponse({
    description: 'Unknown, used or expired link, or another browser.',
  })
  consume(
    @Body({ schema: consumeSchema }) body: z.infer<typeof consumeSchema>,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string | undefined,
  ) {
    return this.account.signInWithMagicLink(body.token, { ip, userAgent });
  }

  @AllowInMaintenance()
  @Post('handoff')
  @HttpCode(200)
  @ApiOperation({
    summary: "Hand a native app's link to it: where to send the browser",
    description:
      'For a link asked for with `handoff`: the page posts what its URL carries. Spends the link, starts no session, and answers the redirect URI with a one-time code (RFC 8252, PKCE): the app exchanges it with POST /auth/token/exchange, with its verifier and, with two-factor on, a code. 400 for a redirect URI not allowed.',
  })
  @ApiOkResponse({ standardSchema: handoffRedirectSchema })
  @ApiUnauthorizedResponse({
    description:
      'Unknown, used or expired link, or not asked for with these values.',
  })
  async handoff(
    @Body({ schema: handoffSchema }) body: z.infer<typeof handoffSchema>,
  ) {
    const { token, ...request } = body;
    const redirect = await this.magicLinks.handOff(token, request);
    if (!redirect) {
      throw new UnauthorizedException(t('account.invalidLink'));
    }
    return redirect;
  }
}
