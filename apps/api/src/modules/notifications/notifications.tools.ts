import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { ListQuery } from '../../core/http/list-query.js';
import type { Principal } from '../../iam/auth/principal.js';
import { NOTIFICATION_LIST } from './notifications.lists.js';
import { NotificationsService } from './notifications.service.js';

const listNotificationsInput = z.object({
  unreadOnly: z
    .boolean()
    .optional()
    .describe('When true, return only unread notifications.'),
  limit: z.number().int().min(1).max(50).default(20),
});

/** Read-only notifications tool for the in-app AI assistant. */
@Injectable()
export class NotificationsAgentTools {
  constructor(private readonly notifications: NotificationsService) {}

  @AgentFunction({
    name: 'list_notifications',
    description:
      'Lists your recent notifications and unread count (same as GET /v1/notifications and GET /v1/notifications/unread-count).',
    inputSchema: listNotificationsInput,
  })
  @Can.Anyone() // Always scoped to the signed-in caller.
  async listNotifications(
    input: z.infer<typeof listNotificationsInput>,
    _context: unknown,
    @CurrentUser() user: Principal,
  ) {
    const raw: Record<string, string> = { limit: String(input.limit) };
    if (input.unreadOnly) raw.read = 'false';
    const query = NOTIFICATION_LIST.schema.parse(raw) as ListQuery;
    const [unread, page] = await Promise.all([
      this.notifications.unreadCount(user),
      this.notifications.page(user, query),
    ]);
    return {
      ...unread,
      ...NOTIFICATION_LIST.pick(page, query),
    };
  }
}
