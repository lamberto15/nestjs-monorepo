import { Button } from '@nestjs-monorepo/ui/components/button';
import { Building2Icon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useMe } from '@/lib/features';
import { useSignOut } from '@/lib/sign-out';

/**
 * The session acts in no tenant: a person without one, or a stranger on a
 * tenant's own domain (apps/api/src/iam/auth/session-auth.provider.ts). The
 * menu and the pages are empty then: this says why.
 */
export function NoTenantBanner() {
  const { t } = useTranslation();
  const me = useMe();
  const signOut = useSignOut();
  if (!me || me.tenant) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-2 bg-amber-100 px-4 py-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
      <Building2Icon className="size-4 shrink-0" />
      <span className="flex-1">{t('auth.tenants.outside')}</span>
      <Button
        variant="outline"
        size="sm"
        disabled={signOut.isPending}
        onClick={() => signOut.mutate()}
      >
        {t('auth.signOut')}
      </Button>
    </div>
  );
}
