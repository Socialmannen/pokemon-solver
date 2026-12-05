import preview from '../../champions-coach/examples/preview.json';
import { applyStep, modelBattle, publicLog, revision, start, type Model, type Scenario, type Set } from '../coach';
import { version } from '../extension/protocol.mjs';
import { enumerateChoices } from '../../champions-coach/src/choices';

const own = preview.own as unknown as Set[];
const opponent = preview.hypotheses[0]!.team as unknown as Set[];
const original: Scenario = { id: 'pelipper-model-a', weight: 2, opponent, seed: [12, 23, 34, 45], history: [] };
const alternative: Scenario = { ...original, id: 'pelipper-model-b', weight: 1,
  opponent: preview.hypotheses[1]!.team as unknown as Set[] };
export const fixturesModel: Model = { version, revision, provenance: 'model-hypotheses', source: {
  room: 'battle-local-regmd-1', tab: 'capture-a', capture: 'local-run-001',
}, side: 'p1', own, hypotheses: [original, alternative] };

export type Frame = ReturnType<typeof snapshot>;
export function snapshot(battle: ReturnType<typeof start>, model: Model, number: number) {
  const lines = publicLog(battle);
  const cutoff = { turn: battle.turn, through: lines.length, requestId: number };
  const expected = { ...model.source, ...cutoff, side: model.side };
  const observation = { version, source: model.source, cutoff, side: model.side, lines,
    own: { source: model.source, ...cutoff, side: model.side, request: structuredClone(battle[model.side].activeRequest) } };
  return { expected, observation };
}

export function threeFixtures() {
  // This battle supplies the public/own transcripts and serves as the test oracle.
  // The bridge separately regenerates snapshots from the two model histories.
  const truth = start(own, opponent, 'p1', original.seed);
  const models: Model[] = [fixturesModel];
  const frames = [snapshot(truth, fixturesModel, 1)];
  const history: Scenario['history'] = [{ p1: 'team 1234', p2: 'team 1234' }];
  const configure = (): Model => ({ ...fixturesModel, hypotheses: fixturesModel.hypotheses.map(scenario =>
    ({ ...scenario, history: structuredClone(history) })) });
  applyStep(truth, history[0]!);
  frames.push(snapshot(truth, fixturesModel, 2));
  models.push(configure());
  for (let index = 0; index < 20 && !truth.ended; index++) {
    if (truth.p1.requestState === 'switch') {
      frames.push(snapshot(truth, fixturesModel, 3));
      models.push(configure());
      return { models, frames };
    }
    const choose = (side: 'p1' | 'p2') => {
      if (!truth[side].requestState) return undefined;
      if (truth[side].requestState === 'switch') return 'default';
      const choices = enumerateChoices(truth, side);
      return choices.sort((a, b) => (a.policyPenalty ?? 0) - (b.policyPenalty ?? 0) || b.weight - a.weight)[index % 3]!.protocol;
    };
    const step: Scenario['history'][number] = {};
    for (const side of ['p1', 'p2'] as const) {
      const option = choose(side);
      if (option) step[side] = option;
    }
    applyStep(truth, step);
    history.push(step);
  }
  throw new Error('Could not reproduce a local mandatory replacement');
}

if (import.meta.main) {
  const { models, frames } = threeFixtures();
  const folder = Bun.argv[2] ?? './fixtures';
  const { mkdir } = await import('node:fs/promises');
  await mkdir(folder, { recursive: true });
  for (const [index, phase] of ['preview', 'move', 'switch'].entries()) {
    await Bun.write(folder + '/' + phase + '-model.json', JSON.stringify(models[index], null, 2));
    await Bun.write(folder + '/' + phase + '-capture.json', JSON.stringify(frames[index]!.observation, null, 2));
  }
}
