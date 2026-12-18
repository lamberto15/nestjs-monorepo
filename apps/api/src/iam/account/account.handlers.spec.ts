import type { AuthenticationRegistry } from '@nestjs/authentication';
import type { MailQueue } from '../../core/mail/mail.queue.js';
import type { AccountRepository } from './account.repository.js';
import { MagicLinkMailer } from './account.handlers.js';
import { MagicLinkMail } from './account.mails.js';

const link = {
  email: 'ada@example.com',
  url: 'https://web.example.com/magic-link?token=t',
  expiresAt: new Date(),
};

function setup(account: Record<string, unknown> | undefined) {
  const accounts = { findByEmail: vi.fn(async () => account) };
  const mailQueue = { send: vi.fn(async () => undefined) };
  const mailer = new MagicLinkMailer(
    mailQueue as unknown as MailQueue,
    accounts as unknown as AccountRepository,
    { magicLink: true } as never,
    { registerHandler: vi.fn() } as unknown as AuthenticationRegistry,
  );
  return { mailer, accounts, mailQueue };
}

const ada = {
  email: 'ada@example.com',
  name: 'Ada',
  timezone: null,
  locale: null,
  active: true,
  emailVerified: true,
};

describe('MagicLinkMailer', () => {
  it('answers before the account is looked up: a registered address takes no longer', async () => {
    const { mailer, accounts, mailQueue } = setup(ada);
    expect(mailer.send(link)).toBeUndefined();
    expect(accounts.findByEmail).not.toHaveBeenCalled();
    await mailer.settled();
    expect(mailQueue.send).toHaveBeenCalledWith(
      MagicLinkMail,
      expect.objectContaining({ to: { name: 'Ada', address: ada.email } }),
    );
  });

  it.each([
    ['an unknown address', undefined],
    ['an inactive account', { ...ada, active: false }],
    ['an unverified address', { ...ada, emailVerified: false }],
  ])('mails no link to %s', async (_name, account) => {
    const { mailer, mailQueue } = setup(account);
    mailer.send(link);
    await mailer.onModuleDestroy();
    expect(mailQueue.send).not.toHaveBeenCalled();
  });
});
