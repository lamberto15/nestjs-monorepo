import { TransactionHost } from '@nestjs-cls/transactional';
import {
  AuthorizationError,
  AuthorizationService,
} from '@nestjs/authorization';
import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { infrastructureError } from '../../core/http/infrastructure-errors.js';
import type { List, ListQuery } from '../../core/http/list-query.js';
import { cursorValues } from '../../core/http/list-sort.js';
import { WALK_BATCH } from '../../core/http/pagination.js';
import { NUL_REFUSED, nulPath } from '../../core/http/validation.pipe.js';
import { AccessService } from '../../iam/access/access.service.js';
import {
  ActorNameSource,
  type ActorNames,
} from '../../iam/audit/actor-names.js';
import { discoverOne } from '../../iam/auth/discover.js';
import { organizationalUnits } from '../../iam/organization/organization.tables.js';
import type { Principal } from '../../iam/auth/principal.js';
import { type AnyField, USER_KEY } from '../fields/field.js';
import { requireTenantId } from '../../core/tenancy/tenant-scope.js';
import {
  type RecordDeclaration,
  recordValues,
  type RecordRow,
} from '../records/record.js';
import {
  declarationOfTable,
  KEY_SEPARATOR,
  type RecordKey,
  recordKey,
} from '../records/record-relations.js';
import { assertWritableFields } from '../records/record.routes.js';
import {
  type RecordRegistration,
  Records,
} from '../records/records.service.js';
import {
  TransferColumns,
  type TransferColumnSource,
} from './data-transfer.columns.js';
import type {
  ChildImportMode,
  ImportColumn,
  ImportRowError,
  TransferColumn,
} from './data-transfer.types.js';
import { TransferExtension } from './data-transfer.extension.js';
import { DataTransferRepository } from './data-transfer.repository.js';
import { columnsOf } from './import-columns.js';
import {
  exportChildColumns,
  exportColumns,
  importSchema,
  matchKeys,
  uniqueWithinKey,
} from './record-transfer.js';

/** An embedded child relation discovered from `DataTransferModule.forRecord(..., { embedIn })`. */
export interface EmbeddedChild {
  readonly child: RecordRegistration;
  readonly parent: RecordRegistration;
  readonly field: string;
  readonly prefix: string;
  readonly withinKey?: string;
}

/** One valid child row inside an `ImportGroup`. */
interface ImportChildRow {
  row: number;
  prefix: string;
  childId?: string;
  body: Record<string, unknown>;
}

/**
 * One valid row of an import, ready to write: its body, the value it is
 * matched by, and its valid child rows packed by embed prefix (none in a
 * file without child columns), which end at the file's row `to`.
 */
export interface ImportGroup {
  row: number;
  to: number;
  body: Record<string, unknown>;
  match?: string;
  children: Map<string, ImportChildRow[]>;
}

/** What one transaction of an import saved, up to which row of the file, and the rows it refused. */
export interface SavedRows {
  to: number;
  written: number;
  childrenWritten: number;
  errors: ImportRowError[];
}

/**
 * What no refusal explains (the database gone, a row the code did not
 * expect) ended an import while it wrote `row`: that transaction is rolled
 * back, or `inDoubt` when it was the commit that failed.
 */
export class ImportBroke extends Error {
  constructor(
    readonly row: number,
    override readonly cause: unknown,
    readonly inDoubt = false,
  ) {
    super();
  }
}

const VALID_PREFIX = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const RESERVED_PREFIXES = new Set([
  'id',
  'owner',
  'ownerId',
  'unit',
  'unitId',
  'createdAt',
  'custom',
]);
const CHILD_VIEWS = Symbol('CHILD_VIEWS');

/** Carries exact child row number & prefix when a child write rejects with a 4xx. */
export class ChildWriteError extends Error {
  constructor(
    readonly row: number,
    readonly prefix: string,
    override readonly cause: unknown,
  ) {
    super();
  }
}

/**
 * The records that opted into transfers (`DataTransferModule.forRecord()`),
 * by their path, and how a transfer reads and writes them: through the
 * record's list and store, as its routes do, so its permissions, filters,
 * field-level redaction and add-ons' hooks apply.
 */
@Injectable()
export class RecordTransfers implements OnModuleInit {
  /** Who names people (modules/people); without it, the owner stays a key. */
  private people?: ActorNames;
  /** Embedded child tables keyed by parent subject. */
  private embeddedByParent = new Map<string, EmbeddedChild[]>();

  constructor(
    private readonly records: Records,
    private readonly access: AccessService,
    private readonly authorization: AuthorizationService,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly discovery: DiscoveryService,
    private readonly repository: DataTransferRepository,
  ) {}

  onModuleInit() {
    this.people = discoverOne<ActorNames>(
      this.discovery,
      ActorNameSource,
      'actor names (@ActorNameSource())',
    );
    this.discoverEmbedded();
  }

  /**
   * Discovers `embedIn` declarations and rejects invalid parent links,
   * multi-level nesting, invalid/colliding prefixes, or missing parent opt-ins.
   */
  private discoverEmbedded() {
    this.embeddedByParent = new Map();
    const registrations = this.all();
    const bySubject = new Map(
      registrations.map((r) => [r.declaration.subject, r]),
    );
    const pending: {
      child: RecordRegistration;
      field: string;
      prefix: string;
    }[] = [];
    const childSubjects = new Set<string>();
    for (const registration of registrations) {
      const ext = registration.extensions.find(
        (hooks): hooks is TransferExtension =>
          hooks instanceof TransferExtension,
      );
      const embedIn = ext?.options?.embedIn;
      if (!embedIn) continue;
      pending.push({ child: registration, ...embedIn });
      childSubjects.add(registration.declaration.subject);
    }
    const prefixesByParent = new Map<string, Set<string>>();
    for (const { child, field, prefix } of pending) {
      const childSubject = child.declaration.subject;
      if (!VALID_PREFIX.test(prefix) || RESERVED_PREFIXES.has(prefix)) {
        throw new Error(
          `${childSubject}: DataTransfer embedIn prefix "${prefix}" is invalid or reserved.`,
        );
      }
      const refField = child.declaration.fields[field] as AnyField | undefined;
      const target = refField?.options.ref?.();
      const parentDecl = target && declarationOfTable(target);
      if (!refField || !target || !parentDecl) {
        throw new Error(
          `${childSubject}: DataTransfer embedIn field "${field}" is not a record reference.`,
        );
      }
      const parent = bySubject.get(parentDecl.subject);
      if (!parent) {
        throw new Error(
          `${childSubject}: DataTransfer embedIn target ${parentDecl.subject} did not opt into DataTransferModule.forRecord().`,
        );
      }
      if (parent.declaration.subject === childSubject) {
        throw new Error(
          `${childSubject}: DataTransfer embedIn cannot target itself.`,
        );
      }
      if (childSubjects.has(parent.declaration.subject)) {
        throw new Error(
          `${childSubject}: DataTransfer embedIn supports single-level children only (cannot embed in "${parent.declaration.subject}", which itself embeds in a parent).`,
        );
      }
      if (Object.hasOwn(parent.declaration.fields, prefix)) {
        throw new Error(
          `${childSubject}: DataTransfer embedIn prefix "${prefix}" collides with a field on ${parent.declaration.subject}.`,
        );
      }
      const used =
        prefixesByParent.get(parent.declaration.subject) ?? new Set();
      if (used.has(prefix)) {
        throw new Error(
          `${childSubject}: duplicate DataTransfer embedIn prefix "${prefix}" on ${parent.declaration.subject}.`,
        );
      }
      used.add(prefix);
      prefixesByParent.set(parent.declaration.subject, used);
      const list = this.embeddedByParent.get(parent.declaration.subject) ?? [];
      list.push({
        child,
        parent,
        field,
        prefix,
        withinKey: uniqueWithinKey(child.declaration, field),
      });
      this.embeddedByParent.set(parent.declaration.subject, list);
    }
  }

  /** Embedded children registered against `parent`. */
  embeddedChildren(parent: RecordRegistration): readonly EmbeddedChild[] {
    return this.embeddedByParent.get(parent.declaration.subject) ?? [];
  }

  /** Embedded children whose rows `principal` may read on exports. */
  async readableChildren(
    principal: Principal,
    parent: RecordRegistration,
  ): Promise<EmbeddedChild[]> {
    const out: EmbeddedChild[] = [];
    for (const embed of this.embeddedChildren(parent)) {
      if (
        embed.child.declaration.readThrough === embed.field ||
        (await this.access.can(
          principal,
          'read',
          embed.child.declaration.subject,
        ))
      ) {
        out.push(embed);
      }
    }
    return out;
  }

  /** Embedded children whose rows `principal` may create on imports. */
  async writableChildren(
    principal: Principal,
    parent: RecordRegistration,
  ): Promise<EmbeddedChild[]> {
    const out: EmbeddedChild[] = [];
    for (const embed of this.embeddedChildren(parent)) {
      if (
        await this.access.can(
          principal,
          'create',
          embed.child.declaration.subject,
        )
      ) {
        out.push(embed);
      }
    }
    return out;
  }

  /** The add-ons that bring columns of their own (`@TransferColumns()`). */
  private sources() {
    return this.discovery
      .getProviders({ metadataKey: TransferColumns.KEY })
      .flatMap((wrapper) =>
        wrapper.instance ? [wrapper.instance as TransferColumnSource] : [],
      );
  }

  /** The columns of an export: the record's, its tenant custom ones, and readable embedded children. */
  async exportColumns(
    registration: RecordRegistration,
    principal?: Principal,
    { includeChildren = true }: { includeChildren?: boolean } = {},
  ) {
    let columns: TransferColumn[] = exportColumns(registration);
    const extra: TransferColumn[] = [];
    for (const source of this.sources()) {
      const more = await source.exportColumns?.(registration);
      if (!more) continue;
      columns = columns.filter((column) => !more.replaces.includes(column.key));
      extra.push(...more.columns);
    }
    // Before the owner and the creation time, which close the parent columns.
    const at = columns.findIndex((column) => column.key === 'ownerId');
    const parentCols =
      at < 0 ? [...columns, ...extra] : columns.toSpliced(at, 0, ...extra);
    if (!principal || !includeChildren) return parentCols;

    const childCols: TransferColumn[] = [];
    for (const embed of await this.readableChildren(principal, registration)) {
      let cols = exportChildColumns(embed.child, embed.prefix, embed.field);
      const added: TransferColumn[] = [];
      for (const source of this.sources()) {
        const more = await source.exportColumns?.(embed.child);
        if (!more) continue;
        const replaced = new Set(
          more.replaces.map((key) => `${embed.prefix}.${key}`),
        );
        cols = cols.filter((column) => !replaced.has(column.key));
        added.push(
          ...more.columns.map((column): TransferColumn => ({
            key: `${embed.prefix}.${column.key}`,
            ...(column.header && {
              header: `${embed.prefix}.${column.header}`,
            }),
            ...(column.type && { type: column.type }),
            value: (row) => {
              const view = (
                row as Record<symbol, Record<string, Record<string, unknown>>>
              )[CHILD_VIEWS]?.[embed.prefix];
              if (!view) return '';
              return column.value ? column.value(view) : view[column.key];
            },
          })),
        );
      }
      childCols.push(...cols, ...added);
    }
    return [...parentCols, ...childCols];
  }

  /** Turns a file's row into what the add-ons put in the write's body, once per import. */
  async importReader(registration: RecordRegistration) {
    const readers: ((
      record: Record<string, unknown>,
    ) => Record<string, unknown>)[] = [];
    for (const source of this.sources()) {
      const reader = await source.importReader?.(registration);
      if (reader) readers.push(reader);
    }
    return (record: Record<string, unknown>) =>
      Object.assign({}, ...readers.map((reader) => reader(record))) as Record<
        string,
        unknown
      >;
  }

  /** What the add-ons would refuse in a row's body (a dry run's check of their part). */
  async importCheck(registration: RecordRegistration) {
    const checks: Awaited<
      ReturnType<NonNullable<TransferColumnSource['importCheck']>>
    >[] = [];
    for (const source of this.sources()) {
      const check = await source.importCheck?.(registration);
      if (check) checks.push(check);
    }
    return (body: Record<string, unknown>, mode: 'create' | 'update') =>
      checks.flatMap((check) => check(body, mode));
  }

  /** Every record that may be exported and imported. */
  all(): RecordRegistration[] {
    return this.records
      .all()
      .filter((registration) =>
        registration.extensions.some(
          (hooks) => hooks instanceof TransferExtension,
        ),
      );
  }

  /** The record a transfer names (its path), or undefined. */
  find(name: string): RecordRegistration | undefined {
    return this.all().find(
      (registration) => registration.declaration.path === name,
    );
  }

  /**
   * The list query of an export (its filters and sort, as the list route
   * takes them), validated against the record's list, refused (403
   * `field_forbidden`) on a field the principal may not use.
   */
  query(
    principal: Principal,
    registration: RecordRegistration,
    filters: Record<string, string>,
    sort?: string | null,
  ) {
    return registration.presenter.query(
      principal,
      sort ? { ...filters, sort } : filters,
    );
  }

  /**
   * The records the principal may read through the list, in its order
   * (`query.sort`, else newest first), WALK_BATCH at a time, by the keyset
   * its cursor uses (never an offset: memory stays one batch), each as the
   * API shows it to them (their add-ons' parts, less the fields they may
   * not read), vertically packed with readable embedded children when enabled.
   */
  async *pages(
    principal: Principal,
    registration: RecordRegistration,
    { list, query }: { list: List; query: ListQuery },
    { includeChildren = true }: { includeChildren?: boolean } = {},
  ): AsyncGenerator<Record<string, unknown>[]> {
    const children = includeChildren
      ? await this.readableChildren(principal, registration)
      : [];
    let current: ListQuery = {
      ...query,
      limit: WALK_BATCH,
      page: undefined,
      cursor: undefined,
      after: undefined,
      count: false,
    };
    for (;;) {
      const { items } = await registration.store.findPage(
        principal,
        list,
        current,
      );
      if (items.length === 0) return;
      const parentViews = await this.presentPage(
        principal,
        registration.declaration,
        registration,
        items,
      );
      if (children.length === 0) {
        yield parentViews;
      } else {
        const parentIds = items.map((row) => row.id);
        const byEmbed = new Map<
          string,
          Map<string, Record<string, unknown>[]>
        >();
        for (const embed of children) {
          const allowed = await this.childReadFilter(principal, embed);
          const rawChildren = await this.repository.recordsWhere(
            embed.child.feature.table,
            embed.field,
            parentIds,
            allowed,
          );
          // Capture the raw parent UUID before withKeys() replaces FK cells with business keys.
          const parentOfChild = new Map(
            rawChildren.map((row) => [
              row.id as string,
              row[embed.field] as string,
            ]),
          );
          const childViews = await this.presentPage(
            principal,
            embed.child.declaration,
            embed.child,
            rawChildren as RecordRow[],
          );
          const grouped = new Map<string, Record<string, unknown>[]>();
          for (const view of childViews) {
            const parentId = parentOfChild.get(view.id as string);
            if (!parentId) continue;
            const listForParent = grouped.get(parentId) ?? [];
            listForParent.push(view);
            grouped.set(parentId, listForParent);
          }
          byEmbed.set(embed.prefix, grouped);
        }
        const packed: Record<string, unknown>[] = [];
        for (let i = 0; i < parentIds.length; i++) {
          const parentId = parentIds[i]!;
          const parentView = parentViews[i]!;
          const count = Math.max(
            1,
            ...children.map(
              (embed) => byEmbed.get(embed.prefix)!.get(parentId)?.length ?? 0,
            ),
          );
          for (let k = 0; k < count; k++) {
            const row: Record<string | symbol, unknown> =
              k === 0 ? { ...parentView } : {};
            const childViews: Record<string, Record<string, unknown>> = {};
            for (const embed of children) {
              const childView = byEmbed.get(embed.prefix)!.get(parentId)?.[k];
              if (!childView) continue;
              childViews[embed.prefix] = childView;
              for (const [key, value] of Object.entries(childView)) {
                if (key === embed.field) continue;
                row[`${embed.prefix}.${key}`] = value;
              }
            }
            row[CHILD_VIEWS] = childViews;
            packed.push(row);
          }
        }
        yield packed;
      }
      if (items.length < WALK_BATCH) return;
      const last = items.at(-1)!;
      current = {
        ...current,
        cursor: last.id,
        after: query.sort?.length
          ? cursorValues(query.sort, last as Record<string, unknown>)
          : undefined,
      };
    }
  }

  private async presentPage(
    principal: Principal,
    declaration: RecordDeclaration,
    registration: RecordRegistration,
    items: RecordRow[],
  ) {
    return this.withNames(
      await this.withKeys(
        principal,
        declaration,
        await registration.presenter.many(principal, items),
      ),
      declaration,
    );
  }

  private async childReadFilter(principal: Principal, embed: EmbeddedChild) {
    if (
      embed.child.declaration.readThrough === embed.field &&
      !(await this.access.can(
        principal,
        'read',
        embed.child.declaration.subject,
      ))
    ) {
      return undefined;
    }
    return this.access.sqlFilter(
      principal,
      embed.child.declaration.subject,
      'read',
    );
  }

  /**
   * A page with each reference as its record's key (references()): one
   * query per reference field. One the principal may not read keeps its
   * id, as one with no key does.
   */
  private async withKeys(
    principal: Principal,
    declaration: RecordDeclaration,
    page: Record<string, unknown>[],
  ) {
    for (const ref of references(declaration)) {
      const ids = [
        ...new Set(
          page.flatMap((row) =>
            typeof row[ref.field] === 'string'
              ? [row[ref.field] as string]
              : [],
          ),
        ),
      ];
      if (!ids.length) continue;
      const keys = await this.keysOf(principal, ref.key, ids);
      for (const row of page) {
        const key = keys.get(row[ref.field] as string);
        if (key !== undefined) row[ref.field] = key;
      }
    }
    return page;
  }

  /**
   * The keys of these ids (recordKey()), among the records the principal
   * may read: a path's parents too, one query a level. An id left out
   * (unreadable, no key, a parent unreadable or none, a part holding the
   * separator) keeps its id in the file.
   */
  private async keysOf(
    principal: Principal,
    key: RecordKey,
    ids: readonly string[],
  ): Promise<Map<string, string | number>> {
    const { parent } = key;
    const rows = await this.repository.keyRows(
      key,
      [...new Set(ids)],
      await this.access.sqlFilter(principal, key.declaration.subject, 'read'),
    );
    const parents = parent
      ? await this.keysOf(
          principal,
          parent.key,
          rows.flatMap((row) =>
            typeof row.parent === 'string' ? [row.parent] : [],
          ),
        )
      : undefined;
    const keys = new Map<string, string | number>();
    for (const row of rows) {
      if (row.key == null) continue;
      if (!parents) {
        keys.set(row.id, row.key);
        continue;
      }
      const above = parents.get(row.parent as string);
      const own = String(row.key);
      if (above === undefined || own.includes(KEY_SEPARATOR)) continue;
      keys.set(row.id, `${String(above)}${KEY_SEPARATOR}${own}`);
    }
    return keys;
  }

  /**
   * The id of the live record the principal may read whose key is
   * `value` (a path's parts, the parent's first), or null.
   */
  private async idOf(
    principal: Principal,
    key: RecordKey,
    parts: readonly string[],
  ): Promise<string | null> {
    const depth = (k: RecordKey): number =>
      k.parent ? depth(k.parent.key) + 1 : 0;
    if (parts.length !== depth(key) + 1) return null;
    const own = parts[parts.length - 1]!;
    const { parent } = key;
    const parentId = parent
      ? await this.idOf(principal, parent.key, parts.slice(0, -1))
      : undefined;
    if (parentId === null) return null;
    // Past the integer column's range (`| 0` cuts to it), a number is no record's key.
    if (key.int && (!/^-?\d+$/.test(own) || +own !== (+own | 0))) return null;
    const id = await this.repository.idOfKey(
      key,
      key.int ? Number(own) : own,
      parentId,
      await this.access.sqlFilter(principal, key.declaration.subject, 'read'),
    );
    return id ?? null;
  }

  /**
   * The key of the tenant's active member whose email is `value` (any
   * case), else whose name is exactly it when one member alone has it:
   * an export, which writes names, is imported back as it is. Null when
   * none, or two, match.
   */
  private async memberKey(value: string): Promise<string | null> {
    const found = await this.repository.membersNamed(
      requireTenantId('An import'),
      value,
    );
    return found.length === 1 ? `user:${found[0]!}` : null;
  }

  /**
   * A page with names for people and readers to read: the owner's name for
   * its key (`user:<id>`; the key when it has none), and each unit's name
   * for its id, the record's and a field's that refers to a unit (the
   * tenant's units are no secret: any member's pickers name them).
   */
  private async withNames(
    page: Record<string, unknown>[],
    declaration: RecordDeclaration,
  ) {
    // The owner and each `user` field: a person's key.
    const personFields = ['ownerId', ...userFields(declaration)];
    const owners = page.flatMap((row) =>
      personFields.flatMap((field) =>
        typeof row[field] === 'string' ? [row[field] as string] : [],
      ),
    );
    if (this.people && owners.length) {
      const names = await this.people.names(new Set(owners));
      for (const row of page) {
        for (const field of personFields) {
          const name = names.get(row[field] as string);
          if (name) row[field] = name;
        }
      }
    }
    const unitFields = [
      ...(declaration.unit ? ['unitId'] : []),
      ...Object.entries(declaration.fields).flatMap(([name, f]) =>
        (f as AnyField).options.ref?.() === organizationalUnits ? [name] : [],
      ),
    ];
    const ids = [
      ...new Set(
        page.flatMap((row) =>
          unitFields.flatMap((field) =>
            typeof row[field] === 'string' ? [row[field] as string] : [],
          ),
        ),
      ),
    ];
    if (ids.length) {
      const units = new Map(
        (await this.repository.unitNames(ids)).map((unit) => [
          unit.id,
          unit.name,
        ]),
      );
      for (const row of page) {
        for (const field of unitFields) {
          const name = units.get(row[field] as string);
          if (name) row[field] = name;
        }
      }
    }
    return page;
  }

  /**
   * Turns each reference cell that is no id into the id of the record whose
   * key it holds, among the live ones the principal may read, once per key
   * for the whole import. A key none of them holds is a row's error on the
   * field, as one they may not read (a file can't probe what exists).
   */
  referenceReader(principal: Principal, registration: RecordRegistration) {
    const refs = references(registration.declaration);
    const people = userFields(registration.declaration);
    const known = new Map<string, Map<string, string | null>>();
    const members = new Map<string, string | null>();
    return async (
      body: Record<string, unknown>,
    ): Promise<{ path: string; message: string }[]> => {
      // First of all: no lookup below takes one, and a dry run never meets the write that would refuse it.
      const nul = nulPath(body);
      if (nul) return [{ path: nul.join('.'), message: NUL_REFUSED }];
      const issues: { path: string; message: string }[] = [];
      for (const field of people) {
        const value = body[field];
        if (typeof value !== 'string' || USER_KEY.test(value)) continue;
        if (!members.has(value))
          members.set(value, await this.memberKey(value));
        const key = members.get(value);
        if (key) body[field] = key;
        else
          issues.push({
            path: field,
            message: `No member whose email or name is "${value}" (a name two share: give the email).`,
          });
      }
      for (const ref of refs) {
        const value = body[ref.field];
        if (typeof value !== 'string' || UUID.test(value)) continue;
        const keys = known.get(ref.field) ?? new Map<string, string | null>();
        known.set(ref.field, keys);
        if (!keys.has(value)) {
          const parts = ref.key.parent ? value.split(KEY_SEPARATOR) : [value];
          keys.set(value, await this.idOf(principal, ref.key, parts));
        }
        const id = keys.get(value);
        if (id) body[ref.field] = id;
        else
          issues.push({
            path: ref.field,
            message: `No ${ref.noun} whose ${ref.key.label} is "${value}".`,
          });
      }
      return issues;
    };
  }

  /**
   * The columns of an import the principal may fill: the record's create body
   * (less the fields they may not set), followed by prefixed columns for any
   * writable embedded child records (omitting each child's parent FK).
   */
  async importColumns(
    principal: Principal,
    registration: RecordRegistration,
  ): Promise<ImportColumn[]> {
    const parentCols = await this.ownImportColumns(principal, registration);
    const childCols: ImportColumn[] = [];
    for (const embed of await this.writableChildren(principal, registration)) {
      const cols = await this.ownImportColumns(principal, embed.child);
      childCols.push(
        ...cols
          .filter((column) => column.name !== embed.field)
          .map((column) => ({
            ...column,
            name: `${embed.prefix}.${column.name}`,
          })),
      );
    }
    return [...parentCols, ...childCols];
  }

  /** One record's own writable import columns (fields + `@TransferColumns()`). */
  private async ownImportColumns(
    principal: Principal,
    registration: RecordRegistration,
  ): Promise<ImportColumn[]> {
    const columns = columnsOf(importSchema(registration.declaration));
    const forbidden = await this.access.forbiddenFields(
      principal,
      'create',
      registration.declaration.subject,
      Object.fromEntries(columns.map((column) => [column.name, true])),
    );
    const extra: ImportColumn[] = [];
    for (const source of this.sources()) {
      extra.push(...((await source.importColumns?.(registration)) ?? []));
    }
    // A reference to a record with a key takes it too (referenceReader()).
    const keyed = new Map(
      references(registration.declaration).map((ref) => [ref.field, ref]),
    );
    const people = new Set(userFields(registration.declaration));
    return [
      ...columns
        .filter((column) => !forbidden.includes(column.name))
        .map((column) => {
          if (people.has(column.name)) {
            return {
              ...column,
              description:
                "A member's email, their name (when no other has it), or their key.",
            };
          }
          const ref = keyed.get(column.name);
          return ref
            ? {
                ...column,
                description: `The ${ref.noun}'s ${ref.key.label}, or its id.`,
              }
            : column;
        }),
      ...extra,
    ];
  }

  /** Whether the principal may import into the record: create it, and with `matchOn`, update it. */
  async mayImport(
    principal: Principal,
    registration: RecordRegistration,
    matchOn?: string,
  ) {
    const { subject } = registration.declaration;
    return (
      (await this.access.can(principal, 'create', subject)) &&
      (!matchOn || (await this.access.can(principal, 'update', subject)))
    );
  }

  /** The keys `matchOn` may name for this record. */
  matchKeys(registration: RecordRegistration) {
    return matchKeys(registration.declaration);
  }

  /**
   * Writes valid groups in one transaction, each row as the record's POST
   * (or, matched, its PATCH) would: the field-level permissions, then the
   * store, whose add-ons' hooks, audit entry and event go with it. A 4xx
   * rolls it back; each group is then written alone, so one bad row is
   * reported alone, a parent and its children staying atomic together.
   * Anything else is an ImportBroke, and nothing more is written. Yields
   * what each transaction saved once it is committed, so that is known when
   * a later one breaks. `committing` runs last in each transaction.
   */
  async *write(
    principal: Principal,
    registration: RecordRegistration,
    groups: readonly ImportGroup[],
    {
      matchOn,
      childMode,
      committing,
    }: {
      matchOn?: string;
      childMode: ChildImportMode;
      committing: (to: number) => Promise<void>;
    },
  ): AsyncGenerator<SavedRows> {
    const save = async (batch: readonly ImportGroup[]): Promise<SavedRows> => {
      const { to } = batch.at(-1)!;
      let { row } = batch[0]!;
      let childrenWritten = 0;
      let atCommit = false;
      try {
        await this.txHost.withTransaction(async () => {
          for (const group of batch) {
            ({ row } = group);
            childrenWritten += await this.writeOneGroup(
              principal,
              registration,
              group,
              { matchOn, childMode },
            );
          }
          await committing(to);
          atCommit = true;
        });
      } catch (error) {
        const errors = atCommit ? undefined : refusal(error, row);
        if (!errors) throw new ImportBroke(row, error, atCommit);
        return { to, written: 0, childrenWritten: 0, errors };
      }
      return { to, written: batch.length, childrenWritten, errors: [] };
    };
    const all = await save(groups);
    if (all.written) {
      yield all;
      return;
    }
    for (const group of groups) yield await save([group]);
  }

  /**
   * What `write()` would save of these groups, as far as reading tells: each
   * row's record, a child's too, may be created there, or with `matchOn` is
   * found and may be updated. What only writing finds (an add-on's hook, a
   * value taken) is not known.
   */
  async check(
    principal: Principal,
    registration: RecordRegistration,
    groups: readonly ImportGroup[],
    options: { matchOn?: string; childMode: ChildImportMode },
  ): Promise<SavedRows> {
    const checked: SavedRows = {
      to: groups.at(-1)!.to,
      written: 0,
      childrenWritten: 0,
      errors: [],
    };
    const { matchOn } = options;
    // In one transaction: alone, each query would open its own.
    await this.txHost.withTransaction(async () => {
      const rows = matchOn
        ? await this.matched(
            principal,
            registration,
            matchOn,
            groups.map((group) => group.match!),
          )
        : [];
      const known = new Map(rows.map((row) => [String(row[matchOn!]), row]));
      for (const group of groups) {
        try {
          checked.childrenWritten += await this.writeOneGroup(
            principal,
            registration,
            group,
            { ...options, dryRun: true, known: known.get(group.match!) },
          );
          checked.written++;
        } catch (error) {
          const refused = refusal(error, group.row);
          if (!refused) throw error;
          checked.errors.push(...refused);
        }
      }
    });
    return checked;
  }

  /**
   * A record and its children, in a `dryRun` only checked (`known`: the
   * record `matchOn` finds, when looked up already). Returns how many children.
   */
  private async writeOneGroup(
    principal: Principal,
    registration: RecordRegistration,
    group: ImportGroup,
    {
      matchOn,
      childMode,
      dryRun = false,
      known,
    }: {
      matchOn?: string;
      childMode: ChildImportMode;
      dryRun?: boolean;
      known?: RecordRow;
    },
  ): Promise<number> {
    const parentRow = await this.writeOne(
      principal,
      registration,
      group,
      matchOn,
      dryRun,
      known,
    );
    const embeds = new Map(
      this.embeddedChildren(registration).map((embed) => [embed.prefix, embed]),
    );
    let written = 0;
    for (const [prefix, childRows] of group.children) {
      if (childRows.length === 0) continue;
      const embed = embeds.get(prefix);
      if (!embed) continue;
      const { declaration: childDecl, store, feature } = embed.child;
      const inheritedUnitId =
        childDecl.unit === 'fromRequest' && typeof parentRow.unitId === 'string'
          ? parentRow.unitId
          : undefined;
      if (!matchOn) {
        for (const item of childRows) {
          try {
            await this.createChild(
              principal,
              embed,
              parentRow.id,
              item.body,
              inheritedUnitId,
              dryRun,
            );
            written++;
          } catch (error) {
            throw new ChildWriteError(item.row, prefix, error);
          }
        }
        continue;
      }

      const existing = await this.repository.recordsWhere(
        feature.table,
        embed.field,
        [parentRow.id],
        await this.childReadFilter(principal, embed),
      );
      const byId = new Map(existing.map((row) => [row.id as string, row]));
      const byKey = new Map(
        embed.withinKey
          ? existing
              .filter((row) => row[embed.withinKey!] != null)
              .map((row) => [String(row[embed.withinKey!]), row])
          : [],
      );
      const matchedIds = new Set<string>();
      const plan: {
        item: ImportChildRow;
        target?: Record<string, unknown>;
      }[] = [];

      for (const item of childRows) {
        let target: Record<string, unknown> | undefined;
        if (item.childId) {
          target = UUID.test(item.childId) ? byId.get(item.childId) : undefined;
          if (!target) {
            throw new ChildWriteError(
              item.row,
              prefix,
              new NotFoundException(
                `No ${childDecl.noun} ${item.childId} on this ${registration.declaration.noun}.`,
              ),
            );
          }
          if (matchedIds.has(target.id as string)) {
            throw new ChildWriteError(
              item.row,
              prefix,
              new BadRequestException(
                `Duplicate ${prefix}.id "${item.childId}" in the same parent group.`,
              ),
            );
          }
        } else if (
          embed.withinKey &&
          item.body[embed.withinKey] !== undefined
        ) {
          target = byKey.get(String(item.body[embed.withinKey]));
          if (target && matchedIds.has(target.id as string)) {
            throw new ChildWriteError(
              item.row,
              prefix,
              new BadRequestException(
                `Duplicate ${prefix}.${embed.withinKey} "${String(item.body[embed.withinKey])}" in the same parent group.`,
              ),
            );
          }
        }
        if (target) matchedIds.add(target.id as string);
        plan.push({ item, target });
      }

      if (childMode === 'replace') {
        for (const row of existing) {
          const existingId = row.id as string;
          if (matchedIds.has(existingId)) continue;
          const check = (current: RecordRow) =>
            this.authorization.authorize(
              feature.policy as never,
              'delete' as never,
              principal,
              current,
            );
          try {
            if (dryRun) {
              await check(row as RecordRow);
              await store.assertRemovable(row as RecordRow);
            } else await store.delete(principal, existingId, { check });
          } catch (error) {
            throw new ChildWriteError(group.row, prefix, error);
          }
        }
      }

      for (const { item, target } of plan) {
        try {
          if (target) {
            // Only a new one names its unit (bodyOf()).
            const { unitId: _unitId, ...body } = item.body;
            const check = (current: RecordRow) =>
              this.assertMayUpdate(principal, embed.child, body, current);
            if (dryRun) await check(target as RecordRow);
            else
              await store.update(
                principal,
                target.id as string,
                recordValues(childDecl, body),
                { input: body, check },
              );
          } else {
            await this.createChild(
              principal,
              embed,
              parentRow.id,
              item.body,
              inheritedUnitId,
              dryRun,
            );
          }
          written++;
        } catch (error) {
          throw new ChildWriteError(item.row, prefix, error);
        }
      }
    }
    return written;
  }

  private async createChild(
    principal: Principal,
    embed: EmbeddedChild,
    parentId: string,
    body: Record<string, unknown>,
    inheritedUnitId: string | undefined,
    dryRun: boolean,
  ) {
    const { declaration, store } = embed.child;
    await assertWritableFields(
      this.access,
      principal,
      'create',
      declaration,
      body,
    );
    const input = {
      ...(inheritedUnitId && { unitId: inheritedUnitId }),
      ...body,
      [embed.field]: parentId,
    };
    await (dryRun
      ? store.assertMayCreate(principal, input)
      : store.create(principal, recordValues(declaration, input), { input }));
  }

  private async writeOne(
    principal: Principal,
    registration: RecordRegistration,
    { body, match }: ImportGroup,
    matchOn: string | undefined,
    dryRun: boolean,
    known: RecordRow | undefined,
  ): Promise<RecordRow> {
    const { declaration, store } = registration;
    if (!matchOn) {
      await assertWritableFields(
        this.access,
        principal,
        'create',
        declaration,
        body,
      );
      if (dryRun) {
        await store.assertMayCreate(principal, body);
        // Never stored: all its children take from it is the unit it names.
        return body as RecordRow;
      }
      return store.create(principal, recordValues(declaration, body), {
        input: body,
      });
    }
    // Not known: none, or its key is stored otherwise than the file writes it (`007` for 7).
    // shortcut: so a dry run asks for each key that finds nothing alone, compare them by the column's type when files of wrong keys check slowly.
    const found =
      known ??
      (await this.matched(principal, registration, matchOn, [match!]))[0];
    if (!found) {
      throw new NotFoundException(`No record whose ${matchOn} is "${match}".`);
    }
    const check = (row: RecordRow) =>
      this.assertMayUpdate(principal, registration, body, row);
    if (dryRun) {
      await check(found);
      return found;
    }
    return store.update(principal, found.id, recordValues(declaration, body), {
      input: body,
      check,
    });
  }

  /** The record's PATCH as this principal: its policy on the row as it is, then the fields. */
  private async assertMayUpdate(
    principal: Principal,
    { declaration, feature }: RecordRegistration,
    body: Record<string, unknown>,
    row: RecordRow,
  ) {
    await this.authorization.authorize(
      feature.policy as never,
      'update' as never,
      principal,
      row,
    );
    await assertWritableFields(
      this.access,
      principal,
      'update',
      declaration,
      body,
      row,
    );
  }

  /**
   * The live records `matchOn` names, among those the principal may read: a
   * record they may not read is refused as one that doesn't exist, so a
   * file can't probe which values exist.
   */
  private async matched(
    principal: Principal,
    { declaration, feature }: RecordRegistration,
    matchOn: string,
    values: readonly string[],
  ) {
    return (await this.repository.recordsWhere(
      feature.table,
      matchOn,
      matchOn === 'id' ? values.filter((value) => UUID.test(value)) : values,
      await this.access.sqlFilter(principal, declaration.subject, 'read'),
    )) as RecordRow[];
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The record's `user` fields: a person's key, named in exports, taken by email or name in imports. */
const userFields = (declaration: RecordDeclaration) =>
  Object.entries(declaration.fields).flatMap(([name, f]) =>
    (f as AnyField).kind === 'user' ? [name] : [],
  );

/** The record's reference fields to records with a key (recordKey()): what files name by it. */
function references(declaration: RecordDeclaration) {
  return Object.entries(declaration.fields).flatMap(([field, f]) => {
    const target = (f as AnyField).options.ref?.();
    const to = target && declarationOfTable(target);
    const key = to && recordKey(to);
    if (!to || !key) return [];
    return [{ field, noun: to.noun, key }];
  });
}

/**
 * A row's refusal, from what a write threw: a 4xx (as the route would
 * answer it) names its fields when it can. Undefined for anything else
 * (the database gone): that fails the import.
 */
export function refusal(
  error: unknown,
  row: number,
): ImportRowError[] | undefined {
  if (error instanceof ChildWriteError) {
    const inner = refusal(error.cause, error.row);
    return inner?.map((issue) => ({
      ...issue,
      path: issue.path ? `${error.prefix}.${issue.path}` : error.prefix,
    }));
  }
  // A policy's denial: its 403 is made by the HTTP layer, not here.
  if (error instanceof AuthorizationError) {
    return [{ row, path: '', message: 'You may not change this record.' }];
  }
  if (!(error instanceof HttpException)) {
    const answered = infrastructureError(error);
    return answered && refusal(answered, row);
  }
  if (error.getStatus() >= 500) return undefined;
  const body = error.getResponse();
  const { errors, fields, field, message } = (
    typeof body === 'object' ? body : { message: body }
  ) as {
    errors?: { path?: string | string[]; message?: string }[];
    fields?: string[];
    /** One field (`reference_not_found`, `person_not_found`). */
    field?: string;
    message?: string | string[];
  };
  if (Array.isArray(errors) && errors.length) {
    return errors.map((issue) => ({
      row,
      path: Array.isArray(issue.path)
        ? issue.path.join('.')
        : (issue.path ?? ''),
      message: issue.message ?? error.message,
    }));
  }
  const text = Array.isArray(message)
    ? message.join(' ')
    : (message ?? error.message);
  const named =
    Array.isArray(fields) && fields.length ? fields : field ? [field] : [];
  if (named.length) {
    return named.map((path) => ({ row, path, message: text }));
  }
  return [{ row, path: '', message: text }];
}
