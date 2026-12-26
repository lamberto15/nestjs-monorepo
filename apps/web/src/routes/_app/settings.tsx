import { createFileRoute, redirect } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { Page, PageHeader } from '@/components/page-header';
import { AdminSettings } from '@/features/settings/admin-settings';
// capability:config-bundles begin
import { ConfigBundleCard } from '@/features/settings/config-bundle';
// capability:config-bundles end

// Hiding the menu entry is for the user's sake; the route refuses too.
export const Route = createFileRoute('/_app/settings')({
  beforeLoad: ({ context }) => {
    if (context.me.can['Setting.read'] !== true) {
      throw redirect({ to: '/' });
    }
  },
  component: SettingsPage,
});

function SettingsPage() {
  const { t } = useTranslation('settings');
  // capability:config-bundles begin
  const { me } = Route.useRouteContext();
  // capability:config-bundles end
  return (
    <Page width="narrow">
      <PageHeader title={t('title')} />
      <AdminSettings />
      {/* capability:config-bundles begin */}
      {/* A bundle carries roles too: both permissions (apps/api/src/modules/config-bundles/README.md). */}
      {me.can['ConfigBundle.export'] === true && <ConfigBundleCard />}
      {/* capability:config-bundles end */}
    </Page>
  );
}
