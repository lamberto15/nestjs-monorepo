import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Field,
  FieldDescription,
  FieldLabel,
} from '@nestjs-monorepo/ui/components/field';
import { Input } from '@nestjs-monorepo/ui/components/input';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { errorMessage } from '@/lib/errors';
import { withForm } from '@/lib/form';
import {
  connectionValues,
  isUrl,
  required,
  requiredUrl,
} from './connection-form';
import type { useImportSamlMetadata } from './queries';
import { SwitchField } from './switch-field';

/** The SAML part of the connection dialog: typed, or imported from the provider's metadata. */
export const SamlFields = withForm({
  defaultValues: connectionValues(),
  props: {} as {
    importMetadata: ReturnType<typeof useImportSamlMetadata>;
    /** The dialog's alert. */
    setError: (message?: string) => void;
  },
  render: function Render({ form, importMetadata, setError }) {
    const { t } = useTranslation('sso');

    // Fills the SAML fields from the provider's metadata (nothing is saved).
    const importFromUrl = async (metadataUrl: string) => {
      setError(undefined);
      try {
        const imported = await importMetadata.mutateAsync(metadataUrl);
        form.setFieldValue('idpEntityId', imported.idpEntityId);
        form.setFieldValue('idpSsoUrl', imported.idpSsoUrl);
        form.setFieldValue('certificate', imported.idpCertificates[0] ?? '');
        form.setFieldValue(
          'nextCertificate',
          imported.idpCertificates[1] ?? '',
        );
        toast.success(t('form.metadataImported'));
      } catch (caught) {
        setError(errorMessage(caught));
      }
    };

    return (
      <>
        <form.Field name="metadataUrl">
          {(f) => (
            <Field>
              <FieldLabel htmlFor="field-metadataUrl">
                {t('form.metadataUrl')}
              </FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="field-metadataUrl"
                  value={f.state.value}
                  onChange={(event) => f.handleChange(event.target.value)}
                  placeholder="https://idp.example.com/metadata"
                  inputMode="url"
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={
                    !isUrl(f.state.value.trim()) || importMetadata.isPending
                  }
                  onClick={() => void importFromUrl(f.state.value.trim())}
                >
                  {t('form.metadataImport')}
                </Button>
              </div>
              <FieldDescription>{t('form.metadataUrlHint')}</FieldDescription>
            </Field>
          )}
        </form.Field>
        <form.AppField
          name="idpEntityId"
          validators={required(t('form.required'))}
        >
          {(f) => (
            <f.TextField
              label={t('form.idpEntityId')}
              description={t('form.idpEntityIdHint')}
            />
          )}
        </form.AppField>
        <form.AppField
          name="idpSsoUrl"
          validators={requiredUrl(t('form.urlInvalid'))}
        >
          {(f) => (
            <f.TextField
              label={t('form.idpSsoUrl')}
              description={t('form.idpSsoUrlHint')}
            />
          )}
        </form.AppField>
        <form.AppField
          name="certificate"
          validators={{
            // Either one: clearing the old one ends a key change.
            onSubmit: ({ value, fieldApi }) =>
              value.trim() ||
              fieldApi.form.getFieldValue('nextCertificate').trim()
                ? undefined
                : { message: t('form.required') },
          }}
        >
          {(f) => (
            <f.TextAreaField
              label={t('form.certificate')}
              description={t('form.certificateHint')}
              rows={5}
            />
          )}
        </form.AppField>
        <form.AppField name="nextCertificate">
          {(f) => (
            <f.TextAreaField
              label={t('form.nextCertificate')}
              description={t('form.nextCertificateHint')}
              rows={4}
            />
          )}
        </form.AppField>
        <SwitchField
          form={form}
          name="allowIdpInitiated"
          label={t('form.allowIdpInitiated')}
          description={t('form.allowIdpInitiatedHint')}
        />
      </>
    );
  },
});
