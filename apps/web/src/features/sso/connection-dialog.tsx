import { Alert, AlertDescription } from '@nestjs-monorepo/ui/components/alert';
import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@nestjs-monorepo/ui/components/dialog';
import { FieldGroup } from '@nestjs-monorepo/ui/components/field';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { applyFieldErrors, errorMessage } from '@/lib/errors';
import { FormAlert, useAppForm } from '@/lib/form';
import {
  connectionChanges,
  connectionValues,
  createConnectionBody,
  isAnotherProvider,
  required,
} from './connection-form';
import { MAPPING_ERROR_FIELDS } from './oauth2';
import { OAuth2Fields } from './oauth2-fields';
import { OidcFields } from './oidc-fields';
import {
  useCreateConnection,
  useImportSamlMetadata,
  useUpdateConnection,
  type Connection,
} from './queries';
import { SamlFields } from './saml-fields';
import { SwitchField } from './switch-field';

/**
 * Add a connection (OIDC, SAML or OAuth 2.0), or change one
 * (apps/api/src/iam/sso/README.md). A new connection starts off unless switched
 * on here. The client secret (OIDC, OAuth 2.0) is never answered: left empty
 * when editing it stays as it is. The protocol of a connection can't change.
 */
export function ConnectionDialog(props: {
  /** The connection to change; none: a new one. */
  connection?: Connection;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('sso');
  const { connection } = props;
  const create = useCreateConnection();
  const update = useUpdateConnection();
  // Here, not in SamlFields: an import goes on while another protocol is shown.
  const importMetadata = useImportSamlMetadata();
  const [error, setError] = useState<string>();

  const form = useAppForm({
    defaultValues: connectionValues(connection),
    onSubmit: async ({ value }) => {
      setError(undefined);
      const name = value.name.trim();
      try {
        if (connection) {
          await update.mutateAsync({
            id: connection.id,
            changes: connectionChanges(connection, value),
          });
          toast.success(t('connections.updated', { name }));
        } else {
          await create.mutateAsync(createConnectionBody(value));
          toast.success(
            t(value.enabled ? 'connections.createdOn' : 'connections.created', {
              name,
            }),
          );
        }
        props.onOpenChange(false);
      } catch (caught) {
        if (!applyFieldErrors(form, caught, MAPPING_ERROR_FIELDS)) {
          setError(errorMessage(caught));
        }
      }
    },
  });

  return (
    <Dialog open onOpenChange={props.onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {connection
              ? t('form.editTitle', { name: connection.name })
              : t('form.createTitle')}
          </DialogTitle>
          <DialogDescription>{t('form.description')}</DialogDescription>
        </DialogHeader>
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void form.handleSubmit();
          }}
        >
          <FieldGroup>
            <FormAlert message={error} />
            {!connection && (
              <form.AppField name="protocol">
                {(f) => (
                  <f.SelectField
                    label={t('form.protocol')}
                    options={[
                      { value: 'oidc', label: t('protocol.oidc') },
                      { value: 'saml', label: t('protocol.saml') },
                      { value: 'oauth2', label: t('protocol.oauth2') },
                    ]}
                  />
                )}
              </form.AppField>
            )}
            <form.AppField
              name="name"
              validators={required(t('form.nameRequired'))}
            >
              {(f) => <f.TextField label={t('form.name')} autoFocus />}
            </form.AppField>

            <form.Subscribe selector={(state) => state.values.protocol}>
              {(protocol) =>
                protocol === 'oauth2' ? (
                  <OAuth2Fields form={form} connection={connection} />
                ) : protocol === 'oidc' ? (
                  <OidcFields form={form} connection={connection} />
                ) : (
                  <SamlFields
                    form={form}
                    importMetadata={importMetadata}
                    setError={setError}
                  />
                )
              }
            </form.Subscribe>

            <SwitchField
              form={form}
              name="jitProvisioning"
              label={t('form.jit')}
              description={t('form.jitHint')}
            />
            <SwitchField
              form={form}
              name="enabled"
              label={t('form.enabled')}
              description={t('form.enabledHint')}
            />
            {connection && (
              <form.Subscribe
                selector={(state) =>
                  isAnotherProvider(connection, state.values)
                }
              >
                {(another) =>
                  another && (
                    <Alert role="status">
                      <AlertDescription>
                        {t('form.anotherProvider')}
                      </AlertDescription>
                    </Alert>
                  )
                }
              </form.Subscribe>
            )}
          </FieldGroup>
          <DialogFooter className="mt-4">
            <Button
              type="button"
              variant="outline"
              onClick={() => props.onOpenChange(false)}
            >
              {t('form.cancel')}
            </Button>
            <form.AppForm>
              <form.SubmitButton>{t('form.save')}</form.SubmitButton>
            </form.AppForm>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
