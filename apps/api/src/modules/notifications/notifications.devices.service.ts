import { Transactional } from '@nestjs-cls/transactional';
import { AuthenticationEvents } from '@nestjs/authentication';
import {
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { Subscription } from 'rxjs';
import { EncryptedColumns } from '../../core/encryption/encrypted-columns.js';
import { reportError } from '../../core/observability/report-error.js';
import { EncryptionService } from '../../core/encryption/encryption.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import {
  AUTH_EVENTS,
  type SessionEndedEvent,
  type SignInsEndedEvent,
  type TokenSessionEndedEvent,
  type TokenSessionReplacedEvent,
} from '../../iam/auth/auth.events.js';
import { JwtAuth } from '../../iam/auth/jwt-auth.provider.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import type { RegisterDeviceDto } from './notifications.schemas.js';
import { NotificationsRepository } from './notifications.repository.js';
import { pushDevices } from './notifications.tables.js';

type Row = typeof pushDevices.$inferSelect;

/** The browsers one person keeps: each is a push per notification. */
const MAX_DEVICES = 20;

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
    private readonly jwtAuth: JwtAuth,
  ) {}

  /**
   * Every session of a user ended (signed out everywhere, a password reset):
   * no browser is signed in as them, so none of theirs is pushed to again,
   * those registered before `session_id` was recorded included.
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
   * One browser sign-in ended (signed out, revoked from another device,
   * found expired, replaced by a new sign-in, its tenant deactivated): the
   * browsers it registered are not signed in as the person any more. A
   * rotation ends no sign-in.
   */
  @OnEvent(AUTH_EVENTS.sessionEnded)
  async signInEnded({ sid }: SessionEndedEvent) {
    if (sid) {
      await this.repository.deleteDevicesOfSessions([sid]).catch(reportError);
    }
  }

  /** A token client's sign-in ended (revoked, a password change, its tenant deactivated): as above. */
  @OnEvent(AUTH_EVENTS.tokenSessionEnded)
  async tokenSignInEnded({ sid }: TokenSessionEndedEvent) {
    await this.repository.deleteDevicesOfSessions([sid]).catch(reportError);
  }

  /** A token client stepped up: its browsers go on under the new sign-in. */
  @OnEvent(AUTH_EVENTS.tokenSessionReplaced)
  async tokenSignInReplaced({ from, to }: TokenSessionReplacedEvent) {
    await this.repository.moveDevicesOfSession(from, to).catch(reportError);
  }

  /** Expired sessions were pruned: the browsers of the sign-ins they ended go, in one statement. */
  @OnEvent(AUTH_EVENTS.signInsEnded)
  async signInsEnded({ sids }: SignInsEndedEvent) {
    await this.repository.deleteDevicesOfSessions(sids).catch(reportError);
  }

  /**
   * Registers a browser, or refreshes it (the app calls this when it opens:
   * the last-seen time moves). A subscription another person had moves to the
   * caller: a browser belongs to whoever is signed in on it, under the
   * sign-in it registers with (`sessionId`, signInOf()).
   */
  @Transactional()
  async register(
    user: UserPrincipal,
    dto: RegisterDeviceDto,
    sessionId: string | undefined,
    ip?: string,
  ) {
    // An access token outlives its sign-in by some minutes: it registers nothing then.
    if (
      sessionId &&
      (await this.jwtAuth.familyRevoked({ sub: user.id, sid: sessionId }))
    ) {
      throw new UnauthorizedException();
    }
    const { endpoint, keys } = dto.subscription;
    const values = {
      userId: user.id,
      name: dto.name,
      p256dh: keys.p256dh,
      auth: this.encryption.encrypt(pushDevices.auth, keys.auth),
      lastSeenAt: new Date(),
      sessionId: sessionId ?? null,
    };
    const row = await this.repository.saveDevice(endpoint, values);
    await this.repository.deleteDevicesBeyond(user.id, MAX_DEVICES);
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
    const rows = await this.repository.sendableDevicesOf(userId);
    return rows.map((row) => this.subscription(row));
  }

  /**
   * One of the user's devices with its keys, or undefined: removed since the
   * job was queued, registered by someone else since (it moved to them), or
   * its sign-in lapsed.
   */
  async find(id: string, userId: string) {
    const row = await this.repository.findSendableDevice(id, userId);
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
