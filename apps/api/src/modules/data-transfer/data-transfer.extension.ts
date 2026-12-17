import { Inject, Injectable, Optional } from '@nestjs/common';
import type { RecordDeclaration } from '../records/record.js';
import {
  InjectRecord,
  RecordExtension,
  type RecordHooks,
} from '../records/record-extension.js';

/** Token carrying the options passed to `DataTransferModule.forRecord(record, options)`. */
export const TRANSFER_OPTIONS = Symbol('TRANSFER_OPTIONS');

export interface TransferEmbedOptions {
  /** The `field.ref()` on this child record pointing to the parent's table. */
  field: string;
  /** Column prefix in the parent's files (`<prefix>.<field>`), e.g. `'lines'`. */
  prefix: string;
}

export interface TransferRecordOptions {
  /** Embed this child record inside its parent's exports, imports, and templates. */
  embedIn?: TransferEmbedOptions;
}

/**
 * What `DataTransferModule.forRecord()` adds to a record: its `transfer`
 * capability in GET /v1/lists/{subject} (how a list page knows it can
 * export and import), and the mark RecordTransfers finds it by. No hook:
 * an export reads the list as it is, and an import writes through the
 * record's store, whose hooks run as for any write.
 */
@RecordExtension()
@Injectable()
export class TransferExtension implements RecordHooks {
  readonly capability = 'transfer';

  constructor(
    @InjectRecord() readonly record: RecordDeclaration,
    @Optional()
    @Inject(TRANSFER_OPTIONS)
    readonly options: TransferRecordOptions = {},
  ) {}
}
