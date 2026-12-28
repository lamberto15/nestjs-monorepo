import type { Type } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import type { MailSendOptions, MailSendResult } from '@nestjs/mail';
import type { QueuedMail } from './mail.queue.js';

/** Whose mail account a mail goes through: what its job carries. */
export interface MailAccountChoice {
  tenantId: string;
  /** The record's own (a campaign's). */
  credentialId?: string | null;
  /** The unit it is sent for: its own account, before the tenant's. */
  unitId?: string | null;
}

/** An account at a mail provider, other than the environment's. */
export interface MailAccount {
  /** Names it in the logs. */
  readonly id: string;
  /** Sends from the account's own address, under the message's name; throws as `Mailer.send()` does. */
  send(
    message: Omit<QueuedMail, 'essential' | 'account'> &
      Pick<MailSendOptions, 'idempotencyKey' | 'retry'>,
  ): Promise<MailSendResult>;
}

/**
 * The accounts kept outside the environment. Core can't import the module
 * that keeps them (modules/provider-credentials), so that module marks its
 * provider `@MailAccounts()` and the worker asks it before each send; with
 * none, MAIL_TRANSPORT sends everything.
 */
export interface MailAccountSource {
  /** `choice` null: the platform's own. Answers null for the environment's. */
  accountFor(choice: MailAccountChoice | null): Promise<MailAccount | null>;
}

/** Marks the provider that keeps the accounts (one per application). */
export const MailAccounts = DiscoveryService.createDecorator<void>();

const PLATFORM = Symbol('platform-mail');

/**
 * Marks a mail class that always goes through the platform's account,
 * whatever its tenant set: one whose link opens an account. An
 * `@EssentialMail()` does already.
 */
export const PlatformMail = (): ClassDecorator => (target) => {
  Reflect.defineMetadata(PLATFORM, true, target);
};

/** Whether a mail class carries `@PlatformMail()`. */
export const isPlatformMail = (mail: Type<unknown>) =>
  Reflect.getMetadata(PLATFORM, mail) === true;
