import { recommend, type Model, type ObservationCheckpoint } from './coach';
import { openLocalRoom } from './local-room';
import { officialCapture, officialFormatId, readObservation, wireObservation } from './extension/protocol.mjs';

const hostname = '127.0.0.1';
const port = 48731;
const args = Bun.argv.slice(2);
const inspectOnly = args.includes('--inspect-only');
const officialTraining = args.includes('--official-training');
const modelPath = args[args.indexOf('--model') + 1];
if (inspectOnly ? args.length !== 1 : !args.includes('--model') || !modelPath) {
  throw new Error('Usage: bun run server.ts --inspect-only | --model model.json [--official-training] [--capture observation.json] [--local-room]');
}
const model = inspectOnly ? null : await Bun.file(modelPath!).json() as Model;
const checkpoint: ObservationCheckpoint = {};
const capturePath = args.includes('--capture') ? args[args.indexOf('--capture') + 1] : undefined;
const saved = capturePath ? await Bun.file(capturePath).json() : null;
const capture = saved && model ? wireObservation(saved, { ...model.source, side: model.side, ...saved.cutoff,
  requestId: saved.own?.requestId }) : null;
const room = model && args.includes('--local-room') ? await openLocalRoom(model) : null;
const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const officialRoom = new RegExp('^battle-' + officialFormatId + '-[0-9]+(?:-[a-z0-9]+pw)?$');

const server = Bun.serve({ hostname, port, maxRequestBodySize: 2 * 1024 * 1024, async fetch(request) {
  const url = new URL(request.url);
  if (url.hostname !== hostname || url.port !== String(port)) return new Response(null, { status: 403 });
  if (request.method === 'GET' && url.pathname === '/capture' && capture && url.searchParams.get('tab') === model?.source.tab) {
    const data = JSON.stringify(capture).replace(/</g, '\\u003c');
    return new Response('<!doctype html><html lang="sv"><meta charset="utf-8"><title>Lokal Showdown-inspelning</title>' +
      '<h1>Lokal Showdown-inspelning</h1><p>Öppna tillägget för att analysera den här sparade beslutspunkten.</p>' +
      '<script id="showdown-observation" type="application/json">' + data + '</script></html>', {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" },
    });
  }
  if (request.method === 'GET' && room && model && url.searchParams.get('tab') === model.source.tab &&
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
  if (request.method !== 'POST' || !['/recommend', '/inspect', '/training'].includes(url.pathname)) return new Response(null, { status: 404 });
  const origin = request.headers.get('Origin');
  if ((origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) ||
      !request.headers.get('Content-Type')?.startsWith('application/json')) return reply({ error: 'Endast lokal tilläggsklient' }, 403);
  try {
    const body = await request.json();
    const official = body.expected?.capture === officialCapture || body.observation?.source?.capture === officialCapture;
    if (url.pathname === '/inspect' || url.pathname === '/training') {
      if (url.pathname === '/training' && (!officialTraining || !model)) {
        return reply({ error: 'Starta motorn med --model training-model.json --official-training för träningsråd.' }, 409);
      }
      if (url.pathname === '/training' && body.trainingConfirmed !== true) {
        return reply({ error: 'Bekräfta träning med införstådd motståndare i popupen.' }, 403);
      }
      const state = readObservation(body.observation, body.expected);
      if (!official || state.source.capture !== officialCapture || state.source.tab !== officialCapture ||
          !officialRoom.test(state.source.room) ||
          !state.request) return reply({ error: 'En verifierad egen begäran i officiella Reg M-D-dubblar krävs' }, 400);
      if (url.pathname === '/inspect') return reply({ status: 'inspected', phase: state.request.mode, cutoff: state.cutoff,
        room: state.source.room, side: state.side, visibleEvents: state.events.length });
      if (!model || model.own?.length !== 6 || !model.hypotheses?.length) {
        return reply({ error: 'Fyll i egna sex exakta set och minst en komplett motståndarhypotes i training-model.json.' }, 409);
      }
      if (model.source?.room !== state.source.room || model.source.tab !== officialCapture ||
          model.source.capture !== officialCapture || model.side !== state.side) {
        return reply({ error: 'Ange rummet och spelarsidan från Läs officiellt matchläge i träningsmodellen. Sätt tab och capture till official-client.' }, 409);
      }
      const result = recommend(model, body.observation, body.expected, checkpoint);
      return reply(result.status === 'unmatched' ? { ...result,
        reason: result.reason + '. Kontrollera egna set, lagordningen och motståndarhypoteserna i träningsmodellen.' } : result);
    }
    if (official) return reply({ error: 'Officiella matcher har skrivskyddad lägeskontroll' }, 403);
    if (!model) return reply({ error: 'Starta den lokala motorn med en modell för spelråd' }, 409);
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
