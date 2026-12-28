import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@nestjs-monorepo/ui/components/dialog';
import {
  Field,
  FieldDescription,
  FieldLabel,
} from '@nestjs-monorepo/ui/components/field';
import { Input } from '@nestjs-monorepo/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@nestjs-monorepo/ui/components/select';
import { Switch } from '@nestjs-monorepo/ui/components/switch';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ConfirmButton } from '@/components/confirm-button';
import { useDebouncedCallback } from '@/hooks/use-debounced-callback';
import { useDateTimeFormat } from '@/lib/date-time';
import { errorMessage } from '@/lib/errors';
import { useDescribedBy, useStaleDraftSession } from '@/lib/form';
import { unitOptions, unitRefsQuery } from '@/lib/list-refs';
import { useWritesPaused } from '@/lib/mode';
import { useUnitNames } from '@/lib/people';
import {
  retentionUnitPreviewQuery,
  retentionUnitsQuery,
  useRemoveUnitRetention,
  useSetUnitRetention,
  type RetentionRule,
  type RetentionUnitRule,
} from './api';

/**
 * A rule's units with their own choice (`supportsUnits`). Each covers the
 * unit itself, not its sub-units; the tenant's choice covers the rest.
 */
export function UnitRules({ rule }: { rule: RetentionRule }) {
  const { t } = useTranslation('retention');
  const formatDateTime = useDateTimeFormat();
  const paused = useWritesPaused();
  const overrides = useQuery({
    ...retentionUnitsQuery(rule.name),
    meta: { errorToast: false },
  });
  const items = overrides.data?.items ?? [];
  const names = useUnitNames(items.map((item) => item.unitId));
  const remove = useRemoveUnitRetention(rule.name);
  // The unit being edited; null: a new one.
  const [editing, setEditing] = useState<RetentionUnitRule | null>();

  return (
    <section
      aria-label={t('units.title', { name: rule.label })}
      className="flex flex-col gap-3 border-t pt-4"
    >
      <h3 className="text-sm font-medium">
        {t('units.title', { name: rule.label })}
      </h3>
      {overrides.isError && (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(overrides.error)}
        </p>
      )}
      {items.length > 0 && (
        <p className="text-sm text-muted-foreground">
          {t('units.reach', { count: items.length })}
          {!rule.enabled && items.some((item) => item.enabled) && (
            <> {t('units.stillRuns')}</>
          )}
        </p>
      )}
      {overrides.isSuccess && items.length === 0 && (
        <p className="text-sm text-muted-foreground">{t('units.none')}</p>
      )}
      <ul className="flex flex-col gap-2">
        {items.map((item) => {
          const unit = names.name(item.unitId);
          return (
            <li key={item.unitId} className="flex items-center gap-2 text-sm">
              <div className="mr-auto">
                <p>{unit}</p>
                <p className="text-muted-foreground">
                  {item.enabled
                    ? t('units.keeps', { count: item.days })
                    : t('units.spared')}{' '}
                  {item.lastRunAt
                    ? t('lastRun', {
                        at: formatDateTime(item.lastRunAt),
                        n: item.lastCount ?? 0,
                      })
                    : t('neverRun')}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={paused}
                aria-label={t('units.editOf', { unit })}
                onClick={() => setEditing(item)}
              >
                {t('units.edit')}
              </Button>
              <ConfirmButton
                variant="ghost"
                size="sm"
                label={t('units.removeOf', { unit })}
                title={t('units.removeOf', { unit })}
                description={t('units.removeHelp')}
                confirm={t('units.remove')}
                onConfirm={async () => {
                  await remove.mutateAsync(item.unitId);
                  toast.success(t('units.removed', { unit }));
                }}
              >
                {t('units.remove')}
              </ConfirmButton>
            </li>
          );
        })}
      </ul>
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={paused || !overrides.isSuccess}
          onClick={() => setEditing(null)}
        >
          {t('units.add')}
        </Button>
      </div>
      <Dialog
        open={editing !== undefined}
        onOpenChange={(open) => !open && setEditing(undefined)}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editing
                ? t('units.editOf', { unit: names.name(editing.unitId) })
                : t('units.add')}
            </DialogTitle>
            <DialogDescription>{t('units.help')}</DialogDescription>
          </DialogHeader>
          {editing !== undefined && (
            <UnitRuleForm
              rule={rule}
              current={editing}
              taken={items.map((item) => item.unitId)}
              onSaved={() => setEditing(undefined)}
            />
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function UnitRuleForm({
  rule,
  current,
  taken,
  onSaved,
}: {
  rule: RetentionRule;
  current: RetentionUnitRule | null;
  taken: string[];
  onSaved: () => void;
}) {
  const { t } = useTranslation('retention');
  const save = useSetUnitRetention(rule.name);
  const staleDraftSession = useStaleDraftSession();
  const paused = useWritesPaused();
  const units = useQuery({ ...unitRefsQuery, enabled: !current });
  const options = unitOptions(units.data ?? []).filter(
    (option) => !taken.includes(option.value),
  );
  const [unitId, setUnitId] = useState(current?.unitId ?? '');
  const [enabled, setEnabled] = useState(current?.enabled ?? true);
  const [days, setDays] = useState(String(current?.days ?? rule.days));
  const [error, setError] = useState<string>();
  // The days the preview asks about: not every keystroke.
  const [settled, setSettled] = useState(days);
  const settle = useDebouncedCallback(setSettled, 300);
  const parsed = Number(days);
  const valid = Number.isInteger(parsed) && parsed >= rule.minDays;
  const id = `retention-${rule.name}-unit`;
  const { descriptionId, errorId, describedBy } = useDescribedBy(true, !!error);

  async function onSubmit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (staleDraftSession()) return;
    if (!unitId) {
      setError(t('units.pick'));
      return;
    }
    if (!valid) {
      setError(t('minDays', { n: rule.minDays }));
      return;
    }
    setError(undefined);
    try {
      await save.mutateAsync({ unitId, change: { enabled, days: parsed } });
      toast.success(t('saved', { name: rule.label }));
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={onSubmit} noValidate>
      {!current && (
        <Field>
          <FieldLabel htmlFor={`${id}-id`}>{t('units.unit')}</FieldLabel>
          <Select
            items={options}
            value={unitId || null}
            onValueChange={(value) => setUnitId(value ?? '')}
          >
            <SelectTrigger id={`${id}-id`} className="w-full">
              <SelectValue placeholder={t('units.pick')} />
            </SelectTrigger>
            <SelectContent>
              {options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {units.isError && (
            <p role="alert" className="text-sm text-destructive">
              {errorMessage(units.error)}
            </p>
          )}
        </Field>
      )}
      <Field orientation="horizontal">
        <Switch
          id={`${id}-enabled`}
          checked={enabled}
          onCheckedChange={setEnabled}
        />
        <FieldLabel htmlFor={`${id}-enabled`}>
          {enabled ? t('units.on') : t('units.off')}
        </FieldLabel>
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-days`}>{t('units.days')}</FieldLabel>
        <Input
          id={`${id}-days`}
          type="number"
          inputMode="numeric"
          min={rule.minDays}
          max={36500}
          value={days}
          onChange={(event) => {
            setDays(event.target.value);
            settle(event.target.value);
          }}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
        />
        <FieldDescription id={descriptionId}>
          {t('daysHelp', { min: rule.minDays, def: rule.defaultDays })}
        </FieldDescription>
      </Field>
      {enabled && unitId && valid && (
        <Preview
          rule={rule}
          unitId={unitId}
          days={parsed}
          stale={settled !== days}
        />
      )}
      {error && (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div>
        <Button type="submit" disabled={paused || save.isPending}>
          {t('save')}
        </Button>
      </div>
    </form>
  );
}

function Preview({
  rule,
  unitId,
  days,
  stale,
}: {
  rule: RetentionRule;
  unitId: string;
  days: number;
  stale: boolean;
}) {
  const { t } = useTranslation('retention');
  const preview = useQuery({
    ...retentionUnitPreviewQuery(rule.name, unitId, days),
    enabled: !stale,
    meta: { errorToast: false },
  });
  return (
    <div role="status" className="text-sm text-muted-foreground">
      {stale || preview.isPending ? (
        <p>{t('units.counting')}</p>
      ) : preview.isError ? (
        <p>{errorMessage(preview.error)}</p>
      ) : (
        <>
          <p>{t(`units.due.${rule.action}`, { count: preview.data.due })}</p>
          {preview.data.held > 0 && (
            <p>{t('units.held', { count: preview.data.held })}</p>
          )}
          {preview.data.referenced > 0 && (
            <p>{t('referenced', { count: preview.data.referenced })}</p>
          )}
        </>
      )}
    </div>
  );
}
