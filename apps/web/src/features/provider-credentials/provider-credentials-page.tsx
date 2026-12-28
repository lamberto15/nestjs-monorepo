import { Alert, AlertDescription } from '@nestjs-monorepo/ui/components/alert';
import { Button } from '@nestjs-monorepo/ui/components/button';
import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Page, PageHeader } from '@/components/page-header';
import { errorMessage } from '@/lib/errors';
import { Can } from '@/lib/features';
import { useWritesPaused } from '@/lib/mode';
import { CredentialCard } from './credential-card';
import { CredentialDialog } from './credential-dialog';
import { credentialsQuery, providersQuery, type Credential } from './queries';

/**
 * The outside services a tenant works through (SMS, email, whatever a module
 * declared), by what they are for, connected or not: which account is used,
 * whether it works, and never a key once it is saved.
 */
export function ProviderCredentialsPage() {
  const { t, i18n } = useTranslation('provider-credentials');
  const paused = useWritesPaused();
  const providers = useQuery({
    ...providersQuery,
    meta: { errorToast: false },
  });
  const credentials = useQuery({
    ...credentialsQuery,
    meta: { errorToast: false },
  });
  const [editing, setEditing] = useState<{
    kind: string;
    credential?: Credential;
  }>();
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
      <PageHeader title={t('title')} description={t('description')} />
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
      {providers.isSuccess &&
        credentials.isSuccess &&
        [...kinds].map(([kind, label]) => {
          const items = saved.filter((item) => item.kind === kind);
          const offered = declared.filter((one) => one.kind === kind);
          const none = providers.data.platform ? 'nonePlatform' : 'none';
          return (
            <section
              key={kind}
              aria-label={label}
              className="flex flex-col gap-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-medium">{label}</h2>
                {offered.length > 0 && (
                  <Can permission="ProviderCredential.update">
                    <Button
                      variant={items.length > 0 ? 'outline' : 'default'}
                      size="sm"
                      disabled={paused}
                      aria-label={t(
                        items.length > 0 ? 'anotherOf' : 'connectOf',
                        { kind: label },
                      )}
                      onClick={() => setEditing({ kind })}
                    >
                      {t(items.length > 0 ? 'another' : 'connect')}
                    </Button>
                  </Can>
                )}
              </div>
              {items.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  {t(none)}{' '}
                  {t('worksWith', {
                    providers: new Intl.ListFormat(i18n.language, {
                      type: 'disjunction',
                    }).format(offered.map((one) => one.label)),
                  })}
                </p>
              )}
              {items.length > 0 && !items.some((item) => item.isDefault) && (
                <p className="text-sm text-muted-foreground">
                  {t('noDefault')}
                </p>
              )}
              {items.map((item) => (
                <CredentialCard
                  key={item.id}
                  credential={item}
                  provider={offered.find((one) => one.key === item.provider)}
                  taken={items.flatMap((one) => one.unitIds)}
                  onEdit={() => setEditing({ kind, credential: item })}
                />
              ))}
            </section>
          );
        })}
      {editing && (
        <CredentialDialog
          credential={editing.credential}
          providers={declared.filter((one) => one.kind === editing.kind)}
          first={!saved.some((item) => item.kind === editing.kind)}
          onClose={() => setEditing(undefined)}
        />
      )}
    </Page>
  );
}
