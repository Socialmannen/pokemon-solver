import { expect, test } from 'bun:test';
import { Battle, PRNG } from 'pokemon-showdown';
import { battleSeed, type Job } from '../tools/paired-match';
import { valueRows } from '../tools/train-value';
import { runPairJobs } from '../tools/experiment';
import { formatid, type Entry } from '../tools/training-pool';
import { fitValueNet, predictValue, valueEncoder, valueSchema } from '../src/value-net';
import pool from '../examples/self-play-pool.json';

const entries = pool.entries as Entry[];
const legalTeams = [entries.slice(0, 6), entries.slice(0, 6)] as Job['teams'];

test('public projection is replayable and ignores unobserved opposing HP, stats, item, and RNG', () => {
  const battle = new Battle({ formatid, seed: battleSeed(42), p1: { name: 'p1', team: structuredClone(legalTeams[0]) },
    p2: { name: 'p2', team: structuredClone(legalTeams[1]) } });
  expect(battle.choose('p1', 'team 1234')).toBe(true);
  expect(battle.choose('p2', 'team 1234')).toBe(true);
  const encode = valueEncoder(entries);
  const original = encode(battle, 'p1');
  const copy = Battle.fromJSON(structuredClone(battle.toJSON()));
  expect(encode(copy, 'p1')).toEqual(original);
  expect(original[12]).toBe(0.5);
  copy.p2.active[0]!.hp = 1;
  copy.p2.active[0]!.storedStats.atk += 99;
  copy.p2.active[0]!.item = 'lifeorb';
  copy.p2.pokemon[3]!.hp = 0;
  copy.prng = new PRNG(battleSeed(97));
  expect(encode(copy, 'p1')).toEqual(original);
  copy.log.push('|-damage|p2a: ' + copy.p2.active[0]!.name + '|1/100');
  expect(encode(copy, 'p1')).not.toEqual(original);
});

test('export groups both mirrors, discards capped pairs and fits the same versioned features', async () => {
  const plan: Job = { id: 1, stage: 'development', teams: legalTeams, seed: 67381, maxTurns: 80,
    candidate: { name: 'test-a', exponent: 1 }, opponent: { name: 'test-b', exponent: 4.8 }, valuePriors: entries };
  const [one, many] = await Promise.all([
    runPairJobs([plan, { ...plan, id: 2, maxTurns: 1 }], 1),
    runPairJobs([plan, { ...plan, id: 2, maxTurns: 1 }], 2),
  ]);
  const rows = valueRows(one, 'train');
  expect(rows.length).toBeGreaterThan(0);
  expect(rows).toEqual(valueRows(many, 'train'));
  expect(new Set(rows.map(row => row.pair))).toEqual(new Set([1]));
  expect(new Set(rows.map(row => row.mirror))).toEqual(new Set([0, 1]));
  expect(rows.every(row => row.schema === valueSchema && row.x.every(Number.isFinite))).toBe(true);
  const train = () => {
    const rng = new PRNG(battleSeed(41));
    return fitValueNet(rows, () => rng.random(), 3);
  };
  const checkpoint = JSON.parse(JSON.stringify(train()));
  expect(checkpoint).toEqual(train());
  expect(predictValue(checkpoint, rows[0]!.x)).toBeGreaterThan(0);
  expect(predictValue(checkpoint, rows[0]!.x)).toBeLessThan(1);
}, 20_000);
