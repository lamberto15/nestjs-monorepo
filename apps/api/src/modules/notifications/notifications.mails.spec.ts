import type { I18nService } from '@nestjs/i18n';
import type { UnsubscribeLinks } from './notifications.unsubscribe.js';
import { NotificationMail } from './notifications.mails.js';

describe('NotificationMail', () => {
  // The subject is the title, which can carry another person's words (`{by} mentioned you`).
  it('puts a title with a line break on one subject line', () => {
    const i18n = {
      translate: (key: string, { args }: { args: Record<string, unknown> }) =>
        key.endsWith('.subject') ? String(args.title) : key,
    } as unknown as I18nService;
    const mail = new NotificationMail(
      i18n,
      {} as UnsubscribeLinks,
      { appUrl: 'https://app.example.com' },
      { serviceName: 'api' },
      { timezone: 'UTC', unsubscribeMailto: undefined },
    );
    const { subject } = mail.render(
      {
        name: 'Ada',
        title: 'Eve\r\nBcc: eve@example.com\nmentioned you',
        body: '',
        link: null,
        unsubscribe: null,
      },
      { locale: 'en', to: [] },
    );
    expect(subject).toBe('Eve Bcc: eve@example.com mentioned you');
  });
});
