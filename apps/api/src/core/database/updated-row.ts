import { NotFoundException } from '@nestjs/common';

/**
 * The row an UPDATE by id returned. None means that somebody deleted it
 * between the service's read and this write: a 404, as a moment later.
 */
export function updatedRow<Row>([row]: Row[]): Row {
  if (!row) throw new NotFoundException();
  return row;
}
