import { recommend, type Model, type ObservationCheckpoint } from './coach';
import { openLocalRoom } from './local-room';
import { wireObservation } from './extension/protocol.mjs';

const hostname = '127.0.0.1';
const port = 48731;
const args = Bun.argv.slice(2);
const modelPath = args[args.indexOf('--model') + 1];
if (!args.includes('--model') || !modelPath) throw new Error('Usage: bun run server.ts --model model.json [--capture observation.json] [--local-room]');
const model = await Bun.file(modelPath).json() as Model;
const checkpoint: ObservationCheckpoint = {};
const capturePath = args.includes('--capture') ? args[args.indexOf('--capture') + 1] : undefined;
const saved = capturePath ? await Bun.file(capturePath).json() : null;
const capture = saved ? wireObservation(saved, { ...model.source, side: model.side, ...saved.cutoff,
  requestId: saved.own?.requestId }) : null;
const room = args.includes('--local-room') ? await openLocalRoom(model) : null;
const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

const server = Bun.serve({ hostname, port, maxRequestBodySize: 2 * 1024 * 1024, async fetch(request) {
  const url = new URL(request.url);
  if (url.hostname !== hostname || url.port !== String(port)) return new Response(null, { status: 403 });
  if (request.method === 'GET' && url.pathname === '/capture' && capture && url.searchParams.get('tab') === model.source.tab) {
    const data = JSON.stringify(capture).replace(/</g, '\\u003c');
    return new Response('<!doctype html><html lang="sv"><meta charset="utf-8"><title>Lokal Showdown-inspelning</title>' +
      '<h1>Lokal Showdown-inspelning</h1><p>Öppna tillägget för att analysera den här sparade beslutspunkten.</p>' +
      '<script id="showdown-observation" type="application/json">' + data + '</script></html>', {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" },
    });
  }
  if (request.method === 'GET' && room && url.searchParams.get('tab') === model.source.tab &&
      url.searchParams.get('room') === model.source.room) {
    if (url.pathname === '/battle-coach/state') {
      const observation = room.read();
      return observation ? reply(observation) : reply({ error: 'Inget öppet lokalt beslut' }, 409);
    }
    if (url.pathname === '/battle-coach') {
      return new Response('<!doctype html><html lang="sv"><meta charset="utf-8"><title>Lokalt Showdown-rum</title>' +
        '<h1>Lokalt Showdown-rum</h1><p>Öppna tillägget och välj Analys av lokalt matchrum.</p></html>', {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" },
      });
    }
  }
  if (request.method !== 'POST' || url.pathname !== '/recommend') return new Response(null, { status: 404 });
  const origin = request.headers.get('Origin');
  if ((origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) ||
      !request.headers.get('Content-Type')?.startsWith('application/json')) return reply({ error: 'Endast lokal tilläggsklient' }, 403);
  try {
    const body = await request.json();
    return reply(recommend(model, body.observation, body.expected, checkpoint));
  } catch (error) {
    return reply({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
}});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await server.stop(true);
    await room?.close();
  });
}
console.log('Local coach listening at http://' + hostname + ':' + port);
