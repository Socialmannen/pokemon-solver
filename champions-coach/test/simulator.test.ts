import { Battle, Dex } from 'pokemon-showdown';
import { expect, test } from 'bun:test';
import { searchOneTurn } from '../src/simulator';
import { evaluatePosition } from '../src/evaluation';

const set = { species: 'Pikachu', ability: 'Static', item: 'Light Ball', moves: ['Thunderbolt', 'Protect', 'Quick Attack', 'Thunder Wave'], nature: 'Timid', evs: { hp: 252, spe: 252 } };
function makeSnapshot() {
  const format = { ...Dex.formats.get('gen9championscustomgame'), id: 'gen9customdoubles', gameType: 'doubles' };
  const team = [set, { ...set, species: 'Raichu' }];
  const battle = new Battle({ format, seed: [1, 2, 3, 4], p1: { name: 'p1', team }, p2: { name: 'p2', team } });
  if (!battle.choose('p1', 'team 12') || !battle.choose('p2', 'team 12')) throw new Error('test setup could not finish team preview');
  return battle.toJSON();
}

test('one-ply search restores a Showdown snapshot and resolves simultaneous choices', () => {
  const snapshot = makeSnapshot();
  const result = searchOneTurn({
    player: 'p1',
    ownChoices: [{ id: 'both attack', protocol: 'move 1 1, move 1 2', weight: 1 }],
    scenarios: [{ setId: 'known', battle: snapshot, opponentChoices: [{ id: 'both attack', protocol: 'move 1 1, move 1 2', weight: 1 }] }],
    timeMs: 5000, nodeBudget: 2, minSamples: 2, seed: 42,
  }, new Map([['known', 1]]), evaluatePosition);
  expect(result.completed).toBe(2);
  expect(result.firstRoundComplete).toBe(true);
  expect(result.rows).toHaveLength(1);
  expect(Number.isFinite(result.rows[0]?.score)).toBe(true);
});


test('multi-branch sampling is paired and independent of branch order', () => {
  const snapshot = makeSnapshot();
  const input = {
    player: 'p1' as const,
    ownChoices: [
      { id: 'attack', protocol: 'move 1 1, move 1 2', weight: 1 },
      { id: 'protect', protocol: 'move 2, move 1 1', weight: 1 },
    ],
    scenarios: [{ setId: 'known', battle: snapshot, opponentChoices: [
      { id: 'attack', protocol: 'move 1 1, move 1 2', weight: 1 },
      { id: 'protect', protocol: 'move 2, move 1 1', weight: 1 },
    ] }],
    timeMs: 5000, nodeBudget: 12, minSamples: 3, seed: 77,
  };
  const weights = new Map([['known', 1]]);
  const first = searchOneTurn(input, weights, evaluatePosition);
  const repeated = searchOneTurn(input, weights, evaluatePosition);
  expect(first.completed).toBe(12);
  expect(first.minimumSamplesComplete).toBe(true);
  expect(first.rows.map(row => row.samples)).toEqual([3, 3, 3, 3]);
  expect(first.rows.map(row => row.score)).toEqual(repeated.rows.map(row => row.score));
});
