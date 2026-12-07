import { expect, test } from 'bun:test';
import { applyStep, modelBattle, recommend } from '../coach';
import { activeCapture, requestAdvice } from '../extension/transport.mjs';
import { publicProtocol, readObservation, wireObservation } from '../extension/protocol.mjs';
import { runLeague } from '../league';
import manifest from '../extension/manifest.json';
import { threeFixtures } from './fixtures';

const { models, frames } = threeFixtures();

for (const [index, phase] of ['teampreview', 'move', 'switch'].entries()) {
  test('coach selects a Showdown-legal option from ' + phase, async () => {
    const model = models[index]!;
    const frame = frames[index]!;
    const response = await requestAdvice(frame.observation, async (url, config) => {
      expect(url).toBe('http://127.0.0.1:48731/recommend');
      expect(config.credentials).toBe('omit');
      const payload = JSON.parse(config.body);
      return Response.json(recommend(model, payload.observation, payload.expected));
    });
    expect(response.status).toBe('complete');
    expect(response.phase).toBe(phase);
    const oracle = modelBattle(model, model.hypotheses[0]!);
    expect(oracle[model.side].choose(response.recommendation.protocol)).toBe(true);
    expect(oracle[model.side].isChoiceDone()).toBe(true);
    if (phase === 'teampreview') expect(response.compatible).toBe(2);
    if (phase === 'switch') expect(response.recommendation.protocol).toContain('switch ');
  }, 30_000);
}

test('a replay without an own request can be read but cannot generate an unverified choice', () => {
  const { own: _, ...publicOnly } = frames[1]!.observation;
  expect(recommend(models[1]!, publicOnly, frames[1]!.expected).status).toBe('observation-only');
  const { own: _preview, ...publicPreview } = frames[0]!.observation;
  const report = recommend(models[0]!, publicPreview, frames[0]!.expected);
  expect(report.status).toBe('complete');
  expect(report.phase).toBe('teampreview');
});

test('the experimental shortlist still returns a simulator-verified legal drag pair', () => {
  const model = models[1]!;
  const { observation, expected } = frames[1]!;
  const decision = recommend(model, observation, expected, undefined, { reconstructionMs: 4_000,
    allowPartialReconstruction: false, damageShortlist: true });
  expect(decision.status).toBe('complete');
  const oracle = modelBattle(model, model.hypotheses[0]!);
  expect(oracle.p1.choose(decision.recommendation!.protocol!)).toBe(true);
  expect(oracle.p1.isChoiceDone()).toBe(true);
}, 30_000);

test('wrong tab, request side, request id and future data are isolated', () => {
  const { observation, expected } = frames[1]!;
  expect(() => readObservation(observation, { ...expected, tab: 'capture-b' })).toThrow('Fel flik');
  expect(() => readObservation(observation, { ...expected, turn: 2 })).toThrow('Fel tur');
  expect(() => readObservation(observation, { ...expected, requestId: 12 })).toThrow('föråldrad request');
  const request = structuredClone(observation.own.request);
  request.side.id = 'p2';
  expect(() => readObservation({ ...observation, own: { ...observation.own, request } }, expected)).toThrow('spelarsida');
  const altered = { ...observation, lines: [...observation.lines, '|turn|99', '|-item|p2a: Pelipper|Hidden item'] };
  expect(readObservation(altered, expected)).toEqual(readObservation(observation, expected));
  const mismatched = { ...observation, lines: observation.lines.map(line =>
    line.startsWith('|switch|p2a:') ? line.replace(/100\/100/, '33/100') : line) };
  expect(recommend(models[1]!, mismatched, expected).status).toBe('unmatched');
});

test('split secrets and unsolicited private payloads never cross the transport boundary', () => {
  const { observation, expected } = frames[0]!;
  const extra = ['|split|p2', '|-damage|p2a: Pelipper|107/183', '|-damage|p2a: Pelipper|58/100',
    '|request|{"side":{"id":"p2","item":"HIDDEN_ITEM"}}'];
  const cutoff = { ...observation.cutoff, through: observation.lines.length + extra.length };
  const input = { ...observation, cutoff, lines: [...observation.lines, ...extra],
    own: { ...observation.own, ...cutoff, request: { ...observation.own.request, opponent: { stats: 'PRIVATE_STATS' } } } };
  const wire = wireObservation(input, { ...expected, ...cutoff });
  const text = JSON.stringify(wire);
  expect(text).toContain('58/100');
  for (const secret of ['107/183', 'HIDDEN_ITEM', 'PRIVATE_STATS']) expect(text).not.toContain(secret);
  expect(() => publicProtocol(extra, 2)).toThrow('Ofullständig');
  expect(() => publicProtocol([extra[1]!])).toThrow('Exakt');
  expect(publicProtocol(['|-sidestart|p2: FixtureClover|move: Tailwind', '|-sideend|p2: p2|move: Tailwind']))
    .toEqual(['|-sidestart|p2|move: Tailwind', '|-sideend|p2|move: Tailwind']);
});

test('tab binding rejects a changed tab and never requests data from public URLs', async () => {
  const url = 'http://127.0.0.1:48731/capture?tab=capture-a';
  let calls = 0;
  const tabs = { query: async () => [{ id: ++calls === 1 ? 1 : 2, url }],
    sendMessage: async () => ({ url, text: JSON.stringify(frames[0]!.observation) }) };
  await expect(activeCapture(tabs)).rejects.toThrow('Fliken ändrades');
  const blocked = { query: async () => [{ id: 1, url: 'https://play.pokemonshowdown.com/battle-other' }],
    sendMessage: () => { throw new Error('Public tab must never receive an extension message'); } };
  await expect(activeCapture(blocked)).rejects.toThrow('lokal inspelningsflik');
  expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*']);
  expect(manifest.permissions).toEqual(['activeTab', 'scripting', 'storage', 'sidePanel', 'declarativeContent']);
  expect(manifest.action.default_state).toBe('disabled');
  expect(manifest.side_panel.default_path).toBe('popup.html');
  expect(manifest.action).not.toHaveProperty('default_popup');
  expect(manifest.background).toEqual({ service_worker: 'background.js' });
});

test('autoplay requires opt-in and completes a separate local league with prespecified references', () => {
  const options = { pairs: 2, seed: 6625, maxTurns: 200, timeMs: 5000 };
  expect(() => runLeague({ ...options, localAutoplay: false })).toThrow('disabled');
  const result = runLeague({ ...options, localAutoplay: true });
  const all = result.records.flatMap(pair => pair.legs);
  expect(all.length).toBe(8);
  expect(all.every(leg => leg.winner && !leg.timeout && leg.steps[0]?.request === 'teampreview')).toBe(true);
  expect(all.some(leg => leg.steps.some(step => step.request === 'switch'))).toBe(true);
  expect(result.summary.every(row => row.pairs === 2 && row.paired95Bound)).toBe(true);
  const capped = runLeague({ ...options, pairs: 1, maxTurns: 1, localAutoplay: true });
  expect(capped.summary.some(row => row.timeouts > 0)).toBe(true);
}, 30_000);

test('preview uses public genders without a replay seed and first move requires a complete opening', () => {
  const model = structuredClone(models[0]!);
  for (const scenario of model.hypotheses) {
    Reflect.deleteProperty(scenario, 'seed');
    Reflect.deleteProperty(scenario, 'history');
  }
  const { observation, expected } = structuredClone(frames[0]!);
  const pokemon = observation.own.request.side.pokemon.find(mon => mon.details.startsWith('Incineroar,'));
  if (!pokemon) throw Error('The preview fixture needs a gendered active species');
  const old = pokemon.details;
  pokemon.details = old.replace(/, [MF]$/, old.endsWith(', M') ? ', F' : ', M');
  observation.lines = observation.lines.map(line => line === '|poke|p1|' + old + '|' ? '|poke|p1|' + pokemon.details + '|' : line);
  expect(recommend(model, observation, expected).status).toBe('complete');

  const move = structuredClone(frames[1]!);
  move.observation.lines = move.observation.lines.map(line => line.startsWith('|switch|p2a:') ? '' : line);
  expect(recommend(model, move.observation, move.expected).status).toBe('unmatched');
  const wrongStats = structuredClone(frames[1]!);
  wrongStats.observation.own.request.side.pokemon[0]!.stats.spe += 1;
  expect(recommend(model, wrongStats.observation, wrongStats.expected).status).toBe('unmatched');
  expect(recommend(model, frames[2]!.observation, frames[2]!.expected).status).toBe('unmatched');
});
