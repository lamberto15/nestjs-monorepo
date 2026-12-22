import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { I18nService } from '@nestjs/i18n';
import type { WsException } from '@nestjs/websockets';
import { AllowInMaintenance } from '../../core/http/maintenance.js';
import { ModeGuard } from './mode.guard.js';
import type { ModeService } from './mode.service.js';
import type { AppMode } from './mode.setting.js';

// Two message handlers: the decorator marks the function itself, as it marks a method.
const join = () => undefined;
const kept = () => undefined;
AllowInMaintenance()(kept);

/** What a socket's message to `handler` gets in this mode. */
const message = (mode: AppMode, handler: () => void) =>
  new ModeGuard(
    new Reflector(),
    { get: () => Promise.resolve(mode) } as unknown as ModeService,
    { translate: (key: string) => key } as unknown as I18nService,
  )
    .canActivate({
      getType: () => 'ws',
      getHandler: () => handler,
      getClass: () => class {},
    } as unknown as ExecutionContext)
    .catch((error: WsException) => error.getError());

describe("ModeGuard and a socket's messages", () => {
  it('refuses one in maintenance as it does a request, unless its handler is allowed', async () => {
    expect(await message('maintenance', join)).toEqual({
      status: 'error',
      statusCode: 503,
      errorCode: 'maintenance',
      message: 'mode.maintenance',
      retryAfter: 30,
    });
    expect(await message('maintenance', kept)).toBe(true);
  });

  it('lets one through while read-only', async () => {
    expect(await message('read-only', join)).toBe(true);
  });
});
