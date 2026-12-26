import {
  unwrap,
  type GetResponse,
  type paths,
} from '@nestjs-monorepo/api-client';
import {
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { api } from '@/lib/api';
import { settingsQuery } from '@/features/settings/settings';

/** A runtime form (apps/api/src/modules/forms/README.md), as lists show it. */
/** A form's definition: sections of typed fields. */
export type FormDefinition = GetResponse<'/v1/forms/{id}/draft'>['definition'];
export type FormSection = FormDefinition['sections'][number];
export type FormField = FormSection['fields'][number];
export type FieldType = FormField['type'];
/** A field of a repeatable group: no group in it, no conditions. */
export type GroupField = NonNullable<FormField['fields']>[number];
type CreateForm = NonNullable<
  paths['/v1/forms']['post']['requestBody']
>['content']['application/json'];

/** The field types, in the order the builder offers them. */
export const FIELD_TYPES: readonly FieldType[] = [
  'text',
  'textarea',
  'email',
  'url',
  'integer',
  'decimal',
  'date',
  'checkbox',
  'select',
  'radio',
  'multiSelect',
  'group',
];
/** The types whose answer is one of `options` (or several, multiSelect). */
export const CHOICE_TYPES: readonly FieldType[] = [
  'select',
  'radio',
  'multiSelect',
];

/** Every forms query starts with this key (one invalidation covers all). */
const formsKey = ['forms'] as const;

/** `forms.enabled`: a public setting, so every signed-in user can read it. */
export const formsEnabledQuery = queryOptions({
  ...settingsQuery,
  staleTime: 5 * 60_000,
  meta: { errorToast: false },
  select: (items) =>
    items.find((s) => s.key === 'forms.enabled')?.value === true,
});

/** The forms, newest first, cursor pages; `name`: those whose name contains it. */
export const formsQuery = (name: string) =>
  infiniteQueryOptions({
    queryKey: [...formsKey, 'list', name],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/v1/forms', {
          params: {
            query: {
              limit: 50,
              ...(name && { 'name.contains': name }),
              ...(pageParam && { cursor: pageParam }),
            },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
  });

export const formQuery = (id: string) =>
  queryOptions({
    queryKey: [...formsKey, id],
    queryFn: () =>
      unwrap(api.GET('/v1/forms/{id}', { params: { path: { id } } })),
  });

export const draftQuery = (id: string) =>
  queryOptions({
    queryKey: [...formsKey, id, 'draft'],
    queryFn: () =>
      unwrap(api.GET('/v1/forms/{id}/draft', { params: { path: { id } } })),
  });

export const publishedQuery = (id: string) =>
  queryOptions({
    queryKey: [...formsKey, id, 'published'],
    queryFn: () =>
      unwrap(api.GET('/v1/forms/{id}/published', { params: { path: { id } } })),
  });

/** The option sources an editor may give a choice field (apps/api/src/modules/forms/README.md, "Option sources"). */
export const optionSourcesQuery = queryOptions({
  queryKey: [...formsKey, 'option-sources'],
  queryFn: () => unwrap(api.GET('/v1/forms/option-sources')),
  staleTime: 5 * 60_000,
});

/** A published sourced field's choices, narrowed by `q`: the server's, filtered to the person. */
export const sourceOptionsQuery = (id: string, key: string, q: string) =>
  queryOptions({
    queryKey: [...formsKey, id, 'options', key, q],
    queryFn: () =>
      unwrap(
        api.GET('/v1/forms/{id}/options/{key}', {
          params: { path: { id, key }, query: q ? { q } : {} },
        }),
      ),
    staleTime: 60_000,
    meta: { errorToast: false },
  });

export const submissionsQuery = (formId: string) =>
  infiniteQueryOptions({
    queryKey: [...formsKey, formId, 'submissions'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/v1/forms/{formId}/submissions', {
          params: {
            path: { formId },
            query: { limit: 50, ...(pageParam && { cursor: pageParam }) },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

function useRefresh() {
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: formsKey });
}

/** Errors are the dialog's or the builder's: no global toast. */
export function useCreateForm() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (body: CreateForm) => unwrap(api.POST('/v1/forms', { body })),
    onSuccess: refresh,
    meta: { errorToast: false },
  });
}

export function useSaveDraft(id: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (body: { revision: number; definition: FormDefinition }) =>
      unwrap(
        api.PUT('/v1/forms/{id}/draft', { params: { path: { id } }, body }),
      ),
    onSuccess: refresh,
    meta: { errorToast: false },
  });
}

export function usePublish(id: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (revision: number) =>
      unwrap(
        api.POST('/v1/forms/{id}/publish', {
          params: { path: { id } },
          body: { revision },
        }),
      ),
    onSuccess: refresh,
    meta: { errorToast: false },
  });
}

/** Answers to a published version (the client sends the Idempotency-Key itself). */
export function useSubmit(formId: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (body: {
      versionId: string;
      answers: Record<string, unknown>;
    }) =>
      unwrap(
        api.POST('/v1/forms/{formId}/submissions', {
          params: { path: { formId } },
          body,
        }),
      ),
    onSuccess: refresh,
    meta: { errorToast: false },
  });
}

/** A form's public links (apps/api/src/modules/forms/README.md, "Public forms"), for its editors. */
export const publicLinksQuery = (id: string) =>
  queryOptions({
    queryKey: [...formsKey, id, 'public-links'],
    queryFn: () =>
      unwrap(
        api.GET('/v1/forms/{id}/public-links', { params: { path: { id } } }),
      ),
  });

/** A new public link: its URL comes back this once. */
export function useCreatePublicLink(id: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (body: { expiresAt?: string; maxSubmissions?: number }) =>
      unwrap(
        api.POST('/v1/forms/{id}/public-links', {
          params: { path: { id } },
          body,
        }),
      ),
    onSuccess: refresh,
    meta: { errorToast: false },
  });
}

export function useRevokePublicLink(id: string) {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (linkId: string) =>
      unwrap(
        api.POST('/v1/forms/{id}/public-links/{linkId}/revoke', {
          params: { path: { id, linkId } },
        }),
      ),
    onSuccess: refresh,
  });
}

/** A problem's field errors (`errors[]`: dotted paths), by path. */
export function errorsByPath(error: unknown): Record<string, string> {
  const errors = (error as { errors?: { path: string; message: string }[] })
    ?.errors;
  return Object.fromEntries((errors ?? []).map((e) => [e.path, e.message]));
}
