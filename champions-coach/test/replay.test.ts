import { readFileSync } from 'node:fs';
import { expect, test } from 'bun:test';
import { Battle } from 'pokemon-showdown';
import { prepareReplay } from '../src/replay';
import { updateSetWeights } from '../src/inference';
import { evaluatePosition, rankCandidates } from '../src/evaluation';
import { searchOneTurn } from '../src/simulator';
import type { InputFile } from '../src/types';

const base = JSON.parse(readFileSync(new URL('../examples/replay-base.json', import.meta.url), 'utf8')) as InputFile;
const source = { type: 'file', label: 'recording.mp4' };
const decisionAt = '2026-12-05T11:00:00.000Z';
const clear = {
  contractVersion: 'champions-observation/1', kind: 'screen_observation', id: 'pelipper',
  generation: 1, source, observedAt: decisionAt, mediaTimeSeconds: 12, turn: { status: 'known', value: 4 },
  confidence: 0.94, coverage: { frame: 'clear', regions: { ability_activation: 'observed' } },
  observation: { status: 'observed', region: 'ability_activation', value: 'Untrusted caption' },
};
const activation = { recordId: clear.id, side: 'p2', slot: 1, species: 'Pelipper', kind: 'ability-activated', ability: 'Drizzle' };
const context = { contractVersion: clear.contractVersion, decisionAt, source, generation: 1, turn: 4, confirmations: [activation] };
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n');
const posterior = (input: InputFile) => updateSetWeights(input.opponentSets, input.evidence).map(set => set.weight);

test('the cutoff is inclusive but later rows and oracle rows cannot affect a recommendation', () => {
  const oracle = { ...clear, id: 'oracle', provenance: { role: 'test_oracle' } };
  const future = { ...clear, id: 'future', observedAt: '2026-12-05T11:00:00.001Z' };
  const contradictory = [oracle, future].map(row => ({ ...activation, recordId: row.id, ability: 'Keen Eye' }));
  const replay = prepareReplay(base, '\ufeff' + jsonl(clear, oracle, future), { ...context, confirmations: [activation, ...contradictory] });
  expect(posterior(replay.input)).toEqual([1, 0]);
  expect(replay.report.replayRows.map(row => row.id)).toEqual(['pelipper']);
  expect(replay.report.filtered).toEqual({ future: 1, oracle: 1, sourceOrGeneration: 0 });
  expect(posterior(prepareReplay(base, jsonl(clear), { ...context, confirmations: [] }).input)).toEqual([0.5, 0.5]);
});

test('a missed entry never confirms either activation or absence', () => {
  const missed = {
    ...clear, confidence: 0, coverage: { frame: 'missed', missedCallbacks: 2, regions: { ability_activation: 'unknown' } },
    observation: { status: 'unknown', region: 'ability_activation' },
  };
  const negative = { ...activation, kind: 'ability-did-not-activate', context: 'weather-was-clear', suppressed: false };
  for (const confirmation of [activation, negative]) {
    const replay = prepareReplay(base, jsonl(missed), { ...context, confirmations: [confirmation] });
    expect(replay.report.applied).toEqual([]);
    expect(posterior(replay.input)).toEqual([0.5, 0.5]);
  }
});

test('only the current take contributes even if a source label is reused after a switch and rewind', () => {
  const alternate = { ...clear, id: 'other', generation: 2, source: { type: 'camera', label: 'USB camera' } };
  const resumed = { ...clear, id: 'new-take', generation: 3 };
  const replay = prepareReplay(base, jsonl(clear, alternate, resumed), { ...context, generation: 3 });
  expect(replay.report.replayRows.map(row => row.id)).toEqual(['new-take']);
  expect(replay.report.filtered.sourceOrGeneration).toBe(2);
  expect(posterior(replay.input)).toEqual([0.5, 0.5]);
  expect(() => prepareReplay(base, jsonl(clear, alternate, resumed), context)).toThrow('current replay source/generation');
  expect(() => prepareReplay(base, jsonl(clear, alternate, resumed, clear), context)).toThrow('superseded generation');
});

test('HP remains an interval and conflicts stop replay instead of rewriting the base', () => {
  const hp = { ...clear, coverage: { frame: 'clear', regions: { hp_opponent_1: 'observed' } },
    observation: { status: 'observed', region: 'hp_opponent_1', stable: true, hpPercent: { min: 0, max: 2 } } };
  const setup = { ...context, confirmations: [{ ...activation, kind: 'hp-at-decision' }] };
  const replay = prepareReplay(base, jsonl(hp), setup);
  expect(replay.input.position).toEqual(base.position);
  expect(replay.report.replayRows[0]?.observation?.hpPercent).toEqual({ min: 0, max: 2 });
  hp.observation.hpPercent = { min: 20, max: 40 };
  expect(() => prepareReplay(base, jsonl(hp), setup)).toThrow('No saved scenario agrees');
});

test('strict batch evidence requires a media cutoff, verified turn and matching HP panel', () => {
  const hp = { ...clear, matchId: 'synthetic-case', turn: { status: 'unknown' },
    coverage: { frame: 'clear', regions: { hp_opponent_1: 'observed', hp_player_1: 'observed' } },
    observation: { status: 'observed', region: 'hp_opponent_1', stable: true, hpPercent: { min: 0, max: 2 } } };
  const confirmation = { ...activation, kind: 'hp-at-decision', confirmedTurn: 4 };
  const strict = { ...context, decisionMediaTimeSeconds: 12, requireEvidence: true, matchId: 'synthetic-case',
    confirmations: [confirmation] };
  const data = jsonl(hp, { ...hp, id: 'future', mediaTimeSeconds: 13 });
  const report = prepareReplay(base, data, strict).report;
  expect(report.applied.map(row => row.recordId)).toEqual([hp.id]);
  expect(report.filtered.future).toBe(1);
  expect(() => prepareReplay(base, data, { ...strict, matchId: 'wrong' })).toThrow('No current replay source');
  expect(() => prepareReplay(base, data, { ...strict, decisionMediaTimeSeconds: undefined })).toThrow('decisionMediaTimeSeconds');
  expect(() => prepareReplay(base, data, { ...strict, confirmations: [{ ...confirmation, confirmedTurn: 3 }] })).toThrow('Required replay evidence');
  expect(() => prepareReplay(base, jsonl({ ...hp, observation: { ...hp.observation, region: 'hp_player_1' } }), strict)).toThrow('Required replay evidence');
});

test('missing match state, wrong turns, versions and identities fail closed', () => {
  expect(() => prepareReplay({ ...base, search: undefined }, jsonl(clear), context)).toThrow('requires a saved Showdown');
  expect(() => prepareReplay(base, jsonl(clear), { ...context, turn: 5 })).toThrow('declared open decision turn');
  expect(() => prepareReplay(base, jsonl({ ...clear, contractVersion: 'champions-observation/2' }), context)).toThrow('Unsupported observation contract');
  expect(() => prepareReplay(base, jsonl(clear), { ...context, confirmations: [{ ...activation, slot: 2 }] })).toThrow('Confirmed identity disagrees');
});

test('confirmed Speed order reweights whole sets, retains ties, and changes the recommendation', () => {
  const setup = JSON.parse(readFileSync(new URL('../examples/speed.json', import.meta.url), 'utf8')) as InputFile;
  const event = { ...clear, turn: { status: 'known', value: 1 }, kind: 'match_event',
    event: { name: 'confirmed comparison', detail: 'Free text is not parsed' },
    coverage: { frame: 'clear', regions: { event: 'observed' } } };
  const comparison = { ...activation, kind: 'speed-order', context: 'unmodified-speed', relation: 'before',
    comparedTo: { side: 'p1', slot: 1, species: 'Gholdengo' } };
  const options = { ...context, turn: 1, confirmations: [comparison] };
  const before = prepareReplay(setup, jsonl(event), options);
  expect(before.input.opponentSets.map(set => set.weight)).toEqual([0, 0.5]);
  expect(before.report.speedEvidence.map(result => result.likelihood)).toEqual([0, 1]);
  const after = prepareReplay(setup, jsonl(event), { ...options, confirmations: [{ ...comparison, relation: 'after' }] });
  expect(after.input.opponentSets.map(set => set.weight)).toEqual([0.5, 0]);

  const analyze = (input: InputFile) => {
    const weights = new Map(input.opponentSets.map(set => [set.id, set.weight]));
    const search = searchOneTurn({ ...input.search!, player: input.player, timeMs: 5000,
      nodeBudget: 64, minSamples: 8, maxDepth: 1, seed: 42, tactical: true, hypotheses: input.opponentSets },
    weights, evaluatePosition);
    return { choice: rankCandidates(search.rows).expected[0]?.ownPair, speed: search.speedByScenario[0]?.pokemon };
  };
  expect(analyze(before.input).choice).toBe('Protect + Throat Chop');
  expect(analyze(after.input).choice).toBe('Thunderbolt + Throat Chop');
  expect(analyze(before.input).speed?.find(pokemon => pokemon.side === 'p2' && pokemon.slot === 1)?.unmodified).toBe(117);

  // An isolated likelihood test makes the fast scenario a Speed tie.
  const fast = setup.search!.scenarios[1]!;
  const battle = Battle.fromJSON(structuredClone(fast.battle));
  battle.p2.active[0].storedStats.spe = battle.p1.active[0].getStat('spe', true, true);
  fast.battle = battle.toJSON();
  const tied = prepareReplay(setup, jsonl(event), options);
  expect(tied.report.speedEvidence.map(result => result.likelihood)).toEqual([0, 0.5]);
  expect(tied.input.opponentSets.map(set => set.weight)).toEqual([0, 0.25]);

  const obscured = { ...event, coverage: { ...event.coverage, missedCallbacks: 1 } };
  expect(prepareReplay(setup, jsonl(obscured), options).input.opponentSets.map(set => set.weight)).toEqual([0.5, 0.5]);
  const future = { ...event, observedAt: '2026-12-05T11:00:00.001Z' };
  expect(prepareReplay(setup, jsonl({ ...event, id: 'moved-cutoff-anchor' }, future), options).input.opponentSets.map(set => set.weight)).toEqual([0.5, 0.5]);
});
