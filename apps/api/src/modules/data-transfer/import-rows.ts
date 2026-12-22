import type { RequestPrincipal } from '../../iam/auth/principal.js';
import type { RecordDeclaration } from '../records/record.js';
import type { RecordRegistration } from '../records/records.service.js';
import {
  cellComparable,
  expandChildEntries,
  hasValue,
  isBlankCell,
  isContiguousKeyContinuation,
  MAX_CHILDREN_PER_PARENT,
  parentFieldConflicts,
  parentHasData,
  type SplitChildCells,
  splitRowByPrefixes,
} from './child-grouping.js';
import { TransferRefused } from './data-transfer.service.js';
import type { ChildDelimiter, ImportRowError } from './data-transfer.types.js';
import { bodyOf, importSchema } from './record-transfer.js';
import type {
  EmbeddedChild,
  ImportGroup,
  RecordTransfers,
} from './record-transfers.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOT_YOURS = 'You may not set this field.';

/** A row's cells by column, or the part of them that is one record's. */
type Cells = Record<string, unknown>;
type Action = 'create' | 'update';

/** What one record's rows are checked against. */
interface RowRules {
  declaration: RecordDeclaration;
  /** Set for a child table: where it is in its parents' file. */
  embed?: EmbeddedChild;
  /** The fields the person may set. */
  allowed: ReadonlySet<string>;
  schemas: Record<Action, ReturnType<typeof importSchema>>;
  /** What add-ons put in a row's body besides its fields (custom values). */
  addOns: Awaited<ReturnType<RecordTransfers['importReader']>>;
  /**
   * What add-ons refuse of it, in a dry run only: it writes nothing, so their
   * hooks, which give the same errors, never see its rows.
   */
  addOnIssues?: Awaited<ReturnType<RecordTransfers['importCheck']>>;
  /** Puts the id for each key a row names a reference by. */
  referenced: ReturnType<RecordTransfers['referenceReader']>;
}

interface ChildRules extends RowRules {
  embed: EmbeddedChild;
}

/** What a file's rows are checked against: its record's rules, and its child tables'. */
export interface ImportRules extends RowRules {
  dateColumns: ReadonlySet<string>;
  /** The column prefix of every child table, the ones the person may not write too. */
  prefixes: ReadonlySet<string>;
  /** The child tables the person may write, by prefix. */
  children: ReadonlyMap<string, ChildRules>;
}

/** Read once an import: every row of a file is checked against the same rules. */
export async function importRules(
  transfers: RecordTransfers,
  principal: RequestPrincipal,
  registration: RecordRegistration,
  dryRun: boolean,
): Promise<ImportRules> {
  const columns = await transfers.importColumns(principal, registration);
  const rulesOf = async (record: RecordRegistration, embed?: EmbeddedChild) => {
    const prefix = embed ? `${embed.prefix}.` : '';
    const own = importSchema(record.declaration);
    // A child's parent is the record it stands under: no column names it.
    const create = embed ? own.omit({ [embed.field]: true } as never) : own;
    return {
      declaration: record.declaration,
      allowed: new Set(
        columns.flatMap(({ name }) =>
          name.startsWith(prefix) ? [name.slice(prefix.length)] : [],
        ),
      ),
      schemas: { create, update: create.partial() },
      addOns: await transfers.importReader(record),
      addOnIssues: dryRun ? await transfers.importCheck(record) : undefined,
      referenced: transfers.referenceReader(principal, record),
    };
  };
  const children = new Map<string, ChildRules>();
  for (const embed of await transfers.writableChildren(
    principal,
    registration,
  )) {
    children.set(embed.prefix, {
      embed,
      ...(await rulesOf(embed.child, embed)),
    });
  }
  return {
    ...(await rulesOf(registration)),
    dateColumns: new Set(
      columns.filter((column) => column.type === 'date').map((c) => c.name),
    ),
    prefixes: new Set(
      transfers.embeddedChildren(registration).map((embed) => embed.prefix),
    ),
    children,
  };
}

/** A record of the file while its rows are read: complete when a row begins the next one. */
interface OpenGroup extends Omit<ImportGroup, 'body'> {
  body?: Cells;
  /** Any of them refuses it whole, its child rows too. */
  errors: ImportRowError[];
  /** Its first row's own cells: a row that goes on with it may repeat them. */
  cells: Cells;
  childCount: number;
  /** What its child rows may give once: their ids, and the values unique within it. */
  seen: Set<string>;
}

/**
 * Makes a file's rows into the records to write: each row checked as its
 * record's POST (or, matched, its PATCH) would, the child rows under a
 * record gathered with it. A complete record goes to `accept`, or, with all
 * that is wrong in it, to `refuse`.
 */
export class ImportRows {
  /** Whether the file has a child table's columns; without, each row is a record. */
  usesChildren = false;
  private open?: OpenGroup;
  /** The `matchOn` values so far: a file changes a record once. */
  private readonly matched = new Set<string>();

  constructor(
    private readonly rules: ImportRules,
    private readonly options: {
      matchOn?: string;
      childDelimiter?: ChildDelimiter;
    },
    private readonly accept: (group: ImportGroup) => Promise<void>,
    private readonly refuse: (errors: ImportRowError[]) => void,
  ) {}

  /** The first row, before it is added: its columns are the file's. */
  start(cells: Cells) {
    const { matchOn } = this.options;
    if (matchOn && !Object.hasOwn(cells, matchOn)) {
      throw new TransferRefused(
        `The file is missing the match column "${matchOn}".`,
      );
    }
    this.usesChildren = Object.keys(cells).some((column) => {
      const dot = column.indexOf('.');
      return dot > 0 && this.rules.prefixes.has(column.slice(0, dot));
    });
  }

  async add(row: number, cells: Cells) {
    if (!this.usesChildren) {
      this.open = await this.begin(row, cells);
      return this.end();
    }
    const { parentRecord, childrenByPrefix } = splitRowByPrefixes(
      cells,
      this.rules.prefixes,
    );
    if (this.open && this.goesOn(this.open, parentRecord)) {
      this.open.to = row;
      for (const { field, message } of parentFieldConflicts(
        this.open.cells,
        parentRecord,
        this.rules.declaration,
        this.options.matchOn,
      )) {
        this.open.errors.push({ row, path: field, message });
      }
    } else {
      // Before this row is checked: it may name a record written now.
      await this.end();
      this.open = await this.begin(row, parentRecord);
    }
    for (const [prefix, child] of childrenByPrefix) {
      if (child.hasData) await this.addChildren(this.open, row, prefix, child);
    }
  }

  /** The open record has no more rows. */
  async end() {
    const group = this.open;
    this.open = undefined;
    if (!group) return;
    const { row, to, body, match, children, errors } = group;
    if (errors.length) this.refuse(errors);
    else await this.accept({ row, to, body: body!, match, children });
  }

  /** The file is read no further than this row: the open record is refused when the row goes on with it. */
  cut(cells: Cells, limit: string) {
    const group = this.open;
    if (!group) return;
    const { parentRecord } = splitRowByPrefixes(cells, this.rules.prefixes);
    if (!this.goesOn(group, parentRecord)) return;
    this.open = undefined;
    this.refuse([
      {
        row: group.row,
        path: '',
        message: `The parent group spans past the ${limit} and was not imported.`,
      },
    ]);
  }

  /** Whether a row's own cells go on with the open record: all blank, or its key again. */
  private goesOn(group: OpenGroup, cells: Cells) {
    const { declaration } = this.rules;
    const { matchOn } = this.options;
    return (
      !parentHasData(cells, declaration, matchOn) ||
      isContiguousKeyContinuation(group.cells, cells, declaration, matchOn)
    );
  }

  /** The record a row begins, from the row's own cells. */
  private async begin(row: number, cells: Cells): Promise<OpenGroup> {
    const { matchOn } = this.options;
    const errors: ImportRowError[] = [];
    const group: OpenGroup = {
      row,
      to: row,
      cells,
      children: new Map(),
      errors,
      childCount: 0,
      seen: new Set(),
    };
    const refused = (path: string, message: string) => {
      errors.push({ row, path, message });
      return group;
    };
    if (matchOn) {
      group.match = cellComparable(cells[matchOn]);
      if (!group.match) return refused(matchOn, 'A match key is required.');
      if (this.matched.has(group.match)) {
        return refused(matchOn, `The ${matchOn} is repeated in this file.`);
      }
      this.matched.add(group.match);
    } else if (
      this.usesChildren &&
      !parentHasData(cells, this.rules.declaration)
    ) {
      return refused('', 'A parent row is required before child rows.');
    }
    const action = matchOn ? 'update' : 'create';
    const fields = await fieldsOf(this.rules, row, cells, action, errors);
    if (fields) {
      const more = addOnsOf(this.rules, row, cells, action, errors);
      group.body = { ...fields, ...more };
    }
    return group;
  }

  /** The child rows of one table that a row holds. */
  private async addChildren(
    group: OpenGroup,
    row: number,
    prefix: string,
    { raw, childId }: SplitChildCells,
  ) {
    const rules = this.rules.children.get(prefix);
    if (!rules) {
      for (const [field, value] of Object.entries(raw)) {
        if (!hasValue(value)) continue;
        const path = `${prefix}.${field}`;
        group.errors.push({ row, path, message: NOT_YOURS });
      }
      return;
    }
    for (const cells of expandChildEntries(raw, this.options.childDelimiter)) {
      if (group.childCount >= MAX_CHILDREN_PER_PARENT) {
        const message = `At most ${MAX_CHILDREN_PER_PARENT} child rows per parent.`;
        group.errors.push({ row, path: prefix, message });
        return;
      }
      await this.addChild(
        group,
        rules,
        row,
        cells,
        this.options.matchOn ? childId : undefined,
      );
    }
  }

  /** One child row (`childId`: the one it changes, in a matched import). */
  private async addChild(
    group: OpenGroup,
    rules: ChildRules,
    row: number,
    cells: Cells,
    childId: string | undefined,
  ) {
    const { prefix, field, withinKey } = rules.embed;
    const errors: ImportRowError[] = [];
    const wrong = (path: string, message: string) =>
      errors.push(rowError(rules, row, path, message));
    const seenBefore = (path: string, value: string) => {
      const key = `${prefix}.${path}=${value}`;
      const seen = group.seen.has(key);
      group.seen.add(key);
      return seen;
    };
    if (childId && !UUID.test(childId)) {
      wrong('id', 'Invalid id.');
    } else if (childId && seenBefore('id', childId)) {
      wrong('id', 'Duplicate child id in the same parent group.');
    }
    if (!isBlankCell(cells[field])) wrong(field, NOT_YOURS);
    const action = childId ? 'update' : 'create';
    const fields = await fieldsOf(rules, row, cells, action, errors);
    const within = withinKey ? fields?.[withinKey] : undefined;
    if (!errors.length && within !== undefined && within !== null) {
      const value =
        typeof within === 'string' ? within : JSON.stringify(within);
      if (seenBefore(withinKey!, value)) {
        wrong(withinKey!, `Duplicate ${withinKey} in this parent group.`);
      }
    }
    const more = errors.length
      ? undefined
      : addOnsOf(rules, row, cells, action, errors);
    if (errors.length) {
      group.errors.push(...errors);
      return;
    }
    group.childCount++;
    const rows = group.children.get(prefix) ?? [];
    rows.push({ row, prefix, childId, body: { ...fields, ...more } });
    group.children.set(prefix, rows);
  }
}

/** A row's error on a field of its record, named as the file names it: a child's under its prefix. */
const rowError = (
  { embed }: RowRules,
  row: number,
  path: string,
  message: string,
): ImportRowError => ({
  row,
  path: embed ? [embed.prefix, path].filter(Boolean).join('.') : path,
  message,
});

/**
 * A row's fields as its record takes them. Undefined when it refuses them,
 * for the first of these that is wrong (in `errors`): a field the person may
 * not set, a reference that names nothing, what the schema says.
 */
async function fieldsOf(
  rules: RowRules,
  row: number,
  cells: Cells,
  action: Action,
  errors: ImportRowError[],
): Promise<Cells | undefined> {
  const body = bodyOf(rules.declaration, cells, {
    matched: action === 'update',
  });
  if (rules.embed) delete body[rules.embed.field];
  const wrong = (path: string, message: string) =>
    errors.push(rowError(rules, row, path, message));
  const forbidden = Object.keys(body).filter(
    (field) => !rules.allowed.has(field),
  );
  for (const field of forbidden) wrong(field, NOT_YOURS);
  if (forbidden.length) return undefined;
  const unknown = await rules.referenced(body);
  for (const { path, message } of unknown) wrong(path, message);
  if (unknown.length) return undefined;
  const parsed = rules.schemas[action].safeParse(body);
  for (const { path, message } of parsed.error?.issues ?? []) {
    wrong(path.join('.'), message);
  }
  return parsed.data;
}

/** What the add-ons put in a row's body; what a dry run finds wrong with it goes in `errors`. */
function addOnsOf(
  rules: RowRules,
  row: number,
  cells: Cells,
  action: Action,
  errors: ImportRowError[],
): Cells {
  const body = rules.addOns(cells);
  for (const { path, message } of rules.addOnIssues?.(body, action) ?? []) {
    errors.push(rowError(rules, row, path, message));
  }
  return body;
}
