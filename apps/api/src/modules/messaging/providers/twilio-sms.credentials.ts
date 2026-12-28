import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  getHttpClientToken,
  type HttpClient,
  HttpResponseError,
} from '@nestjs/http-client';
import { z } from 'zod';
import { httpConfig } from '../../../core/http/http.config.js';
import {
  type CredentialAdapter,
  CredentialProvider,
  CredentialRefusedError,
} from '../../provider-credentials/credential-provider.js';
import { messagingConfig } from '../messaging.config.js';
import { TWILIO_HTTP, twilioWebhookUrl } from '../messaging.providers.js';
import { SMS, type SmsProvider } from './sms-provider.js';
import {
  twilioAuthorization,
  TwilioSmsProvider,
} from './twilio-sms.provider.js';

const fields = z.object({
  // It is part of the URL the token is sent to.
  accountSid: z
    .string()
    .regex(/^AC[0-9a-fA-F]{32}$/, 'An account SID is AC and 32 characters.')
    .meta({ title: 'Account SID' }),
  authToken: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]{32,100}$/, 'An auth token is at least 32 characters.')
    .meta({ title: 'Auth token' }),
  from: z
    .string()
    .regex(
      /^(\+[1-9]\d{6,14}|MG[0-9a-fA-F]{32}|(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11})$/,
      'A number with its country code (+15551234567), a Messaging Service SID or a sender name.',
    )
    .meta({
      title: 'From',
      description:
        'The sending number (+15551234567), a Messaging Service SID (MG…) or a sender name.',
    }),
});
type TwilioFields = z.infer<typeof fields>;

/** Twilio accounts kept in the database (modules/provider-credentials), besides the environment's. */
@CredentialProvider({
  kind: SMS,
  key: 'twilio',
  label: 'Twilio',
  fields,
  secrets: ['authToken'],
})
@Injectable()
export class TwilioCredentials implements CredentialAdapter<
  SmsProvider,
  TwilioFields
> {
  constructor(
    @Inject(getHttpClientToken(TWILIO_HTTP)) private readonly http: HttpClient,
    @Inject(messagingConfig.KEY)
    private readonly config: ConfigType<typeof messagingConfig>,
    @Inject(httpConfig.KEY)
    private readonly app: ConfigType<typeof httpConfig>,
  ) {}

  connect(values: TwilioFields) {
    return new TwilioSmsProvider(
      { ...values, webhookUrl: twilioWebhookUrl(this.config, this.app) },
      this.http,
    );
  }

  /** Reads the account: free, and it says whether it may send at all. */
  async check({ accountSid, authToken }: TwilioFields) {
    let status: string | undefined;
    try {
      const response = await this.http.get<{ status?: string }>(
        `/2010-04-01/Accounts/${accountSid}.json`,
        {
          headers: {
            authorization: twilioAuthorization(accountSid, authToken),
          },
          responseType: 'json',
        },
      );
      status = response.data.status;
    } catch (error) {
      if (
        error instanceof HttpResponseError &&
        [401, 403, 404].includes(error.status)
      ) {
        throw new CredentialRefusedError(
          'the account SID and the auth token do not match',
        );
      }
      throw error;
    }
    if (status !== 'active') {
      throw new CredentialRefusedError(`the account is ${status}`);
    }
  }
}
