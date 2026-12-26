import {
  ClsPluginTransactional,
  Propagation,
  TransactionHost,
} from '@nestjs-cls/transactional';
import { Test } from '@nestjs/testing';
import { ClsModule } from 'nestjs-cls';
import { afterCommit, withAfterCommit } from './after-commit.js';

/**
 * afterCommit() on the real TransactionHost with an adapter that has no
 * database: a transaction is the call itself, a throw its rollback.
 * (database.e2e-spec.ts runs it on PostgreSQL.)
 */
describe('afterCommit()', () => {
  let host: TransactionHost;

  beforeAll(async () => {
    const adapter = withAfterCommit({
      connection: {},
      optionsFactory: () => ({
        wrapWithTransaction: (_options, fn, setTx) => {
          setTx('tx');
          return fn();
        },
        getFallbackInstance: () => 'none',
      }),
    });
    const module = await Test.createTestingModule({
      imports: [
        ClsModule.forRoot({
          plugins: [new ClsPluginTransactional({ adapter })],
        }),
      ],
    }).compile();
    host = module.get(TransactionHost);
  });

  it('runs after the commit, in order, outside the transaction, and the caller waits for it', async () => {
    const events: string[] = [];
    await host.withTransaction(async () => {
      await afterCommit(() => {
        events.push(`first, active=${host.isTransactionActive()}`);
      });
      await afterCommit(async () => {
        await Promise.resolve();
        events.push('second');
      });
      events.push('body');
    });
    expect(events).toEqual(['body', 'first, active=false', 'second']);
  });

  it('is dropped on rollback', async () => {
    const hook = vi.fn();
    await expect(
      host.withTransaction(async () => {
        await afterCommit(hook);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(hook).not.toHaveBeenCalled();
  });

  it('waits for the outer commit under Propagation.NotSupported', async () => {
    const events: string[] = [];
    await host.withTransaction(async () => {
      await host.withTransaction(Propagation.NotSupported, async () => {
        await afterCommit(() => {
          events.push('hook');
        });
      });
      events.push('outer body');
    });
    expect(events).toEqual(['outer body', 'hook']);
  });

  it('keeps going after a callback throws, and the commit stands', async () => {
    const later = vi.fn();
    await host.withTransaction(async () => {
      await afterCommit(() => {
        throw new Error('hook failed');
      });
      await afterCommit(later);
    });
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('runs at once outside a transaction', async () => {
    const hook = vi.fn();
    await afterCommit(hook);
    expect(hook).toHaveBeenCalledTimes(1);
  });
});
