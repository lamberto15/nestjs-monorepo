import { Injectable, Logger } from '@nestjs/common';
import { EmailVerificationService } from '@nestjs/authentication';
import { OnEvent } from '@nestjs/event-emitter';
import type { UserPrincipal } from '../auth/principal.js';
import { AccountRepository } from './account.repository.js';
import { normalizeIp } from '../auth/devices.js';
import { SecurityAlerts } from './security-alerts.service.js';

/**
 * The events iam/tenants emits after a sign-up (sign-up.service.ts,
 * `SIGN_UP_EVENTS`). Named here, not imported: tenants imports invitations,
 * which imports this module, so an import back would close a cycle (root
 * AGENTS.md, rule 4).
 */
export const USER_SIGNED_UP = 'tenancy.user-signed-up';
export const SIGN_UP_EMAIL_TAKEN = 'tenancy.sign-up-email-taken';

/**
 * Mails a new sign-up its verification link (verify first: its password
 * signs in once the address is proved), and the owner of an address that
 * already has an account a notice in its place (the sign-up's answer is
 * the same either way). A failure is logged, never the sign-up's: the
 * account is made, and POST /auth/email/verification/resend sends another
 * link.
 */
@Injectable()
export class SignUpMail {
  private readonly logger = new Logger(SignUpMail.name);

  constructor(
    private readonly emailVerification: EmailVerificationService,
    private readonly accounts: AccountRepository,
    private readonly alerts: SecurityAlerts,
  ) {}

  @OnEvent(USER_SIGNED_UP)
  async signedUp({ user }: { user: UserPrincipal }) {
    try {
      await this.emailVerification.send(user);
    } catch (error) {
      this.logger.error(
        'The verification link of a sign-up was not sent',
        error instanceof Error ? error.stack : error,
      );
    }
  }

  @OnEvent(SIGN_UP_EMAIL_TAKEN)
  async emailTaken({ email, ip }: { email: string; ip?: string }) {
    try {
      const owner = await this.accounts.findByEmail(email);
      if (owner) {
        // tell() mails an active account only, and logs its own failure.
        await this.alerts.tell({
          userId: owner.id,
          kind: 'signUpAttempt',
          args: { ip: normalizeIp(ip ?? '') },
        });
      }
    } catch (error) {
      this.logger.error(
        'The owner of a taken address was not told of a sign-up',
        error instanceof Error ? error.stack : error,
      );
    }
  }
}
