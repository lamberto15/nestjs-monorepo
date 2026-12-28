import { CredentialRefusedError } from '../credential-provider.js';
import {
  PostmarkCredentials,
  ResendCredentials,
  SendGridCredentials,
  SmtpCredentials,
} from './mail-providers.js';

const from = 'hello@example.com';
const apiKey = 'a-key-0123456789';

/** A provider's API answering `status` and `body` to every request. */
const answering = (status: number, body: object = {}) =>
  vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json(body, { status }),
  );
type Fetcher = typeof fetch;

describe('the mail providers’ checks', () => {
  it('ask with the key, and take a good one', async () => {
    const fetcher = answering(200);
    await new ResendCredentials(fetcher as Fetcher).check({ apiKey, from });
    await new SendGridCredentials(fetcher as Fetcher).check({ apiKey, from });
    await new PostmarkCredentials(fetcher as Fetcher).check({
      serverToken: apiKey,
      from,
    });
    expect(
      fetcher.mock.calls.map(([url, init]) => [url, init?.headers]),
    ).toEqual([
      [
        'https://api.resend.com/domains',
        expect.objectContaining({ authorization: `Bearer ${apiKey}` }),
      ],
      [
        'https://api.sendgrid.com/v3/scopes',
        expect.objectContaining({ authorization: `Bearer ${apiKey}` }),
      ],
      [
        'https://api.postmarkapp.com/server',
        expect.objectContaining({ 'x-postmark-server-token': apiKey }),
      ],
    ]);
  });

  it('take a Resend key that may only send, not one switched off', async () => {
    const only = { name: 'restricted_api_key' };
    const check = (status: number, body: object) =>
      new ResendCredentials(answering(status, body) as Fetcher).check({
        apiKey,
        from,
      });
    await expect(check(401, only)).resolves.toBeUndefined();
    await expect(check(403, only)).rejects.toThrow(CredentialRefusedError);
    await expect(check(401, {})).rejects.toThrow(CredentialRefusedError);
  });

  it('tell a refusal from a provider that is down', async () => {
    const check = (status: number) =>
      new SendGridCredentials(answering(status) as Fetcher).check({
        apiKey,
        from,
      });
    await expect(check(401)).rejects.toThrow(CredentialRefusedError);
    for (const status of [429, 503]) {
      await expect(check(status)).rejects.not.toThrow(CredentialRefusedError);
      await expect(check(status)).rejects.toThrow(String(status));
    }
  });

  it('never connect to a mail server on the deployment’s own network', async () => {
    const smtp = new SmtpCredentials();
    for (const host of ['127.0.0.1', '10.0.0.5', '169.254.169.254']) {
      const values = {
        host,
        port: '587' as const,
        user: 'u',
        password: 'p',
        from,
      };
      await expect(smtp.connect(values)).rejects.toThrow('Refused destination');
      await expect(smtp.check(values)).rejects.toThrow(CredentialRefusedError);
    }
  });
});
