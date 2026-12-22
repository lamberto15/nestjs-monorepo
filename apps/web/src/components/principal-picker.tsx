import { isApiError } from '@nestjs-monorepo/api-client';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SearchCombobox } from '@/components/search-combobox';
import {
  principalLabel,
  principalSearchQuery,
  type Principal,
  type PrincipalKind,
} from '@/lib/principals';

/**
 * Picks a user or an API client by searching the tenant's principals
 * (`GET /v1/access/principals?q=`) as one types: Dice UI's combobox, the
 * search done by the API (`manualFiltering`). The value is the principal's
 * `key` (`user:<id>`, a setting's `scopeId`) or, with `by="id"`, its id.
 */
export function PrincipalPicker(props: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string, principal: Principal | undefined) => void;
  /** Only users, or only API clients. */
  kind?: PrincipalKind;
  /** Leave out deactivated users and revoked clients. */
  active?: boolean;
  /** What the value is: the key (default) or the id. */
  by?: 'key' | 'id';
  /** Ids or keys not offered (yourself). */
  exclude?: readonly string[];
  /** The current value's name, once the caller knows it. */
  initialLabel?: string;
  placeholder?: string;
  invalid?: boolean;
  /** The ids of the hint and the error the caller shows beside it (`useDescribedBy`). */
  describedBy?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const by = props.by ?? 'key';
  const [term, setTerm] = useState('');
  const found = useQuery({
    ...principalSearchQuery({
      q: term,
      kind: props.kind,
      active: props.active,
    }),
    retry: false,
    meta: { errorToast: false },
  });
  const forbidden = isApiError(found.error) && found.error.status === 403;
  const items = (found.data ?? []).filter(
    (principal) =>
      !props.exclude?.includes(principal.id) &&
      !props.exclude?.includes(principal.key),
  );
  const empty = forbidden
    ? t('principals.forbidden')
    : found.isError
      ? t('principals.failed')
      : found.isFetching
        ? t('principals.searching')
        : t('principals.none');

  return (
    <SearchCombobox
      id={props.id}
      label={props.label}
      value={props.value}
      onChange={(value) =>
        props.onChange(
          value,
          items.find((principal) => principal[by] === value),
        )
      }
      onSearch={setTerm}
      items={items.map((principal) => ({
        value: principal[by],
        name: principalLabel(principal),
        note: principal.kind === 'client' ? t('principals.client') : undefined,
      }))}
      empty={empty}
      initialLabel={props.initialLabel}
      placeholder={props.placeholder ?? t('principals.placeholder')}
      invalid={props.invalid}
      describedBy={props.describedBy}
      disabled={props.disabled}
    />
  );
}
