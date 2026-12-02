import { unwrap } from '@nestjs-monorepo/api-client';
import { Button } from '@nestjs-monorepo/ui/components/button';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { WrenchIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useSwitchTenant } from '@/components/tenant-switcher';
import { api } from '@/lib/api';
import { useCan, useFeatures, useMe } from '@/lib/features';
import { featuresQuery, tenantsQuery } from '@/lib/session';
import { useSignOut } from '@/lib/sign-out';

/**
 * The whole signed-in app while the deployment is in maintenance
 * (`mode: 'maintenance'`, apps/api/src/modules/mode/README.md): the API refuses
 * everything but health, sign-in and the operators' routes (503 `maintenance`),
 * so no page would show anything, and the layout renders this instead of the
 * menu and the page, which then ask for nothing. The mode is asked again by
 * itself (lib/mode.ts); "Check again" asks now. Signing out stays possible, and
 * an operator who may manage settings can end the mode here, by the route the
 * API keeps open for it (`DELETE /v1/settings/platform.mode/platform`), which
 * removes the stored value only. That route is the operator tenant's: an
 * operator whose session acts in another of their tenants (a sign-in starts in
 * the one they chose last) is offered the way back, by the tenant switch the
 * API keeps open too.
 */
export function MaintenanceNotice() {
  const { t } = useTranslation('mode');
  const { t: tc } = useTranslation();
  const queryClient = useQueryClient();
  const signOut = useSignOut();
  const me = useMe();
  const operator = me?.tenant?.operator === true;
  const canManage = useCan('Setting.update');
  // Only someone choosing among tenants has a way back (as the sidebar's
  // switcher: not with TENANCY=single, not while impersonating).
  const choosing =
    useFeatures()?.tenancy === 'multi' && !me?.user.impersonator && !operator;
  const tenants = useQuery({
    ...tenantsQuery,
    enabled: choosing,
    meta: { errorToast: false },
  });
  const operatorTenant = tenants.data?.items.find(
    (tenant) => tenant.operator === true && !tenant.current,
  );
  const switchTenant = useSwitchTenant();
  const refresh = () =>
    queryClient.refetchQueries({ queryKey: featuresQuery.queryKey });
  const check = useMutation({ mutationFn: refresh });
  // The API answers 204 whatever it removed (nothing at all, when the mode
  // comes from APP_MODE; a stored value that the environment overrides): only
  // the mode asked for afterwards says whether maintenance is over.
  const end = useMutation({
    mutationFn: async () => {
      await unwrap(
        api.DELETE('/v1/settings/{key}/platform', {
          params: { path: { key: 'platform.mode' } },
        }),
      );
      return queryClient.fetchQuery({ ...featuresQuery, staleTime: 0 });
    },
    onSuccess: ({ mode }) => {
      if (mode === 'maintenance') {
        toast.error(t('maintenance.operator.stillOn'));
        return;
      }
      toast.success(t('maintenance.operator.ended'));
    },
  });
  return (
    <main className="flex min-h-svh items-center justify-center p-6">
      <div className="flex w-full max-w-md flex-col items-center gap-4 text-center">
        <WrenchIcon
          aria-hidden="true"
          className="size-10 text-muted-foreground"
        />
        <h1 className="text-xl font-medium">{t('maintenance.title')}</h1>
        <p role="status" className="text-muted-foreground">
          {t('maintenance.description')}
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button
            variant="outline"
            disabled={check.isPending}
            onClick={() => check.mutate()}
          >
            {check.isPending && <Spinner />}
            {t('maintenance.check')}
          </Button>
          <Button
            variant="ghost"
            disabled={signOut.isPending}
            onClick={() => signOut.mutate()}
          >
            {tc('auth.signOut')}
          </Button>
        </div>
        {operatorTenant && (
          <div className="flex flex-col items-center gap-2 border-t pt-4">
            <Button
              disabled={switchTenant.isPending}
              onClick={() => switchTenant.mutate(operatorTenant.id)}
            >
              {switchTenant.isPending && <Spinner />}
              {t('maintenance.switch.action', { tenant: operatorTenant.name })}
            </Button>
            <p className="text-sm text-muted-foreground">
              {t('maintenance.switch.hint', { tenant: me?.tenant?.name })}
            </p>
          </div>
        )}
        {operator && canManage && (
          <div className="flex flex-col items-center gap-2 border-t pt-4">
            <Button disabled={end.isPending} onClick={() => end.mutate()}>
              {end.isPending && <Spinner />}
              {t('maintenance.operator.end')}
            </Button>
            <p className="text-sm text-muted-foreground">
              {t('maintenance.operator.hint')}
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
