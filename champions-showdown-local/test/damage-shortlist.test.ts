import { expect, test } from 'bun:test';
import { Battle } from '../../champions-coach/node_modules/pokemon-showdown/dist/sim/battle.js';
import { damageDistribution, damageShortlist } from '../damage-shortlist';
import { enumerateChoices } from '../../champions-coach/src/choices';
import { applyStep, start } from '../coach';
import { fixturesModel } from './fixtures';

function opening(withSupport = false) {
  const { own, hypotheses } = fixturesModel;
  const foe = structuredClone(hypotheses[0]!.opponent);
  const yours = structuredClone(own);
  yours[0]!.moves[0] = 'Hydro Pump';
  yours[0]!.item = 'Life Orb';
  if (withSupport) yours[1]!.moves[1] = 'Taunt';
  foe[0]!.item = 'Assault Vest';
  const battle = start(yours, foe, 'p1', [12, 23, 34, 45]);
  applyStep(battle, { p1: 'team 1234', p2: 'team 1234' });
  return battle;
}

test('rolls, miss and crit agree with actual Champions attack execution', () => {
  const battle = opening();
  const attack = 'move 1 1';
  const distribution = damageDistribution(battle, 'p1', 0, attack)!;
  expect(distribution.accuracy).toBe(0.8);
  expect(distribution.critChance).toBe(1 / 24);
  const hp = (battle.p2.active[0]!.hp = battle.p2.active[0]!.maxhp);
  const raw = battle.toJSON();
  const damage = (crit: boolean, roll: number, hit: boolean) => {
    const copy = Battle.fromJSON(structuredClone(raw));
    const target = copy.p2.active[0]!;
    const chance = copy.randomChance.bind(copy);
    const random = copy.random.bind(copy);
    copy.randomChance = (a, b) => b === 100 ? hit : b === 24 ? crit : chance(a, b);
    copy.random = (a, b) => a === 16 && b === undefined ? roll : random(a, b);
    copy.actions.runMove('hydropump', copy.p1.active[0]!, 1);
    return hp - target.hp;
  };
  for (const [crit, rolls] of [[false, distribution.normal], [true, distribution.critical]] as const) {
    expect(rolls.map((_, roll) => damage(crit, roll, true))).toEqual(rolls.map(roll => Math.min(hp, roll)));
  }
  expect(damage(false, 0, false)).toBe(0);
});

test('distinguishes a guaranteed KO on hit, a damage roll and a crit-only KO', () => {
  const battle = opening();
  const target = battle.p2.active[0]!;
  const read = () => damageDistribution(battle, 'p1', 0, 'move 1 1')!;
  const distribution = read();
  target.hp = Math.min(...distribution.normal);
  expect(read().normalKo).toBe(1);
  expect(read().koIncludingMiss).toBeCloseTo(0.8);
  target.hp = Math.max(...distribution.normal);
  expect(read().normalKo).toBeGreaterThan(0);
  expect(read().normalKo).toBeLessThan(1);
  target.hp++;
  expect(read().normalKo).toBe(0);
  expect(read().criticalKo).toBe(1);
  expect(read().koOnHit).toBeCloseTo(1 / 24);
  expect(read().koIncludingMiss).toBeCloseTo(0.8 / 24);
  target.ability = 'stormdrain';
  expect(read()).toBeNull();
});

test('weights whole scenarios, keeps Protect and falls back when the shortlist budget expires', () => {
  const first = opening(true);
  first.p2.active[0]!.hp = 1;
  const second = Battle.fromJSON(structuredClone(first.toJSON()));
  second.p2.active[0]!.hp = second.p2.active[0]!.maxhp;
  second.p2.active[1]!.hp = 1;
  const protocols = ['move 1 2, move 2 1', 'move 1 2, move 4', 'move 4, move 2 1', 'move 1 1, move 2 1'];
  const choices = enumerateChoices(first, 'p1');
  const ordered = protocols.map(protocol => choices.find(choice => choice.protocol === protocol)!);
  const rank = (weight: number, deadline: number) => damageShortlist(ordered, 3, 'p1',
    [{ battle: first, weight }, { battle: second, weight: 1 - weight }], deadline);
  const state = JSON.stringify(first.toJSON());
  expect(rank(0.99, Infinity)[0]?.protocol).toBe(protocols[3]!);
  expect(rank(0.01, Infinity)[0]?.protocol).toBe(protocols[0]!);
  expect(rank(0.99, Infinity).some(choice => choice.protocol.endsWith(', move 4'))).toBe(true);
  expect(rank(0.99, Infinity).some(choice => choice.protocol.endsWith(', move 2 1'))).toBe(true);
  expect(rank(0.99, -Infinity)).toEqual(ordered.slice(0, 3));
  expect(JSON.stringify(first.toJSON())).toBe(state);
});
