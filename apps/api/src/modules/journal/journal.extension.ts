import { Injectable } from '@nestjs/common';
import {
  InjectRecord,
  RecordExtension,
  type RecordHooks,
} from '../records/record-extension.js';
import type { RecordDeclaration, RecordRow } from '../records/record.js';
import { JournalService } from './journal.service.js';

/**
 * What a journal adds to a record that has one: `capabilities.journal` in
 * its list's description; its entries go with it when it is deleted for
 * good, and move with it when it is merged into another.
 */
@RecordExtension()
@Injectable()
export class JournalExtension implements RecordHooks {
  readonly capability = 'journal';

  constructor(
    @InjectRecord() readonly record: RecordDeclaration,
    private readonly journal: JournalService,
  ) {}

  async purged({ ids }: { ids: readonly string[] }) {
    await this.journal.forget(this.record.subject, ids);
  }

  async merged({ from, to }: { from: RecordRow; to: RecordRow }) {
    await this.journal.merge(this.record.subject, from.id, to.id);
  }
}
