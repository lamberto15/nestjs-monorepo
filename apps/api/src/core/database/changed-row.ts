import { NotFoundException } from '@nestjs/common';

/**
 * The row an UPDATE or a DELETE by id returned. None means that somebody
 * deleted it between the service's read and this write: a 404, as a moment
 * later, and nothing is audited or published twice.
 */
export function changedRow<Row>([row]: Row[]): Row {
  if (!row) throw new NotFoundException();
  return row;
}
