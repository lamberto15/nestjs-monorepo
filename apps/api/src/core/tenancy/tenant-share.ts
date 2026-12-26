/** One tenant's connections in use, and its work waiting for the next. */
type Line = { held: number; waiting: (() => void)[] };

/**
 * What one tenant may hold of a process's connections, so its slow queries (a
 * search in a million records) keep its own requests waiting, never another
 * tenant's. Past its share, work waits its turn within the tenant for as long
 * as it would for the pool, and fails the same way. modules/storage shares the
 * uploads on their way to S3 so too.
 *
 * Custom: @nestjs/resilience's BulkheadPolicy limits one call, in an async
 * context and with an AbortController of its own each time. This holds from a
 * connection's checkout to its release, several times a request.
 */
export class TenantShare {
  private readonly lines = new Map<string, Line>();

  /** `timeoutMs`: none waits for ever, as for the pool. */
  constructor(
    private readonly connections: number,
    private readonly timeoutMs?: number,
  ) {}

  /** Waits for the tenant's turn; returns what ends it, to call once. */
  async take(tenantId: string): Promise<() => void> {
    const line = this.lines.get(tenantId) ?? { held: 0, waiting: [] };
    this.lines.set(tenantId, line);
    if (line.held < this.connections) line.held++;
    else await this.turn(line);
    return () => {
      // The next one waiting takes the place over.
      const next = line.waiting.shift();
      if (next) next();
      else if (--line.held === 0) this.lines.delete(tenantId);
    };
  }

  private turn(line: Line) {
    return new Promise<void>((resolve, reject) => {
      const go = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer =
        this.timeoutMs &&
        setTimeout(() => {
          line.waiting.splice(line.waiting.indexOf(go), 1);
          // The pool's own words: `pool_exhausted` (core/database/database-errors.ts).
          reject(
            new Error(
              'timeout exceeded when trying to connect: the tenant holds its share of the connections',
            ),
          );
        }, this.timeoutMs);
      line.waiting.push(go);
    });
  }
}
