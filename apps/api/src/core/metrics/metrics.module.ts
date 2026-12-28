import {
  Global,
  type MiddlewareConsumer,
  Module,
  type NestModule,
} from '@nestjs/common';
import { DatabasePoolMetrics } from './database-pool.metrics.js';
import { HttpMetricsMiddleware } from './http-metrics.middleware.js';
import { MetricsService } from './metrics.service.js';
import { ProcessBusyMetrics } from './process-busy.metrics.js';

/**
 * Metrics on the OpenTelemetry API, exported by the registered
 * MeterProvider (Nestrix's, over OTLP): requests in flight, calls to
 * deprecated routes, the database pool and its use, how busy the process is. Global: a module
 * injects MetricsService and declares its own metrics.
 */
@Global()
@Module({
  providers: [MetricsService, DatabasePoolMetrics, ProcessBusyMetrics],
  exports: [MetricsService],
})
export class MetricsModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(HttpMetricsMiddleware).forRoutes('*path');
  }
}
