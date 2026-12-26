import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient, etagOf, notModified, unwrap } from './client.js';
import { filterParam } from './filter.js';
import { ApiError, parseProblem } from './problem.js';

/** A fetch that records each request and answers with `answer(request)`. */
function fakeFetch(answer: (request: Request) => Response) {
  const requests: Request[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request);
    return answer(request);
  };
  return { fetch: fetch as typeof globalThis.fetch, requests };
}

const json = (
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
  });

const BASE = 'https://api.example.com';

describe('problem details', () => {
  it('flattens a problem into an ApiError', async () => {
    const error = await ApiError.fromResponse(
      json(
        {
          type: 'about:blank',
          title: 'Bad Request',
          status: 400,
          detail: 'The request is invalid.',
          code: 'validation_failed',
          errors: [{ path: 'title', message: 'Required' }, { nonsense: 1 }],
          requestId: 'req-1',
        },
        { status: 400 },
      ),
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 400,
      code: 'validation_failed',
      detail: 'The request is invalid.',
      errors: [{ path: 'title', message: 'Required' }],
      requestId: 'req-1',
      message: 'The request is invalid.',
    });
  });

  it('keeps extra fields, and copes with a body that is no problem', () => {
    expect(
      parseProblem(412, '{"code":"precondition_failed","etag":"\\"v2\\""}')
        .etag,
    ).toBe('"v2"');
    const html = parseProblem(502, '<html>Bad gateway</html>', 'from-header');
    expect(html).toEqual({
      status: 502,
      detail: '<html>Bad gateway</html>',
      requestId: 'from-header',
    });
    expect(new ApiError(parseProblem(503, '')).code).toBe('http_503');
  });
});

describe('createApiClient', () => {
  it('sends an API key or a token as a bearer, and the cookie with include', async () => {
    const { fetch, requests } = fakeFetch(() => json({ unread: 0 }));
    await createApiClient({
      baseUrl: BASE,
      fetch,
      credentials: { apiKey: 'sk_a_b' },
    }).GET('/v1/notifications/unread-count');
    let calls = 0;
    await createApiClient({
      baseUrl: BASE,
      fetch,
      credentials: { token: () => `jwt-${++calls}` },
    }).GET('/v1/notifications/unread-count');
    await createApiClient({ baseUrl: BASE, fetch, credentials: 'include' }).GET(
      '/v1/notifications/unread-count',
    );
    expect(
      requests.map((request) => request.headers.get('authorization')),
    ).toEqual(['Bearer sk_a_b', 'Bearer jwt-1', null]);
    expect(requests[2].credentials).toBe('include');
  });

  it('sends the languages it was given', async () => {
    const { fetch, requests } = fakeFetch(() => json({ unread: 0 }));
    await createApiClient({
      baseUrl: BASE,
      fetch,
      language: 'de',
      lang: 'ar',
    }).GET('/v1/notifications/unread-count');
    expect(requests[0].headers.get('accept-language')).toBe('de');
    expect(requests[0].headers.get('x-lang')).toBe('ar');
  });

  it('adds a fresh Idempotency-Key to every POST, and keeps one the caller set', async () => {
    const { fetch, requests } = fakeFetch(() =>
      json({ id: '1' }, { status: 201 }),
    );
    let n = 0;
    const api = createApiClient({
      baseUrl: BASE,
      fetch,
      idempotencyKey: () => `key-${++n}`,
    });
    const body = { title: 'Hello', body: 'World' };
    await api.POST('/v1/notes', { body });
    await api.POST('/v1/notes', { body });
    await api.POST('/v1/notes', {
      body,
      params: { header: { 'Idempotency-Key': 'mine' } },
    });
    await api.GET('/v1/notifications/unread-count');
    expect(
      requests.map((request) => request.headers.get('idempotency-key')),
    ).toEqual(['key-1', 'key-2', 'mine', null]);
  });

  describe('a POST that got no answer', () => {
    afterEach(() => vi.useRealTimers());

    const note = { title: 'Hello', body: 'World' };
    const lost = () => {
      throw new TypeError('Failed to fetch');
    };
    const created = () => json({ id: '1' }, { status: 201 });

    /** A client whose requests get these answers in turn, and the keys it sent. */
    const clientOf = (...answers: (() => Response)[]) => {
      const { fetch, requests } = fakeFetch(() =>
        answers[requests.length - 1](),
      );
      return {
        api: createApiClient({ baseUrl: BASE, fetch }),
        key: (n: number) => requests[n].headers.get('idempotency-key'),
      };
    };

    it('is sent again with the same key, until an answer comes', async () => {
      const cutOff = () => new Response('{"id":', { status: 201 });
      const { api, key } = clientOf(lost, cutOff, created, created);
      const post = () => api.POST('/v1/notes', { body: { ...note } });
      await expect(post()).rejects.toThrow('Failed to fetch');
      await expect(post()).rejects.toThrow(SyntaxError);
      await post();
      await post();
      expect([key(1), key(2)]).toEqual([key(0), key(0)]);
      expect(key(3)).not.toBe(key(0));
    });

    it.each([
      [400, 'validation_failed', 'a new key'],
      // Nobody said what became of the first try.
      [401, 'unauthorized', 'the same key'],
      [429, 'rate_limited', 'the same key'],
      [409, 'IDEMPOTENCY_KEY_IN_USE', 'the same key'],
      [504, undefined, 'the same key'],
    ])('after a %i %s it takes %s', async (status, code, next) => {
      const { api, key } = clientOf(
        () => json({ status, code }, { status }),
        created,
      );
      const post = () => api.POST('/v1/notes', { body: note });
      await expect(post()).rejects.toMatchObject({ status });
      await post();
      expect(key(1) === key(0)).toBe(next === 'the same key');
    });

    it('keeps the key for that call alone, one for each in flight', async () => {
      const { api, key } = clientOf(...Array(3).fill(lost), created, created);
      const post = (title: string) =>
        api.POST('/v1/notes', { body: { ...note, title } });
      await Promise.allSettled([post('a'), post('a')]);
      await expect(post('b')).rejects.toThrow();
      expect(new Set([key(0), key(1), key(2)]).size).toBe(3);
      await Promise.all([post('a'), post('a')]);
      expect([key(3), key(4)]).toEqual([key(0), key(1)]);
    });

    it('is a new call once a record of the same kind was changed', async () => {
      const { api, key } = clientOf(lost, created, lost, created, created);
      const params = { path: { id: '1' } };
      const post = () => api.POST('/v1/notes', { body: note });
      await expect(post()).rejects.toThrow();
      await api.DELETE('/v1/notes/{id}', { params });
      await expect(post()).rejects.toThrow();
      expect(key(2)).not.toBe(key(0));
      // Another kind's change says nothing of it.
      await api.DELETE('/v1/tags/{id}', { params });
      await post();
      expect(key(4)).toBe(key(2));
    });

    it('leaves a form and a key of the caller alone', async () => {
      const { api, key } = clientOf(...Array(3).fill(lost), created);
      const file = () => {
        const body = new FormData();
        body.set('file', new Blob(['a']), 'a.csv');
        return api.POST('/v1/notes', { body: body as never });
      };
      await expect(file()).rejects.toThrow();
      await expect(file()).rejects.toThrow();
      expect(key(1)).not.toBe(key(0));
      const mine = { header: { 'Idempotency-Key': 'mine' } };
      await expect(
        api.POST('/v1/notes', { body: note, params: mine }),
      ).rejects.toThrow();
      await api.POST('/v1/notes', { body: note });
      expect(key(2)).toBe('mine');
      expect(key(3)).not.toBe('mine');
    });

    it('is a new call an hour later', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const { api, key } = clientOf(lost, created);
      const post = () => api.POST('/v1/notes', { body: note });
      await expect(post()).rejects.toThrow();
      vi.setSystemTime(Date.now() + 61 * 60_000);
      await post();
      expect(key(1)).not.toBe(key(0));
    });
  });

  describe('fetch', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('uses a global fetch replaced after the client was created (msw, instrumentation)', async () => {
      const api = createApiClient({ baseUrl: BASE });
      const replacement = fakeFetch(() => json({ unread: 7 }));
      vi.stubGlobal('fetch', replacement.fetch);
      const data = await unwrap(api.GET('/v1/notifications/unread-count'));
      expect(data).toEqual({ unread: 7 });
      expect(replacement.requests).toHaveLength(1);
    });

    it('prefers the fetch it was given', async () => {
      const given = fakeFetch(() => json({ unread: 1 }));
      const api = createApiClient({ baseUrl: BASE, fetch: given.fetch });
      const replacement = fakeFetch(() => json({ unread: 2 }));
      vi.stubGlobal('fetch', replacement.fetch);
      await api.GET('/v1/notifications/unread-count');
      expect(given.requests).toHaveLength(1);
      expect(replacement.requests).toHaveLength(0);
    });
  });

  describe('unwrap', () => {
    it('is undefined for a 2xx without a body, typed undefined for such operations', async () => {
      const { fetch } = fakeFetch(() => new Response(null, { status: 204 }));
      const api = createApiClient({ baseUrl: BASE, fetch });
      const switched: undefined = await unwrap(
        api.POST('/v1/auth/tenant', { body: { tenantId: 't1' } }),
      );
      const revoked: undefined = await unwrap(
        api.DELETE('/v1/auth/sessions/{id}', { params: { path: { id: 's' } } }),
      );
      // DELETE /v1/settings/{key} declares its 204 too (#111).
      const reset: undefined = await unwrap(
        api.DELETE('/v1/settings/{key}', {
          params: { path: { key: 'notes.richText' } },
        }),
      );
      expect(switched).toBeUndefined();
      expect(revoked).toBeUndefined();
      expect(reset).toBeUndefined();
      // A 200 with an empty body counts as no content too.
      const empty = createApiClient({
        baseUrl: BASE,
        fetch: fakeFetch(() => new Response('', { status: 200 })).fetch,
      });
      await expect(
        unwrap(empty.GET('/v1/notifications/unread-count')),
      ).resolves.toBeUndefined();
    });

    it('still throws on a 304 and on a real error', async () => {
      const notChanged = createApiClient({
        baseUrl: BASE,
        fetch: fakeFetch(() => new Response(null, { status: 304 })).fetch,
      });
      await expect(
        unwrap(notChanged.GET('/v1/notifications/unread-count')),
      ).rejects.toMatchObject({ status: 304, code: 'not_modified' });
      const failing = createApiClient({
        baseUrl: BASE,
        fetch: fakeFetch(() =>
          json({ status: 403, code: 'forbidden' }, { status: 403 }),
        ).fetch,
      });
      await expect(
        unwrap(failing.POST('/v1/auth/tenant', { body: { tenantId: 't1' } })),
      ).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    });
  });

  it('throws the problem of an answer that is not 2xx', async () => {
    const { fetch } = fakeFetch(() =>
      json(
        { status: 404, code: 'not_found', detail: 'Note x not found.' },
        {
          status: 404,
          headers: { 'content-type': 'application/problem+json' },
        },
      ),
    );
    const api = createApiClient({ baseUrl: BASE, fetch });
    const failure = api.GET('/v1/notes/{id}', {
      params: { path: { id: 'x' } },
    });
    await expect(failure).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    });
  });

  it('reads the ETag, and treats 304 as not modified rather than an error', async () => {
    const { fetch, requests } = fakeFetch((request) =>
      request.headers.get('if-none-match') === '"v1"'
        ? new Response(null, { status: 304, headers: { etag: '"v1"' } })
        : json({ id: 'n1' }, { headers: { etag: '"v1"' } }),
    );
    const api = createApiClient({ baseUrl: BASE, fetch });
    const first = await api.GET('/v1/notes/{id}', {
      params: { path: { id: 'n1' } },
    });
    expect(etagOf(first)).toBe('"v1"');
    expect(notModified(first)).toBe(false);
    const again = await api.GET('/v1/notes/{id}', {
      params: {
        path: { id: 'n1' },
        header: { 'If-None-Match': etagOf(first) },
      },
    });
    expect(requests[1].headers.get('if-none-match')).toBe('"v1"');
    expect(notModified(again)).toBe(true);
    await expect(unwrap(Promise.resolve(again))).rejects.toMatchObject({
      code: 'not_modified',
    });
  });

  it('pages through a list by its nextCursor', async () => {
    const pages: Record<
      string,
      { items: { id: string }[]; nextCursor: string | null }
    > = {
      '': { items: [{ id: 'a' }, { id: 'b' }], nextCursor: 'b' },
      b: { items: [{ id: 'c' }], nextCursor: 'c' },
      c: { items: [], nextCursor: null },
    };
    const { fetch, requests } = fakeFetch((request) =>
      json(pages[new URL(request.url).searchParams.get('cursor') ?? '']),
    );
    const api = createApiClient({ baseUrl: BASE, fetch });
    const ids: string[] = [];
    for await (const note of api.items('/v1/notes', {
      limit: '2',
      filter: filterParam({ field: 'status', op: 'in', value: ['draft'] }),
    })) {
      ids.push(note.id);
    }
    expect(ids).toEqual(['a', 'b', 'c']);
    const urls = requests.map((request) => new URL(request.url));
    expect(urls.map((url) => url.searchParams.get('cursor'))).toEqual([
      null,
      'b',
      'c',
    ]);
    expect(urls.every((url) => url.searchParams.get('limit') === '2')).toBe(
      true,
    );
    expect(JSON.parse(urls[0].searchParams.get('filter')!)).toEqual({
      field: 'status',
      op: 'in',
      value: ['draft'],
    });
  });
});
