import { Badge } from '@nestjs-monorepo/ui/components/badge';
import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@nestjs-monorepo/ui/components/card';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import { cn } from '@nestjs-monorepo/ui/lib/utils';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ConfirmButton } from '@/components/confirm-button';
import { useDateTimeFormat } from '@/lib/date-time';
import { useCan } from '@/lib/features';
import { useWritesPaused } from '@/lib/mode';
import { useUnitNames } from '@/lib/people';
import {
  useRemoveCredential,
  useSetDefault,
  useTestCredential,
  type Credential,
  type Provider,
} from './queries';
import { UnitDialog } from './unit-dialog';

const DOT = {
  connected: 'bg-green-500',
  failing: 'bg-destructive',
  untried: 'bg-muted-foreground',
};

/** One credential: what it is, where it is used, whether it works. */
export function CredentialCard(props: {
  credential: Credential;
  /** None: no module declares it any more. */
  provider?: Provider;
  /** The units that have one of this kind already. */
  taken: string[];
  onEdit: () => void;
}) {
  const { t } = useTranslation('provider-credentials');
  const formatDateTime = useDateTimeFormat();
  const paused = useWritesPaused();
  const mayChange = useCan('ProviderCredential.update');
  const { credential, provider } = props;
  const { id, kind, name } = credential;
  const units = useUnitNames(credential.unitIds);
  const setDefault = useSetDefault();
  const remove = useRemoveCredential();
  const test = useTestCredential();
  const [choosing, setChoosing] = useState(false);
  // One that is asked is only saved once it was accepted.
  const status =
    !provider || credential.lastError
      ? 'failing'
      : provider.checked || credential.lastUsedAt
        ? 'connected'
        : 'untried';
  const fields = (provider?.fields ?? []).flatMap((field) => {
    const hint = credential.hints[field.name];
    const value = field.secret
      ? hint && t('hint', { last: hint })
      : credential.fields[field.name];
    return value ? [{ ...field, value }] : [];
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {name}
          <Badge variant="secondary">
            {provider?.label ?? credential.provider}
          </Badge>
          {credential.isDefault && <Badge>{t('default')}</Badge>}
          <Badge variant="outline" className="ml-auto gap-1.5">
            <span
              aria-hidden
              className={cn('size-2 rounded-full', DOT[status])}
            />
            {t(`status.${status}`)}
          </Badge>
        </CardTitle>
        <CardDescription>
          {credential.lastUsedAt
            ? t('lastUsed', { at: formatDateTime(credential.lastUsedAt) })
            : t('neverUsed')}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {credential.lastError && credential.lastErrorAt && (
          <p role="status" className="text-sm break-words text-destructive">
            {t('failed', {
              at: formatDateTime(credential.lastErrorAt),
              error: credential.lastError,
            })}
          </p>
        )}
        {!provider && (
          <p className="text-sm text-destructive">{t('providerGone')}</p>
        )}
        {fields.length > 0 && (
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            {fields.map((field) => (
              <div key={field.name} className="min-w-0">
                <dt className="text-xs text-muted-foreground">{field.title}</dt>
                <dd className="break-words">{field.value}</dd>
              </div>
            ))}
          </dl>
        )}
        {credential.unitIds.length > 0 && (
          <ul aria-label={t('units.title')} className="flex flex-col gap-2">
            {credential.unitIds.map((unitId) => {
              const unit = units.name(unitId);
              return (
                <li key={unitId} className="flex items-center gap-2 text-sm">
                  <span className="mr-auto">{t('units.uses', { unit })}</span>
                  {mayChange && (
                    <ConfirmButton
                      variant="ghost"
                      size="sm"
                      label={t('units.stopOf', { unit })}
                      title={t('units.stopOf', { unit })}
                      description={t('units.stopHelp')}
                      confirm={t('units.stop')}
                      onConfirm={async () => {
                        await setDefault.mutateAsync({
                          kind,
                          credentialId: null,
                          unitId,
                        });
                        toast.success(t('units.stopped', { unit }));
                      }}
                    >
                      {t('units.stop')}
                    </ConfirmButton>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {mayChange && (
          <div className="flex flex-wrap gap-2">
            {provider?.checked && (
              <Button
                variant="outline"
                size="sm"
                disabled={paused || test.isPending}
                aria-label={t('testOf', { name })}
                onClick={() =>
                  // A service that can't be asked is the global handler's to tell.
                  test.mutate(id, {
                    onSuccess: ({ lastError }) =>
                      lastError
                        ? toast.error(
                            t('testFailed', { name, error: lastError }),
                          )
                        : toast.success(t('testPassed', { name })),
                  })
                }
              >
                {test.isPending && <Spinner />}
                {t('test')}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={paused}
              aria-label={t('editOf', { name })}
              onClick={props.onEdit}
            >
              {t('edit')}
            </Button>
            {/* Asked about first: every message changes who sends it, and who pays. */}
            {credential.isDefault ? (
              <ConfirmButton
                size="sm"
                label={t('stopOf', { name })}
                title={t('stopOf', { name })}
                description={t('stopHelp')}
                confirm={t('stop')}
                onConfirm={async () => {
                  await setDefault.mutateAsync({ kind, credentialId: null });
                  toast.success(t('stopped', { name }));
                }}
              >
                {t('stop')}
              </ConfirmButton>
            ) : (
              <ConfirmButton
                size="sm"
                label={t('useOf', { name })}
                title={t('useOf', { name })}
                description={t('useHelp')}
                confirm={t('use')}
                onConfirm={async () => {
                  await setDefault.mutateAsync({ kind, credentialId: id });
                  toast.success(t('used', { name }));
                }}
              >
                {t('use')}
              </ConfirmButton>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={paused}
              aria-label={t('units.addOf', { name })}
              onClick={() => setChoosing(true)}
            >
              {t('units.add')}
            </Button>
            <ConfirmButton
              variant="ghost"
              size="sm"
              label={t('removeOf', { name })}
              title={t('removeOf', { name })}
              description={t('removeHelp')}
              confirm={t('remove')}
              onConfirm={async () => {
                await remove.mutateAsync(id);
                toast.success(t('removed', { name }));
              }}
            >
              {t('remove')}
            </ConfirmButton>
          </div>
        )}
      </CardContent>
      {choosing && (
        <UnitDialog
          credential={credential}
          taken={props.taken}
          onClose={() => setChoosing(false)}
        />
      )}
    </Card>
  );
}
