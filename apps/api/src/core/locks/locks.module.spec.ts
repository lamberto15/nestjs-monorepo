import { AsyncLocalStorage } from 'node:async_hooks';
import { type Context, context, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { monotonicClock } from './locks.module.js';

describe('monotonicClock', () => {
  it('reads monotonic time from performance.now()', () => {
    const spy = vi.spyOn(performance, 'now').mockReturnValue(1234.5);
    try {
      expect(monotonicClock.now()).toBe(1234.5);
    } finally {
      spy.mockRestore();
    }
  });

  it('schedules and cancels timers, unrefing unless ref is true', async () => {
    let fired = false;
    const handle = monotonicClock.setTimeout(() => {
      fired = true;
    }, 50) as ReturnType<typeof setTimeout>;
    expect(handle.hasRef()).toBe(false);
    monotonicClock.clearTimeout(handle);

    const refHandle = monotonicClock.setTimeout(
      () => {
        fired = true;
      },
      10,
      { ref: true },
    ) as ReturnType<typeof setTimeout>;
    expect(refHandle.hasRef()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fired).toBe(true);
  });

  it('fires outside the trace of whoever took the lock', async () => {
    const storage = new AsyncLocalStorage<Context>();
    context.setGlobalContextManager({
      active: () => storage.getStore() ?? ROOT_CONTEXT,
      with: (ctx, fn, self, ...args) =>
        storage.run(ctx, () => fn.apply(self as never, args)),
      bind: (ctx, target) =>
        ((...args: unknown[]) =>
          storage.run(ctx, () =>
            (target as (...args: unknown[]) => unknown)(...args),
          )) as typeof target,
      enable() {
        return this;
      },
      disable() {
        return this;
      },
    });
    try {
      const run = trace.wrapSpanContext({
        traceId: '0af7651916cd43dd8448eb211c80319c',
        spanId: 'b7ad6b7169203331',
        traceFlags: 1,
      });
      const spans = await context.with(
        trace.setSpan(ROOT_CONTEXT, run),
        async () => {
          const inTimer = await new Promise((resolve) =>
            monotonicClock.setTimeout(() => resolve(trace.getActiveSpan()), 1, {
              ref: true,
            }),
          );
          return { inTimer, after: trace.getActiveSpan() };
        },
      );
      expect(spans).toEqual({ inTimer: undefined, after: run });
    } finally {
      context.disable();
    }
  });
});
