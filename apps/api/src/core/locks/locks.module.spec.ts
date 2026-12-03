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
});
