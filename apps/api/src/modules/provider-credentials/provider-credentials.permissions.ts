import { definePermissions } from '../../iam/access/permissions.js';

/** Who may see a tenant's provider credentials (never their secrets) and set them. */
export const PROVIDER_CREDENTIAL_PERMISSIONS = definePermissions({
  subjects: {
    ProviderCredential: { actions: { read: [], update: [] } },
  },
});
