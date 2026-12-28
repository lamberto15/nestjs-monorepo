import { createFileRoute } from '@tanstack/react-router';
import { requirePermission } from '@/features/access/gate';
import { ProviderCredentialsPage } from '@/features/provider-credentials/provider-credentials-page';

// Hiding the menu entry is for the user; the route refuses too.
export const Route = createFileRoute('/_app/provider-keys')({
  beforeLoad: requirePermission('ProviderCredential.read'),
  component: ProviderCredentialsPage,
});
