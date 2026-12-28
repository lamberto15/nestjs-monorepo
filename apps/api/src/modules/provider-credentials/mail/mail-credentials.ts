import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  Mailer,
  MailEvents,
  MailRecipientsRejectedError,
  type MailTransport,
} from '@nestjs/mail';
import {
  type MailAccount,
  type MailAccountChoice,
  MailAccounts,
  type MailAccountSource,
} from '../../../core/mail/mail-account.js';
import { Tenancy } from '../../../core/tenancy/tenancy.service.js';
import { credentialKind } from '../credential-provider.js';
import {
  type CredentialAccount,
  ProviderCredentials,
} from '../provider-credentials.js';

/** What a mail provider's credentials give: how to send, and the address its account may send from. */
export interface MailConnection {
  transport: MailTransport;
  from: string;
}

/** The kind of mail credentials: a project's own mail provider declares it too. */
export const MAIL = credentialKind<MailConnection>('mail');

/** The mail accounts tenants and the operators keep, for core/mail's worker. */
@MailAccounts()
@Injectable()
export class MailCredentials implements MailAccountSource {
  constructor(
    private readonly credentials: ProviderCredentials,
    private readonly tenancy: Tenancy,
    private readonly events: MailEvents,
    private readonly moduleRef: ModuleRef,
  ) {}

  async accountFor(choice: MailAccountChoice | null) {
    const account = choice
      ? await this.tenancy.run(choice.tenantId, () =>
          this.credentials.resolve(MAIL, choice),
        )
      : await this.credentials.platform(MAIL);
    return account && { id: account.id, send: this.sender(account) };
  }

  private sender(
    account: CredentialAccount<MailConnection>,
  ): MailAccount['send'] {
    return async (message) => {
      let refused: MailRecipientsRejectedError | undefined;
      const sent = await account.run(async ({ transport, from }) => {
        // The app's events, so the operations stream shows these mails too.
        const mailer = new Mailer(
          { transport },
          transport,
          this.events,
          this.moduleRef,
        );
        try {
          return await mailer.send({
            ...message,
            from: { ...message.from, address: from },
          });
        } catch (error) {
          // The recipient's address is wrong, not the credential.
          if (!(error instanceof MailRecipientsRejectedError)) throw error;
          refused = error;
          return undefined;
        }
      });
      if (!sent) throw refused;
      return sent;
    };
  }
}
