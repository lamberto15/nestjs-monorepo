import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { switchFeature } from '../../core/http/feature.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { RealtimeRoomsGateway } from './realtime-rooms.gateway.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { RealtimeDisconnects } from './realtime.listeners.js';
import { Realtime } from './realtime.service.js';

/**
 * Live events to browsers and apps (README.md). Import it in the module that
 * pushes: `Realtime` is what it injects. Needs `setupRealtime(app)` in
 * main.ts (the socket.io adapter on Redis).
 */
@Module({
  imports: [DiscoveryModule, AccessModule],
  providers: [
    Realtime,
    RealtimeGateway,
    RealtimeRoomsGateway,
    RealtimeDisconnects,
    switchFeature('realtime', 'The socket.io gateway at `/realtime`.'),
  ],
  exports: [Realtime],
})
export class RealtimeModule {}
