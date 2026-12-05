import { expect, test } from 'bun:test';
import { Dex } from 'pokemon-showdown';
import { updateSetWeights } from '../src/inference';
import type { SetHypothesis } from '../src/types';

const set = (id: string, ability: string, effectiveSpeed: number, weight: number): SetHypothesis => ({
  id, species: 'Pelipper', moves: ['Hurricane', 'Tailwind', 'Protect', 'Weather Ball'],
  evs: { spe: 252 }, nature: 'Timid', ability, item: 'Focus Sash', effectiveSpeed, weight,
});

test('partial video coverage does not rule out Drizzle', () => {
  const result = updateSetWeights([set('drizzle', 'Drizzle', 120, 0.6), set('keen-eye', 'Keen Eye', 110, 0.4)], [
    { kind: 'ability-did-not-activate', species: 'Pelipper', ability: 'Drizzle', context: 'weather-was-clear', coverage: 'partial' },
  ]);
  expect(result.map(item => item.weight)).toEqual([0.6, 0.4]);
});

test('switch-in order gives a tie likelihood and keeps full sets linked', () => {
  const sets = [set('faster', 'Drizzle', 121, 0.5), set('tie', 'Drizzle', 120, 0.5)];
  const result = updateSetWeights(sets, [{ kind: 'activation-order', species: 'Pelipper', ability: 'Drizzle', relation: 'before', comparedToEffectiveSpeed: 120 }]);
  expect(result[0]?.weight).toBeCloseTo(2 / 3);
  expect(result[1]?.weight).toBeCloseTo(1 / 3);
  expect(result[0]?.moves).toEqual(sets[0]?.moves);
});

test('Champions Rock Slide uses patch 1.3.0 accuracy and flinch chance', () => {
  const move = Dex.forFormat('gen9championsvgc2026regmd').moves.get('rockslide');
  expect(move.accuracy).toBe(95);
  expect(move.secondary.chance).toBe(20);
});


test('Drizzle likelihood excludes slower, halves ties, and preserves faster complete sets', () => {
  const hypotheses = [set('slow', 'Drizzle', 119, 1), set('tie', 'Drizzle', 120, 1), set('fast', 'Drizzle', 121, 1)];
  const result = updateSetWeights(hypotheses, [
    { kind: 'activation-order', species: 'Pelipper', ability: 'Drizzle', relation: 'before', comparedToEffectiveSpeed: 120 },
  ]);
  expect(result[0]!.weight).toBe(0);
  expect(result[1]!.weight).toBeCloseTo(1 / 3);
  expect(result[2]!.weight).toBeCloseTo(2 / 3);
});

test('missing Drizzle updates a whole set pair only with complete unsuppressed evidence', () => {
  const first = set('drizzle', 'Drizzle', 119, 0.5);
  const second = set('keen-eye', 'Keen Eye', 119, 0.5);
  const result = updateSetWeights([first, second], [
    { kind: 'ability-did-not-activate', species: 'Pelipper', ability: 'Drizzle', context: 'weather-was-clear', suppressed: false, coverage: 'complete' },
  ]);
  expect(result.map(item => item.weight)).toEqual([0, 1]);
  const paired = [
    { ...first, partner: { ...second, species: 'Raichu', moves: ['Fake Out', 'Protect', 'Nuzzle', 'Thunderbolt'] as SetHypothesis['moves'] } },
    { ...second, partner: { ...second, species: 'Raichu' } },
  ];
  expect(updateSetWeights(paired, [{ kind: 'move-revealed', method: 'own', species: 'Raichu', move: 'Fake Out' }]).map(item => item.weight)).toEqual([1, 0]);
  expect(updateSetWeights(paired, [{ kind: 'move-revealed', method: 'copied-or-unknown', species: 'Raichu', move: 'Fake Out' }]).map(item => item.weight)).toEqual([0.5, 0.5]);
});
