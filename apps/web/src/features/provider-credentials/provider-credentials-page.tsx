import { Alert, AlertDescription } from '@nestjs-monorepo/ui/components/alert';
import { Button } from '@nestjs-monorepo/ui/components/button';
import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import { useQuery } from '@tanstack/react-query';
import { PlusIcon } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/empty-state';
import { Page, PageHeader } from '@/components/page-header';
import { errorMessage } from '@/lib/errors';
import { Can } from '@/lib/features';
import { useWritesPaused } from '@/lib/mode';
import { CredentialCard } from './credential-card';
import { CredentialDialog } from './credential-dialog';
import { credentialsQuery, providersQuery, type Credential } from './queries';

/**
 * The tenant's own accounts at outside providers (SMS, email, whatever a
 * module declared), by what they are for: which one is used, whether it
 * works, and never a key once it is saved.
 */
export function ProviderCredentialsPage() {
  const { t } = useTranslation('provider-credentials');
  const paused = useWritesPaused();
  const providers = useQuery({
    ...providersQuery,
    meta: { errorToast: false },
  });
  const credentials = useQuery({
    ...credentialsQuery,
    meta: { errorToast: false },
  });
  const [editing, setEditing] = useState<Credential | 'new'>();
  const error = providers.error ?? credentials.error;
  const declared = providers.data?.items ?? [];
  const saved = credentials.data?.items ?? [];
  // A provider removed from the code leaves its credentials: they are shown, to be deleted.
  const kinds = new Map([
    ...saved.map(({ kind }) => [kind, kind] as const),
    ...declared.map(({ kind, kindLabel }) => [kind, kindLabel] as const),
  ]);

  return (
    <Page width="narrow">
      <PageHeader
        title={t('title')}
        description={t('description')}
        actions={
          <Can permission="ProviderCredential.update">
            <Button
              disabled={paused || declared.length === 0}
              onClick={() => setEditing('new')}
            >
              <PlusIcon />
              {t('add')}
            </Button>
          </Can>
        }
      />
      {providers.data?.platform && (
        <Alert>
          <AlertDescription>{t('platform')}</AlertDescription>
        </Alert>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(error)}
        </p>
      )}
      {(providers.isPending || credentials.isPending) && !error && (
        <Skeleton className="h-40 w-full" aria-busy />
      )}
      {providers.isSuccess && credentials.isSuccess && (
        <>
          {saved.length === 0 && (
            <EmptyState title={t('none')} description={t('noneHelp')} />
          )}
          {[...kinds].map(([kind, label]) => {
            const items = saved.filter((item) => item.kind === kind);
            return (
              items.length > 0 && (
                <section
                  key={kind}
                  aria-label={label}
                  className="flex flex-col gap-3"
                >
                  <h2 className="text-base font-medium">{label}</h2>
                  {!items.some((item) => item.isDefault) && (
                    <p className="text-sm text-muted-foreground">
                      {t('noDefault')}
                    </p>
                  )}
                  {items.map((item) => (
                    <CredentialCard
                      key={item.id}
                      credential={item}
                      provider={declared.find(
                        (one) => one.kind === kind && one.key === item.provider,
                      )}
                      taken={items.flatMap((one) => one.unitIds)}
                      onEdit={() => setEditing(item)}
                    />
                  ))}
                </section>
              )
            );
          })}
        </>
      )}
      {editing && (
        <CredentialDialog
          credential={editing === 'new' ? undefined : editing}
          providers={declared}
          onClose={() => setEditing(undefined)}
        />
      )}
    </Page>
  );
}
