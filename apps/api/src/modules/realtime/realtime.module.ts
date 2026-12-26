import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { switchFeature } from '../../core/http/feature.js';
import { appSetups } from '../../core/http/http-setup.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { RealtimeRoomsGateway } from './realtime-rooms.gateway.js';
import { setupRealtime } from './realtime.adapter.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { MessageLimit } from './realtime.limit.js';
import { RealtimeDisconnects } from './realtime.listeners.js';
import { Realtime } from './realtime.service.js';

// Sockets on the same server, reaching every instance through Redis:
// main.ts runs it before listening.
appSetups.set('realtime', setupRealtime);

/**
 * Live events to browsers and apps (README.md). Import it in the module that
 * pushes: `Realtime` is what it injects. `setupRealtime(app)` (the socket.io
 * adapter on Redis) is in core's `appSetups`, which main.ts runs.
 */
@Module({
  imports: [DiscoveryModule, AccessModule],
  providers: [
    Realtime,
    RealtimeGateway,
    RealtimeRoomsGateway,
    MessageLimit,
    RealtimeDisconnects,
    switchFeature('realtime', 'The socket.io gateway at `/realtime`.'),
  ],
  exports: [Realtime],
})
export class RealtimeModule {}
