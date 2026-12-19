import type { I18nService } from '@nestjs/i18n';
import { TenantInvitationMail } from './invitations.mail.js';

describe('TenantInvitationMail', () => {
  // The mailer refuses a line break in the subject: the inviter's name or the tenant's would stop the mail.
  it('puts an inviter and a tenant with line breaks on one subject line', () => {
    const i18n = {
      translate: (key: string, { args }: { args: Record<string, unknown> }) =>
        key.endsWith('.subject')
          ? `${String(args.inviter)} invited you to ${String(args.tenant)}`
          : key,
      formatDate: () => 'soon',
    } as unknown as I18nService;
    const mail = new TenantInvitationMail(i18n, { serviceName: 'api' });
    const { subject } = mail.render(
      {
        inviter: 'Eve\r\nBcc: eve@example.com',
        tenant: 'Acme\nInc',
        url: 'https://app.example.com/invite',
        expiresAt: new Date(),
      },
      { locale: 'en', to: [] },
    );
    expect(subject).toBe('Eve Bcc: eve@example.com invited you to Acme Inc');
  });
});
