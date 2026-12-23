import { createApiClient } from '@nestjs-monorepo/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { NuqsTestingAdapter } from 'nuqs/adapters/testing';
import type { ReactNode } from 'react';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '@/locales/en/common.json';
import enRecordViews from '@/locales/en/record-views.json';
import enTransfer from '@/locales/en/transfer.json';
import { recordKeys } from '@/lib/records';
import { EmptyState } from './empty-state';
import { PageHeader } from './page-header';
import { ListPage, type ListPageProps } from './list-page';
import type { ListColumn, ListPath } from '@/lib/list-query';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  /** What GET /v1/data lists as exports (the catalog). */
  exports: [] as { name: string; subject: string }[],
}));
// The real client on a mocked fetch: the URLs it builds are what is checked.
// The catalog (GET /v1/data) is answered here, so each test's own fetch mock
// need not know it; the export POST goes to the test's.
vi.mock('@/lib/api', () => ({
  api: createApiClient({
    baseUrl: 'http://api.test',
    fetch: (input: RequestInfo | URL) =>
      (input as Request).method === 'GET' &&
      new URL((input as Request).url).pathname === '/v1/data'
        ? Promise.resolve(
            new Response(
              JSON.stringify({
                importLimits: { maxBytes: 1, maxRows: 1 },
                exports: mocks.exports.map((e) => ({
                  ...e,
                  columns: ['id'],
                  formats: ['csv', 'json', 'xlsx'],
                })),
                imports: [],
              }),
              { headers: { 'content-type': 'application/json' } },
            ),
          )
        : (mocks.fetch(input) as Promise<Response>),
  }),
}));

// A test-only subject's list (as the API's tests use TestItem): ListPage is
// the same for every list route, so no feature's route is needed.
const PATH = '/v1/test-items';
type Row = {
  id: string;
  title: string;
  status: string;
  custom?: Record<string, unknown>;
};
/**
 * ListPage on that list. Its `path` is typed on the client's list routes,
 * which have no test-only one: the one cast, here.
 */
const TestListPage = ListPage as unknown as (
  props: Omit<ListPageProps<ListPath>, 'path' | 'columns'> & {
    path: string;
    columns: ListColumn<Row>[];
  },
) => ReactNode;

const description = {
  subject: 'TestItem',
  fields: [
    {
      name: 'title',
      type: 'string',
      operators: ['contains'],
      sortable: true,
      custom: false,
    },
    {
      name: 'status',
      type: 'enum',
      options: ['draft', 'published'],
      operators: ['eq', 'in'],
      sortable: true,
      custom: false,
    },
  ],
  select: ['title', 'status'],
  search: true,
  recycleBin: false,
  defaultSort: '-createdAt',
  limits: { defaultLimit: 50, maxLimit: 100 },
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type':
        status < 400 ? 'application/json' : 'application/problem+json',
    },
  });

const columns: ListColumn<Row>[] = [
  {
    id: 'title',
    accessorKey: 'title',
    meta: { label: 'Title' },
    header: 'Title',
  },
  {
    id: 'status',
    accessorKey: 'status',
    meta: { label: 'Status' },
    header: 'Status',
  },
];

async function renderList(
  searchParams = '',
  lng = 'en',
  props: Partial<Parameters<typeof TestListPage>[0]> = {},
) {
  const i18n = i18next.createInstance();
  await i18n.use(initReactI18next).init({
    lng,
    resources: {
      en: {
        common: en,
        transfer: enTransfer,
        'record-views': enRecordViews,
      },
    },
    defaultNS: 'common',
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = (search: string) => (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <NuqsTestingAdapter searchParams={search} hasMemory>
          <TestListPage
            subject="TestItem"
            path={PATH}
            title="Test items"
            columns={columns}
            {...props}
          />
        </NuqsTestingAdapter>
      </QueryClientProvider>
    </I18nextProvider>
  );
  const rendered = render(tree(searchParams));
  return {
    ...rendered,
    client,
    /** The URL changed from outside the page (a link, back and forward). */
    navigate: (search: string) => rendered.rerender(tree(search)),
  };
}

/** A list page of these rows (`count=true`'s page numbers). */
const listPage = (items: Row[], page = 1, pageCount = 1) => ({
  items,
  nextCursor: null,
  page,
  nextPage: page < pageCount ? page + 1 : null,
  pageCount,
  total: items.length,
});

const urls = () =>
  mocks.fetch.mock.calls.map(([request]) => new URL((request as Request).url));

/** The list requests' value of `name`, in order. */
const listed = (name: string) =>
  urls()
    .filter((url) => url.pathname === PATH)
    .map((url) => url.searchParams.get(name));

describe('ListPage', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.exports = [];
  });

  it('shows a skeleton, then the rows of the page', async () => {
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json({
            items: [{ id: '1', title: 'First item', status: 'draft' }],
            nextCursor: null,
            page: 1,
            nextPage: null,
            pageCount: 1,
            total: 1,
          }),
    );
    await renderList();

    expect(await screen.findByText('First item')).toBeInTheDocument();
    const list = urls().find((url) => url.pathname === PATH);
    expect(list?.searchParams.get('page')).toBe('1');
    expect(list?.searchParams.get('limit')).toBe('20');
    expect(list?.searchParams.get('count')).toBe('true');
    expect(list?.searchParams.get('sort')).toBe('-createdAt');
    expect(list?.searchParams.get('fields')).toBe('title,status');
  });

  it("keeps its pages under the feature's list key, where a write refreshes them", async () => {
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json({
            items: [{ id: '1', title: 'First item', status: 'draft' }],
            nextCursor: null,
            page: 1,
            nextPage: null,
            pageCount: 1,
            total: 1,
          }),
    );
    const { client } = await renderList();
    await screen.findByText('First item');
    const pages = client
      .getQueryCache()
      .findAll({ queryKey: recordKeys.lists(PATH) });
    expect(pages).toHaveLength(1);
    // The list route, then the page's params (no placeholders on this route).
    expect(pages[0]!.queryKey).toHaveLength(3);
    await client.invalidateQueries({ queryKey: recordKeys.lists(PATH) });
    expect(
      urls().filter((url) => url.pathname === PATH).length,
    ).toBeGreaterThan(1);
  });

  it('searches once the typing pauses, not once a keystroke', async () => {
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json(listPage([{ id: '1', title: 'First item', status: 'draft' }])),
    );
    await renderList();
    const user = userEvent.setup();
    await user.type(
      await screen.findByRole('searchbox', { name: 'Search' }),
      'invoice',
    );

    await waitFor(() => expect(listed('q')).toContain('invoice'));
    // Still one, once the pause is well over.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(listed('q').filter(Boolean)).toEqual(['invoice']);
  });

  it('shows the search the URL has when it changes from outside', async () => {
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json(listPage([{ id: '1', title: 'First item', status: 'draft' }])),
    );
    const { navigate } = await renderList('?q=foo');
    const box = await screen.findByRole('searchbox', { name: 'Search' });
    expect(box).toHaveValue('foo');

    // The sidebar's link to the bare list (or back and forward).
    navigate('');
    await waitFor(() => expect(box).toHaveValue(''));
    navigate('?q=bar');
    await waitFor(() => expect(box).toHaveValue('bar'));
  });

  it('asks only for pages the API serves: page and perPage within its limits', async () => {
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json({
            ...description,
            limits: { defaultLimit: 50, maxLimit: 100, maxOffset: 10_000 },
          })
        : json(listPage([{ id: '1', title: 'First item', status: 'draft' }])),
    );
    const first = await renderList('?page=0&perPage=500');
    await screen.findByText('First item');
    // ?page=0 and a limit past 100 are a 400: the first page, 100 rows.
    expect(listed('page')).not.toContain('0');
    expect(listed('limit')).not.toContain('500');
    expect(listed('page').at(-1)).toBe('1');
    expect(listed('limit').at(-1)).toBe('100');
    first.unmount();

    // No page starts past row 10,000 (a 400): the last one that does.
    mocks.fetch.mockClear();
    await renderList('?page=999&perPage=50');
    await screen.findByText('First item');
    expect(listed('page')).not.toContain('999');
    expect(listed('page').at(-1)).toBe('200');
  });

  it('moves a page past the end back to the last one, not to "nothing here"', async () => {
    mocks.fetch.mockImplementation(async (request?: Request) => {
      if (request?.url.includes('/v1/lists/')) {
        return json(description);
      }
      const page = Number(
        new URL(request?.url ?? PATH, 'http://api.test').searchParams.get(
          'page',
        ) ?? 1,
      );
      return json(
        page <= 2
          ? listPage(
              [{ id: '1', title: 'Second page', status: 'draft' }],
              page,
              2,
            )
          : listPage([], page, 2),
      );
    });
    await renderList('?page=9');

    expect(await screen.findByText('Second page')).toBeInTheDocument();
    expect(listed('page').at(-1)).toBe('2');
    expect(screen.queryByText('Nothing here yet')).toBeNull();
  });

  it("fills the route's placeholders, and heads and describes the list as asked", async () => {
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json({
            items: [{ id: '1', title: 'First item', status: 'draft' }],
            nextCursor: null,
            page: 1,
            nextPage: null,
            pageCount: 1,
            total: 1,
          }),
    );
    await renderList('', 'en', {
      path: '/v1/parents/{parentId}/items',
      pathParams: { parentId: 'p-1' },
      query: { fixed: 'yes' },
      subtitle: 'What the parent holds.',
      headingLevel: 2,
    });

    expect(await screen.findByText('First item')).toBeInTheDocument();
    const list = urls().find((url) => url.pathname === '/v1/parents/p-1/items');
    expect(list?.searchParams.get('fixed')).toBe('yes');
    expect(
      screen.getByRole('heading', { level: 2, name: 'Test items' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.getByText('What the parent holds.')).toBeInTheDocument();
  });

  it('asks again while its rows say they are not settled', async () => {
    let calls = 0;
    mocks.fetch.mockImplementation(async (request?: Request) => {
      if (request?.url.includes('/v1/lists/')) return json(description);
      calls++;
      return json({
        items: [
          {
            id: '1',
            title: 'First item',
            status: calls < 2 ? 'draft' : 'published',
          },
        ],
        nextCursor: null,
        page: 1,
        nextPage: null,
        pageCount: 1,
        total: 1,
      });
    });
    await renderList('', 'en', {
      refetchInterval: (rows: unknown[]) =>
        (rows as Row[]).some((row) => row.status === 'draft') ? 50 : false,
    });

    expect(await screen.findByText('published')).toBeInTheDocument();
    const settled = calls;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toBe(settled);
  });

  it("sends the URL's filter as the API's JSON", async () => {
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json({
            items: [],
            nextCursor: null,
            page: 1,
            pageCount: 0,
            total: 0,
          }),
    );
    await renderList('?title=report&sort=title.asc&q=hello');

    await waitFor(() =>
      expect(urls().some((url) => url.pathname === PATH)).toBe(true),
    );
    const list = urls().find((url) => url.pathname === PATH);
    expect(JSON.parse(list?.searchParams.get('filter') ?? 'null')).toEqual({
      and: [{ field: 'title', op: 'contains', value: 'report' }],
    });
    expect(list?.searchParams.get('sort')).toBe('title');
    expect(list?.searchParams.get('q')).toBe('hello');
  });

  // capability:bulk begin
  it("selects all matching within the page's own scope, not the whole tenant", async () => {
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json({
            ...listPage([{ id: '1', title: 'First item', status: 'draft' }]),
            total: 5,
          }),
    );
    await renderList('?q=quarterly', 'en', {
      query: { 'status.in': 'draft' },
      bulkActions: (context) => (
        <output aria-label="Run on">{JSON.stringify(context.selection)}</output>
      ),
    });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('checkbox', { name: 'Select all' }),
    );
    await user.click(
      await screen.findByRole('button', { name: 'Select all 5 matching' }),
    );
    expect(
      JSON.parse(screen.getByLabelText('Run on').textContent ?? 'null'),
    ).toEqual({ filter: { 'status.in': 'draft', q: 'quarterly' } });
  });
  // capability:bulk end

  it('says so when there is nothing, and when the API fails', async () => {
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json({
            items: [],
            nextCursor: null,
            page: 1,
            pageCount: 0,
            total: 0,
          }),
    );
    const first = await renderList();
    expect(await screen.findByText('Nothing here yet')).toBeInTheDocument();
    first.unmount();

    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json(
            {
              status: 403,
              code: 'forbidden',
              detail: 'You may not read test items.',
            },
            403,
          ),
    );
    await renderList();
    expect(
      await screen.findByText('You may not read test items.'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Try again' }),
    ).toBeInTheDocument();
  });

  const respond = (list: unknown, extra: Record<string, unknown> = {}) =>
    mocks.fetch.mockImplementation(async (request?: Request) => {
      const url = request?.url ?? '';
      // A reference's records, as its filter searches them.
      if (url.includes('/options')) return json(extra.options ?? { items: [] });
      if (url.includes('/v1/lists/')) return json(list);
      // capability:tags begin
      if (url.includes('/v1/tags')) return json(extra.tags);
      // capability:tags end
      if (url.includes('/v1/people')) {
        const people = extra.people as (url: URL) => unknown;
        return json(people(new URL(url)));
      }
      if (url.includes('/v1/organizational-units')) {
        return json(extra.units ?? { items: [], nextCursor: null });
      }
      // A member's session: none of the administrators' routes.
      if (url.includes('/v1/access/')) {
        return json({ status: 403, code: 'forbidden', detail: 'No.' }, 403);
      }
      return json({
        items: (extra.rows as object[] | undefined) ?? [
          {
            id: '1',
            title: 'First',
            status: 'draft',
            custom: { region: 'eu' },
          },
        ],
        nextCursor: null,
        page: 1,
        pageCount: 1,
        total: 1,
      });
    });

  it('adds the custom fields as hidden columns, and sends custom.<key>', async () => {
    const custom = {
      name: 'custom.region',
      type: 'enum',
      options: ['eu', 'us'],
      operators: ['eq', 'in'],
      sortable: true,
      custom: true,
      label: 'Region',
    };
    respond({
      ...description,
      fields: [...description.fields, custom],
      select: [...description.select, 'custom.region'],
    });
    await renderList('?custom.region=in.eu&sort=custom.region.asc');

    expect(await screen.findByText('First')).toBeInTheDocument();
    expect(
      screen.queryByRole('columnheader', { name: /Region/ }),
    ).not.toBeInTheDocument();
    const list = urls().find((url) => url.pathname === PATH);
    expect(list?.searchParams.get('fields')).toBe('title,status');
    expect(list?.searchParams.get('sort')).toBe('custom.region');
    expect(JSON.parse(list?.searchParams.get('filter') ?? 'null')).toEqual({
      and: [{ field: 'custom.region', op: 'in', value: ['eu'] }],
    });

    // jsdom has neither, and the popover and the list measure and scroll.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Element.prototype.scrollIntoView = () => {};
    await userEvent.click(screen.getByRole('button', { name: 'View columns' }));
    await userEvent.click(await screen.findByText('Region'));
    await waitFor(() => {
      const last = urls()
        .filter((url) => url.pathname === PATH)
        .at(-1);
      expect(last?.searchParams.get('fields')).toBe(
        'title,status,custom.region',
      );
    });
  });

  // capability:tags begin
  it("filters by the tenant's tags through the tag picker", async () => {
    respond(
      {
        ...description,
        fields: [
          ...description.fields,
          {
            name: 'tag',
            type: 'uuid',
            operators: ['eq', 'in'],
            sortable: false,
            custom: false,
            ref: 'tag',
          },
        ],
      },
      { tags: { items: [{ id: 't1', name: 'Urgent', color: '#ef4444' }] } },
    );
    await renderList('?tag=in.t1');

    expect(await screen.findByText('First')).toBeInTheDocument();
    const tags = urls().find((url) => url.pathname === '/v1/tags');
    expect(tags?.searchParams.get('subject')).toBe('TestItem');
    const list = urls().find((url) => url.pathname === PATH);
    expect(JSON.parse(list?.searchParams.get('filter') ?? 'null')).toEqual({
      and: [{ field: 'tag', op: 'in', value: ['t1'] }],
    });
    // Never a column of its own, never asked for.
    expect(list?.searchParams.get('fields')).toBe('title,status');
  });
  // capability:tags end

  // jsdom has neither, and the popovers and the lists measure and scroll.
  const stubLayout = () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Element.prototype.scrollIntoView = () => {};
  };

  const withRefs = {
    ...description,
    fields: [
      ...description.fields,
      {
        name: 'ownerId',
        type: 'string',
        operators: ['eq'],
        sortable: false,
        custom: false,
        ref: 'principal',
      },
      {
        name: 'unitId',
        type: 'uuid',
        operators: ['eq', 'in', 'isNull'],
        sortable: false,
        custom: false,
        ref: 'unit',
      },
    ],
    select: [...description.select, 'ownerId', 'unitId'],
  };

  it('filters by a user found by name, and names them in the filter', async () => {
    stubLayout();
    respond(withRefs, {
      // Found by name: nobody before the search.
      people: (url: URL) => ({
        items:
          url.searchParams.get('q') === 'ad'
            ? [{ key: 'user:1', name: 'Ada Lovelace' }]
            : [{ key: 'user:2', name: 'Grace Hopper' }],
      }),
    });
    await renderList();
    expect(await screen.findByText('First')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Filter' }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'Add filter' }),
    );
    // The first filterable column is the title: pick the owner instead.
    await userEvent.click(screen.getByRole('button', { name: 'Title' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Owner' }));
    await userEvent.click(
      await screen.findByRole('button', { name: /Owner filter value/i }),
    );
    await userEvent.type(
      await screen.findByLabelText('Search Owner options'),
      'ad',
    );
    await userEvent.click(
      await screen.findByText('Ada Lovelace', { selector: '[cmdk-item] *' }),
    );
    await waitFor(() => {
      const last = urls()
        .filter((url) => url.pathname === PATH)
        .at(-1);
      expect(JSON.parse(last?.searchParams.get('filter') ?? 'null')).toEqual({
        and: [{ field: 'ownerId', op: 'eq', value: 'user:1' }],
      });
    });
    const searched = urls().filter((url) => url.pathname === '/v1/people');
    expect(searched.at(-1)?.searchParams.get('q')).toBe('ad');
    // The chosen value shows the name, not the key.
    expect(
      screen.getByRole('button', { name: /Owner filter value/i }),
    ).toHaveTextContent('Ada Lovelace');
  });

  it("filters each field by its own type's control, not a text box", async () => {
    stubLayout();
    const typed = {
      ...description,
      fields: [
        ...description.fields,
        ...(
          [
            ['dueOn', 'date', ['eq', 'lt', 'gt']],
            ['quantity', 'number', ['eq', 'gt']],
            ['paid', 'boolean', ['eq']],
          ] as const
        ).map(([name, type, operators]) => ({
          name,
          type,
          operators,
          sortable: true,
          custom: false,
        })),
        {
          name: 'parentId',
          type: 'uuid',
          operators: ['eq', 'in'],
          sortable: false,
          custom: false,
          ref: 'TestItem',
        },
      ],
      select: [...description.select, 'dueOn', 'quantity', 'paid', 'parentId'],
    };
    const PARENT = '0199a3f2-0000-7000-8000-0000000000b1';
    respond(typed, {
      options: { items: [{ id: PARENT, title: 'Spring plan' }] },
    });
    await renderList('', 'en', {
      columns: [
        ...columns,
        ...['dueOn', 'quantity', 'paid'].map((id) => ({
          id,
          accessorKey: id,
          meta: { label: id },
          header: id,
        })),
      ] as ListColumn<Row>[],
    });
    expect(await screen.findByText('First')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Filter' }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'Add filter' }),
    );
    const pick = async (from: string, to: string) => {
      await userEvent.click(screen.getByRole('button', { name: from }));
      await userEvent.click(await screen.findByRole('option', { name: to }));
    };
    await pick('Title', 'dueOn');
    expect(
      await screen.findByRole('button', { name: /dueOn date filter/i }),
    ).toBeInTheDocument();
    await pick('dueOn', 'quantity');
    expect(
      await screen.findByRole('spinbutton', { name: /quantity filter value/i }),
    ).toBeInTheDocument();
    await pick('quantity', 'paid');
    expect(
      await screen.findByRole('combobox', { name: /paid boolean filter/i }),
    ).toBeInTheDocument();
    // A reference to a record: its records, by title, not an id typed in.
    await pick('paid', 'Parent');
    await userEvent.click(
      await screen.findByRole('button', { name: /Parent filter value/i }),
    );
    await userEvent.click(
      await screen.findByText('Spring plan', { selector: '[cmdk-item] *' }),
    );
    await waitFor(() => {
      const last = urls()
        .filter((url) => url.pathname === PATH)
        .at(-1);
      expect(JSON.parse(last?.searchParams.get('filter') ?? 'null')).toEqual({
        and: [{ field: 'parentId', op: 'in', value: [PARENT] }],
      });
    });
  });

  const NORTH = '0199a3f2-0000-7000-8000-0000000000a1';
  const ADA = '0199a3f2-0000-7000-8000-000000000001';

  it('names the units of the filter for any member, and takes "is empty"', async () => {
    stubLayout();
    respond(withRefs, {
      units: {
        items: [{ id: NORTH, name: 'North', parentId: null, depth: 0 }],
        nextCursor: null,
      },
    });
    const first = await renderList(`?unitId=in.${NORTH}`);
    expect(await screen.findByText('First')).toBeInTheDocument();
    const list = urls().find((url) => url.pathname === PATH);
    expect(JSON.parse(list?.searchParams.get('filter') ?? 'null')).toEqual({
      and: [{ field: 'unitId', op: 'in', value: [NORTH] }],
    });
    // Ref columns the list may select start hidden: `fields=` is unchanged.
    expect(list?.searchParams.get('fields')).toBe('title,status');
    await userEvent.click(screen.getByRole('button', { name: /Filter/ }));
    const value = await screen.findByRole('button', {
      name: /Unit filter value/i,
    });
    // Its name comes with a request of its own.
    await waitFor(() => expect(value).toHaveTextContent('North'));
    // The units come from the route any member may read.
    expect(
      urls().some((url) => url.pathname === '/v1/access/organizational-units'),
    ).toBe(false);
    first.unmount();

    mocks.fetch.mockReset();
    respond(withRefs);
    await renderList('?unitId=is.empty');
    expect(await screen.findByText('First')).toBeInTheDocument();
    await waitFor(() => {
      const last = urls()
        .filter((url) => url.pathname === PATH)
        .at(-1);
      expect(JSON.parse(last?.searchParams.get('filter') ?? 'null')).toEqual({
        and: [{ field: 'unitId', op: 'isNull', value: true }],
      });
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('names the owner in the filter for a member without manageUsers', async () => {
    stubLayout();
    // `/v1/access/*` answers 403 (respond): only the lookup names ADA.
    respond(withRefs, {
      people: (url: URL) => ({
        items:
          url.searchParams.get('key') === `user:${ADA}`
            ? [{ key: `user:${ADA}`, name: 'Ada Lovelace' }]
            : [],
      }),
    });
    await renderList(`?ownerId=eq.user:${ADA}`);
    expect(await screen.findByText('First')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Filter/ }));
    const value = await screen.findByRole('button', {
      name: /Owner filter value/i,
    });
    await waitFor(() => expect(value).toHaveTextContent('Ada Lovelace'));
    expect(urls().some((url) => url.pathname === '/v1/access/principals')).toBe(
      false,
    );
  });

  it('shows the owners and units of a page by name, in one request each', async () => {
    stubLayout();
    const owners = Array.from(
      { length: 6 },
      (_, n) => `0199a3f2-0000-7000-8000-0000000001${n}0`,
    );
    respond(withRefs, {
      rows: owners.map((owner, n) => ({
        id: String(n),
        title: `Row ${n}`,
        status: 'draft',
        ownerId: `user:${owner}`,
        unitId: NORTH,
      })),
      people: (url: URL) => ({
        items: (url.searchParams.get('key') ?? '')
          .split(',')
          .map((key, n) => ({ key, name: `Person ${n}` })),
      }),
      units: {
        items: [{ id: NORTH, name: 'North', parentId: null, depth: 0 }],
        nextCursor: null,
      },
    });
    await renderList();
    expect(await screen.findByText('Row 0')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'View columns' }));
    await userEvent.click(await screen.findByText('Owner'));
    await userEvent.click(await screen.findByText('Unit'));

    expect(await screen.findByText('Person 5')).toBeInTheDocument();
    expect(screen.getAllByText('North')).toHaveLength(6);
    const lookups = urls().filter(
      (url) => url.pathname === '/v1/people' && url.searchParams.has('key'),
    );
    expect(lookups).toHaveLength(1);
    expect(lookups[0]?.searchParams.get('key')?.split(',')).toEqual(
      owners.map((owner) => `user:${owner}`),
    );
    const units = urls().filter(
      (url) =>
        url.pathname === '/v1/organizational-units' &&
        url.searchParams.has('id'),
    );
    // One unit on six rows: asked once.
    expect(units).toHaveLength(1);
  });
});

describe('PageHeader and EmptyState', () => {
  it('renders the title as an h1 (h2 when asked), with description, badges and actions', () => {
    render(
      <>
        <PageHeader
          title="Roles"
          description="Who can do what"
          badges={<span>Built-in</span>}
          actions={<button type="button">New</button>}
        />
        <PageHeader title="Section" level={2} />
      </>,
    );

    expect(
      screen.getByRole('heading', { level: 1, name: 'Roles' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Section' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Who can do what')).toBeInTheDocument();
    expect(screen.getByText('Built-in')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New' })).toBeInTheDocument();
  });

  it('shows an empty state as a status with its action', () => {
    render(
      <EmptyState
        title="No tags yet."
        description="Tag a record to see it here."
        action={<button type="button">Add</button>}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent('No tags yet.');
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
  });

  describe('Export and Schedule report (#819)', () => {
    const items = () =>
      mocks.fetch.mockImplementation(async (request?: Request) =>
        request?.url.includes('/v1/lists/')
          ? json(description)
          : request?.url.endsWith('/v1/data/exports')
            ? // Refused: the page's dialog needs no router for the job it would follow.
              json({ title: 'Refused', status: 400 }, 400)
            : json(
                listPage([{ id: '1', title: 'First item', status: 'draft' }]),
              ),
      );

    it('shows both for a subject with an export, and sends the list filter, search, sort and scope', async () => {
      mocks.exports = [{ name: 'test-items', subject: 'TestItem' }];
      items();
      await renderList(
        '?q=quarterly&title=report&sort=title.desc',
        'en',
        // The page's own scope: a flat filter on a list field is sent, `include` (a route option) is not.
        { query: { 'status.in': 'draft', include: 'can' } },
      );
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Export' }));
      await user.click(
        await screen.findByRole('button', { name: 'Start the export' }),
      );
      await waitFor(() =>
        expect(
          mocks.fetch.mock.calls.some(
            ([r]) => (r as Request).method === 'POST',
          ),
        ).toBe(true),
      );
      const post = mocks.fetch.mock.calls
        .map(([r]) => r as Request)
        .find((r) => r.method === 'POST')!;
      expect(await post.json()).toEqual({
        name: 'test-items',
        format: 'csv',
        // `title=report` is the table's own filter: the list's advanced `filter`.
        filters: {
          'status.in': 'draft',
          filter: expect.stringContaining('"field":"title"'),
          q: 'quarterly',
        },
        sort: '-title',
      });
    });

    it('sends the default sort when the list is not sorted', async () => {
      mocks.exports = [{ name: 'test-items', subject: 'TestItem' }];
      items();
      await renderList();
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Export' }));
      await user.click(
        await screen.findByRole('button', { name: 'Start the export' }),
      );
      await waitFor(() =>
        expect(
          mocks.fetch.mock.calls.some(
            ([r]) => (r as Request).method === 'POST',
          ),
        ).toBe(true),
      );
      const post = mocks.fetch.mock.calls
        .map(([r]) => r as Request)
        .find((r) => r.method === 'POST')!;
      expect(await post.json()).toMatchObject({ sort: '-createdAt' });
    });

    it('shows neither without an export for the subject, nor when the page opts out', async () => {
      items();
      mocks.exports = [{ name: 'notifications', subject: 'Notification' }];
      const first = await renderList();
      await screen.findByText('First item');
      expect(
        screen.queryByRole('button', { name: 'Export' }),
      ).not.toBeInTheDocument();
      first.unmount();

      mocks.exports = [{ name: 'test-items', subject: 'TestItem' }];
      await renderList('', 'en', { exportable: false });
      await screen.findByText('First item');
      expect(
        screen.queryByRole('button', { name: 'Export' }),
      ).not.toBeInTheDocument();
    });
  });
});

describe('ListPage on a phone', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.exports = [];
    vi.stubGlobal('innerWidth', 500);
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json(listPage([{ id: '1', title: 'First item', status: 'draft' }])),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows each row as a card: the title, labelled lines, not what is hidden', async () => {
    await renderList('', 'en', {
      columns: [
        ...columns,
        {
          id: 'secret',
          accessorKey: 'title',
          meta: { label: 'Secret', mobile: 'hidden' },
          header: 'Secret',
        },
      ],
    });
    const card = (await screen.findByText('First item')).closest('li')!;
    expect(within(card).getByText('Status')).toBeInTheDocument();
    expect(within(card).getByText('draft')).toBeInTheDocument();
    expect(within(card).queryByText('Secret')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('loads more rows on the same page instead of paging, up to the limit', async () => {
    mocks.fetch.mockImplementation(async (request?: Request) =>
      request?.url.includes('/v1/lists/')
        ? json(description)
        : json(
            listPage([{ id: '1', title: 'First item', status: 'draft' }], 1, 3),
          ),
    );
    await renderList();
    await screen.findByText('First item');
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(listed('limit').at(-1)).toBe('40'));
    expect(listed('page').at(-1)).toBe('1');
  });

  it('keeps the views, filters and sort in a sheet', async () => {
    await renderList();
    await screen.findByText('First item');
    await userEvent.click(
      screen.getByRole('button', { name: 'Filter & sort' }),
    );
    const sheet = within(await screen.findByRole('dialog'));
    expect(
      sheet.getByRole('heading', { name: 'Filter & sort' }),
    ).toBeInTheDocument();
    expect(sheet.getAllByRole('button').length).toBeGreaterThan(1);
  });
});

describe('ListPage record views', () => {
  const views = {
    board: { field: 'status', readOnly: false },
    calendar: { fields: ['dueOn'], readOnly: false },
    timeline: { start: 'startsOn', end: 'dueOn' },
  };
  const described = {
    ...description,
    fields: [
      ...description.fields,
      ...['startsOn', 'dueOn'].map((name) => ({
        name,
        type: 'date',
        operators: ['gte', 'lt', 'isNull'],
        sortable: true,
        custom: false,
      })),
    ],
    select: ['title', 'status', 'startsOn', 'dueOn'],
    views,
  };
  // Around today: the calendar opens on the current month.
  const day = (offset: number) =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const draft = {
    id: '1',
    title: 'First item',
    status: 'draft',
    startsOn: day(-3),
    dueOn: day(0),
    can: { update: true },
  };
  let patch: Request | undefined;
  let patchStatus = 200;

  /** The list answers by the board column's status; the record route has an ETag. */
  const answer =
    (rows: Record<string, unknown>[]) => async (request?: Request) => {
      const url = new URL(request!.url);
      if (url.pathname === '/v1/auth/me') {
        return json({ user: { timezone: 'UTC' }, can: {} });
      }
      if (url.pathname.startsWith('/v1/lists/')) return json(described);
      if (url.pathname === `${PATH}/1`) {
        if (request!.method === 'PATCH') {
          patch = request!.clone();
          return patchStatus === 200
            ? json({ ...draft, status: 'published' })
            : json(
                {
                  title: 'Precondition failed',
                  status: 412,
                  code: 'precondition_failed',
                },
                412,
              );
        }
        return new Response(JSON.stringify(draft), {
          headers: { 'content-type': 'application/json', etag: '"v1"' },
        });
      }
      const filter = JSON.parse(url.searchParams.get('filter') ?? '{"and":[]}');
      const status = filter.and.find(
        (c: { field: string }) => c.field === 'status',
      )?.value;
      return json(
        listPage(
          rows.filter(
            (row) => status === undefined || row.status === status,
          ) as Row[],
        ),
      );
    };

  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.exports = [];
    patch = undefined;
    patchStatus = 200;
  });

  it('offers a board of the status, one query a column, and moves a card with its ETag', async () => {
    mocks.fetch.mockImplementation(answer([draft]));
    await renderList('?layout=board');

    const column = await screen.findByRole('region', { name: /^draft/ });
    expect(await within(column).findByText('First item')).toBeInTheDocument();
    // A column is a query of the list: the status equal to it, nothing else.
    const filters = urls()
      .filter((url) => url.pathname === PATH && url.searchParams.has('filter'))
      .map((url) => JSON.parse(url.searchParams.get('filter')!));
    expect(filters).toContainEqual({
      and: [{ field: 'status', op: 'eq', value: 'published' }],
    });

    await userEvent.click(
      within(column).getByRole('button', { name: 'Move First item' }),
    );
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'Move to published' }),
    );
    await waitFor(() => expect(patch).toBeDefined());
    expect(patch!.method).toBe('PATCH');
    expect(patch!.headers.get('if-match')).toBe('"v1"');
    expect(await patch!.json()).toEqual({ status: 'published' });
  });

  it('puts the card back when the update is refused', async () => {
    patchStatus = 412;
    mocks.fetch.mockImplementation(answer([draft]));
    await renderList('?layout=board');

    const column = await screen.findByRole('region', { name: /^draft/ });
    await userEvent.click(
      await within(column).findByRole('button', { name: 'Move First item' }),
    );
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'Move to published' }),
    );
    await waitFor(() => expect(patch).toBeDefined());
    // Back in its column, and not left in the other one.
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: /^draft/ })).getByText(
          'First item',
        ),
      ).toBeInTheDocument(),
    );
    expect(
      within(screen.getByRole('region', { name: /^published/ })).queryByText(
        'First item',
      ),
    ).toBeNull();
  });

  it('offers no move for a record the user may not change', async () => {
    mocks.fetch.mockImplementation(
      answer([{ ...draft, can: { update: false } }]),
    );
    await renderList('?layout=board');
    await screen.findByText('First item');
    expect(screen.queryByRole('button', { name: /^Move / })).toBeNull();
  });

  it('asks the calendar for the visible range only, and shows a date as all day', async () => {
    mocks.fetch.mockImplementation(answer([draft]));
    await renderList('?layout=calendar&title=first');

    await screen.findByRole('button', { name: 'Reschedule First item' });
    const calendar = urls()
      .filter(
        (url) =>
          url.pathname === PATH &&
          url.searchParams.get('filter')?.includes('dueOn'),
      )
      .map((url) => JSON.parse(url.searchParams.get('filter')!).and);
    const [gte, lt] = calendar.at(-1);
    expect([gte.field, gte.op, lt.field, lt.op]).toEqual([
      'dueOn',
      'gte',
      'dueOn',
      'lt',
    ]);
    // Six whole weeks, and the table's own filter still applies.
    expect((Date.parse(lt.value) - Date.parse(gte.value)) / 86_400_000).toBe(
      42,
    );
    expect(calendar.at(-1)).toContainEqual({
      field: 'title',
      op: 'contains',
      value: 'first',
    });
    expect(screen.getAllByText('All day').length).toBeGreaterThan(0);
  });

  it('reschedules to a valid, different day through the update route', async () => {
    mocks.fetch.mockImplementation(answer([draft]));
    await renderList('?layout=calendar');
    await userEvent.click(
      await screen.findByRole('button', { name: 'Reschedule First item' }),
    );
    const dialog = within(await screen.findByRole('dialog'));
    await userEvent.click(dialog.getByRole('button', { name: 'Reschedule' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent(
      'Choose a different date.',
    );
    expect(patch).toBeUndefined();
    const input = dialog.getByLabelText('New date');
    await userEvent.clear(input);
    await userEvent.type(input, '2026-03-09');
    await userEvent.click(dialog.getByRole('button', { name: 'Reschedule' }));
    await waitFor(() => expect(patch).toBeDefined());
    expect(patch!.headers.get('if-match')).toBe('"v1"');
    expect(await patch!.json()).toEqual({ dueOn: '2026-03-09' });
  });

  it('draws the timeline within a window, lists a bad range apart, and has a list alternative', async () => {
    mocks.fetch.mockImplementation(
      answer([
        { ...draft, startsOn: '2026-03-02', dueOn: '2026-03-05' },
        {
          ...draft,
          id: '2',
          title: 'Backwards',
          startsOn: '2026-03-09',
          dueOn: '2026-03-03',
        },
      ]),
    );
    await renderList('?layout=timeline');

    expect(
      await screen.findByText(/end is before the start/),
    ).toBeInTheDocument();
    const filter = JSON.parse(
      urls()
        .filter((url) => url.pathname === PATH)
        .at(-1)!
        .searchParams.get('filter')!,
    );
    expect(filter.and[0]).toMatchObject({ field: 'startsOn', op: 'lt' });
    expect(filter.and[1].or).toEqual([
      expect.objectContaining({ field: 'dueOn', op: 'gte' }),
      { field: 'dueOn', op: 'isNull', value: true },
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Show as list' }));
    const table = within(await screen.findByRole('table'));
    expect(table.getByText('First item')).toBeInTheDocument();
    expect(table.queryByText('Backwards')).toBeNull();
    // All-day dates are their own days, whatever the zone.
    expect(table.getByText('Mar 2, 2026')).toBeInTheDocument();
    expect(table.getByText('Mar 5, 2026')).toBeInTheDocument();
  });
});
