import { join, normalize, resolve, sep } from 'node:path';

const checkout = resolve(Bun.argv[2] ?? '');
const files = join(checkout, 'play.pokemonshowdown.com');
const port = 48733;
const assetsOnly = Bun.argv.includes('--assets-only');
const phases = ['preview', 'move', 'switch'];
const captures = await Promise.all(phases.map(phase => Bun.file(join('fixtures', phase + '-capture.json')).json()));
if (!await Bun.file(join(files, 'js', 'client-main.js')).exists()) throw new Error('Build the official Showdown client first');
const sockets = new Set<import('bun').ServerWebSocket<unknown>>();
const response = (body: BodyInit | null, status = 200) => new Response(body, { status, headers: {
  'Content-Security-Policy': "connect-src 'self' ws://127.0.0.1:" + (assetsOnly ? '48732' : '48733') + "; frame-src 'none'",
  'Cache-Control': 'no-store',
}});
Bun.serve({
  hostname: '127.0.0.1', port,
  async fetch(request, server) {
    const url = new URL(request.url);
    if (assetsOnly && (request.method !== 'GET' || url.pathname === '/showdown/websocket')) return response(null, 404);
    if (url.pathname === '/showdown/websocket') {
      return server.upgrade(request, { data: {} }) ? undefined : response(null, 400);
    }
    if (url.pathname === '/packet' && request.method === 'POST') {
      const body = await request.json();
      const index = phases.indexOf(body.phase);
      if (index < 0 || !/^battle-local-regmd-[12]$/.test(body.room) ||
          !Number.isSafeInteger(body.rqid) || body.rqid < 1) return response(null, 400);
      if (!sockets.size) return response(null, 409);
      const data = captures[index];
      const prefix = body.join ? ['|init|battle', '|title|Invented local fixture'] : [];
      const lines = body.join ? data.lines : [];
      const packet = ['>' + body.room, ...prefix, ...lines,
        '|request|' + JSON.stringify({ ...data.own.request, rqid: body.rqid })].join('\n');
      for (const socket of sockets) socket.send(packet);
      return response(null, 204);
    }
    if (url.pathname === '/disconnect' && request.method === 'POST') {
      for (const socket of sockets) socket.close(1000, 'Fixture ended');
      return response(null, 204);
    }
    if (request.method !== 'GET') return response(null, 404);
    const path = resolve(files, '.' + normalize(url.pathname));
    if (!path.startsWith(files + sep)) return response(null, 404);
    const file = Bun.file(path);
    return await file.exists() ? response(file) : response(null, 404);
  },
  websocket: {
    open(socket) {
      sockets.add(socket);
      socket.send('|updateuser| Guest 1|0|1|{}');
    },
    message() { /* No simulator or account commands are handled by this fixture. */ },
    close(socket) { sockets.delete(socket); },
  },
});
console.log('Official client fixture listening at ' + port);
