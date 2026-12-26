import type { ItemOf } from '@nestjs-monorepo/api-client';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { FilterOption } from '@/lib/data-table-types';
import { refsKey, unitOptions } from '@/lib/list-refs';

/** What a form asks and sends of a new record's unit. */
interface UnitChoice {
  /** The units to choose from: none when there is no choice. */
  options: FilterOption[];
  /** One of them must be chosen. */
  required: boolean;
  /** The one unit the user may create it in: sent without asking. */
  only?: string;
}

const NO_CHOICE: UnitChoice = { options: [], required: false };

/**
 * The unit of a new `subject` record (`unit: 'fromRequest'`,
 * apps/api/src/modules/records/README.md), for its form: a choice among the
 * units where the user may create one. Someone limited to some units names
 * one; anyone else may leave it out, and the API then takes their own unit
 * if they are in exactly one. Until the units are read, or where they can't
 * be, nothing is asked: the API decides. `on`: a new record, not an edit.
 * @public Used by a generated feature's pages (web-feature/templates.js).
 */
export function useCreateUnit(subject: string, on: boolean): UnitChoice {
  const { data } = useQuery({
    queryKey: [...refsKey, 'units', 'creates', subject],
    queryFn: async () => {
      const units: ItemOf<'/v1/organizational-units'>[] = [];
      let limited = false;
      for await (const page of api.pages('/v1/organizational-units', {
        creates: subject,
        limit: 100,
      })) {
        units.push(...page.items);
        limited = page.limited ?? false;
      }
      return { options: unitOptions(units), limited };
    },
    enabled: on,
    retry: false,
    meta: { errorToast: false },
  });
  if (!on || !data) return NO_CHOICE;
  const { options, limited } = data;
  return options.length > 1
    ? { options, required: limited }
    : { ...NO_CHOICE, only: limited ? options[0]?.value : undefined };
}
