import {
  unwrap,
  type GetResponse,
  type paths,
} from '@nestjs-monorepo/api-client';
import {
  queryOptions,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { api } from '@/lib/api';

/** A saved credential, never its secrets (apps/api/src/modules/provider-credentials/README.md). */
export type Credential =
  GetResponse<'/v1/provider-credentials'>['items'][number];
/** A provider a module declared, and what its form asks. */
export type Provider =
  GetResponse<'/v1/provider-credentials/providers'>['items'][number];

type JsonBody<T> = T extends {
  requestBody: { content: { 'application/json': infer B } };
}
  ? B
  : never;
type CreateBody = JsonBody<paths['/v1/provider-credentials']['post']>;
type UpdateBody = JsonBody<paths['/v1/provider-credentials/{id}']['patch']>;

const key = ['provider-credentials'] as const;

// Declared in code, and a tenant's own: a handful of each, one page.
export const providersQuery = queryOptions({
  queryKey: [...key, 'providers'],
  queryFn: () => unwrap(api.GET('/v1/provider-credentials/providers')),
});

export const credentialsQuery = queryOptions({
  queryKey: [...key, 'list'],
  queryFn: () => unwrap(api.GET('/v1/provider-credentials')),
});

function useRefresh() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: key });
}

// Every write needs a recent sign-in: a 403 `reauthentication_required` is
// answered by the re-authenticate dialog and retried (lib/api.ts).

/** Saves a new credential, or changes the one of `id`. The dialog shows the refusals. */
export function useSaveCredential() {
  const refresh = useRefresh();
  return useMutation({
    meta: { errorToast: false },
    // What was typed holds the keys: forgotten once sent, not kept five minutes.
    gcTime: 0,
    mutationFn: (
      input: { id: string; changes: UpdateBody } | { create: CreateBody },
    ) =>
      'create' in input
        ? unwrap(api.POST('/v1/provider-credentials', { body: input.create }))
        : unwrap(
            api.PATCH('/v1/provider-credentials/{id}', {
              params: { path: { id: input.id } },
              body: input.changes,
            }),
          ),
    onSuccess: refresh,
  });
}

/** Asks the provider again; the answer is on the credential. */
export function useTestCredential() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(
        api.POST('/v1/provider-credentials/{id}/test', {
          params: { path: { id } },
        }),
      ),
    onSuccess: refresh,
  });
}

export function useRemoveCredential() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(
        api.DELETE('/v1/provider-credentials/{id}', {
          params: { path: { id } },
        }),
      ),
    onSuccess: refresh,
  });
}

/** What a kind goes through: in the tenant, or in one unit; null: none of its own. */
export function useSetDefault() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (input: {
      kind: string;
      credentialId: string | null;
      unitId?: string;
    }) =>
      unwrap(
        api.PUT('/v1/provider-credentials/defaults/{kind}', {
          params: { path: { kind: input.kind } },
          body: { credentialId: input.credentialId, unitId: input.unitId },
        }),
      ),
    onSuccess: refresh,
  });
}
