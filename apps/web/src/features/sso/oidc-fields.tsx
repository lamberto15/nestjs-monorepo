import { useTranslation } from 'react-i18next';
import { withForm } from '@/lib/form';
import { connectionValues, required, requiredUrl } from './connection-form';
import type { Connection } from './queries';

/** The OpenID Connect part of the connection dialog. */
export const OidcFields = withForm({
  defaultValues: connectionValues(),
  props: {} as { connection?: Connection },
  render: function Render({ form, connection }) {
    const { t } = useTranslation('sso');
    return (
      <>
        <form.AppField
          name="issuer"
          validators={requiredUrl(t('form.urlInvalid'))}
        >
          {(f) => (
            <f.TextField
              label={t('form.issuer')}
              description={t('form.issuerHint')}
              placeholder="https://login.example.com"
            />
          )}
        </form.AppField>
        <form.AppField
          name="clientId"
          validators={required(t('form.required'))}
        >
          {(f) => <f.TextField label={t('form.clientId')} />}
        </form.AppField>
        <form.AppField
          name="clientSecret"
          validators={connection ? undefined : required(t('form.required'))}
        >
          {(f) => (
            <f.TextField
              label={t('form.clientSecret')}
              type="password"
              autoComplete="off"
              description={
                connection ? t('form.secretKeep') : t('form.secretHint')
              }
            />
          )}
        </form.AppField>
      </>
    );
  },
});
