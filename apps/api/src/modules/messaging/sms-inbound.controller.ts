import {
  BadRequestException,
  Controller,
  PayloadTooLargeException,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  type RawBodyRequest,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { Throttle, minutes } from '@nestjs/throttler';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { ProviderCredentials } from '../provider-credentials/provider-credentials.js';
import { inboundKeyword } from './messaging.policy.js';
import { MessagingService } from './messaging.service.js';
import {
  InboundSignatureError,
  SMS_PROVIDER,
  type InboundSms,
  SMS,
  type SmsProvider,
} from './providers/sms-provider.js';

/** The largest inbound message read. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * The bytes the provider signed: the app's parser keeps them (`rawBody: true`,
 * main.ts) for the types it parses; a type it doesn't leaves the stream unread.
 */
async function rawBodyOf(
  request: RawBodyRequest<IncomingMessage>,
): Promise<Buffer> {
  if (request.rawBody) return request.rawBody;
  if (request.readableEnded) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new PayloadTooLargeException({
        code: 'payload_too_large',
        message: 'The message is too large.',
      });
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Where the SMS provider posts messages people send to the sending number:
 * `POST /v1/webhooks/sms/twilio`.
 * Public: the provider signs the request and the provider's adapter verifies
 * it on the bytes as received (Twilio: HMAC-SHA1 of the URL and fields with
 * the auth token), so nothing unsigned is acted on.
 *
 * The secret is the environment's, or that of one of the platform's own
 * credentials (modules/provider-credentials): each is tried. A tenant's are
 * not: it holds its secret, so it could sign a STOP or a START for any
 * number, and those count in every tenant.
 *
 * STOP (and its synonyms) opts the number out of every SMS; START re-enables
 * a number that opted out, and only that. Anything else is ignored: replies
 * are not a channel. Answers 204 with no body (Twilio needs no TwiML). The
 * provider enforces the opt-out at its end too (Twilio refuses to send to a
 * number that replied STOP).
 */
@ApiTags('incoming webhooks')
@Public()
@Controller('webhooks/sms')
export class SmsInboundController {
  constructor(
    @Inject(SMS_PROVIDER) private readonly provider: SmsProvider | null,
    private readonly messaging: MessagingService,
    private readonly credentials: ProviderCredentials,
  ) {}

  @Post(':provider')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { limit: 300, ttl: minutes(1) } })
  @ApiOperation({
    summary: 'The SMS provider reports a message sent to the number',
    description:
      "`twilio`: a form-encoded inbound message, signed with `X-Twilio-Signature` (verified with TWILIO_AUTH_TOKEN, or the auth token of one of the platform's own credentials, and the webhook URL). STOP opts the sender out; START opts them back in.",
  })
  @ApiBody({
    description: "The provider's form fields, as it sends them.",
    schema: { type: 'string' },
  })
  @ApiNoContentResponse({ description: 'Processed (or ignored).' })
  @ApiBadRequestResponse({ description: 'An empty body.' })
  @ApiUnauthorizedResponse({
    description: 'The signature does not verify (sms_signature_invalid).',
  })
  @ApiNotFoundResponse({
    description: 'The platform has no account at that provider.',
  })
  async receive(
    @Param('provider') name: string,
    @Req() request: RawBodyRequest<IncomingMessage>,
    @Headers() headers: IncomingHttpHeaders,
  ) {
    const accounts = await this.credentials.platformAccounts(SMS, name);
    const providers = await Promise.all(
      accounts.map((account) => account.client()),
    );
    if (this.provider?.name === name && name !== 'memory') {
      providers.unshift(this.provider);
    }
    if (providers.length === 0) {
      throw new NotFoundException('No such SMS provider is configured.');
    }
    const rawBody = await rawBodyOf(request);
    if (!rawBody.length) {
      throw new BadRequestException({
        code: 'sms_malformed',
        message: 'An empty body.',
      });
    }
    const inbound = verified(providers, { rawBody, headers });
    if (!inbound) {
      throw new UnauthorizedException({
        code: 'sms_signature_invalid',
        message: 'The signature does not verify.',
      });
    }
    const keyword = inboundKeyword(inbound.body);
    if (keyword === 'stop') await this.messaging.optOut(inbound.from, name);
    if (keyword === 'start') await this.messaging.optIn(inbound.from, name);
  }
}

/** The message as the account whose secret signed it reads it; undefined when none did. */
function verified(
  providers: readonly SmsProvider[],
  request: Parameters<SmsProvider['parseInbound']>[0],
): InboundSms | undefined {
  for (const provider of providers) {
    try {
      return provider.parseInbound(request);
    } catch (error) {
      if (!(error instanceof InboundSignatureError)) throw error;
    }
  }
  return undefined;
}
