import { type HttpClient, HttpResponseError } from '@nestjs/http-client';
import { CredentialRefusedError } from '../../provider-credentials/credential-provider.js';
import { TwilioCredentials } from './twilio-sms.credentials.js';

const values = {
  accountSid: `AC${'0'.repeat(32)}`,
  authToken: 'f'.repeat(32),
  from: '+15005550006',
};

const checking = (answer: () => Promise<unknown>) => {
  const get = vi.fn((_path: string, _options: unknown) => answer());
  return {
    get,
    check: () =>
      new TwilioCredentials(
        { get } as unknown as HttpClient,
        {} as never,
        {} as never,
      ).check(values),
  };
};

describe('TwilioCredentials.check', () => {
  it('reads the account with its own token, and takes an active one', async () => {
    const { check, get } = checking(async () => ({
      data: { status: 'active' },
    }));
    await check();
    expect(get).toHaveBeenCalledWith(
      `/2010-04-01/Accounts/${values.accountSid}.json`,
      expect.objectContaining({
        headers: {
          authorization: `Basic ${btoa(`${values.accountSid}:${values.authToken}`)}`,
        },
      }),
    );
  });

  it('refuses a suspended account', async () => {
    await expect(
      checking(async () => ({ data: { status: 'suspended' } })).check(),
    ).rejects.toThrow('suspended');
  });

  it('tells a wrong token from Twilio being down', async () => {
    const failing = (status: number) =>
      checking(() =>
        Promise.reject(
          Object.assign(Object.create(HttpResponseError.prototype), { status }),
        ),
      ).check();
    await expect(failing(401)).rejects.toBeInstanceOf(CredentialRefusedError);
    await expect(failing(503)).rejects.not.toBeInstanceOf(
      CredentialRefusedError,
    );
  });
});
