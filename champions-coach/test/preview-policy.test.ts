import { expect, test } from 'bun:test';
import { Battle } from 'pokemon-showdown';
import { decisionLottery, decisionRng } from '../src/lottery';
import { previewMatchup, rankPreview, type PreviewInput } from '../src/preview';
import { enumerateChoices } from '../src/choices';
import { searchOneTurn } from '../src/simulator';
import { evaluatePosition } from '../src/evaluation';
import { frozenPolicies, scorePolicy, trialPolicies } from '../tools/experiment-policy';
import { runPairJobs } from '../tools/experiment';
import type { Job } from '../tools/paired-match';
import data from '../examples/preview.json';
import pool from '../examples/self-play-pool.json';
import type { Entry } from '../tools/training-pool';

const fixture = data as unknown as PreviewInput;
const visibleTeams = [...new Map((pool.entries as Entry[]).map(set => [set.species, set])).values()];
const team = (slots: number[]) => slots.map(index => ({ ...visibleTeams[index]!, item: '' }));
const first = team([0, 1, 2, 3, 4, 5]);
const different = team([1, 2, 4, 6, 7, 8]);

test('preview ranks all 360 unique orders and its chosen plan is accepted by Showdown', () => {
  const report = rankPreview(fixture, { seed: 37 });
  expect(report.rankings.length).toBe(360);
  expect(new Set(report.rankings.map(plan => plan.protocol)).size).toBe(360);
  expect(report.rankings.every(plan => new Set([...plan.leads, ...plan.reserves]).size === 4)).toBe(true);
  expect(report.rankings.every(plan => plan.scenarios.length === 2)).toBe(true);
  const battle = new Battle({ formatid: 'gen9championsvgc2026regmd', seed: [1, 2, 3, 4],
    p1: { name: 'p1', team: structuredClone(fixture.own) }, p2: { name: 'p2', team: structuredClone(first) } });
  expect(battle.choose('p1', report.lottery!.selected!.choice)).toBe(true);
  expect(battle.choose('p2', 'team 1234')).toBe(true);
  const choice = report.rankings.find(plan => plan.protocol === report.lottery!.selected!.choice)!;
  expect(battle.p1.active.map((pokemon: any) => pokemon.species.name)).toEqual(choice.leads);
  expect(battle.p1.pokemon.slice(2).map((pokemon: any) => pokemon.species.name)).toEqual(choice.reserves);
});

test('preview uses only the supplied visible facts and same-plan scoring is symmetric', () => {
  const rank = (opponent: Entry[]) => rankPreview({ ...fixture, visible: opponent.slice(0, 4).map(set => set.species),
    hypotheses: [{ id: 'assumed', weight: 1, team: opponent }] });
  expect(rank(first).best!.leads).toEqual(['Gholdengo', 'Garchomp']);
  expect(rank(different).best!.leads).toEqual(['Garchomp', 'Salamence']);
  expect(() => rankPreview({ ...fixture, visible: ['Ditto'] })).toThrow('disagrees with visible');
  expect(() => rankPreview({ ...fixture, own: fixture.own.map(() => fixture.own[0]!) })).toThrow('Illegal preview roster');
  const score = previewMatchup(first, different);
  const reverse = previewMatchup(different, first);
  expect(score([0, 1, 2, 3], [1, 0, 3, 2])).toBeCloseTo(-reverse([1, 0, 3, 2], [0, 1, 2, 3]), 12);
  expect(score([0, 1, 2, 3], [0, 1, 2, 3])).toBe(score([1, 0, 3, 2], [1, 0, 3, 2]));
});

test('quality filters, weights, fallback and reproducible policy seeds', () => {
  const choices = [
    { choice: 'best', legal: true, value: 15, calibratedWin: 0.4 },
    { choice: 'good', legal: true, value: 13, calibratedWin: 0.2 },
    { choice: 'bad', legal: true, value: 1, calibratedWin: 0.09 },
    { choice: 'illegal', legal: false, value: 99, calibratedWin: 0.99 },
  ];
  const options = { seed: 304, temperature: 0.2 };
  const a = decisionLottery(choices, options);
  expect(a).toEqual(decisionLottery(choices, options));
  expect(a.weights.map(row => row.weight > 0)).toEqual([true, true, false, false]);
  const counts = { best: 0, good: 0 };
  const rng = decisionRng(options.seed);
  for (let trial = 0; trial < 1000; trial++) {
    const selected = decisionLottery(choices, options, rng.random()).selected!.choice as keyof typeof counts;
    counts[selected]++;
  }
  expect(counts.best).toBeGreaterThan(counts.good);
  expect(counts.good).toBeGreaterThan(0);
  const fallback = decisionLottery(choices, { ...options, winFloor: 0.5 });
  expect(fallback.selected).toBeNull();
  expect(fallback.fallback!.choice).toBe('best');
  expect(fallback.warning).toBeTruthy();
  const points = choices.map(({ calibratedWin: _, ...choice }) => choice);
  expect(decisionLottery(points, { seed: 304, relativeLimit: 0.05 }).weights.map(row => row.weight)).toEqual([1, 0, 0, 0]);
  expect(decisionLottery(points, { seed: 304, pointTolerance: 1 }).scale).toBe('heuristic-points');
});

test('paired self-play collects identical records with one and two workers', async () => {
  const jobs: Job[] = [8, 3].map(id => ({ id, seed: 1096 + id, stage: 'development', teams: [first, different],
    candidate: trialPolicies[0]!, opponent: frozenPolicies[1]!, maxTurns: 100 }));
  const single = await runPairJobs(jobs, 1);
  const multiple = await runPairJobs(jobs, 2);
  expect(single).toEqual(multiple);
  expect(single.map(pair => pair.id)).toEqual([3, 8]);
  expect(single.every(pair => pair.games.every(game => game.score !== null))).toBe(true);
  expect(single[0]!.games.map(game => game.candidateSide)).toEqual(['p1', 'p2']);
  expect(single[0]!.games[0]!.steps[0]!.request).toBe('teampreview');
}, 30_000);

test('regularized policy bounds parameters and assigns no mass to unsafe moves', () => {
  const options = [{ id: 'safe', protocol: 'move 1', weight: 1 }, { id: 'unsafe', protocol: 'move 2', weight: 12, policyPenalty: 2 }];
  const scores = scorePolicy(options, trialPolicies[0]!);
  expect(decisionLottery(scores, { seed: 1 }).weights.map(row => row.weight)).toEqual([1, 0]);
  expect(() => scorePolicy(options, { name: 'invalid', exponent: 99 })).toThrow('outside experiment bounds');
});

test('expanded analysis scores voluntary switches and forced replacements in saved four-on-four states', () => {
  const battle = new Battle({ formatid: 'gen9championsvgc2026regmd', seed: [1, 2, 3, 4],
    p1: { name: 'p1', team: structuredClone(first) }, p2: { name: 'p2', team: structuredClone(different) } });
  expect(battle.choose('p1', 'team 1234')).toBe(true);
  expect(battle.choose('p2', 'team 1234')).toBe(true);
  const own = enumerateChoices(battle, 'p1', true, true).find(choice => choice.protocol.startsWith('switch '))!;
  const reply = enumerateChoices(battle, 'p2', true, true).find(choice => choice.protocol.startsWith('switch '))!;
  expect(own).toBeTruthy();
  const search = (ownChoices?: [typeof own], opponentChoices?: [typeof reply]) => searchOneTurn({
    player: 'p1', ownChoices, allowReserves: true, scenarios: [{ setId: 'test', battle: battle.toJSON(), opponentChoices }],
    timeMs: 1000, nodeBudget: 24, minSamples: 1, maxDepth: 1, seed: 42,
  }, new Map([['test', 1]]), evaluatePosition);
  expect(search([own], [reply]).rows[0]?.ownProtocol).toBe(own.protocol);
  battle.p1.active[0].fainted = true;
  battle.p1.active[0].hp = 0;
  battle.p1.active[0].switchFlag = true;
  battle.p1.pokemonLeft--;
  battle.makeRequest('switch');
  const forced = search();
  expect(forced.rows.length).toBe(2);
  expect(forced.rows.every(row => row.ownProtocol.startsWith('switch ') && row.replyProtocol === '')).toBe(true);
});
