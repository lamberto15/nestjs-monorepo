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
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@nestjs-monorepo/ui/components/field';
import {
  keepPreviousData,
  queryOptions,
  useQuery,
} from '@tanstack/react-query';
import { unwrap } from '@nestjs-monorepo/api-client';
import { useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { SearchCombobox } from '@/components/search-combobox';
import { api } from '@/lib/api';
import { applyFieldErrors, errorMessage } from '@/lib/errors';
import { FormAlert, useAppForm, useDescribedBy } from '@/lib/form';
import { searchFilter } from '@/lib/list-query';
import { useAddExemption } from './queries';

/**
 * The active members whose name or address holds `search`, by address: the
 * first ones. Not PrincipalPicker: its route refuses who may only manage SSO.
 * The API decides who may be exempted (an administrator with two-factor when
 * it is on).
 */
const membersQuery = (search: string) => {
  const filter = searchFilter(['email', 'name'], search);
  return queryOptions({
    queryKey: ['sso', 'exemption-candidates', filter],
    queryFn: () =>
      unwrap(
        api.GET('/v1/access/users', {
          params: {
            query: { ...filter, active: 'true', limit: 20, sort: 'email' },
          },
        }),
      ),
    placeholderData: keepPreviousData,
    meta: { errorToast: false },
  });
};

/** Exempt a member from "SSO required" (apps/api/src/iam/sso/README.md, "SSO required"). */
export function ExemptionDialog(props: {
  /** Members already exempted: not offered again. */
  exempted: string[];
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('sso');
  const add = useAddExemption();
  const [error, setError] = useState<string>();
  const [name, setName] = useState('');

  const form = useAppForm({
    defaultValues: { userId: '', reason: '' },
    onSubmit: async ({ value }) => {
      setError(undefined);
      try {
        await add.mutateAsync({
          userId: value.userId,
          reason: value.reason.trim(),
        });
        toast.success(t('exemption.added', { name }));
        props.onOpenChange(false);
      } catch (caught) {
        if (!applyFieldErrors(form, caught)) {
          setError(errorMessage(caught));
        }
      }
    },
  });

  const required = (message: string) => ({
    onSubmit: ({ value }: { value: string }) =>
      value.trim() ? undefined : { message },
  });

  return (
    <Dialog open onOpenChange={props.onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('exemption.title')}</DialogTitle>
          <DialogDescription>{t('exemption.description')}</DialogDescription>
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
            <form.Field
              name="userId"
              validators={required(t('exemption.memberRequired'))}
            >
              {(f) => (
                <MemberField
                  value={f.state.value}
                  exempted={props.exempted}
                  errors={f.state.meta.errors}
                  onChange={(value, picked) => {
                    f.handleChange(value);
                    setName(picked);
                  }}
                />
              )}
            </form.Field>
            <form.AppField
              name="reason"
              validators={required(t('exemption.reasonRequired'))}
            >
              {(f) => (
                <f.TextField
                  label={t('exemption.reason')}
                  description={t('exemption.reasonHint')}
                />
              )}
            </form.AppField>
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
              <form.SubmitButton>{t('exemption.save')}</form.SubmitButton>
            </form.AppForm>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A member's picker, searched by the API; its error describes it (as lib/form.tsx's fields). */
function MemberField(props: {
  value: string;
  exempted: string[];
  errors: ComponentProps<typeof FieldError>['errors'];
  onChange: (value: string, name: string) => void;
}) {
  const { t } = useTranslation('sso');
  const [search, setSearch] = useState('');
  const members = useQuery(membersQuery(search));
  const invalid = Boolean(props.errors?.length);
  const { controlId, errorId, describedBy } = useDescribedBy(false, invalid);
  const items = (members.data?.items ?? [])
    .filter((member) => !props.exempted.includes(member.id))
    .map((member) => ({
      value: member.id,
      name: member.name ? `${member.name} (${member.email})` : member.email,
    }));
  return (
    <Field data-invalid={invalid}>
      <FieldLabel htmlFor={controlId}>{t('exemption.member')}</FieldLabel>
      <SearchCombobox
        id={controlId}
        label={t('exemption.member')}
        placeholder={t('common:principals.placeholder')}
        value={props.value}
        onChange={(value) =>
          props.onChange(
            value,
            items.find((item) => item.value === value)?.name ?? '',
          )
        }
        onSearch={setSearch}
        items={items}
        empty={
          members.isError
            ? t('common:principals.failed')
            : members.isFetching
              ? t('common:principals.searching')
              : t('common:principals.none')
        }
        invalid={invalid}
        describedBy={describedBy}
      />
      {invalid && <FieldError id={errorId} errors={props.errors} />}
    </Field>
  );
}
