import { http, HttpResponse } from 'msw/http';
import { problem, server, signedInUser } from '@/test/server';

// The record panels' routes (comments, attachments, tags, revisions, the
// people directory) under one record route, in memory. `panelHandlers()` with
// nothing given answers empty lists, which a record page needs; the panels'
// tests pass what they need and read `calls`. The route is the test-only
// subject's unless `record` names a feature's: no feature is assumed, so the
// shared tests stand without any (`pnpm feature:remove`).

/** The test-only subject's record route and subject, as RecordPanels takes them. */
export const TEST_RECORD = {
  subject: 'TestItem',
  path: '/v1/test-items/{id}',
} as const;

export const MAYA = {
  id: '0199a3f2-0000-7000-8000-000000000002',
  email: 'maya@example.com',
  name: 'Maya Patel',
};

/** What a subject takes, as `GET /v1/lists/{subject}` says it. */
export type PanelCapabilities = {
  comments: boolean;
  attachments: boolean;
  // capability:tags begin
  tags: boolean;
  // capability:tags end
  revisions: boolean;
  // capability:journal begin
  /** The record's journal (`…/{id}/journal`); off unless a test asks. */
  journal?: boolean;
  // capability:journal end
  /** PDF documents of the record; off unless a test asks. */
  pdf?: boolean;
  /** Watching the record (`…/{id}/watch`); off unless a test asks. */
  watch?: boolean;
  /** Duplicates and merging (`…/{id}/duplicates`, `…/{id}/merge`); off unless a test asks. */
  merge?: boolean;
};

export const EVERY_PANEL: PanelCapabilities = {
  comments: true,
  attachments: true,
  // capability:tags begin
  tags: true,
  // capability:tags end
  revisions: true,
};

// capability:attachments begin
/** The object store's origin, in the tests of direct uploads. */
const STORE = 'https://files.example.test';

/** What a bucket with the CORS rule the docs ask for answers (the browser enforces it). */
const BUCKET_CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'PUT',
  'access-control-allow-headers': '*',
};
// capability:attachments end

export const ATTACHMENT_LIMITS = {
  maxBytes: 25 * 1024 * 1024,
  maxMb: 25,
  types: ['image/png', 'application/pdf', 'text/plain'],
};

/**
 * The panels' part of `GET /v1/lists/{subject}`: a feature's test
 * description spreads it (`{ ...description, ...panelsDescription() }`).
 */
export function panelsDescription(
  capabilities: Partial<PanelCapabilities> = EVERY_PANEL,
  attachmentLimits: typeof ATTACHMENT_LIMITS | null = ATTACHMENT_LIMITS,
) {
  const all = { ...EVERY_PANEL, ...capabilities };
  return {
    capabilities: {
      ...all,
      pdf: all.pdf ?? false,
      // capability:journal begin
      journal: all.journal ?? false,
      // capability:journal end
      bulk: false,
      watch: all.watch ?? false,
      search: false,
      transfer: false,
      custom: false,
      events: false,
      numbered: false,
      merge: all.merge ?? false,
      approvals: false,
    },
    attachmentLimits: all.attachments ? attachmentLimits : null,
    // No records refer to it: a test of the related tab serves its own.
    related: [],
  };
}

/** An image's smaller copy, as the API lists it (`renditions.thumb`, `renditions.preview`). */
export type TestRendition = {
  width: number;
  height: number;
  size: number;
  contentType: string;
};

// capability:comments begin
type Comment = {
  id: string;
  subject: string;
  recordId: string;
  author: string;
  authorName: string | null;
  body: string;
  mentions: string[];
  mentionNames: Record<string, string | null>;
  editedAt: string | null;
  createdAt: string;
  updatedAt: string;
};
// capability:comments end

// capability:revisions begin
export type TestRevision = {
  number: number;
  changes: Record<string, { from: unknown; to: unknown }> | null;
  changedBy: string;
  changedByName?: string | null;
  restoredFrom?: number | null;
};

export const sampleRevisions: TestRevision[] = [
  {
    number: 3,
    changes: { title: { from: 'Q3', to: 'Q3 targets' } },
    changedBy: `user:${MAYA.id}`,
    changedByName: MAYA.name,
  },
  {
    number: 2,
    changes: {
      title: { from: 'Draft', to: 'Q3' },
      body: { from: 'a', to: 'Renewals first.' },
    },
    changedBy: `user:${signedInUser.user.id}`,
  },
  { number: 1, changes: null, changedBy: `user:${signedInUser.user.id}` },
];
// capability:revisions end

// capability:journal begin
export type TestJournalEntry = {
  id: string;
  at: string;
  kind: string;
  text?: string | null;
  data?: Record<string, unknown> | null;
  author?: string;
  authorName?: string | null;
};
// capability:journal end

export function panelHandlers(
  options: {
    /**
     * The record's route and subject (`{ subject: 'Invoice', path: '/v1/invoices/{id}' }`).
     * A feature's test serves its own `GET /v1/lists/{subject}` (with
     * `panelsDescription()`); the test-only subject's is served here.
     */
    record?: { subject: string; path: `${string}/{id}` };
    /** What the test-only subject takes (all four panels by default). */
    capabilities?: Partial<PanelCapabilities>;
    attachmentLimits?: typeof ATTACHMENT_LIMITS;
    /** The tenant's people, as `GET /v1/people?q=` searches them. */
    people?: (typeof MAYA)[];
    // capability:comments begin
    comments?: Partial<Comment>[];
    // capability:comments end
    // capability:attachments begin
    attachments?: {
      id: string;
      name: string;
      size: number;
      contentType: string;
      uploadedBy: string;
      locked?: boolean;
      /** `pending` while the malware scan runs; `clean` unless given. */
      scanStatus?: 'pending' | 'clean';
      /** An image's processing (null, not an image, unless given). */
      renditionStatus?: 'pending' | 'ready' | 'failed' | null;
      /** Empty until `renditionStatus` is `ready`. */
      renditions?: { thumb?: TestRendition; preview?: TestRendition };
    }[];
    // capability:attachments end
    // capability:tags begin
    tags?: { id: string; name: string; color: string | null }[];
    // capability:tags end
    // capability:revisions begin
    revisions?: TestRevision[];
    /** The ETag the restore must carry; another is a 412. */
    restoreEtag?: string;
    // capability:revisions end
    // capability:journal begin
    journal?: TestJournalEntry[];
    // capability:journal end
    // capability:attachments begin
    uploadStatus?: number;
    /** What an upload is stored as: `pending` as with MALWARE_SCANNER on. */
    uploadScanStatus?: 'pending' | 'clean';
    /**
     * Direct uploads (`presignedUploads`): how `…/attachments/presign` answers
     * (an error status and code, or a signed URL) and what the object store
     * does with the PUT (`unreachable`: no answer, as a bucket without a CORS
     * rule gives the browser; `refused`: a 403, as an expired link gets).
     */
    direct?: {
      presign?: { status: number; code: string };
      store?: 'ok' | 'unreachable' | 'refused';
    };
    // capability:attachments end
  } = {},
) {
  const { subject, path } = options.record ?? TEST_RECORD;
  // msw's form of the route: `/v1/test-items/:id`.
  const route = path.replace('{id}', ':id');
  const calls = {
    // capability:comments begin
    commented: [] as { id: string; body: unknown }[],
    edited: [] as { commentId: string; body: unknown }[],
    removedComments: [] as string[],
    // capability:comments end
    // capability:attachments begin
    uploaded: [] as { name: string; type: string; size: number }[],
    /** Direct uploads: what was announced, what the store received, what was completed. */
    presigned: [] as { name: string; size: number; contentType: string }[],
    stored: [] as { url: string; type: string | null; size: number }[],
    completed: [] as string[],
    removedAttachments: [] as string[],
    // capability:attachments end
    // capability:tags begin
    tagged: [] as { id: string; tagIds: string[] }[],
    tagsCreated: [] as unknown[],
    // capability:tags end
    // capability:revisions begin
    restored: [] as { number: string; ifMatch: string | null }[],
    diffs: [] as string[],
    // capability:revisions end
    // capability:journal begin
    journaled: [] as unknown[],
    // capability:journal end
    /** The `q` of each `GET /v1/people` ('' without one). */
    peopleQueries: [] as string[],
    /** How often the test-only subject's `GET /v1/lists/{subject}` was asked. */
    described: 0,
    // capability:attachments begin
    /** How often the attachments were listed. */
    attachmentListings: 0,
    // capability:attachments end
    // capability:comments begin
    /** How often the comments were listed. */
    commentListings: 0,
    // capability:comments end
    // capability:attachments begin
    /** The scan of a pending file ends clean (the next listing shows it). */
    scanClean(id: string) {
      attachments.find((a) => a.id === id)!.scanStatus = 'clean';
    },
    /** The worker made an image's renditions (the next listing shows them). */
    processed(
      id: string,
      renditions: { thumb: TestRendition; preview: TestRendition },
    ) {
      const image = attachments.find((a) => a.id === id)!;
      image.renditionStatus = 'ready';
      image.renditions = renditions;
    },
    /** The scan flags it: the API deletes the file and its row. */
    scanInfected(id: string) {
      attachments.splice(
        attachments.findIndex((a) => a.id === id),
        1,
      );
    },
    // capability:attachments end
  };
  // capability:comments begin
  const comments: Comment[] = (options.comments ?? []).map((c, i) => ({
    id: `c${i}`,
    subject,
    recordId: 'x',
    author: `user:${MAYA.id}`,
    authorName: MAYA.name,
    body: '',
    mentions: [],
    mentionNames: {},
    editedAt: null,
    createdAt: '2026-10-17T09:30:00.000Z',
    updatedAt: '2026-10-17T09:30:00.000Z',
    ...c,
  }));
  // capability:comments end
  // capability:attachments begin
  // Copies: scanClean() changes an item, which a test's shared fixture must not see.
  const attachments = (options.attachments ?? []).map((a) => ({ ...a }));
  // capability:attachments end
  // capability:revisions begin
  const revisions = options.revisions ?? [];
  // capability:revisions end
  // capability:journal begin
  const journal: TestJournalEntry[] = [...(options.journal ?? [])];
  // capability:journal end
  // capability:attachments begin
  /** The file the last presign announced: what its completion attaches. */
  let announced:
    { name: string; size: number; contentType: string } | undefined;
  // capability:attachments end
  const page = (items: unknown[]) =>
    HttpResponse.json({ items, nextCursor: null });

  const handlers = [
    ...(options.record
      ? []
      : [
          http.get(`/v1/lists/${subject}`, () => {
            calls.described += 1;
            return HttpResponse.json(
              panelsDescription(options.capabilities, options.attachmentLimits),
            );
          }),
        ]),
    http.get('/v1/people', ({ request }) => {
      const query = new URL(request.url).searchParams;
      const q = query.get('q') ?? '';
      const keys = query.get('key')?.split(',');
      // `?key=` names these keys (an author's picture, the comments' names); `?q=` searches.
      if (keys) {
        return HttpResponse.json({
          items: [MAYA, ...(options.people ?? [])]
            .filter((p) => keys.includes(`user:${p.id}`))
            .map((p) => ({
              key: `user:${p.id}`,
              name: p.name,
              avatarUrl: null,
            })),
        });
      }
      calls.peopleQueries.push(q);
      return HttpResponse.json({
        items: (options.people ?? [])
          .filter((p) => p.name.toLowerCase().includes(q.toLowerCase()))
          .map((p) => ({
            key: `user:${p.id}`,
            name: p.name,
            avatarUrl: null,
          })),
      });
    }),
    // capability:tags begin
    http.get('/v1/tags', () => page(options.tags ?? [])),
    http.post('/v1/tags', async ({ request }) => {
      const body = (await request.json()) as { name: string };
      calls.tagsCreated.push(body);
      return HttpResponse.json(
        { id: `new-${body.name}`, name: body.name, color: null },
        { status: 201 },
      );
    }),
    // capability:tags end
    // capability:comments begin
    http.get(`${route}/comments`, () => {
      calls.commentListings += 1;
      return page(comments);
    }),
    http.post(`${route}/comments`, async ({ params, request }) => {
      const body = (await request.json()) as { body: string };
      calls.commented.push({ id: params.id as string, body });
      const ids = [...body.body.matchAll(/@user:([0-9a-f-]{36})/g)].map(
        (m) => m[1]!,
      );
      const comment: Comment = {
        id: `n${comments.length}`,
        subject,
        recordId: params.id as string,
        author: `user:${signedInUser.user.id}`,
        authorName: signedInUser.user.name,
        body: body.body,
        mentions: ids.map((id) => `user:${id}`),
        // As the API answers: each mentioned person's name, null if unknown.
        mentionNames: Object.fromEntries(
          ids.map((id) => [
            `user:${id}`,
            (options.people ?? []).find((p) => p.id === id)?.name ?? null,
          ]),
        ),
        editedAt: null,
        createdAt: '2026-10-17T10:00:00.000Z',
        updatedAt: '2026-10-17T10:00:00.000Z',
      };
      comments.push(comment);
      return HttpResponse.json(comment, { status: 201 });
    }),
    http.patch(`${route}/comments/:commentId`, async ({ params, request }) => {
      const body = (await request.json()) as { body: string };
      calls.edited.push({ commentId: params.commentId as string, body });
      const comment = comments.find((c) => c.id === params.commentId)!;
      comment.body = body.body;
      comment.editedAt = '2026-10-17T10:05:00.000Z';
      return HttpResponse.json(comment);
    }),
    http.delete(`${route}/comments/:commentId`, ({ params }) => {
      calls.removedComments.push(params.commentId as string);
      comments.splice(
        comments.findIndex((c) => c.id === params.commentId),
        1,
      );
      return new HttpResponse(null, { status: 204 });
    }),
    // capability:comments end
    // capability:attachments begin
    http.get(`${route}/attachments`, () => {
      calls.attachmentListings += 1;
      return page(
        attachments.map((a) => ({
          subject,
          recordId: 'x',
          locked: false,
          scanStatus: 'clean',
          renditionStatus: null,
          renditions: {},
          createdAt: '2026-10-17T09:40:00.000Z',
          updatedAt: '2026-10-17T09:40:00.000Z',
          ...a,
        })),
      );
    }),
    http.post(`${route}/attachments`, async ({ request }) => {
      if (options.uploadStatus && options.uploadStatus >= 400) {
        return problem(options.uploadStatus, 'unsupported_media_type');
      }
      // The raw multipart text: jsdom's File is not undici's, so
      // `request.formData()` cannot read what the page sent.
      const raw = await request.text();
      const name = /filename="([^"]*)"/.exec(raw)?.[1] ?? '';
      const type = /Content-Type: ([^\r\n]+)/i.exec(raw)?.[1] ?? '';
      const content = raw.split(/\r?\n\r?\n/)[1]?.split(/\r?\n--/)[0] ?? '';
      const file = { name, type, size: content.length };
      calls.uploaded.push(file);
      const added = {
        id: `a${attachments.length}`,
        name: file.name,
        size: file.size,
        contentType: file.type,
        uploadedBy: `user:${signedInUser.user.id}`,
        scanStatus: options.uploadScanStatus ?? 'clean',
      };
      attachments.push(added);
      return HttpResponse.json(added, { status: 201 });
    }),
    http.post(`${route}/attachments/presign`, async ({ request }) => {
      const body = (await request.json()) as {
        name: string;
        size: number;
        contentType: string;
      };
      calls.presigned.push(body);
      const refusal = options.direct?.presign;
      if (refusal) {
        return problem(refusal.status, refusal.code);
      }
      announced = body;
      return HttpResponse.json(
        {
          uploadId: `u${calls.presigned.length}`,
          url: `${STORE}/tenants/t/attachments/u${calls.presigned.length}?X-Amz-Signature=sig`,
          method: 'PUT',
          headers: { 'content-type': body.contentType },
          expiresAt: '2026-10-17T10:10:00.000Z',
        },
        { status: 201 },
      );
    }),
    // The object store, another origin: the signed URL is the credential. jsdom
    // does what a browser does with a cross-origin PUT carrying a Content-Type:
    // a preflight, which the bucket's CORS rules
    // (apps/api/src/modules/attachments/README.md) answer.
    http.options(`${STORE}/*`, () => {
      if ((options.direct?.store ?? 'ok') === 'unreachable') {
        return HttpResponse.error();
      }
      return new HttpResponse(null, { status: 200, headers: BUCKET_CORS });
    }),
    http.put(`${STORE}/*`, async ({ request }) => {
      const behaviour = options.direct?.store ?? 'ok';
      if (behaviour === 'unreachable') {
        return HttpResponse.error();
      }
      if (behaviour === 'refused') {
        return new HttpResponse(
          '<Error><Code>SignatureDoesNotMatch</Code></Error>',
          { status: 403, headers: BUCKET_CORS },
        );
      }
      calls.stored.push({
        url: request.url,
        type: request.headers.get('content-type'),
        size: (await request.text()).length,
      });
      return new HttpResponse(null, { status: 200, headers: BUCKET_CORS });
    }),
    http.post(`${route}/attachments/complete`, async ({ request }) => {
      const body = (await request.json()) as { uploadId: string };
      calls.completed.push(body.uploadId);
      const added = {
        id: `a${attachments.length}`,
        name: announced!.name,
        size: announced!.size,
        contentType: announced!.contentType,
        uploadedBy: `user:${signedInUser.user.id}`,
        scanStatus: options.uploadScanStatus ?? 'clean',
      };
      attachments.push(added);
      return HttpResponse.json(added, { status: 201 });
    }),
    // capability:attachments end
    // capability:attachments begin
    http.delete('/v1/attachments/:id', ({ params }) => {
      calls.removedAttachments.push(params.id as string);
      attachments.splice(
        attachments.findIndex((a) => a.id === params.id),
        1,
      );
      return new HttpResponse(null, { status: 204 });
    }),
    // capability:attachments end
    // capability:tags begin
    http.put(`${route}/tags`, async ({ params, request }) => {
      const body = (await request.json()) as { tagIds: string[] };
      calls.tagged.push({ id: params.id as string, tagIds: body.tagIds });
      return HttpResponse.json({ items: [] });
    }),
    // capability:tags end
    // capability:revisions begin
    http.get(`${route}/revisions`, () =>
      page(
        revisions.map((r) => ({
          id: `r${r.number}`,
          subject,
          recordId: 'x',
          snapshot: {},
          restoredFrom: null,
          changedByName: null,
          changedAt: `2026-10-17T0${String(r.number)}:00:00.000Z`,
          createdAt: `2026-10-17T0${String(r.number)}:00:00.000Z`,
          updatedAt: `2026-10-17T0${String(r.number)}:00:00.000Z`,
          ...r,
        })),
      ),
    ),
    http.get(`${route}/revisions/:a/diff/:b`, ({ params }) => {
      calls.diffs.push(`${String(params.a)}-${String(params.b)}`);
      return HttpResponse.json({
        from: Number(params.a),
        to: Number(params.b),
        changes: { title: { from: 'Draft', to: 'Q3 targets' } },
      });
    }),
    http.post(`${route}/revisions/:number/restore`, ({ params, request }) => {
      const ifMatch = request.headers.get('if-match');
      calls.restored.push({ number: params.number as string, ifMatch });
      if (options.restoreEtag && ifMatch !== options.restoreEtag) {
        return problem(412, 'precondition_failed');
      }
      return HttpResponse.json({}, { headers: { etag: '"restored"' } });
    }),
    // capability:revisions end
    // capability:journal begin
    http.get(`${route}/journal`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      // The cursor is just the offset here.
      const from = Number(query.get('cursor') ?? 0);
      const to = from + Number(query.get('limit'));
      const sorted = [...journal].sort((a, b) => b.at.localeCompare(a.at));
      return HttpResponse.json({
        items: sorted.slice(from, to).map((entry) => ({
          subject,
          recordId: 'x',
          text: null,
          data: null,
          author: `user:${MAYA.id}`,
          authorName: MAYA.name,
          ...entry,
        })),
        nextCursor: to < sorted.length ? String(to) : null,
      });
    }),
    http.post(`${route}/journal`, async ({ request }) => {
      const body = (await request.json()) as { kind: string; text: string };
      calls.journaled.push(body);
      const entry = {
        id: `j${journal.length}`,
        at: new Date().toISOString(),
        author: `user:${signedInUser.user.id}`,
        authorName: signedInUser.user.name,
        ...body,
      };
      journal.push(entry);
      return HttpResponse.json(entry, { status: 201 });
    }),
    // capability:journal end
  ];
  return { calls, handlers };
}

/** Serves the panels' routes for this test (over a record page's empty defaults). */
export function usePanelsApi(
  options: Parameters<typeof panelHandlers>[0] = {},
) {
  const { calls, handlers } = panelHandlers(options);
  server.use(...handlers);
  return calls;
}
