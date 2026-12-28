import { performance } from 'node:perf_hooks';
import { Logger } from '@nestjs/common';
import { recordMetrics } from '../../../test/metrics.js';
import { MetricsService } from './metrics.service.js';
import { ProcessBusyMetrics } from './process-busy.metrics.js';

describe('ProcessBusyMetrics', () => {
  let recorded: ReturnType<typeof recordMetrics>;
  beforeEach(() => {
    recorded = recordMetrics();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await recorded.stop();
  });

  it('reports the last minute, and warns once until there was room again', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockReturnValue();
    const log = vi.spyOn(Logger.prototype, 'log').mockReturnValue();
    let utilization = 0;
    vi.spyOn(performance, 'eventLoopUtilization').mockImplementation(() => ({
      idle: 0,
      active: 0,
      utilization,
    }));
    const process = new ProcessBusyMetrics(new MetricsService());
    process.onModuleInit();
    const minute = (busy: number) => {
      utilization = busy;
      vi.advanceTimersByTime(60_000);
    };

    minute(0.79);
    expect(warn).not.toHaveBeenCalled();
    minute(0.83);
    minute(0.75);
    minute(0.9);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain('busy 83 %');
    expect(await recorded.read('process_busy_ratio')).toEqual([
      { attributes: {}, value: 0.9 },
    ]);

    minute(0.5);
    expect(log).toHaveBeenCalledWith('This process has room again.');
    minute(0.8);
    expect(warn).toHaveBeenCalledTimes(2);

    process.onModuleDestroy();
    minute(0.1);
    expect(log).toHaveBeenCalledOnce();
  });
});
