import { expect, test } from 'bun:test';
import { updateSetWeights } from '../src/inference';
import { evaluatePosition, rankCandidates } from '../src/evaluation';
import type { SetHypothesis } from '../src/types';

const pelipper = (id: string, ability: string, speed: number, weight = 1): SetHypothesis & { speed: number } => ({
  id, species: 'Pelipper', moves: ['Hurricane', 'Tailwind', 'Protect', 'Weather Ball'],
  evs: { spe: speed }, nature: 'Timid', ability, item: 'Focus Sash', weight, speed,
});

test('ability activation updates the entire set posterior', () => {
  const sets = [pelipper('drizzle', 'Drizzle', 252, 0.6), pelipper('keen-eye', 'Keen Eye', 252, 0.4)];
  const result = updateSetWeights(sets, [{ kind: 'ability-activated', species: 'Pelipper', ability: 'Drizzle' }]);
  expect(result.map(set => set.weight)).toEqual([1, 0]);
  expect(result[0]?.moves).toEqual(sets[0]?.moves);
  expect(result[0]?.evs).toEqual(sets[0]?.evs);
  expect(result[0]?.nature).toBe(sets[0]?.nature);
  expect(result[0]?.item).toBe(sets[0]?.item);
});

test('a missing weather activation under existing weather does not rule out Drizzle', () => {
  const sets = [pelipper('drizzle', 'Drizzle', 252), pelipper('keen-eye', 'Keen Eye', 252)];
  const result = updateSetWeights(sets, [{ kind: 'ability-did-not-activate', species: 'Pelipper', ability: 'Drizzle', context: 'weather-already-active' }]);
  expect(result.map(set => set.weight)).toEqual([0.5, 0.5]);
});

test('position evaluation is symmetric and bounded', () => {
  const pos = { p1: [{ species: 'A', hp: 25, maxHp: 100, alive: true }], p2: [{ species: 'B', hp: 75, maxHp: 100, alive: true }], field: { trickRoomTurns: 0, tailwindTurnsP1: 0, tailwindTurnsP2: 0 } };
  const a = evaluatePosition(pos, 'p1');
  const b = evaluatePosition(pos, 'p2');
  expect(a.total).toBe(-b.total);
  expect(a.total).toBeGreaterThanOrEqual(-100);
  expect(a.total).toBeLessThanOrEqual(100);
});

test('robust ranking uses averaged response outcomes', () => {
  const rows = [
    { ownPair: 'A', opponentReply: 'x', setId: 's', score: 0, opponentReplyWeight: 1, setWeight: 1 },
    { ownPair: 'A', opponentReply: 'x', setId: 's', score: 100, opponentReplyWeight: 1, setWeight: 1 },
    { ownPair: 'B', opponentReply: 'x', setId: 's', score: 40, opponentReplyWeight: 1, setWeight: 1 },
  ];
  expect(rankCandidates(rows).robust[0]?.ownPair).toBe('A');
});

test('knocking out a weakened opponent improves the score even after a replacement comes in', () => {
  const active = { species: 'Target', hp: 1, maxHp: 100, alive: true };
  const replacement = { ...active, species: 'Replacement', hp: 100 };
  const field = { trickRoomTurns: 0, tailwindTurnsP1: 0, tailwindTurnsP2: 0 };
  const p1 = [{ ...replacement, species: 'Attacker' }];
  const weakened = evaluatePosition({ p1, p2: [active], field, reserves: { p1: [], p2: [replacement] } }, 'p1');
  const knockedOut = evaluatePosition({ p1, p2: [replacement], field,
    reserves: { p1: [], p2: [{ ...active, hp: 0, alive: false }] } }, 'p1');
  expect(knockedOut.koThreat).toBeGreaterThan(weakened.koThreat);
  expect(knockedOut.total).toBeGreaterThan(weakened.total);
});
