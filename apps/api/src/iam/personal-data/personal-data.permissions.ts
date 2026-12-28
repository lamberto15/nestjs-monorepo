import { definePermissions, defineSystemJob } from '../access/permissions.js';

/** The nightly erasure of accounts whose deletion's grace period ended. */
export const ACCOUNT_DELETION_JOB = defineSystemJob({
  key: 'account-deletion',
  permissions: [],
});

/**
 * What the personal-data module adds to the catalog: its job, and the
 * `Access` action that guards erasing someone who has no account. No seed
 * role gets it.
 */
export const PERSONAL_DATA_PERMISSIONS = definePermissions({
  subjects: {
    Access: { actions: { eraseExternalSubjects: [] } },
  },
  systemJobs: [ACCOUNT_DELETION_JOB],
});
