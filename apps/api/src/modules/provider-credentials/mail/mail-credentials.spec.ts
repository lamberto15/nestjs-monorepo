import type { ModuleRef } from '@nestjs/core';
import {
  InMemoryMailTransport,
  MailEvents,
  MailRecipientsRejectedError,
  MailTransport,
} from '@nestjs/mail';
import type { Tenancy } from '../../../core/tenancy/tenancy.service.js';
import type { ProviderCredentials } from '../provider-credentials.js';
import { MailCredentials, type MailConnection } from './mail-credentials.js';

const message = {
  from: { address: 'no-reply@platform.example', name: 'Acme' },
  replyTo: [],
  to: [{ address: 'ann@example.com' }],
  cc: [],
  bcc: [],
  subject: 'Hello',
  text: 'Hi',
  headers: {},
  retry: false,
} as const;

function accounts(transport: MailTransport) {
  const failed = vi.fn();
  const account = (id: string) => ({
    id,
    run: async (work: (mail: MailConnection) => Promise<unknown>) => {
      try {
        return await work({ transport, from: 'hello@acme.example' });
      } catch (error) {
        failed(error);
        throw error;
      }
    },
  });
  const run = vi.fn((_tenant: string, work: () => unknown) => work());
  const mail = new MailCredentials(
    {
      resolve: async () => account('tenant'),
      platform: async () => account('platform'),
    } as unknown as ProviderCredentials,
    { run } as unknown as Tenancy,
    new MailEvents(),
    {} as ModuleRef,
  );
  return { mail, run, failed };
}

/** One message as a job holds it: arrays the mailer may read. */
const mutable = () => structuredClone(message) as never;

describe('MailCredentials', () => {
  it("answers in the mail's tenant, and with the platform's for a mail of none", async () => {
    const { mail, run } = accounts(new InMemoryMailTransport());
    expect((await mail.accountFor({ tenantId: 't1' }))?.id).toBe('tenant');
    expect(run).toHaveBeenCalledWith('t1', expect.any(Function));
    expect((await mail.accountFor(null))?.id).toBe('platform');
  });

  it("sends from the account's address, under the message's name", async () => {
    const transport = new InMemoryMailTransport();
    const account = await accounts(transport).mail.accountFor(null);
    await account!.send(mutable());
    expect(transport.mails[0]?.from).toEqual({
      address: 'hello@acme.example',
      name: 'Acme',
    });
  });

  it("does not hold a recipient's wrong address against the account", async () => {
    class Refusing extends MailTransport {
      send(): Promise<never> {
        return Promise.reject(
          new MailRecipientsRejectedError([
            { address: 'ann@example.com', code: 550, response: 'unknown' },
          ]),
        );
      }
    }
    const { mail, failed } = accounts(new Refusing());
    const account = await mail.accountFor(null);
    await expect(account!.send(mutable())).rejects.toThrow(
      MailRecipientsRejectedError,
    );
    expect(failed).not.toHaveBeenCalled();
  });
});
