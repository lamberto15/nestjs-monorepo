import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@nestjs-monorepo/ui/components/dialog';
import {
  Field,
  FieldGroup,
  FieldLabel,
} from '@nestjs-monorepo/ui/components/field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@nestjs-monorepo/ui/components/select';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { applyFieldErrors, errorMessage } from '@/lib/errors';
import { FormAlert, useAppForm } from '@/lib/form';
import { useSaveCredential, type Credential, type Provider } from './queries';

/** A provider's field in the form: its own names, so one called `name` is not the credential's. */
const inForm = (field: string) => `field_${field}`;

/** Adds a credential, or renames one and replaces its keys. */
export function CredentialDialog(props: {
  /** The one to change; none: a new one. */
  credential?: Credential;
  /** Those of the kind it is for. */
  providers: Provider[];
  /** None of the kind is saved yet: this one becomes the default. */
  first: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation('provider-credentials');
  const { credential, providers } = props;
  const selectId = useId();
  const [chosen, setChosen] = useState(
    credential?.provider ??
      (providers.length === 1 ? providers[0]!.key : undefined),
  );
  const provider = providers.find((one) => one.key === chosen);
  const options = providers.map((one) => ({
    value: one.key,
    label: one.label,
  }));

  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {credential
              ? t('editOf', { name: credential.name })
              : t('form.createTitle')}
          </DialogTitle>
          <DialogDescription>{t('form.description')}</DialogDescription>
        </DialogHeader>
        {!credential && (
          <Field>
            <FieldLabel htmlFor={selectId}>{t('form.provider')}</FieldLabel>
            <Select
              items={options}
              value={chosen ?? null}
              onValueChange={(value) => setChosen(value ?? undefined)}
            >
              <SelectTrigger id={selectId} className="w-full">
                <SelectValue placeholder={t('form.pickProvider')} />
              </SelectTrigger>
              <SelectContent>
                {options.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        )}
        {(provider || credential) && (
          <CredentialForm
            // Another provider asks for other fields.
            key={chosen}
            credential={credential}
            provider={provider}
            first={props.first}
            onClose={props.onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function CredentialForm(props: {
  credential?: Credential;
  /** None: no module declares it any more, so only the name can change. */
  provider?: Provider;
  first: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation('provider-credentials');
  const { credential, provider } = props;
  const save = useSaveCredential();
  const [error, setError] = useState<string>();
  // The keys saved are never shown: a change of any field asks for them all again.
  const [replacing, setReplacing] = useState(!credential);
  const fields = (replacing && provider?.fields) || [];
  const defaultValues: Record<string, string> = {
    name: credential?.name ?? '',
  };
  for (const field of provider?.fields ?? []) {
    defaultValues[inForm(field.name)] = credential?.fields[field.name] ?? '';
  }

  const form = useAppForm({
    defaultValues,
    onSubmit: async ({ value }) => {
      setError(undefined);
      const name = value.name!.trim();
      const typed = Object.fromEntries(
        fields.flatMap((field) => {
          const text = value[inForm(field.name)] ?? '';
          return text ? [[field.name, text]] : [];
        }),
      );
      try {
        const saved = await save.mutateAsync(
          credential
            ? {
                id: credential.id,
                changes: { name, ...(replacing && { fields: typed }) },
              }
            : {
                create: {
                  kind: provider!.kind,
                  provider: provider!.key,
                  name,
                  fields: typed,
                },
              },
        );
        const said = saved.isDefault ? 'form.savedDefault' : 'form.saved';
        toast.success(t(credential ? 'form.updated' : said, { name }));
        props.onClose();
      } catch (caught) {
        const aliases = Object.fromEntries(
          fields.map(({ name: field }) => [`fields.${field}`, inForm(field)]),
        );
        if (!applyFieldErrors(form, caught, aliases)) {
          setError(errorMessage(caught));
        }
      }
    },
  });
  const required = {
    onSubmit: ({ value }: { value: string }) =>
      value.trim() ? undefined : { message: t('form.required') },
  };

  return (
    <form
      noValidate
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        void form.handleSubmit();
      }}
    >
      <FieldGroup>
        <FormAlert message={error} />
        <form.AppField name="name" validators={required}>
          {(f) => (
            <f.TextField
              label={t('form.name')}
              description={t('form.nameHelp')}
              autoFocus
            />
          )}
        </form.AppField>
        {fields.map((field) => (
          <form.AppField
            key={field.name}
            name={inForm(field.name)}
            validators={field.required ? required : undefined}
          >
            {(f) =>
              field.options ? (
                <f.SelectField
                  label={field.title}
                  description={field.description}
                  options={field.options.map((value) => ({
                    value,
                    label: value,
                  }))}
                />
              ) : (
                <f.TextField
                  label={field.title}
                  description={field.description}
                  type={field.secret ? 'password' : 'text'}
                  // Not the reader's own password, which a browser would offer.
                  autoComplete={field.secret ? 'new-password' : 'off'}
                />
              )
            }
          </form.AppField>
        ))}
        {!replacing && provider && (
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setReplacing(true)}
            >
              {t('form.replace')}
            </Button>
          </div>
        )}
        {replacing && provider && (
          <p className="text-sm text-muted-foreground">
            {provider.checked
              ? t('form.checked', { provider: provider.label })
              : t('form.unchecked', { provider: provider.label })}
            {props.first && ` ${t('form.first')}`}
          </p>
        )}
      </FieldGroup>
      <DialogFooter className="mt-4">
        <Button type="button" variant="outline" onClick={props.onClose}>
          {t('form.cancel')}
        </Button>
        <form.AppForm>
          <form.SubmitButton>{t('form.save')}</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
