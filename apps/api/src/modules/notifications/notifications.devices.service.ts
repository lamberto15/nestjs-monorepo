import { Transactional } from '@nestjs-cls/transactional';
import { AuthenticationEvents } from '@nestjs/authentication';
import {
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Subscription } from 'rxjs';
import { EncryptedColumns } from '../../core/encryption/encrypted-columns.js';
import { reportError } from '../../core/observability/report-error.js';
import { EncryptionService } from '../../core/encryption/encryption.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import type { RegisterDeviceDto } from './notifications.schemas.js';
import { NotificationsRepository } from './notifications.repository.js';
import { pushDevices } from './notifications.tables.js';

type Row = typeof pushDevices.$inferSelect;

const view = (row: Row) => ({
  id: row.id,
  name: row.name,
  lastSeenAt: row.lastSeenAt.toISOString(),
  createdAt: row.createdAt.toISOString(),
});

/**
 * The browsers a user registered for web push. Nothing here returns the
 * subscription: the endpoint and keys only go to the push service. The `auth`
 * secret is encrypted at rest. Registering and removing are audited
 * (`device.registered`, `device.removed`).
 */
@EncryptedColumns([pushDevices.auth])
@Injectable()
export class DevicesService implements OnModuleInit, OnModuleDestroy {
  private signOuts?: Subscription;

  constructor(
    private readonly repository: NotificationsRepository,
    private readonly encryption: EncryptionService,
    private readonly audit: AuditService,
    private readonly authEvents: AuthenticationEvents,
  ) {}

  /**
   * Every session of a user ended (signed out everywhere, a password reset):
   * no browser is signed in as them, so none of theirs is pushed to again.
   * shortcut: one session's sign-out keeps its browser (push_devices has no
   * session column; the web app unsubscribes itself), until a column links them.
   */
  onModuleInit() {
    this.signOuts = this.authEvents.events$.subscribe((event) => {
      if (
        (event.type === 'sign-out' && event.everywhere) ||
        event.type === 'password-reset'
      ) {
        this.repository.deleteDevicesOf(event.userId).catch(reportError);
      }
    });
  }

  onModuleDestroy() {
    this.signOuts?.unsubscribe();
  }

  /**
   * Registers a browser, or refreshes it (the app calls this when it opens:
   * the last-seen time moves). A subscription another person had moves to the
   * caller: a browser belongs to whoever is signed in on it.
   */
  @Transactional()
  async register(user: UserPrincipal, dto: RegisterDeviceDto, ip?: string) {
    const { endpoint, keys } = dto.subscription;
    const values = {
      userId: user.id,
      name: dto.name,
      p256dh: keys.p256dh,
      auth: this.encryption.encrypt(pushDevices.auth, keys.auth),
      lastSeenAt: new Date(),
    };
    const row = await this.repository.saveDevice(endpoint, values);
    await this.audit.record(user, {
      action: 'device.registered',
      targetType: 'device',
      targetId: row.id,
      details: { name: dto.name },
      ip,
    });
    return view(row);
  }

  async list(user: UserPrincipal) {
    const rows = await this.repository.devicesOf(user.id);
    return { items: rows.map(view) };
  }

  @Transactional()
  async remove(user: UserPrincipal, id: string, ip?: string) {
    const row = await this.repository.deleteDevice(id, user.id);
    if (!row) throw new NotFoundException(`Device ${id} not found.`);
    await this.audit.record(user, {
      action: 'device.removed',
      targetType: 'device',
      targetId: id,
      details: { name: row.name },
      ip,
    });
  }

  /** A user's devices with their keys, for sending. */
  async forSending(userId: string) {
    // Any order: each one is sent to.
    const rows = await this.repository.devicesOf(userId);
    return rows.map((row) => this.subscription(row));
  }

  /**
   * One of the user's devices with its keys, or undefined: removed since the
   * job was queued, or registered by someone else since (it moved to them).
   */
  async find(id: string, userId: string) {
    const row = await this.repository.findDevice(id, userId);
    return row && this.subscription(row);
  }

  /** The push service says this browser of the user's is gone: forget it (not once it moved to someone else). */
  async forget(id: string, userId: string) {
    await this.repository.deleteDevice(id, userId);
  }

  /** Forgets browsers not seen since `before`; how many. */
  async sweep(before: Date) {
    return this.repository.deleteDevicesSeenBefore(before);
  }

  private subscription(row: Row) {
    return {
      id: row.id,
      endpoint: row.endpoint,
      keys: {
        p256dh: row.p256dh,
        auth: this.encryption.decrypt(pushDevices.auth, row.auth),
      },
    };
  }
}
