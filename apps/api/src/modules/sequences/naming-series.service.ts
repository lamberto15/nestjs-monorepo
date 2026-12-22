import { TransactionHost } from '@nestjs-cls/transactional';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { databaseErrorKind } from '../../core/database/database-errors.js';
import type { DatabaseTransactions } from '../../core/database/database.js';
import type { ListQuery } from '../../core/http/list-query.js';
import { toPage } from '../../core/http/pagination.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import type { Principal } from '../../iam/auth/principal.js';
import { SettingsService } from '../settings/settings.service.js';
import {
  counterKey,
  type DateValues,
  dateValues,
  namesIn,
  type PartValues,
  parsePattern,
  PatternError,
  type PatternNames,
  type PatternPart,
  patternOf,
  printValue,
  renderPattern,
} from './naming-pattern.js';
import {
  type NamingContext,
  NamingSeriesRegistry,
  type NumberedSubject,
  type NumberingFieldKind,
} from './naming-series.registry.js';
import type {
  CreateNamingSeriesDto,
  NamingCounter,
  NamingSeriesView,
  PreviewNamingSeriesDto,
  SetNamingCounterDto,
  UpdateNamingSeriesDto,
} from './naming-series.schemas.js';
import type { NamingCondition, namingSeries } from './sequences.tables.js';
import { SequencesRepository } from './sequences.repository.js';
import { sequencesConfig } from './sequences.config.js';
import {
  NUMBERING_ABBREVIATION,
  NUMBERING_FISCAL_YEAR_START,
} from './sequences.settings.js';
import { SequencesService } from './sequences.service.js';

type Series = typeof namingSeries.$inferSelect;

/** What numbers a record: a series' pattern and date field, or the declared format's. */
type Format = Pick<Series, 'pattern' | 'dateField'>;

const invalid = (path: string, message: string) =>
  new BadRequestException({
    code: 'validation_failed',
    message: 'The request is invalid.',
    errors: [{ path, message }],
  });

/** A pattern's counter for a record at a moment: its key in `sequences`, and the declared format's counter it carries on. */
interface Counter {
  name: string;
  key: string;
  carryFrom?: string;
  render: (value: number) => string;
}

/** Which of some numbers records hold already: typed in, or imported. */
type HeldNumbers = (numbers: string[]) => Promise<string[]>;

/** The most numbers one query asks about: each is a parameter, and PostgreSQL takes 65,535. */
const MAX_ASKED = 10_000;

/**
 * The first value from `from` on whose number no record holds, asking for
 * ten times as many each time: past an import's 5,000 in five queries.
 */
async function firstFree(
  from: number,
  render: Counter['render'],
  held: HeldNumbers,
) {
  for (let count = 1; ; count = Math.min(count * 10, MAX_ASKED)) {
    const numbers = Array.from({ length: count }, (_, i) => render(from + i));
    const taken = new Set(await held(numbers));
    const free = numbers.findIndex((number) => !taken.has(number));
    if (free >= 0) return from + free;
    from += count;
  }
}

/**
 * How a counter is worked out. `strict`: for a record's number, a field or
 * variable printing nothing is a 400 at `path(field)`; otherwise (lists,
 * previews) it prints as `{field}`.
 */
interface CounterOptions {
  at: Date;
  values: Readonly<Record<string, unknown>>;
  strict?: { path: (name: string) => string };
}

/**
 * Naming series (Frappe's): the number formats a tenant's administrators
 * define per numbered subject (`INV-.YYYY.-.{customer}.-.#####`), one of
 * them the default; a record's create body may name another
 * (`namingSeriesId`), and a series with conditions numbers the records
 * they hold for (Frappe's Document Naming Rule). Without any, the format
 * declared in code numbers the subject, as before.
 *
 * A pattern prints dates (now's, or the record's date field's), variables
 * (FY, ABBR, and the ones features declare: sequences.module.ts) and the
 * record's own fields. The counters are SequencesService's, keyed by what
 * a pattern prints around its counter for the record (naming-pattern.ts):
 * gapless, locked in the write's transaction, restarting when a date part
 * changes, one per value of a field it prints. The declared format's
 * counter carries on into the series that prints the same, so taking it
 * over as a series never gives a number twice.
 */
@Injectable()
export class NamingSeriesService {
  constructor(
    private readonly repository: SequencesRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly registry: NamingSeriesRegistry,
    private readonly sequences: SequencesService,
    private readonly audit: AuditService,
    @Inject(sequencesConfig.KEY)
    private readonly config: ConfigType<typeof sequencesConfig>,
    private readonly settings: SettingsService,
    private readonly tenancy: Tenancy,
  ) {
    // ERPNext's two, as settings of the tenant's (sequences.settings.ts).
    registry.declare({
      name: 'FY',
      description:
        'The fiscal year of the date: 2026, or 2026-2027 when it starts after January (numbering.fiscalYearStart).',
      resolve: async ({ date }) => {
        const start = await this.settings.get(NUMBERING_FISCAL_YEAR_START);
        const year = Number(date.YYYY);
        if (start === 1) {
          return date.YYYY;
        }
        const first = Number(date.MM) >= start ? year : year - 1;
        return `${first}-${first + 1}`;
      },
    });
    registry.declare({
      name: 'ABBR',
      description:
        "The tenant's abbreviation (numbering.abbreviation), else its slug in capitals.",
      resolve: async () => {
        const abbreviation = await this.settings.get(NUMBERING_ABBREVIATION);
        if (abbreviation) {
          return abbreviation;
        }
        const tenantId = this.tenancy.current()?.tenantId;
        const tenant = tenantId ? await this.tenancy.find(tenantId) : undefined;
        return tenant?.slug.toUpperCase() ?? '';
      },
    });
  }

  /** The numbered subjects, with the format each has in code and the fields its series may read. */
  subjects() {
    return this.registry.all().map(({ subject, declared, fields = {} }) => ({
      subject,
      declaredPattern: patternOf(declared),
      fields: Object.entries(fields).map(([name, kind]) => ({ name, kind })),
    }));
  }

  /** The variables patterns may print. */
  variableList() {
    return this.registry
      .allVariables()
      .map(({ name, description }) => ({ name, description }));
  }

  /**
   * A new record's number, in its transaction, from its create body's
   * `values`: in `seriesId` (a 400 when it is no series of the subject),
   * else the first series by priority whose conditions hold for the
   * record, else the subject's default series, else the declared format.
   * A field or variable the pattern prints with no value is a 400.
   * `resolve`: the values of fields the body doesn't hold (a referenced
   * record's, `{company_code}`), asked for only those a series reads.
   * `held`: for a field people may also type in, the numbers to pass over.
   */
  async next(
    subject: string,
    {
      seriesId,
      values = {},
      at = new Date(),
      resolve,
      held,
    }: {
      seriesId?: string;
      values?: Readonly<Record<string, unknown>>;
      at?: Date;
      resolve?: ResolveValues;
      held?: HeldNumbers;
    } = {},
  ) {
    const numbered = this.numbered(subject);
    let known = values;
    const more = async (names: readonly string[]) =>
      (known = await withResolved(known, names, resolve));
    const series = seriesId
      ? await this.named(subject, seriesId)
      : await this.chosen(numbered, values, more);
    const format = series ?? {
      pattern: patternOf(numbered.declared),
      dateField: null,
    };
    await more([
      ...namesIn(parsePattern(format.pattern, this.names(numbered))).fields,
      ...(format.dateField ? [format.dateField] : []),
    ]);
    const counter = await this.counter(numbered, format, {
      at,
      values: known,
      strict: { path: (name) => name },
    });
    const value = held
      ? await this.takeFree(counter, held)
      : await this.sequences.take(counter.name, counter.key, {
          carryFrom: counter.carryFrom,
        });
    return { value, formatted: counter.render(value) };
  }

  /**
   * The counter's next value whose number no record holds. Looked for before
   * the counter is locked: an import may leave thousands of numbers ahead,
   * and every create of the series waits for that lock.
   */
  private async takeFree(
    { name, key, carryFrom, render }: Counter,
    held: HeldNumbers,
  ) {
    for (;;) {
      const last = await this.sequences.peek(name, key, { carryFrom });
      const free = await firstFree(last + 1, render, held);
      if (free > last + 1) {
        await this.sequences.setAtLeast(name, key, free - 1, { carryFrom });
      }
      const value = await this.sequences.take(name, key, { carryFrom });
      // Another create moved the counter meanwhile: this value wasn't looked at.
      if (value === free || !(await held([render(value)])).length) return value;
    }
  }

  /** A page of series, newest first unless the query sorts; each with the number it gives next. */
  async list(query: ListQuery) {
    const [rows, total] = await this.repository.seriesPage(query);
    const page = toPage(rows, query, total);
    return { ...page, items: await this.views(page.items) };
  }

  async findOne(id: string): Promise<NamingSeriesView> {
    const [view] = await this.views([await this.row(id)]);
    return view!;
  }

  /** A new series of a numbered subject; a 409 when the subject has the pattern. */
  async create(principal: Principal, dto: CreateNamingSeriesDto, ip?: string) {
    const numbered = this.registry.find(dto.subject);
    if (!numbered) {
      throw invalid(
        'subject',
        `"${dto.subject}" takes no number: one of ${this.registry
          .all()
          .map((known) => known.subject)
          .join(', ')}`,
      );
    }
    this.check(numbered, dto);
    const row = await this.txHost
      .withTransaction(async () => {
        // A subject's first series is its default: it takes over from the declared format.
        const isDefault =
          dto.isDefault === true ||
          !(await this.repository.hasSeries(dto.subject));
        if (isDefault) {
          await this.clearDefault(dto.subject);
        }
        const created = await this.repository.insertSeries({
          subject: dto.subject,
          pattern: dto.pattern,
          label: dto.label || null,
          isDefault,
          dateField: dto.dateField ?? null,
          conditions: dto.conditions ?? [],
          priority: dto.priority ?? 0,
        });
        await this.audit.record(principal, {
          action: 'namingSeries.created',
          targetType: 'namingSeries',
          targetId: created!.id,
          details: {
            subject: created!.subject,
            pattern: created!.pattern,
            isDefault: created!.isDefault,
          },
          ip,
        });
        return created!;
      })
      .catch((error: unknown) => {
        throw uniqueToConflict(error, this.taken(dto.subject, dto.pattern));
      });
    return this.findOne(row.id);
  }

  /** Changes a series' pattern, label, date field, conditions or priority, or makes it the default: only what is sent changes. */
  async update(
    principal: Principal,
    id: string,
    dto: UpdateNamingSeriesDto,
    ip?: string,
  ) {
    const series = await this.row(id);
    const values = Object.fromEntries(
      Object.entries(dto).filter(([, value]) => value !== undefined),
    ) as UpdateNamingSeriesDto;
    if (values.label === '') {
      values.label = null;
    }
    if (Object.keys(values).length === 0) {
      return this.findOne(id);
    }
    const numbered = this.registry.find(series.subject);
    if (numbered) {
      this.check(numbered, {
        pattern: values.pattern ?? series.pattern,
        dateField:
          values.dateField === undefined ? series.dateField : values.dateField,
        conditions: values.conditions ?? series.conditions,
      });
    }
    await this.txHost
      .withTransaction(async () => {
        if (values.isDefault) {
          await this.clearDefault(series.subject, id);
        }
        const updated = await this.repository.updateSeries(id, values);
        await this.audit.record(principal, {
          action: 'namingSeries.updated',
          targetType: 'namingSeries',
          targetId: id,
          details: {
            subject: series.subject,
            before: pick(series, Object.keys(values)),
            after: pick(updated!, Object.keys(values)),
          },
          ip,
        });
      })
      .catch((error: unknown) => {
        throw uniqueToConflict(
          error,
          this.taken(series.subject, values.pattern ?? series.pattern),
        );
      });
    return this.findOne(id);
  }

  /**
   * Deletes a series: the numbers it gave stay on their records, and its
   * counters stay (a series printing the same carries on from them). The
   * default's place goes to the oldest series left, or the declared format.
   */
  async remove(principal: Principal, id: string, ip?: string) {
    const series = await this.row(id);
    await this.txHost.withTransaction(async () => {
      await this.repository.deleteSeries(id);
      if (series.isDefault) {
        const oldest = await this.repository.oldestSeriesId(series.subject);
        if (oldest) {
          await this.repository.updateSeries(oldest, { isDefault: true });
        }
      }
      await this.audit.record(principal, {
        action: 'namingSeries.deleted',
        targetType: 'namingSeries',
        targetId: id,
        details: { subject: series.subject, pattern: series.pattern },
        ip,
      });
    });
  }

  /** A series' counter now: its key, the last value taken, the next number (the fields it prints as `{field}`). */
  async counterOf(id: string): Promise<NamingCounter> {
    const series = await this.row(id);
    return this.counterNow(this.numbered(series.subject), series, {});
  }

  /**
   * What a pattern would give now, before it is saved (the admin page's
   * preview), for a record with `values`: its fields left out print as
   * `{field}`.
   */
  async preview(dto: PreviewNamingSeriesDto): Promise<NamingCounter> {
    const numbered = this.registry.find(dto.subject);
    if (!numbered) {
      throw invalid('subject', `"${dto.subject}" takes no number.`);
    }
    this.check(numbered, { pattern: dto.pattern, dateField: dto.dateField });
    return this.counterNow(
      numbered,
      { pattern: dto.pattern, dateField: dto.dateField ?? null },
      dto.values ?? {},
    );
  }

  /**
   * Starts the series' counter at a value (now's key: this year's, this
   * month's…, and with fields in the pattern, the key of `values`): the
   * next record gets `current + 1`. A 409 below the last value taken,
   * since a number is never given twice. Audited
   * (`namingSeries.counterSet`, from → to).
   */
  async setCounter(
    principal: Principal,
    id: string,
    { current, values = {} }: SetNamingCounterDto,
    ip?: string,
  ) {
    const series = await this.row(id);
    const counter = await this.counter(this.numbered(series.subject), series, {
      at: new Date(),
      values,
      strict: { path: (name) => `values.${name}` },
    });
    await this.txHost.withTransaction(async () => {
      const { set, before } = await this.sequences.setAtLeast(
        counter.name,
        counter.key,
        current,
        { carryFrom: counter.carryFrom },
      );
      if (!set) {
        throw new ConflictException(
          `${counter.render(before)} is taken: the counter can't go below ${before}.`,
        );
      }
      await this.audit.record(principal, {
        action: 'namingSeries.counterSet',
        targetType: 'namingSeries',
        targetId: id,
        details: { key: counter.key, from: before, to: current },
        ip,
      });
    });
    return this.counterNow(this.numbered(series.subject), series, values);
  }

  private numbered(subject: string) {
    const numbered = this.registry.find(subject);
    if (!numbered) {
      throw new Error(
        `"${subject}" is not numbered: register it with NamingSeriesService.`,
      );
    }
    return numbered;
  }

  private async row(id: string): Promise<Series> {
    const series = await this.repository.findSeries(id);
    if (!series) {
      throw new NotFoundException(`Naming series ${id} not found.`);
    }
    return series;
  }

  /** The series a body names: a 400 when it is no series of the subject. */
  private async named(subject: string, seriesId: string) {
    const series = await this.repository.findSeriesOf(subject, seriesId);
    if (!series) {
      throw invalid(
        'namingSeriesId',
        `No ${subject} naming series ${seriesId}`,
      );
    }
    return series;
  }

  /**
   * The series for a record whose body names none: the first, by
   * priority (then the oldest), whose conditions all hold for it; else
   * the default. Undefined: the declared format.
   */
  private async chosen(
    numbered: NumberedSubject,
    values: Readonly<Record<string, unknown>>,
    more?: (
      names: readonly string[],
    ) => Promise<Readonly<Record<string, unknown>>>,
  ) {
    const rows = await this.repository.seriesOf(numbered.subject);
    const fields = numbered.fields ?? {};
    const conditioned = rows.filter((row) => row.conditions.length > 0);
    // The values conditions test that the body doesn't hold: read once, for all of them.
    const known = more
      ? await more(
          conditioned.flatMap((row) => row.conditions.map((c) => c.field)),
        )
      : values;
    return (
      conditioned.find((row) =>
        row.conditions.every((condition) =>
          holds(condition, fields[condition.field], known[condition.field]),
        ),
      ) ?? rows.find((row) => row.isDefault)
    );
  }

  /** Rows as the API shows them, each with its next number (one query for the counters). */
  private async views(rows: Series[]): Promise<NamingSeriesView[]> {
    const at = new Date();
    const counters = await Promise.all(
      rows.map((row) =>
        this.counter(
          // A series left by a feature since removed still lists.
          this.registry.find(row.subject) ?? {
            subject: row.subject,
            sequence:
              row.subject.charAt(0).toLowerCase() + row.subject.slice(1),
            declared: {},
          },
          row,
          { at, values: {} },
        ),
      ),
    );
    const values = await this.sequences.peekMany(counters);
    return rows.map((row, index) => ({
      id: row.id,
      subject: row.subject,
      pattern: row.pattern,
      label: row.label,
      isDefault: row.isDefault,
      dateField: row.dateField,
      conditions: row.conditions,
      priority: row.priority,
      example: counters[index]!.render(values[index]! + 1),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  private async counterNow(
    numbered: NumberedSubject,
    format: Format,
    values: Readonly<Record<string, unknown>>,
  ) {
    const counter = await this.counter(numbered, format, {
      at: new Date(),
      values,
    });
    const current = await this.sequences.peek(counter.name, counter.key, {
      carryFrom: counter.carryFrom,
    });
    return { key: counter.key, current, next: counter.render(current + 1) };
  }

  /** The names a subject's patterns may use: its fields (not booleans) and the variables. */
  private names(numbered: NumberedSubject): PatternNames {
    return {
      fields: new Set(
        Object.entries(numbered.fields ?? {})
          .filter(([, kind]) => kind !== 'boolean')
          .map(([name]) => name),
      ),
      variables: this.registry.variableNames(),
    };
  }

  /** A series' pattern, date field and conditions, checked against its subject: a 400 at the part that is wrong. */
  private check(
    numbered: NumberedSubject,
    {
      pattern,
      dateField,
      conditions = [],
    }: {
      pattern: string;
      dateField?: string | null;
      conditions?: NamingCondition[];
    },
  ) {
    try {
      parsePattern(pattern, this.names(numbered));
    } catch (error) {
      if (error instanceof PatternError) {
        throw invalid('pattern', error.message);
      }
      throw error;
    }
    const fields = numbered.fields ?? {};
    const of = (kinds: NumberingFieldKind[]) =>
      Object.entries(fields)
        .filter(([, kind]) => kinds.includes(kind))
        .map(([name]) => name);
    if (dateField) {
      const dates = of(['date', 'datetime']);
      if (!dates.includes(dateField)) {
        throw invalid(
          'dateField',
          `"${dateField}" is no date field of ${numbered.subject}: ${dates.join(', ') || 'it has none'}.`,
        );
      }
    }
    conditions.forEach((condition, index) => {
      const kind = fields[condition.field];
      if (!kind) {
        throw invalid(
          `conditions.${index}.field`,
          `"${condition.field}" is no field of ${numbered.subject}: ${Object.keys(fields).join(', ') || 'it has none'}.`,
        );
      }
      const type =
        kind === 'number'
          ? 'number'
          : kind === 'boolean'
            ? 'boolean'
            : 'string';
      if (typeof condition.value !== type) {
        throw invalid(
          `conditions.${index}.value`,
          `${condition.field} is a ${kind} field: the value is a ${type}.`,
        );
      }
      if (kind === 'boolean' && !['eq', 'ne'].includes(condition.op)) {
        throw invalid(
          `conditions.${index}.op`,
          `${condition.field} is a yes/no field: eq or ne.`,
        );
      }
    });
  }

  /**
   * A pattern's counter for a record at a moment. When it prints what the
   * declared format prints, it carries on from the declared format's
   * counter (its `sequences` scope from before naming series: `|<year>`,
   * or `|`).
   */
  private async counter(
    numbered: NumberedSubject,
    { pattern, dateField }: Format,
    { at, values, strict }: CounterOptions,
  ): Promise<Counter> {
    const parts = parsePattern(pattern, this.names(numbered));
    const when = this.dateOf(numbered, dateField, values) ?? at;
    const date = this.datesAt(when);
    const printedValues: PartValues = {
      date,
      fields: this.fieldsOf(numbered, parts, values, strict),
      variables: await this.variablesOf(
        parts,
        { subject: numbered.subject, at: when, date, values },
        strict,
      ),
    };
    const key = counterKey(parts, printedValues);
    const declaredKey = counterKey(parsePattern(patternOf(numbered.declared)), {
      date,
    });
    return {
      name: numbered.sequence,
      key,
      ...(key === declaredKey && {
        carryFrom: `|${numbered.declared.perYear ? date.YYYY : ''}`,
      }),
      render: (value) => renderPattern(parts, value, printedValues),
    };
  }

  /** The record's fields a pattern prints, as they print (a datetime as its date in the app's zone). */
  private fieldsOf(
    numbered: NumberedSubject,
    parts: PatternPart[],
    values: Readonly<Record<string, unknown>>,
    strict: CounterOptions['strict'],
  ) {
    const printed: Record<string, string> = {};
    for (const name of namesIn(parts).fields) {
      const raw = values[name];
      const value =
        numbered.fields?.[name] === 'datetime' && typeof raw === 'string'
          ? isoDate(this.datesAt(new Date(raw)))
          : printValue(raw);
      if (value !== undefined) {
        printed[name] = value;
      } else if (strict) {
        throw invalid(
          strict.path(name),
          `The number's format prints ${name}: the record needs a value of letters or digits.`,
        );
      }
    }
    return printed;
  }

  /** The variables a pattern prints, for the record; one that throws or prints nothing is a 400 when strict. */
  private async variablesOf(
    parts: PatternPart[],
    context: NamingContext,
    strict: CounterOptions['strict'],
  ) {
    const printed: Record<string, string> = {};
    for (const name of namesIn(parts).variables) {
      const variable = this.registry.variable(name)!;
      let value: string | undefined;
      try {
        value = printValue(await variable.resolve(context));
      } catch (error) {
        if (strict) {
          throw error;
        }
      }
      if (value !== undefined) {
        printed[name] = value;
      } else if (strict) {
        throw invalid(
          'namingSeriesId',
          `The number's format prints ${name}, which has no value for this record.`,
        );
      }
    }
    return printed;
  }

  /** The moment of the record's date field, when the series takes its dates from one and the record has it. */
  private dateOf(
    numbered: NumberedSubject,
    dateField: string | null,
    values: Readonly<Record<string, unknown>>,
  ): Date | undefined {
    const raw = dateField ? values[dateField] : undefined;
    if (typeof raw !== 'string') {
      return undefined;
    }
    // A date is a calendar day: read in the app's zone, at noon, it stays that day.
    const at =
      numbered.fields?.[dateField!] === 'date' &&
      /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? this.noonOf(raw)
        : new Date(raw);
    return Number.isNaN(at.getTime()) ? undefined : at;
  }

  /** Noon of a calendar day in the app's zone. */
  private noonOf(day: string) {
    const noonUtc = new Date(`${day}T12:00:00Z`);
    // Shift by the zone's offset at that time, so the day in the zone is `day`.
    const inZone = this.datesAt(noonUtc);
    const shift =
      Date.parse(`${isoDate(inZone)}T12:00:00Z`) - noonUtc.getTime();
    return new Date(noonUtc.getTime() - shift);
  }

  private datesAt(at: Date): DateValues {
    return dateValues(at, this.config.timezone);
  }

  private clearDefault(subject: string, except?: string) {
    return this.repository.clearDefault(subject, except);
  }

  private taken(subject: string, pattern: string) {
    return `${subject} has a naming series ${pattern}.`;
  }
}

/** What `next()` asks for the fields a create body doesn't hold: their values by name. */
export type ResolveValues = (
  names: readonly string[],
) => Promise<Readonly<Record<string, unknown>>>;

/** `values` with those of `names` it lacks, from `resolve`. */
async function withResolved(
  values: Readonly<Record<string, unknown>>,
  names: readonly string[],
  resolve: ResolveValues | undefined,
) {
  const missing = [...new Set(names)].filter(
    (name) => values[name] === undefined,
  );
  if (!resolve || missing.length === 0) return values;
  // One the resolver has no value for is null: asked once.
  return {
    ...values,
    ...Object.fromEntries(missing.map((name) => [name, null])),
    ...(await resolve(missing)),
  };
}

/** `2026-10-20`. */
function isoDate(date: DateValues) {
  return `${date.YYYY}-${date.MM}-${date.DD}`;
}

/**
 * Whether a condition holds for a create body's value: numbers compared as
 * numbers, dates and text as text (ISO dates sort as text). A value the
 * body leaves out meets only `ne`.
 */
export function holds(
  { op, value }: NamingCondition,
  kind: NumberingFieldKind | undefined,
  raw: unknown,
) {
  if (raw === undefined || raw === null || kind === undefined) {
    return op === 'ne';
  }
  const [left, right] =
    kind === 'number'
      ? [Number(raw), Number(value)]
      : kind === 'boolean'
        ? [raw === true ? 1 : 0, value === true ? 1 : 0]
        : [String(raw as string | number), String(value)];
  switch (op) {
    case 'eq':
      return left === right;
    case 'ne':
      return left !== right;
    case 'gt':
      return left > right;
    case 'gte':
      return left >= right;
    case 'lt':
      return left < right;
    case 'lte':
      return left <= right;
  }
}

/** The values of `keys` in a row, for an audit entry's before and after. */
function pick(row: object, keys: string[]) {
  return Object.fromEntries(
    Object.entries(row).filter(([key]) => keys.includes(key)),
  );
}

/** A unique violation (the subject's pattern, or its one default) is a 409; anything else passes. */
function uniqueToConflict(error: unknown, message: string) {
  return databaseErrorKind(error) === 'unique_violation'
    ? new ConflictException({ code: 'naming_series_conflict', message })
    : error;
}
