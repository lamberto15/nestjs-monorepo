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

/** A declared rule and the tenant's choice for it (apps/api/src/modules/retention/README.md). */
export type RetentionRule = GetResponse<'/v1/retention/rules'>['items'][number];
export type RetentionChange = NonNullable<
  paths['/v1/retention/rules/{name}']['put']['requestBody']
>['content']['application/json'];

// The rules are declared in code: a handful, one page.
export const retentionRulesQuery = queryOptions({
  queryKey: ['retention', 'rules'],
  queryFn: () => unwrap(api.GET('/v1/retention/rules')),
});

/** What a run of the rule would take now, and what it would leave. */
export const retentionPreviewQuery = (name: string) =>
  queryOptions({
    queryKey: ['retention', 'preview', name],
    queryFn: () =>
      unwrap(
        api.GET('/v1/retention/rules/{name}/preview', {
          params: { path: { name } },
        }),
      ),
  });

export function useSetRetention() {
  const queryClient = useQueryClient();
  return useMutation({
    // The card shows the refusal (days below the minimum is a 400).
    meta: { errorToast: false },
    mutationFn: (input: { name: string; change: RetentionChange }) =>
      unwrap(
        api.PUT('/v1/retention/rules/{name}', {
          params: { path: { name: input.name } },
          body: input.change,
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['retention'] }),
  });
}

/** A unit's own choice for a rule with `supportsUnits`. */
export type RetentionUnitRule =
  GetResponse<'/v1/retention/rules/{name}/units'>['items'][number];

export const retentionUnitsQuery = (name: string) =>
  queryOptions({
    queryKey: ['retention', 'units', name],
    queryFn: () =>
      unwrap(
        api.GET('/v1/retention/rules/{name}/units', {
          params: { path: { name } },
        }),
      ),
  });

/** What a run would take in one unit with these days, before they are saved. */
export const retentionUnitPreviewQuery = (
  name: string,
  unitId: string,
  days: number,
) =>
  queryOptions({
    queryKey: ['retention', 'preview', name, unitId, days],
    queryFn: () =>
      unwrap(
        api.GET('/v1/retention/rules/{name}/preview', {
          params: { path: { name }, query: { unitId, days } },
        }),
      ),
  });

export function useSetUnitRetention(name: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (input: { unitId: string; change: RetentionChange }) =>
      unwrap(
        api.PUT('/v1/retention/rules/{name}/units/{unitId}', {
          params: { path: { name, unitId: input.unitId } },
          body: input.change,
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['retention'] }),
  });
}

export function useRemoveUnitRetention(name: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (unitId: string) =>
      unwrap(
        api.DELETE('/v1/retention/rules/{name}/units/{unitId}', {
          params: { path: { name, unitId } },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['retention'] }),
  });
}
