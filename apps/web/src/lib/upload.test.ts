import { http, HttpResponse } from 'msw/http';
import { describe, expect, it } from 'vitest';
import { server } from '@/test/server';
import { postMultipart } from './upload';

describe('postMultipart', () => {
  it('sends a new Idempotency-Key with each POST, none with a PUT', async () => {
    const keys: (string | null)[] = [];
    const answer = ({ request }: { request: Request }) => {
      keys.push(request.headers.get('idempotency-key'));
      return HttpResponse.json({});
    };
    server.use(http.post('/v1/scans', answer), http.put('/v1/scans', answer));
    const send = (method?: 'PUT') =>
      postMultipart('/v1/scans', new FormData(), () => {}, method);
    await send();
    await send();
    await send('PUT');
    expect(keys).toEqual([
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      null,
    ]);
    expect(keys[0]).not.toBe(keys[1]);
  });
});
