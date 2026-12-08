import { expect, test } from 'bun:test';
import { valueEncoder, valueSchema } from '../../champions-coach/src/value-net';
import { modelBattle, recommend } from '../coach';
import { requestTrainingAdvice } from '../extension/transport.mjs';
import { officialCapture } from '../extension/protocol.mjs';
import { threeFixtures } from './fixtures';

const { models, frames } = threeFixtures();
const initial = modelBattle(models[0]!, models[0]!.hypotheses[0]!);
const width = valueEncoder([])(initial, 'p1').length;
const net = { generation: 1, priors: [], value: { schema: valueSchema,
  hidden: [Array<number>(width + 1).fill(0)], output: [1, 0] } };

test('neural advice values real Showdown positions for preview, moves and replacements', () => {
  for (const [index, frame] of frames.entries()) {
    const model = models[index]!;
    const report = recommend(model, frame.observation, frame.expected, undefined, {
      neural: net, reconstructionMs: 30_000, allowPartialReconstruction: false, searchMs: 40_000,
    });
    expect(report).toMatchObject({ status: 'complete', phase: ['teampreview', 'move', 'switch'][index], neuralGeneration: 1 });
    if (!('neuralGeneration' in report) || !report.recommendation) throw new Error('Missing neural recommendation');
    const { protocol, value } = report.recommendation;
    expect(value).toBeCloseTo(200 / (1 + Math.exp(-1)) - 100, 8);
    expect(modelBattle(model, model.hypotheses[0]!).choose('p1', protocol)).toBe(true);
  }
}, 60_000);

test('the strict training transport rejects a recommendation from an older engine', async () => {
  const snapshot = frames[1]!.observation;
  const source = { room: 'battle-gen9championsvgc2026regmd-1', tab: officialCapture, capture: officialCapture };
  const input = { ...snapshot, source, own: { ...snapshot.own, source } };
  const oldReport = { type: 'done', report: { status: 'complete', recommendation: { protocol: 'move 1, move 1' } } };
  await expect(requestTrainingAdvice(input, true, async (_url, init) => {
    expect(JSON.parse(String(init.body)).evaluation).toBe('neural');
    return new Response(JSON.stringify(oldReport) + '\n', { headers: { 'Content-Type': 'application/x-ndjson' } });
  }, undefined, undefined, { neural: true })).rejects.toThrow('saknar värdenät');
});
