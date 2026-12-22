import { createECDH, randomBytes } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as webPush from 'web-push';
import { isGone, WebPushTransport } from './notifications.push.js';

const bounds = vi.hoisted(() => [] as object[]);

// The server here is this machine, over http: allowed for this file only, and the time limit shortened.
vi.mock('../../core/http/safe-fetch.js', async (importActual) => {
  const actual =
    await importActual<typeof import('../../core/http/safe-fetch.js')>();
  return {
    ...actual,
    safeFetch: (options: Parameters<typeof actual.safeFetch>[0]) => {
      bounds.push(options);
      return actual.safeFetch({
        ...options,
        timeoutMs: 500,
        allowHttp: true,
        allowPrivateNetworks: true,
      });
    },
  };
});

/** Writes until the other side hangs up, fast or a byte at a time. */
const forever = (response: ServerResponse, chunk: string, everyMs: number) => {
  const timer = setInterval(() => response.write(chunk), everyMs);
  response.on('close', () => clearInterval(timer));
};

describe('the web push transport', () => {
  let server: Server;
  let send: (path: string) => Promise<{ statusCode: number }>;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const [, status, pace] = request.url!.split('/');
      response.writeHead(Number(status));
      if (pace === 'endless') forever(response, 'x'.repeat(65_536), 1);
      else if (pace === 'slow') forever(response, 'x', 50);
      else response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const keys = {
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    };
    const vapid = {
      subject: 'mailto:ops@example.com',
      ...webPush.generateVAPIDKeys(),
    };
    const transport = new WebPushTransport();
    send = (path) =>
      transport.send(
        { endpoint: `http://127.0.0.1:${port}${path}`, keys },
        'payload',
        vapid,
        false,
      );
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('bounds the whole exchange and the answer', () => {
    expect(bounds).toEqual([{ timeoutMs: 10_000, maxBytes: 16_384 }]);
  });

  it('delivers, and tells a browser that is gone', async () => {
    await expect(send('/201')).resolves.toEqual({ statusCode: 201 });
    await expect(send('/410')).rejects.toSatisfy(isGone);
  });

  it('stops reading an endless answer, keeping what its status said', async () => {
    await expect(send('/201/endless')).resolves.toEqual({ statusCode: 201 });
    await expect(send('/410/endless')).rejects.toSatisfy(isGone);
  });

  it('gives up on an answer that trickles in', async () => {
    await expect(send('/201/slow')).rejects.toThrow(/timeout/i);
  });
});
