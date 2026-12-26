import type { NestNodeApplication } from '@nestjs/platform-node';
import type { ApiCatalogService } from './api-catalog.service.js';
import {
  InternalApiInvoker,
  toAgentHttpException,
} from './internal-api-invoker.service.js';

describe('toAgentHttpException', () => {
  it('appends field validation details from Problem Details errors[]', () => {
    const err = toAgentHttpException(400, {
      code: 'validation_failed',
      detail: 'The request is invalid.',
      errors: [{ path: 'subject', message: 'Required' }],
    });

    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toEqual({
      code: 'validation_failed',
      message: 'The request is invalid. (subject: Required)',
      errors: [{ path: 'subject', message: 'Required' }],
    });
  });

  it('caps formatted field errors at 5 entries with an ellipsis', () => {
    const errors = Array.from({ length: 7 }, (_, i) => ({
      path: `f${i + 1}`,
      message: `err${i + 1}`,
    }));
    const err = toAgentHttpException(400, {
      detail: 'The request is invalid.',
      errors,
    });

    expect(err.getResponse()).toMatchObject({
      message:
        'The request is invalid. (f1: err1; f2: err2; f3: err3; f4: err4; f5: err5, …)',
      errors,
    });
  });

  it('handles payloads without errors[] and plain string responses cleanly', () => {
    const objErr = toAgentHttpException(403, {
      code: 'forbidden',
      title: 'Forbidden',
      fields: ['secret'],
    });
    expect(objErr.getStatus()).toBe(403);
    expect(objErr.getResponse()).toEqual({
      code: 'forbidden',
      message: 'Forbidden',
      fields: ['secret'],
    });

    const strErr = toAgentHttpException(500, 'Upstream failure');
    expect(strErr.getStatus()).toBe(500);
    expect(strErr.getResponse()).toBe('Upstream failure');

    const emptyErr = toAgentHttpException(502, null);
    expect(emptyErr.getStatus()).toBe(502);
    expect(emptyErr.getResponse()).toBe('Request failed.');
  });
});

/** The invoker's path checks, before any route is matched or called. */
describe('InternalApiInvoker', () => {
  const catalog = { match: vi.fn() };
  const app = { inject: vi.fn() };
  const invoker = new InternalApiInvoker(
    catalog as unknown as ApiCatalogService,
  );
  invoker.attach(app as unknown as NestNodeApplication);

  beforeEach(() => vi.resetAllMocks());

  it.each([
    '',
    'v1/notes',
    'http://localhost/v1/notes',
    '//localhost/v1/notes',
    '/\\localhost/v1/notes',
    '/v1/notes/../mcp',
    '/v1/notes/%2e%2e/ai/actions/a1/approve',
    '/v1/notes/%2E%2e/mcp',
    '/v1/notes/.%2E/mcp',
    '/v1/notes/.',
    '/v1/notes/%2e/a1',
    '/v1/notes/#/a1',
    '/v1/notes/\t',
    '/v1/notes/\r\n',
    '/v1/notes/\0',
    '/v1/notes/a1 ',
    '/v1/notes/{id}',
  ])(
    'refuses a path the URL parser would read as another: %j',
    async (path) => {
      await expect(
        invoker.invoke({ depth: 0 }, { method: 'POST', path }),
      ).rejects.toMatchObject({ response: { code: 'invalid_api_path' } });
      expect(catalog.match).not.toHaveBeenCalled();
      expect(app.inject).not.toHaveBeenCalled();
    },
  );

  it('lets an encoded dot through in the query', async () => {
    catalog.match.mockReturnValue(undefined);
    await expect(
      invoker.invoke(
        { depth: 0 },
        { method: 'GET', path: '/v1/notes?q=a%2Eb' },
      ),
    ).rejects.toMatchObject({ response: { code: 'api_route_not_allowed' } });
    expect(catalog.match).toHaveBeenCalledWith('GET', '/v1/notes');
  });
});
