import { Field, FieldDescription } from '@nestjs-monorepo/ui/components/field';
import {
  TagsInput,
  TagsInputInput,
  TagsInputItem,
  TagsInputLabel,
  TagsInputList,
} from '@nestjs-monorepo/ui/components/tags-input';
import { useTranslation } from 'react-i18next';
import { withForm } from '@/lib/form';
import { connectionValues, required, requiredUrl } from './connection-form';
import { CopyValue } from './copy-value';
import {
  AUTH_METHODS,
  presetValues,
  type EmailTrust,
  type OAuth2Values,
  type PresetChoice,
} from './oauth2';
import type { Connection } from './queries';

/** The OAuth 2.0 part of the connection dialog: the provider's endpoints, the client, how its answer is read. */
export const OAuth2Fields = withForm({
  defaultValues: connectionValues(),
  props: {} as { connection?: Connection },
  render: function Render({ form, connection }) {
    const { t } = useTranslation('sso');

    // Picking a preset fills the endpoints and the mapping (still editable);
    // "Custom" empties them. The client id and secret are left alone.
    const pickPreset = (preset: PresetChoice) => {
      const { preset: _preset, ...fields } = presetValues(preset);
      for (const [name, value] of Object.entries(fields)) {
        form.setFieldValue(name as keyof OAuth2Values, value as never);
      }
    };

    return (
      <>
        {!connection && (
          <form.AppField
            name="preset"
            listeners={{
              onChange: ({ value }) => pickPreset(value as PresetChoice),
            }}
          >
            {(f) => (
              <f.SelectField
                label={t('form.preset')}
                description={t('form.presetHint')}
                options={[
                  { value: 'custom', label: t('preset.custom') },
                  { value: 'lark', label: t('preset.lark') },
                  { value: 'feishu', label: t('preset.feishu') },
                ]}
              />
            )}
          </form.AppField>
        )}
        {connection?.oauth2 ? (
          <CopyValue
            label={t('details.redirectUri')}
            value={connection.oauth2.redirectUri}
          />
        ) : null}
        <p className="text-xs text-muted-foreground">
          {connection ? t('form.redirectHintEdit') : t('form.redirectHint')}
        </p>
        <form.AppField
          name="authorizationEndpoint"
          validators={requiredUrl(t('form.urlInvalid'))}
        >
          {(f) => (
            <f.TextField
              label={t('form.authorizationEndpoint')}
              description={t('form.authorizationEndpointHint')}
              placeholder="https://provider.example.com/oauth/authorize"
            />
          )}
        </form.AppField>
        <form.AppField
          name="tokenEndpoint"
          validators={requiredUrl(t('form.urlInvalid'))}
        >
          {(f) => (
            <f.TextField
              label={t('form.tokenEndpoint')}
              description={t('form.tokenEndpointHint')}
              placeholder="https://provider.example.com/oauth/token"
            />
          )}
        </form.AppField>
        <form.AppField
          name="userinfoEndpoint"
          validators={requiredUrl(t('form.urlInvalid'))}
        >
          {(f) => (
            <f.TextField
              label={t('form.userinfoEndpoint')}
              description={t('form.userinfoEndpointHint')}
              placeholder="https://provider.example.com/api/user"
            />
          )}
        </form.AppField>
        <form.AppField
          name="clientId"
          validators={required(t('form.required'))}
        >
          {(f) => <f.TextField label={t('form.clientId')} />}
        </form.AppField>
        <form.AppField name="tokenEndpointAuthMethod">
          {(f) => (
            <f.SelectField
              label={t('form.authMethod')}
              description={t('form.authMethodHint')}
              options={AUTH_METHODS.map((method) => ({
                value: method,
                label: t(`authMethod.${method}`),
              }))}
            />
          )}
        </form.AppField>
        <form.Subscribe
          selector={(state) => state.values.tokenEndpointAuthMethod}
        >
          {(method) =>
            method === 'none' ? (
              <p className="text-xs text-muted-foreground">
                {t('form.publicClient')}
              </p>
            ) : (
              <form.AppField
                name="clientSecret"
                validators={{
                  onSubmit: ({ value, fieldApi }) =>
                    connection ||
                    value ||
                    fieldApi.form.getFieldValue('tokenEndpointAuthMethod') ===
                      'none'
                      ? undefined
                      : { message: t('form.required') },
                }}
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
            )
          }
        </form.Subscribe>
        <form.Field name="scopes">
          {(field) => (
            <Field>
              {/* Dice UI's tags-input: a scope per tag, pasted lists split. */}
              <TagsInput
                className="w-full"
                value={field.state.value}
                onValueChange={(next) => field.handleChange(next)}
                addOnPaste
                blurBehavior="add"
                delimiter=","
              >
                <TagsInputLabel>{t('form.scopes')}</TagsInputLabel>
                <TagsInputList>
                  {field.state.value.map((scope) => (
                    <TagsInputItem key={scope} value={scope}>
                      {scope}
                    </TagsInputItem>
                  ))}
                  <TagsInputInput placeholder={t('form.scopesPlaceholder')} />
                </TagsInputList>
              </TagsInput>
              <FieldDescription>{t('form.scopesHint')}</FieldDescription>
            </Field>
          )}
        </form.Field>
        <ResponseMappingFields form={form} />
      </>
    );
  },
});

/** Where the provider's answer holds each thing about a person, and whether its email is trusted. */
const ResponseMappingFields = withForm({
  defaultValues: connectionValues(),
  render: function Render({ form }) {
    const { t } = useTranslation('sso');

    const mappingField = (
      name:
        | 'mappingRoot'
        | 'mappingSubject'
        | 'mappingEmail'
        | 'mappingName'
        | 'mappingPicture'
        | 'mappingGroups'
        | 'mappingErrorCode',
      label: string,
      hint: string,
      placeholder: string,
      mandatory = false,
    ) => (
      <form.AppField
        name={name}
        validators={mandatory ? required(t('form.required')) : undefined}
      >
        {(f) => (
          <f.TextField
            label={label}
            description={hint}
            placeholder={placeholder}
          />
        )}
      </form.AppField>
    );

    return (
      <>
        <h3 className="mt-2 text-sm font-medium">{t('form.mappingTitle')}</h3>
        <p className="text-xs text-muted-foreground">{t('form.mappingHint')}</p>
        {mappingField(
          'mappingRoot',
          t('form.mappingRoot'),
          t('form.mappingRootHint'),
          'data',
        )}
        {mappingField(
          'mappingSubject',
          t('form.mappingSubject'),
          t('form.mappingSubjectHint'),
          'data.open_id',
          true,
        )}
        {mappingField(
          'mappingEmail',
          t('form.mappingEmail'),
          t('form.mappingEmailHint'),
          'email',
        )}
        {mappingField(
          'mappingName',
          t('form.mappingName'),
          t('form.mappingNameHint'),
          'name',
        )}
        {mappingField(
          'mappingPicture',
          t('form.mappingPicture'),
          t('form.mappingPictureHint'),
          'avatar_url',
        )}
        {mappingField(
          'mappingGroups',
          t('form.mappingGroups'),
          t('form.mappingGroupsHint'),
          'groups',
        )}
        {mappingField(
          'mappingErrorCode',
          t('form.mappingErrorCode'),
          t('form.mappingErrorCodeHint'),
          'code',
        )}
        <form.AppField name="emailTrust">
          {(f) => (
            <f.SelectField
              label={t('form.emailTrust')}
              description={t('form.emailTrustHint')}
              options={(
                ['never', 'field', 'verified-domains'] as EmailTrust[]
              ).map((mode) => ({
                value: mode,
                label: t(`emailTrust.${mode}`),
              }))}
            />
          )}
        </form.AppField>
        <form.Subscribe selector={(state) => state.values.emailTrust}>
          {(trust) => (
            <>
              <p className="text-xs text-muted-foreground">
                {t(`emailTrust.${trust}Explain`)}
              </p>
              {trust === 'field' && (
                <form.AppField
                  name="emailVerifiedPath"
                  validators={required(t('form.required'))}
                >
                  {(f) => (
                    <f.TextField
                      label={t('form.emailVerifiedPath')}
                      description={t('form.emailVerifiedPathHint')}
                      placeholder="email_verified"
                    />
                  )}
                </form.AppField>
              )}
            </>
          )}
        </form.Subscribe>
      </>
    );
  },
});
