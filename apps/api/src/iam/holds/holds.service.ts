import { TransactionHost } from '@nestjs-cls/transactional';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseTransactions } from '../../core/database/database.js';
import type { ListQuery } from '../../core/http/list-query.js';
import { PermissionCatalog } from '../access/permission-catalog.js';
import { AuditHoldSource, type AuditHolds } from '../audit/audit-holds.js';
import { AuditService } from '../audit/audit.service.js';
import { type Principal, principalKey } from '../auth/principal.js';
import { LEGAL_HOLD_LIST } from './holds.lists.js';
import type {
  PlaceLegalHoldDto,
  ReleaseLegalHoldDto,
} from './holds.schemas.js';
import { LegalHoldsRepository } from './holds.repository.js';
import type { LegalHoldRow } from './holds.tables.js';

const view = (hold: LegalHoldRow) => ({
  id: hold.id,
  subject: hold.subject,
  recordId: hold.recordId,
  reason: hold.reason,
  active: hold.releasedAt === null,
  placedBy: hold.placedBy,
  placedAt: hold.createdAt.toISOString(),
  releasedAt: hold.releasedAt?.toISOString() ?? null,
  releasedBy: hold.releasedBy,
  releaseNote: hold.releaseNote,
});

/**
 * Legal holds (README.md): placing and releasing them, audited
 * (`legal-hold.placed`, `legal-hold.released`, in the change's
 * transaction), and the checks that keep a held record: `assertNotHeld()`
 * before a delete (a 409 `legal_hold`) and `notHeld()` (holds.tables.ts) in
 * the SQL of the jobs that delete or rewrite for good.
 */
@Injectable()
@AuditHoldSource() // The audit log's retention keeps the entries about what is held.
export class LegalHoldsService implements AuditHolds {
  constructor(
    private readonly repository: LegalHoldsRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly audit: AuditService,
    private readonly catalog: PermissionCatalog,
  ) {}

  /** A page of holds, newest first unless the query sorts, with the fields it picks. */
  async list(query: ListQuery) {
    const page = await this.repository.page(query);
    return LEGAL_HOLD_LIST.pick(
      { ...page, items: page.items.map(view) },
      query,
    );
  }

  private async find(id: string) {
    const hold = await this.repository.findById(id);
    if (!hold) {
      throw new NotFoundException(`Legal hold ${id} not found.`);
    }
    return hold;
  }

  async get(id: string) {
    return view(await this.find(id));
  }

  /**
   * Holds a record, or every record of a subject (no `recordId`): a subject
   * of the permission catalog, or `User` (a 400 `unknown_subject` otherwise).
   */
  async place(principal: Principal, dto: PlaceLegalHoldDto, ip?: string) {
    // A typo (`Invoices`) would be stored and hold nothing, silently.
    if (
      dto.subject !== 'User' &&
      !Object.hasOwn(this.catalog.subjects, dto.subject)
    ) {
      throw new BadRequestException({
        code: 'unknown_subject',
        message: `No permission subject is named ${dto.subject}: a hold on it would hold nothing.`,
      });
    }
    const row = await this.txHost.withTransaction(async () => {
      const hold = await this.repository.insert({
        subject: dto.subject,
        recordId: dto.recordId ?? null,
        reason: dto.reason,
        placedBy: principalKey(principal),
      });
      await this.audit.record(principal, {
        action: 'legal-hold.placed',
        targetType: 'legalHold',
        targetId: hold.id,
        details: {
          subject: dto.subject,
          recordId: dto.recordId ?? null,
          reason: dto.reason,
        },
        ip,
      });
      return hold;
    });
    return view(row);
  }

  /** Releases a hold (a 404 when it is not there, a 409 when released already). */
  async release(
    principal: Principal,
    id: string,
    dto: ReleaseLegalHoldDto,
    ip?: string,
  ) {
    const row = await this.txHost.withTransaction(async () => {
      const released = await this.repository.release(id, {
        releasedAt: new Date(),
        releasedBy: principalKey(principal),
        releaseNote: dto.note ?? null,
      });
      if (!released) {
        await this.find(id); // a 404 when it is not there at all
        throw new ConflictException({
          code: 'legal_hold_released',
          message: 'This legal hold is released already.',
        });
      }
      await this.audit.record(principal, {
        action: 'legal-hold.released',
        targetType: 'legalHold',
        targetId: id,
        details: {
          subject: released.subject,
          recordId: released.recordId,
          note: dto.note ?? null,
        },
        ip,
      });
      return released;
    });
    return view(row);
  }

  /** The tenant's active holds: what the audit log's retention keeps. */
  activeHolds() {
    return this.repository.active();
  }

  /**
   * For the deletion of a person's account (iam/personal-data), in its
   * transaction: the active holds note them, since what one keeps of them
   * (`notHeld()`) must be erased once it is released. None is released
   * before that transaction ends.
   */
  noteErased(userId: string) {
    return this.repository.noteErased(userId);
  }

  /** The released holds and whom they noted: their erasure runs again, then erasedAgain(). */
  toEraseAgain() {
    return this.repository.toEraseAgain();
  }

  erasedAgain(ids: string[]) {
    return this.repository.erasedAgain(ids);
  }

  /** The ids among `ids` of `subject` under an active hold (one query). */
  async heldAmong(
    subject: string,
    ids: readonly string[],
  ): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const holds = await this.repository.activeHoldsOn(subject, [...ids]);
    if (holds.some((hold) => hold.recordId === null)) {
      return new Set(ids);
    }
    return new Set(holds.map((hold) => hold.recordId!));
  }

  /**
   * A 409 `legal_hold` when any of the records is held: call it before the
   * write, in the transaction that deletes one or changes what hangs on it.
   */
  async assertNotHeld(subject: string, ids: readonly string[]) {
    const held = await this.heldAmong(subject, ids);
    if (held.size > 0) {
      throw new ConflictException({
        code: 'legal_hold',
        message: `${subject} ${[...held].join(', ')} is under a legal hold: this is refused until the hold is released.`,
      });
    }
  }
}
