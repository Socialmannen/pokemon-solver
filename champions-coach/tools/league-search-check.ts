import { appendFileSync, writeFileSync } from 'node:fs';
import { PRNG } from 'pokemon-showdown';
import { valueEncoder, valueSchema } from '../src/value-net';
import { frozenPolicies } from './experiment-policy';
import { chooseLeagueMove, type LeaguePolicy } from './league-policy';
import { searchLeagueDecision } from './league-search';
import { battleSeed, playPair, scramble, type Job, type ReferenceChoice } from './paired-match';
import { savedMatchSettings } from './play-league';
import { testTeamPool } from './league-team-pool';
import { holdoutRoster } from './value-league';

const [generationText, reference, pairsText = '12', seedText = '91471'] = Bun.argv.slice(2);
const generation = Number(generationText);
const count = Number(pairsText);
const seed = Number(seedText);
const historic = reference?.match(/^search-([1-9]\d*)$/);
const baseline = reference === 'exponent-1' ? frozenPolicies[0] : reference === 'exponent-4.8' ? frozenPolicies[1] : undefined;
if (!Number.isSafeInteger(generation) || generation < 1 || !Number.isSafeInteger(count) || count < 1 || count > 100_000 ||
    !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff || (!historic && !baseline && reference !== 'legacy')) {
  throw new Error('Usage: league-search-check.ts GENERATION search-OLDER|legacy|exponent-1|exponent-4.8 [PAIRS] [SEED]');
}
const settings = await savedMatchSettings(generation);
const referenceModel = historic ? await Bun.file(`runs/value-league/model-${historic[1]}.json`).json() as LeaguePolicy : settings.model;
if (referenceModel.value?.schema !== valueSchema) throw new Error('Incompatible value network');
const { pool, id: teamPool } = await testTeamPool(settings.priors);
const encode = valueEncoder(settings.priors);
const output = `runs/value-league/search-check-${generation}-${reference}-${count}-${seed}-${teamPool.slice(-16)}.jsonl`;
const started = performance.now();
writeFileSync(output, '', { flag: 'wx' });
function log(row: object) {
  const line = JSON.stringify(row);
  appendFileSync(output, line + '\n');
  console.log(line);
}
log({ event: 'started', generation, reference, count, seed, teamPool, output });
const total = { wins: 0, losses: 0, draws: 0, cappedPairs: 0 };
const pairScores: number[] = [];
const trackers = [0, 1].map(() => ({ times: [] as number[], fallback: 0, incomplete: 0, errors: {} as Record<string, number> }));

for (let id = 0; id < count; id++) {
  const matchSeed = scramble(seed, id, 0x7d1928b5);
  const rng = new PRNG(battleSeed(matchSeed));
  const team = () => {
    for (;;) {
      const roster = pool.drawTeam(rng);
      if (holdoutRoster(roster)) return roster;
    }
  };
  const choose = (model: LeaguePolicy, index: number): ReferenceChoice => (battle, side, options) => {
    const tracker = trackers[index]!;
    const searchSeed = scramble(matchSeed, battle.turn, side === 'p1' ? 0x71a1 : 0x9a22);
    const start = performance.now();
    try {
      const search = searchLeagueDecision(battle, side, options, model.value, encode, searchSeed);
      if (search?.protocol) {
        tracker.incomplete += Number(search.samples < 2);
        return search.protocol;
      }
    } catch (problem) {
      const message = String(problem);
      tracker.errors[message] = (tracker.errors[message] ?? 0) + 1;
    } finally {
      tracker.times.push(performance.now() - start);
    }
    tracker.fallback++;
    return chooseLeagueMove(battle, side, options, encode(battle, side), model,
      new PRNG(battleSeed(searchSeed)).random()).protocol;
  };
  const job: Job = { id, stage: 'holdout', teams: [team(), team()], seed: matchSeed, maxTurns: 120,
    candidate: frozenPolicies[0]!, opponent: baseline ?? frozenPolicies[0]!, valuePriors: settings.priors,
    league: { candidate: settings.model, opponent: baseline ? undefined : referenceModel, collect: false } };
  const pair = playPair(job, historic ? choose(referenceModel, 1) : undefined, choose(settings.model, 0));
  const scores = pair.games.map(game => game.score);
  if (scores.some(score => score === null)) total.cappedPairs++;
  else {
    pairScores.push(scores.reduce<number>((sum, score) => sum + score!, 0) / 2);
    for (const score of scores) total[score === 1 ? 'wins' : score === 0 ? 'losses' : 'draws']++;
  }
  log({ event: 'pair', reference, id, scores });
}
const points = pairScores.reduce((sum, score) => sum + score, 0);
const margin = Math.sqrt(Math.log(2 * 7 / 0.05) / (2 * count));
log({ event: 'complete', generation, reference, ...total, pairs: pairScores.length,
  score: pairScores.length ? points / pairScores.length : null,
  interval: [Math.max(0, points / count - margin), Math.min(1, (points + total.cappedPairs) / count + margin)],
  search: trackers.map(({ times, ...tracker }) => {
    times.sort((a, b) => a - b);
    return { ...tracker, decisions: times.length, p50Ms: times[Math.floor(times.length / 2)],
      p95Ms: times[Math.ceil(times.length * 0.95) - 1] };
  }),
  wallSeconds: (performance.now() - started) / 1000, output,
});
