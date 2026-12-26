import { Logger } from '@nestjs/common';
import type { TransactionalAdapter } from '@nestjs-cls/transactional';
import { ClsServiceManager } from 'nestjs-cls';
import { reportError } from '../observability/report-error.js';

type AfterCommitCallback = () => unknown;

const AFTER_COMMIT_QUEUE = Symbol('database.afterCommit');
const logger = new Logger('AfterCommit');

/**
 * Schedules `fn` to run once the current database transaction commits, and
 * drops it if the transaction rolls back. Outside a transaction (including
 * unit tests that stub `TransactionHost`), runs `fn` immediately.
 *
 * Callbacks run in registration order after PostgreSQL `COMMIT` completes
 * and the transaction reference has been cleared from CLS, so they execute
 * outside the committed transaction while keeping the caller's tenant scope.
 * Errors thrown by a callback are logged and reported rather than rejecting
 * an already-committed transaction or skipping later callbacks.
 *
 * Not durable: a process that dies after the commit never runs them, so
 * what must happen goes through the outbox (core/outbox, `Events`). The
 * caller of `withTransaction()` waits for them. Under
 * `Propagation.NotSupported` or `withoutTransaction()` inside a transaction
 * they wait for that outer commit (the CLS context is inherited); a raw
 * `db.transaction()` bypasses the adapter: they run at once, or at an outer
 * transaction's commit.
 */
export async function afterCommit(fn: AfterCommitCallback): Promise<void> {
  const cls = ClsServiceManager.getClsService();
  if (cls.isActive()) {
    const queue = cls.get<AfterCommitCallback[] | undefined>(
      AFTER_COMMIT_QUEUE,
    );
    if (queue) {
      queue.push(fn);
      return;
    }
  }
  await fn();
}

async function drain(hooks: AfterCommitCallback[]) {
  for (const hook of hooks) {
    try {
      await hook();
    } catch (error) {
      logger.error(
        `afterCommit hook failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      reportError(error);
    }
  }
}

/**
 * Wraps a `@nestjs-cls/transactional` adapter so `afterCommit()` callbacks
 * collect per transaction, merge upward when a nested savepoint succeeds,
 * drop on rollback, and run once the outermost transaction commits.
 *
 * Custom wrapper because `@nestjs-cls/transactional` exposes no post-commit
 * lifecycle hook on `TransactionHost`.
 */
export function withAfterCommit<T extends TransactionalAdapter<any, any, any>>(
  adapter: T,
): T {
  const originalFactory = adapter.optionsFactory.bind(adapter);
  adapter.optionsFactory = (connection, extraProviders) => {
    const inner = originalFactory(connection, extraProviders);
    const cls = ClsServiceManager.getClsService();
    return {
      ...inner,
      async wrapWithTransaction(options, fn, setClient) {
        const active = cls.isActive();
        const previous = active
          ? cls.get<AfterCommitCallback[] | undefined>(AFTER_COMMIT_QUEUE)
          : undefined;
        const hooks: AfterCommitCallback[] = [];
        if (active) {
          cls.set(AFTER_COMMIT_QUEUE, hooks);
        }
        let committed = false;
        try {
          const result = await inner.wrapWithTransaction(
            options,
            fn,
            setClient,
          );
          committed = true;
          return result;
        } finally {
          // Clear both the tx client and our queue before draining so hooks
          // never query the finished transaction and can open a new one.
          setClient(undefined);
          if (active) {
            cls.set(AFTER_COMMIT_QUEUE, previous);
          }
          if (committed && hooks.length > 0) {
            await drain(hooks);
          }
        }
      },
      ...(inner.wrapWithNestedTransaction
        ? {
            async wrapWithNestedTransaction(options, fn, setClient, client) {
              const active = cls.isActive();
              const parent = active
                ? cls.get<AfterCommitCallback[] | undefined>(AFTER_COMMIT_QUEUE)
                : undefined;
              const child: AfterCommitCallback[] = [];
              if (active) {
                cls.set(AFTER_COMMIT_QUEUE, child);
              }
              try {
                const result = await inner.wrapWithNestedTransaction!(
                  options,
                  fn,
                  setClient,
                  client,
                );
                if (parent) {
                  parent.push(...child);
                } else if (child.length > 0) {
                  await drain(child);
                }
                return result;
              } finally {
                if (active) {
                  cls.set(AFTER_COMMIT_QUEUE, parent);
                }
              }
            },
          }
        : {}),
    };
  };
  return adapter;
}
