import { Test } from '@nestjs/testing';
import { DiscoveryService } from '@nestjs/core';
import { AccessService } from '../../iam/access/access.service.js';
import { NotificationsService } from './notifications.service.js';
import { SubscriptionsRepository } from './subscriptions.repository.js';
import { SubscriptionsService } from './subscriptions.service.js';

describe('SubscriptionsService.notifyWatchers', () => {
  it('tells more watchers than one notify() takes, in groups', async () => {
    const users = Array.from({ length: 1001 }, (_, i) => `u${i}`);
    const notify = vi.fn(async ({ to }: { to: string[] }) => to);
    const module = await Test.createTestingModule({
      providers: [
        SubscriptionsService,
        {
          provide: SubscriptionsRepository,
          useValue: { watchers: async () => users.map((id) => `user:${id}`) },
        },
        { provide: NotificationsService, useValue: { notify } },
        { provide: DiscoveryService, useValue: { getProviders: () => [] } },
        {
          provide: AccessService,
          useValue: { usersWhoCan: async () => users },
        },
      ],
    }).compile();

    const ids = await module.get(SubscriptionsService).notifyWatchers({
      subject: 'Note',
      recordId: 'r1',
      row: {},
      type: 'record.changed',
      data: {},
    });

    expect(ids).toHaveLength(1001);
    expect(notify.mock.calls.map(([input]) => input.to.length)).toEqual([
      500, 500, 1,
    ]);
  });
});

describe('SubscriptionsService.readers', () => {
  const access = { usersWhoCan: vi.fn(), can: vi.fn() };

  it('keeps the watchers who may read the row, API clients included', async () => {
    const module = await Test.createTestingModule({
      providers: [
        SubscriptionsService,
        { provide: SubscriptionsRepository, useValue: {} },
        { provide: NotificationsService, useValue: {} },
        { provide: DiscoveryService, useValue: { getProviders: () => [] } },
        { provide: AccessService, useValue: access },
      ],
    }).compile();
    access.usersWhoCan.mockResolvedValue(['reader']);
    access.can.mockImplementation(
      async (client: { id: string }) => client.id === 'allowed',
    );
    const row = { id: 'r1' };

    const readers = await module
      .get(SubscriptionsService)
      .readers('Note', row, [
        'user:reader',
        'user:lost-access',
        'client:allowed',
        'client:refused',
      ]);

    expect(readers).toEqual(['user:reader', 'client:allowed']);
    expect(access.usersWhoCan).toHaveBeenCalledWith(
      ['reader', 'lost-access'],
      'read',
      'Note',
      row,
    );
  });
});
