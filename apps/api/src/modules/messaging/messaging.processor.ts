import { Processor } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { type Job, UnrecoverableError } from 'bullmq';
import { TenantWorkerHost } from '../../core/tenancy/tenant-job.js';
import { SystemContext } from '../../iam/access/system-context.js';
import { ProviderCredentials } from '../provider-credentials/provider-credentials.js';
import { SettingsService } from '../settings/settings.service.js';
import { MessagingLimits } from './messaging-limits.service.js';
import { messagingConfig } from './messaging.config.js';
import { MESSAGING_JOB } from './messaging.permissions.js';
import { clip, clipBytes, verificationText } from './messaging.policy.js';
import {
  MESSAGING,
  type CodeJob,
  type MessagingJob,
  type PushJob,
  type SmsJob,
} from './messaging.queue.js';
import { MessagingService } from './messaging.service.js';
import { MESSAGING_SMS_ENABLED } from './messaging.settings.js';
import {
  PUSH_PROVIDER,
  PushSendError,
  type PushProvider,
} from './providers/push-provider.js';
import {
  SMS,
  SMS_PROVIDER,
  SmsSendError,
  type SmsProvider,
} from './providers/sms-provider.js';

/** What a job did, for the queue's record. */
export type MessagingResult =
  /** `credentialId`: the provider credential it went through; none: the environment's. */
  | { status: 'sent'; credentialId?: string }
  | { status: 'skipped'; reason: string; credentialId?: string }
  | { status: 'blocked'; reason: string };

/**
 * Sends the SMS and push the notification channels queued, and the
 * verification codes, on the workers, in the job's tenant, as
 * `system:messaging` .
 *
 * An SMS passes, in order: there is a provider (a credential, the nearest
 * first, else the environment's: a credential that fails is not replaced by
 * another, which would bill someone else for it); the kill switch
 * (`messaging.sms`, a flag operators can force off for every tenant); the
 * number is still verified and has not opted out (checked again here: STOP
 * may have arrived since it was queued); the toll-fraud caps
 * (MessagingLimits). Then the provider sends, the text clipped to
 * SMS_MAX_LENGTH. A transient provider failure is retried by the queue; a
 * permanent one fails the job for good, and one that says the number opted
 * out records it, unless it is a tenant's own account that says so: an
 * opt-out counts in every tenant. A push to a token the provider reports dead deletes the
 * device.
 */
@Processor(MESSAGING, { concurrency: 5 })
export class MessagingProcessor extends TenantWorkerHost<
  MessagingJob,
  MessagingResult
> {
  private readonly logger = new Logger('Messaging');

  constructor(
    @Inject(SMS_PROVIDER) private readonly sms: SmsProvider | null,
    @Inject(PUSH_PROVIDER) private readonly push: PushProvider | null,
    private readonly messaging: MessagingService,
    private readonly limits: MessagingLimits,
    private readonly settings: SettingsService,
    @Inject(messagingConfig.KEY)
    private readonly config: ConfigType<typeof messagingConfig>,
    private readonly system: SystemContext,
    private readonly credentials: ProviderCredentials,
  ) {
    super();
  }

  async handle(job: Job<MessagingJob>): Promise<MessagingResult> {
    const data = job.data;
    return this.system.run(
      MESSAGING_JOB,
      () =>
        data.kind === 'push'
          ? this.sendPush(data)
          : this.sendSms(data, job.id ?? `${data.kind}-${data.userId}`),
      { transaction: false },
    );
  }

  private async sendSms(
    data: SmsJob | CodeJob,
    id: string,
  ): Promise<MessagingResult> {
    const account =
      data.kind === 'code'
        ? await this.codeAccount()
        : await this.credentials.resolve(SMS, data);
    if (!account && !this.sms) {
      throw new UnrecoverableError(
        'No SMS provider: SMS_PROVIDER is off and no credential is set.',
      );
    }
    if (!(await this.settings.enabled(MESSAGING_SMS_ENABLED))) {
      this.logger.warn('SMS is switched off (messaging.sms): not sent', {
        job: id,
      });
      return { status: 'skipped', reason: 'switched_off' };
    }
    const phone = await this.messaging.sendablePhone(
      data.userId,
      data.kind === 'code',
    );
    if (!phone) {
      return { status: 'skipped', reason: 'no_sendable_number' };
    }
    const max = this.config.sms.maxLength;
    // The code is made only once the caps allow the SMS; its cost is that of any six digits.
    const reserved = await this.limits.reserve(
      data.userId,
      phone,
      clip(data.kind === 'code' ? verificationText('000000') : data.text, max),
    );
    if (!reserved.ok) {
      return { status: 'blocked', reason: reserved.reason };
    }
    const text =
      data.kind === 'code'
        ? verificationText(await this.messaging.issueCode(data.userId, phone))
        : data.text;
    /** The provider's refusal when the number opted out: no failure of the account's. */
    const send = async (sms: SmsProvider) => {
      try {
        await sms.send({
          to: phone,
          body: clip(text, max),
          idempotencyKey: id,
        });
        return null;
      } catch (error) {
        if (error instanceof SmsSendError && error.optedOut) return error;
        throw error;
      }
    };
    const credentialId = account?.id;
    try {
      const optedOut = await (account ? account.run(send) : send(this.sms!));
      if (!optedOut) return { status: 'sent', credentialId };
      if (
        account &&
        account.tenantId !== (await this.credentials.platformTenantId())
      ) {
        return { status: 'skipped', reason: 'opted_out', credentialId };
      }
      await this.messaging.optOut(phone, 'provider');
      throw optedOut;
    } catch (error) {
      if (error instanceof SmsSendError && error.permanent) {
        throw new UnrecoverableError(error.message);
      }
      throw error;
    }
  }

  /**
   * A verification code goes through the platform's account, as account mail
   * does: a tenant could read it at its own provider. Its own only where the
   * platform has none, or no number could ever be verified.
   */
  private async codeAccount() {
    const platform = await this.credentials.platform(SMS);
    return platform || this.sms ? platform : this.credentials.resolve(SMS);
  }

  private async sendPush(data: PushJob): Promise<MessagingResult> {
    if (!this.push) {
      throw new UnrecoverableError('PUSH_PROVIDER is off.');
    }
    const device = await this.messaging.deviceToken(data.deviceId, data.userId);
    if (!device || !this.push.platforms.includes(device.platform)) {
      return { status: 'skipped', reason: 'no_device' };
    }
    const max = this.config.push.maxPayloadBytes;
    // The body is what gives; the envelope (id, link) is small and fixed.
    const payload = {
      id: data.notificationId,
      title: clip(data.title, 120),
      body: data.body,
      link: data.link ?? undefined,
    };
    // Shrink the body until the whole JSON fits (escaping can make it longer than its bytes).
    let budget =
      max - Buffer.byteLength(JSON.stringify({ ...payload, body: '' }));
    payload.body = clipBytes(data.body, Math.max(0, budget));
    while (Buffer.byteLength(JSON.stringify(payload)) > max && budget > 0) {
      budget -= Buffer.byteLength(JSON.stringify(payload)) - max;
      payload.body = clipBytes(data.body, Math.max(0, budget));
    }
    try {
      const result = await this.push.send(
        device.token,
        payload,
        device.platform,
      );
      if (result === 'gone') {
        await this.messaging.dropDevice(data.deviceId, data.userId);
        return { status: 'skipped', reason: 'device_gone' };
      }
    } catch (error) {
      if (error instanceof PushSendError && error.permanent) {
        throw new UnrecoverableError(error.message);
      }
      throw error;
    }
    return { status: 'sent' };
  }
}
