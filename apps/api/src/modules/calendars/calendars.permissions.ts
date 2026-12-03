import { definePermissions } from '../../iam/access/permissions.js';

const readCalendar = {
  subject: 'BusinessCalendar',
  action: 'read',
  conditions: [],
};

/**
 * What the calendars module adds to the catalog: `Access.manageCalendars`
 * for writing calendars (users and authorized API clients), and
 * `BusinessCalendar.read` so record references (`field.ref(() => businessCalendars)`)
 * have a declared subject.
 */
export const CALENDAR_PERMISSIONS = definePermissions({
  subjects: {
    Access: { actions: { manageCalendars: [] } },
    BusinessCalendar: { actions: { read: [] } },
  },
  seedRoles: [
    { key: 'editor', permissions: [readCalendar] },
    { key: 'unit-lead', permissions: [readCalendar] },
    { key: 'viewer', permissions: [readCalendar] },
  ],
  clientPermissions: [readCalendar],
});
