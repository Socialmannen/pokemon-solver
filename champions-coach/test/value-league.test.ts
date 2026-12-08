import { expect, test } from 'bun:test';
import fixture from '../examples/self-play-pool.json';
import { arenaBounds, checkRoster, drawFrozenGenerations, holdoutRoster, leagueOptions } from '../tools/value-league';
import type { Entry } from '../tools/training-pool';

test('league worker counts are optional, bounded and separate from benchmark mode', () => {
  expect(leagueOptions([]).workers).toBe(3);
  expect(leagueOptions(['runs/check', '2', '--workers', '8'])).toEqual({
    folder: 'runs/check', limit: 2, workers: 8, benchmark: false, weightedSearch: false,
  });
  expect(leagueOptions(['--benchmark-workers']).benchmark).toBe(true);
  expect(leagueOptions(['--weighted-search']).weightedSearch).toBe(true);
  expect(() => leagueOptions(['--benchmark-workers', '--weighted-search'])).toThrow('Usage');
  for (const workers of ['0', '17', '1.5', 'many']) {
    expect(() => leagueOptions(['--workers', workers])).toThrow('between 1 and 16');
  }
  expect(() => leagueOptions(['--benchmark-workers', '--workers', '6'])).toThrow('Usage');
});

test('held-out assignment rejects a planted overlap, even with reordered teams and changed items', () => {
  const team = fixture.entries.slice(0, 6) as Entry[];
  const held = holdoutRoster(team);
  const reordered = team.map(mon => ({ ...mon, item: 'Life Orb' })).reverse();
  expect(holdoutRoster(reordered)).toBe(held);
  expect(() => checkRoster(team, held)).not.toThrow();
  expect(() => checkRoster(reordered, !held)).toThrow('leaks');
});

test('a short trend cannot pass the confirmation rule and later tests share the error budget', () => {
  const early = arenaBounds(1, 48, 48);
  expect(early.verdict).toBe('inconclusive');
  expect(early.required).toBeGreaterThan(7_000);
  expect(arenaBounds(8, 48, 48).required).toBeGreaterThan(early.required);
  expect(arenaBounds(1, early.required, early.required * 0.55).verdict).toBe('better');
  expect(arenaBounds(1, early.required, early.required * 0.45).verdict).toBe('worse');
});

test('frozen training slots draw reproducibly without repeating until the pool is exhausted', () => {
  const tested = [1, 608, 2048];
  const drawn = drawFrozenGenerations(tested, 5500);
  expect(drawn.slice(0, 3).sort((a, b) => a - b)).toEqual(tested);
  expect(drawn.slice(3).sort((a, b) => a - b)).toEqual(tested);
  expect(drawFrozenGenerations(tested, 5500)).toEqual(drawn);
  expect(drawFrozenGenerations([...tested, 3744], 5500)).toContain(3744);
  const expanded = [...tested, 3744, 5504, 8000, 10000];
  expect(new Set(drawFrozenGenerations(expanded, 12000)).size).toBe(6);
  const samples = Array.from({ length: 12 }, (_, i) => drawFrozenGenerations(expanded, 12000 + i));
  expect(new Set(samples.flat())).toEqual(new Set(expanded));
  expect(new Set(samples.map(sample => sample.join(','))).size).toBeGreaterThan(1);
  expect(drawFrozenGenerations([], 1)).toEqual([]);
});
