import { isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  Mailer,
  MailEvents,
  MailProviderError,
  PostmarkTransport,
  ResendTransport,
  SendGridTransport,
  SesTransport,
  SmtpTransport,
} from '@nestjs/mail';
import { z } from 'zod';
import { safeAddress } from '../../../core/http/safe-fetch.js';
import {
  type CredentialAdapter,
  CredentialProvider,
  CredentialRefusedError,
} from '../credential-provider.js';
import { MAIL, type MailConnection } from './mail-credentials.js';

/** The `fetch` of the providers' HTTP APIs (core/http's safeFetch; a test's own). */
export const MAIL_PROVIDER_FETCH = Symbol('mail-provider-fetch');

const from = z.email().meta({
  title: 'From address',
  description: 'The provider must allow this account to send from it.',
});
const key = (title: string) =>
  z
    .string()
    .trim()
    .min(16)
    .max(500)
    .regex(/^[\x21-\x7e]+$/, 'A key has no spaces.')
    .meta({ title });

/** The answer to a cheap authenticated read, or an error: refused for a 4xx, unreachable for the rest. */
async function ask(
  fetcher: typeof fetch,
  url: string,
  headers: Record<string, string>,
  accepts: (status: number, body: unknown) => boolean = (status) =>
    status < 300,
) {
  const response = await fetcher(url, {
    headers: { accept: 'application/json', ...headers },
  });
  const body: unknown = await response.json().catch(() => null);
  if (accepts(response.status, body)) return;
  if (response.status === 429 || response.status >= 500) {
    throw new Error(`answered ${response.status}`);
  }
  throw new CredentialRefusedError(`status ${response.status}`);
}

const smtp = z.object({
  host: z.hostname().max(253).meta({ title: 'Server' }),
  port: z.enum(['587', '465', '2525', '25']).meta({
    title: 'Port',
    description: 'The connection is always encrypted, whichever port.',
  }),
  user: z.string().min(1).max(320).meta({ title: 'User name' }),
  password: z.string().min(1).max(1000).meta({ title: 'Password' }),
  from,
});

/**
 * Any mail server with TLS and a password. The host is a tenant's word, so
 * it is resolved and checked here and connected to by address: never one of
 * the deployment's own network, which SMTP_URL is for.
 */
@CredentialProvider({
  kind: MAIL,
  key: 'smtp',
  label: 'SMTP',
  fields: smtp,
  secrets: ['password'],
})
@Injectable()
export class SmtpCredentials implements CredentialAdapter<
  MailConnection,
  z.infer<typeof smtp>
> {
  async connect(values: z.infer<typeof smtp>) {
    return { transport: await this.transport(values), from: values.from };
  }

  async check(values: z.infer<typeof smtp>) {
    try {
      await (await this.transport(values)).verify();
    } catch (error) {
      // Its server is part of what was typed: out of reach is a refusal too.
      throw new CredentialRefusedError(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async transport({
    host,
    port,
    user,
    password,
  }: z.infer<typeof smtp>) {
    return new SmtpTransport({
      host: await safeAddress(host),
      port: Number(port),
      secure: port === '465',
      startTls: 'required',
      tls: isIP(host) === 0 ? { servername: host } : {},
      auth: { user, pass: password },
      timeouts: { connect: '10s', greeting: '10s', command: '30s' },
    });
  }
}

const resend = z.object({ apiKey: key('API key'), from });

@CredentialProvider({
  kind: MAIL,
  key: 'resend',
  label: 'Resend',
  fields: resend,
  secrets: ['apiKey'],
})
@Injectable()
export class ResendCredentials implements CredentialAdapter<
  MailConnection,
  z.infer<typeof resend>
> {
  constructor(
    @Inject(MAIL_PROVIDER_FETCH) private readonly fetcher: typeof fetch,
  ) {}

  connect({ apiKey, from }: z.infer<typeof resend>) {
    return {
      transport: new ResendTransport({ apiKey, fetch: this.fetcher }),
      from,
    };
  }

  check({ apiKey }: z.infer<typeof resend>) {
    return ask(
      this.fetcher,
      'https://api.resend.com/domains',
      { authorization: `Bearer ${apiKey}` },
      // A key that may only send can't list the domains, and says so: it is a good one.
      (status, body) =>
        status < 300 ||
        (status === 401 &&
          (body as { name?: string } | null)?.name === 'restricted_api_key'),
    );
  }
}

const postmark = z.object({ serverToken: key('Server API token'), from });

@CredentialProvider({
  kind: MAIL,
  key: 'postmark',
  label: 'Postmark',
  fields: postmark,
  secrets: ['serverToken'],
})
@Injectable()
export class PostmarkCredentials implements CredentialAdapter<
  MailConnection,
  z.infer<typeof postmark>
> {
  constructor(
    @Inject(MAIL_PROVIDER_FETCH) private readonly fetcher: typeof fetch,
  ) {}

  connect({ serverToken, from }: z.infer<typeof postmark>) {
    return {
      transport: new PostmarkTransport({ serverToken, fetch: this.fetcher }),
      from,
    };
  }

  check({ serverToken }: z.infer<typeof postmark>) {
    return ask(this.fetcher, 'https://api.postmarkapp.com/server', {
      'x-postmark-server-token': serverToken,
    });
  }
}

const sendgrid = z.object({ apiKey: key('API key'), from });

@CredentialProvider({
  kind: MAIL,
  key: 'sendgrid',
  label: 'SendGrid',
  fields: sendgrid,
  secrets: ['apiKey'],
})
@Injectable()
export class SendGridCredentials implements CredentialAdapter<
  MailConnection,
  z.infer<typeof sendgrid>
> {
  constructor(
    @Inject(MAIL_PROVIDER_FETCH) private readonly fetcher: typeof fetch,
  ) {}

  connect({ apiKey, from }: z.infer<typeof sendgrid>) {
    return {
      transport: new SendGridTransport({ apiKey, fetch: this.fetcher }),
      from,
    };
  }

  check({ apiKey }: z.infer<typeof sendgrid>) {
    return ask(this.fetcher, 'https://api.sendgrid.com/v3/scopes', {
      authorization: `Bearer ${apiKey}`,
    });
  }
}

const ses = z.object({
  region: z
    .string()
    .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, 'A region is written like eu-west-1.')
    .meta({ title: 'Region' }),
  accessKeyId: key('Access key ID'),
  secretAccessKey: key('Secret access key'),
  from,
});

@CredentialProvider({
  kind: MAIL,
  key: 'ses',
  label: 'Amazon SES',
  fields: ses,
  secrets: ['secretAccessKey'],
})
@Injectable()
export class SesCredentials implements CredentialAdapter<
  MailConnection,
  z.infer<typeof ses>
> {
  constructor(
    @Inject(MAIL_PROVIDER_FETCH) private readonly fetcher: typeof fetch,
    private readonly moduleRef: ModuleRef,
  ) {}

  connect({ region, accessKeyId, secretAccessKey, from }: z.infer<typeof ses>) {
    return {
      transport: new SesTransport({
        region,
        credentials: { accessKeyId, secretAccessKey },
        fetch: this.fetcher,
      }),
      from,
    };
  }

  /**
   * One mail to AWS's own mailbox simulator, which takes it from an account in
   * the sandbox too: a key that may only send can do nothing else, and AWS
   * answers for the From address as well.
   * https://docs.aws.amazon.com/ses/latest/dg/send-an-email-from-console.html
   */
  async check(values: z.infer<typeof ses>) {
    const { transport, from } = this.connect(values);
    // Events of its own: the operations stream is for the app's mails.
    const mailer = new Mailer(
      { transport },
      transport,
      new MailEvents(),
      this.moduleRef,
    );
    try {
      await mailer.send({
        from,
        to: 'success@simulator.amazonses.com',
        subject: 'Connection test',
        text: 'Sent to check these credentials.',
        retry: false,
      });
    } catch (error) {
      if (error instanceof MailProviderError && error.permanent) {
        throw new CredentialRefusedError(error.message);
      }
      throw error;
    }
  }
}
