import { readFileSync } from 'node:fs';
import { Battle } from 'pokemon-showdown';
import { expect, test } from 'bun:test';
import { applyContinuationWeights, enumerateChoices, sampleChoice } from '../src/choices';
import { searchOneTurn } from '../src/simulator';
import { evaluatePosition, rankCandidates } from '../src/evaluation';
import type { InputFile } from '../src/types';

function fixture(name: string) {
  return JSON.parse(readFileSync(new URL('../examples/' + name + '.json', import.meta.url), 'utf8')) as InputFile;
}

test('enumerates spread moves without a target, Protect and legal single targets', () => {
  const snapshot = fixture('saved-position').search!.scenarios[0]!.battle;
  const battle = Battle.fromJSON(snapshot);
  const own = enumerateChoices(battle, 'p1');
  expect(own.some(choice => choice.protocol === 'move 1, move 1 1')).toBe(true);
  expect(own.some(choice => choice.protocol === 'move 1, move 1 2')).toBe(true);
  expect(own.some(choice => choice.protocol === 'move 3, move 4')).toBe(true);
  expect(own.some(choice => /^move 1 [12],/.test(choice.protocol))).toBe(false);
  expect(battle.p1.choice.actions).toHaveLength(0);
});

test('automatically deepens only when all root comparisons reach the new depth', () => {
  const { ownChoices, scenarios } = fixture('saved-position').search!;
  const config = { ownChoices, scenarios, player: 'p1' as const, seed: 42, timeMs: 10000, minSamples: 2, maxDepth: 3 };
  const weights = new Map([[scenarios[0]!.setId, 1]]);
  const brief = searchOneTurn({ ...config, nodeBudget: 12 }, weights, evaluatePosition);
  expect(brief.depth).toBe(1);
  expect(brief.deepest).toBe(2);
  expect(brief.rows.map(row => row.samples)).toEqual([2, 2, 2, 2]);
  const deep = searchOneTurn({ ...config, nodeBudget: 100 }, weights, evaluatePosition);
  expect(deep.depth).toBe(3);
  expect(deep.minimumSamplesComplete).toBe(true);
});

test('changing only Pelipper Speed reverses the recommended move on independent seeds', () => {
  const { ownChoices, scenarios } = fixture('speed').search!;
  for (const seed of [42, 931]) {
    const choices = scenarios.map(scenario => {
      const weights = new Map([[scenario.setId, 1]]);
      const result = searchOneTurn({
        ownChoices, scenarios, player: 'p1', seed,
        timeMs: 10000, nodeBudget: 32, minSamples: 8, maxDepth: 1, tactical: true,
      }, weights, evaluatePosition);
      return rankCandidates(result.rows).expected[0]?.ownPair;
    });
    expect(choices).toEqual(['Thunderbolt + Throat Chop', 'Protect + Throat Chop']);
  }
});


test('saved future RNG and unrelated log rows do not change branch scores', () => {
  const { ownChoices, scenarios } = fixture('speed').search!;
  const original = scenarios[0]!;
  const changed = structuredClone(original);
  const snapshot = changed.battle as { prng: string; log: string[] };
  snapshot.prng = '12,34,56,78';
  snapshot.log.push('|message|verification-only result');
  const config = { ownChoices, player: 'p1' as const, seed: 777, timeMs: 10000, nodeBudget: 12, minSamples: 4 };
  const weights = new Map([[original.setId, 1]]);
  const first = searchOneTurn({ ...config, scenarios: [original] }, weights, evaluatePosition);
  const second = searchOneTurn({ ...config, scenarios: [changed] }, weights, evaluatePosition);
  expect(second.rows).toEqual(first.rows);
});

test('a budget below minimum suppresses a final comparison', () => {
  const { ownChoices, scenarios } = fixture('saved-position').search!;
  const result = searchOneTurn({
    ownChoices, scenarios, player: 'p1', seed: 42, timeMs: 10000,
    nodeBudget: 5, minSamples: 2, maxDepth: 3,
  }, new Map([[scenarios[0]!.setId, 1]]), evaluatePosition);
  expect(result.minimumSamplesComplete).toBe(false);
  expect(result.samplesPerBranch).toBe(1);
  expect(result.simulatedTurns).toBe(5);
});



test('continuation avoids predictable wasted moves while retaining legal replies', () => {
  const battle = Battle.fromJSON(fixture('saved-position').search!.scenarios[0]!.battle);
  const [pelipper, raichu] = battle.p2.active;
  battle.p2.addSideCondition('tailwind', pelipper);
  pelipper.addVolatile('stall');
  raichu.activeMoveActions = 1;
  const choices = enumerateChoices(battle, 'p2');
  const weighted = applyContinuationWeights(choices);
  for (const protocol of ['move 2, move 2 1', 'move 3, move 2 1', 'move 1 1, move 1 1', 'move 1 -2, move 2 1']) {
    expect(weighted.find(choice => choice.protocol === protocol)?.weight).toBe(0);
  }
  expect(weighted.find(choice => choice.protocol === 'move 1 1, move 2 1')?.weight).toBeGreaterThan(0);
});

test('policy retains risky legal moves when no preferred alternative exists', () => {
  const repeat = { id: 'Protect', protocol: 'move 1', weight: 1, policyPenalty: 1 };
  expect(sampleChoice([repeat], 0.5, false)).toEqual(repeat);
});
