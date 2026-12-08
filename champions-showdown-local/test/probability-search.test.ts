
import { expect, test } from 'bun:test';
import { Battle, PRNG } from '../../champions-coach/node_modules/pokemon-showdown';
import { modelBattle, start } from '../coach';
import { weightedTurnValue } from '../../champions-coach/tools/league-weighted';
import { damageDistribution } from '../damage-shortlist';
import { certifiedChoice, probabilitySearch } from '../probability-search';
import { chanceOutcomes, playWithOdds, type Draw } from '../showdown-odds';
import { fixturesModel, threeFixtures } from './fixtures';

test('32-bit binary probabilities match the pinned PRNG bucket law', () => {
  const [hit, miss] = chanceOutcomes(95, 100);
  expect(hit!.probability * 2 ** 32).toBe(4_080_218_932);
  expect(hit!.probability + miss!.probability).toBe(1);
  expect(chanceOutcomes(1, 24)[0]!.probability).toBeCloseTo(1 / 24, 8);
  expect(chanceOutcomes(100, 100)).toEqual([{ value: 1, probability: 1 }]);
});

test('recorded outcomes reproduce unmodified Showdown and replay rejects reordered RNG calls', () => {
  const { models } = threeFixtures();
  const model = models[1]!;
  const original = modelBattle(model, model.hypotheses[0]!);
  const snapshot = structuredClone(original.toJSON());
  const pair = { p1: 'move 1 1, move 2 2', p2: 'move 1 1, move 1 2' };
  expect(original.choose('p1', pair.p1)).toBe(true);
  expect(original.choose('p2', pair.p2)).toBe(true);
  const trace: Draw[] = [];
  const recorded = playWithOdds(snapshot, pair, [], trace);
  expect(recorded.kind).toBe('leaf');
  expect(trace.some(draw => draw.key.startsWith('damage '))).toBe(true);
  expect(trace.some(draw => draw.key.startsWith('chance '))).toBe(true);
  const replay = playWithOdds(snapshot, pair, trace);
  if (replay.kind !== 'leaf' || recorded.kind !== 'leaf') throw new Error('Expected complete turns');
  const events = (battle: Battle) => battle.log.filter(line => !line.startsWith('|t:|'));
  expect(events(replay.battle)).toEqual(events(original));
  expect(events(recorded.battle)).toEqual(events(original));
  expect(replay.battle.prng.getSeed()).toEqual(original.prng.getSeed());
  const restore = Battle.fromJSON(structuredClone(snapshot));
  expect(restore.turn).toBe(original.turn - 1);
  expect(() => playWithOdds(snapshot, pair, [{ ...trace[0]!, key: 'wrong callsite' }])).toThrow('prefix diverged');
});

const model = fixturesModel;
const seeds = model.hypotheses[0]!.seed!;
const opponent = model.hypotheses[0]!.opponent;
// A small Showdown start without tied speeds on entry. Different opponent
// preview orders lead with different species and a different leaf value.
const own = model.own.map(set => ({ ...set }));
const foes = opponent.map(set => ({ ...set }));
own[0] = { ...own[0]!, nature: 'Timid', evs: { spe: 32 } };
own[1] = { ...own[1]!, nature: 'Jolly', evs: { spe: 32 } };
const preview = start(own, foes, 'p1', seeds).toJSON();

test('the full turn weights roll-dependent and crit-dependent KOs like Showdown damage calculation', () => {
  const opening = Battle.fromJSON(structuredClone(preview));
  expect(opening.choose('p1', 'team 3124')).toBe(true);
  expect(opening.choose('p2', 'team 4123')).toBe(true);
  const target = opening.p2.active[0]!;
  const distribution = damageDistribution(Battle.fromJSON(structuredClone(opening.toJSON())), 'p1', 0, 'move 2 1');
  if (!distribution) throw new Error('Expected supported Dragon Claw roll distribution');
  for (const hp of [
    Math.min(...distribution.normal),
    Math.max(...distribution.normal),
    Math.max(...distribution.normal) + 1,
  ]) {
    expect(hp).toBeLessThanOrEqual(target.maxhp);
    target.hp = hp;
    const koCount = (rolls: number[]) => rolls.filter(damage => damage >= hp).length / rolls.length;
    const crit = chanceOutcomes(1, 24)[0]!.probability;
    const ko = (1 - crit) * koCount(distribution.normal) + crit * koCount(distribution.critical);
    const outcome = probabilitySearch(['move 2 1, move 2'], [{
      snapshot: opening.toJSON(), replies: ['move 1, move 2'], weight: 1,
    }], 'p1', battle => battle.p2.pokemon[0]!.hp ? 2 : 1, performance.now() + 8_000);
    const expected = (1 - ko) * 2 + ko;
    const { lower, upper } = outcome.rows[0]!;
    expect(lower).toBeLessThanOrEqual(expected);
    expect(upper).toBeGreaterThanOrEqual(expected);
    expect(upper - lower).toBeLessThan(1e-8);
  }
}, 30_000);

test('the full turn averages a guaranteed KO on hit together with the miss', () => {
  const withHydroPump = own.map(set => set.species === 'Pelipper'
    ? { ...set, moves: ['Hydro Pump', ...set.moves.slice(1)] } : set);
  const opening = start(withHydroPump, foes, 'p1', seeds);
  expect(opening.choose('p1', 'team 5123')).toBe(true);
  expect(opening.choose('p2', 'team 4123')).toBe(true);
  opening.p2.active[0]!.hp = 1;
  const rockSlide = opening.dex.moves.get('rockslide');
  expect(rockSlide.accuracy).toBe(95);
  expect(rockSlide.secondary?.chance).toBe(20);
  const distribution = damageDistribution(Battle.fromJSON(structuredClone(opening.toJSON())), 'p1', 0, 'move 1 1');
  expect(distribution?.koOnHit).toBe(1);
  const hit = chanceOutcomes(distribution!.accuracy * 100, 100)[0]!.probability;
  const result = probabilitySearch(['move 1 1, move 2'], [{
    snapshot: opening.toJSON(), replies: ['move 1, move 2'], weight: 1,
  }], 'p1', battle => battle.p2.pokemon[0]!.hp ? 2 : 1, performance.now() + 8_000);
  const expected = (1 - hit) * 2 + hit;
  const { lower, upper } = result.rows[0]!;
  expect(lower).toBeLessThanOrEqual(expected);
  expect(upper).toBeGreaterThanOrEqual(expected);
  expect(upper - lower).toBeLessThan(1e-8);
  const pair = { p1: 'move 1 1, move 2', p2: 'move 1, move 2' };
  const evaluate = (battle: Battle) => battle.p2.pokemon[0]!.hp ? 2 : 1;
  const snapshot = JSON.stringify(opening.toJSON());
  expect(weightedTurnValue(snapshot, pair, [44, 56, 68, 80], evaluate)).toBeCloseTo(expected, 10);
  expect(JSON.stringify(opening.toJSON())).toBe(snapshot);
  opening.prng = new PRNG([83, 24, 5, 16]);
  expect(weightedTurnValue(JSON.stringify(opening.toJSON()), pair, [44, 56, 68, 80], evaluate)).toBeCloseTo(expected, 10);
}, 15_000);

test('unequal scenario weights are averaged without double-counting duplicate replies', () => {
  const result = probabilitySearch(['team 1234'], [
    { snapshot: preview, replies: ['team 1234', 'team 1234'], weight: 99 },
    { snapshot: preview, replies: ['team 2134'], weight: 1 },
  ], 'p1', battle => battle.p2.active[0]!.species.name === opponent[0]!.species ? 2 : 1,
  performance.now() + 10_000);
  const interval = result.rows[0]!;
  expect(interval.lower).toBeLessThanOrEqual(1.99);
  expect(interval.upper).toBeGreaterThanOrEqual(1.99);
  expect(interval.upper - interval.lower).toBeLessThan(1e-9);
  expect(result.certified?.protocol).toBe('team 1234');
});

test('unresolved mass retains its full weight and prevents premature certification', () => {
  const result = probabilitySearch(['team 1234', 'team 2134'], [
    { snapshot: preview, replies: ['team 1234'], weight: 1 },
    { snapshot: preview, replies: [], weight: 3 },
  ], 'p1', battle => battle.p1.active[0]!.species.name === model.own[0]!.species ? 70 : 2,
  performance.now() + 10_000);
  expect(result.rows[0]?.remaining).toBeCloseTo(0.75, 12);
  expect(result.rows[0]?.lower).toBeCloseTo(0.25 * 70 - 0.75 * 100, 9);
  expect(result.rows[0]?.upper).toBeCloseTo(0.25 * 70 + 0.75 * 100, 9);
  expect(result.certified).toBeNull();
  const budget = probabilitySearch(['team 1234', 'team 2134'], [
    { snapshot: preview, replies: ['team 1234', 'team 2134'], weight: 1 },
  ], 'p1', () => 70, Infinity, undefined, 0);
  expect(budget.rows[0]?.remaining).toBe(1);
  expect(budget.certified).toBeNull();
  expect(certifiedChoice([{ protocol: 'a', lower: 4, upper: 5, remaining: 0.005 },
    { protocol: 'b', lower: 3, upper: 4.49, remaining: 0.005 }])?.protocol).toBe('a');
});
