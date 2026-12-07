import { expect, test } from 'bun:test';
import { backgroundTraining } from '../training-stream';
import { decisionKey, requestTrainingAdvice } from '../extension/transport.mjs';
import { officialCapture } from '../extension/protocol.mjs';
import { trainingSession } from '../extension/training-session.mjs';
import { threeFixtures } from './fixtures';

const { models, frames } = threeFixtures();
const frame = frames[1]!;
const source = { room: 'battle-gen9championsvgc2026regmd-123', tab: officialCapture, capture: officialCapture };
const observation = { ...frame.observation, source, own: { ...frame.observation.own, source } };
const expected = { ...frame.expected, ...source };

test('stream supplies an early legal advice and then finishes reconstruction after a soft budget expires', async () => {
  const seedless = { ...models[1]!, source, hypotheses: models[1]!.hypotheses.slice(0, 1)
    .map(({ history, seed, ...remaining }) => remaining) };
  const messages: string[] = [];
  let interim: unknown;
  const controller = new AbortController();
  const final = await requestTrainingAdvice(observation, true, async (_url, init) => {
    expect(new Headers(init.headers).get('Accept')).toBe('application/x-ndjson');
    return backgroundTraining({ model: seedless, observation, expected, adjustDamage: false, firstPassMs: 0 }, {}, controller.signal);
  }, undefined, undefined, {
    activity: () => messages.push('activity'),
    progress: report => { interim = report; messages.push('progress'); },
  });
  expect(interim).toMatchObject({ status: 'preliminary', phase: 'move', cutoff: observation.cutoff });
  expect(messages).toContain('progress');
  expect(final).toMatchObject({ status: 'complete', phase: 'move', cutoff: observation.cutoff });
  expect(final.recommendation.protocol).toMatch(/move /);
}, 20_000);

test('a late final result cannot overwrite the next decision after an early result', async () => {
  const marker = { room: source.room, side: 'p1', tabId: 7, documentId: 'fixture', turn: 1, requestId: 2, phase: 'move' };
  type Callback = { activity: () => void; progress: (report: unknown) => Promise<void> };
  const reports = new Map<number, { signal: AbortSignal; updates: Callback; finish: (report: unknown) => void }>();
  const seen: string[] = [];
  let selected = marker;
  const session = trainingSession({
    read: async () => ({ key: decisionKey(selected), input: { ...observation, own: { request: { mode: 'move' } } },
      verify: async () => {} }),
    requestAdvice: (_capture, _team, signal, authorize, updates) => {
      if (!authorize()) return null;
      const requestId = selected.requestId;
      return new Promise(resolve => reports.set(requestId, { signal, updates, finish: resolve }));
    },
    write: (report, textOnly = false) => {
      const text = typeof report === 'string' ? report : report.recommendation.label;
      if (!textOnly) seen.push(text);
      return text;
    },
    render: () => {},
  });
  const report = (requestId: number, label: string) => ({ status: 'complete', phase: 'move', cutoff: { requestId, turn: 1 },
    recommendation: { protocol: 'move 2, move 4', label } });
  session.start(marker, '');
  await Bun.sleep(0);
  const previous = reports.get(2)!;
  await previous.updates.progress(report(2, 'Tidigt råd'));
  expect(seen).toContain('Tidigt råd');
  selected = { ...marker, requestId: 3 };
  await session.observe(selected, '');
  expect(previous.signal.aborted).toBe(true);
  previous.finish(report(2, 'För sent'));
  await Bun.sleep(0);
  reports.get(3)!.finish(report(3, 'Aktuellt råd'));
  await Bun.sleep(0);
  expect(seen).not.toContain('För sent');
  expect(seen.at(-1)).toBe('Aktuellt råd');
  session.clear();
});

test('disconnecting closes the progress stream immediately', async () => {
  const abort = new AbortController();
  const response = backgroundTraining({ model: { ...models[1]!, source }, observation, expected,
    adjustDamage: false, firstPassMs: 0 }, {}, abort.signal);
  const reader = response.body!.getReader();
  const started = await reader.read();
  expect(new TextDecoder().decode(started.value)).toContain('"working"');
  abort.abort();
  expect((await reader.read()).done).toBe(true);
});
