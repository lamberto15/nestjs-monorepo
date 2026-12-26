import { z } from 'zod';
import { defineNotifications } from '../notifications/notifications.types.js';

/** What a rule's `notify` action tells, and what a rule's owner hears when it is disabled (texts: i18n/en.json, `notifications.automation`). */
export const AUTOMATION_NOTIFICATIONS = defineNotifications([
  {
    type: 'automation.notified',
    email: 'immediate',
    data: z.object({
      rule: z.string(),
      subject: z.string(),
      recordId: z.uuid(),
      title: z.string(),
    }),
  },
  {
    type: 'automation.disabled',
    email: 'immediate',
    data: z.object({
      ruleId: z.uuid(),
      rule: z.string(),
      reason: z.string(),
    }),
  },
]);
