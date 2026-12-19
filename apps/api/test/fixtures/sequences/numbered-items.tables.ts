import { recordTable } from '../../../src/modules/records/record.js';
import {
  numberColumns,
  numberIndex,
} from '../../../src/modules/sequences/sequences.record.js';
import { NUMBERED_ITEM } from './numbered-item.record.js';

/** The numbered items' table: the declaration's, with the number column and its index. */
export const numberedItems = recordTable(NUMBERED_ITEM, {
  columns: numberColumns(),
  extras: numberIndex(NUMBERED_ITEM),
});
