import { once } from 'node:events';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';

/**
 * `url`'s server behind a port of its own (`through()` puts it in a URL),
 * whose open connections can go silent, as they do when a server fails over
 * or a firewall forgets them: no answer comes, and no error. New connections
 * work.
 */
export async function silenceable(url: string) {
  const target = new URL(url);
  const open: [Socket, Socket][] = [];
  const server = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname);
    open.push([client, upstream]);
    client.pipe(upstream).pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    through: (url: string) =>
      Object.assign(new URL(url), { host: `127.0.0.1:${port}` }).href,
    silence() {
      for (const [client, upstream] of open) {
        client.unpipe(upstream).resume();
        upstream.unpipe(client).resume();
      }
    },
    async close() {
      for (const socket of open.flat()) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}
