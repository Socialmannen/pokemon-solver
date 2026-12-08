import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { PRNG } from 'pokemon-showdown';
import { valueSchema, type ValueNet } from '../src/value-net';
import { runPairJobs } from './experiment';
import { frozenPolicies } from './experiment-policy';
import { actorWidth, type LeaguePolicy } from './league-policy';
import { battleSeed, scramble, type Job } from './paired-match';
import { formatid } from './training-pool';
import { testTeamPool } from './league-team-pool';
import { completedGenerations, holdoutRoster, loadLeaguePriors, readArenaEvents } from './value-league';

const target = 0.02;
type Tally = { attempted: number; completed: number; points: number };

export function headToHeadResult(tally: Tally, budget: number, comparisons: number) {
  const { attempted, completed, points } = tally;
  const score = completed ? points / completed : null;
  const capped = attempted - completed;
  if (attempted < budget) return { score, capped, interval: null, verdict: 'running' };
  // Bound missing pair scores in [0,1] and control error across this fixed report.
  const margin = Math.sqrt(Math.log(2 * comparisons / 0.05) / (2 * budget));
  const lower = Math.max(-0.5, points / budget - 0.5 - margin);
  const upper = Math.min(0.5, (points + capped) / budget - 0.5 + margin);
  return { score, capped, interval: [lower, upper], verdict: lower > target ? 'better' : upper < -target ? 'worse' :
    lower >= -target && upper <= target ? 'equivalent' : 'inconclusive' };
}

async function main() {
  const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true, options: {
    against: { type: 'string' }, pairs: { type: 'string' }, workers: { type: 'string' }, seed: { type: 'string' },
    league: { type: 'string', default: 'runs/value-league' },
  } });
  const [candidateArg] = positionals;
  const candidateGeneration = Number(candidateArg);
  const workers = Number(values.workers ?? 1);
  const seed = Number(values.seed ?? 97031);
  if (positionals.length !== 1 || !Number.isSafeInteger(candidateGeneration) || candidateGeneration < 2 ||
    !Number.isInteger(workers) || workers < 1 || workers > 16 || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error('Usage: league-head-to-head.ts GENERATION [--against G1,G2] [--pairs N] [--workers N] [--seed N]');
  }
  const folder = values.league!;
  const available = completedGenerations(await readArenaEvents(folder), candidateGeneration);
  const opponents = values.against === undefined ? available : values.against.split(',').map(Number).sort((a, b) => a - b);
  if (!opponents.length || new Set(opponents).size !== opponents.length || opponents.some(generation => !available.includes(generation))) {
    throw new Error('Choose earlier generations with completed arena tests. Available: ' + available.join(', '));
  }
  const budget = Number(values.pairs ?? Math.ceil(Math.log(2 * opponents.length / 0.05) / (2 * 0.015 ** 2)));
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 100_000) throw new Error('Pair budget must be between 1 and 100000');

  const models = await Promise.all([candidateGeneration, ...opponents].map(async generation => {
    const model = await Bun.file(join(folder, 'model-' + generation + '.json')).json() as LeaguePolicy;
    if (model.value?.schema !== valueSchema || model.actor?.length !== actorWidth || !model.actor.every(Number.isFinite)) {
      throw new Error('Invalid model for generation ' + generation);
    }
    return model;
  }));
  const { priors } = await loadLeaguePriors();
  const initialNet = await Bun.file('runs/value-67381/checkpoint.json').json() as ValueNet;
  const checkpoint = await Bun.file(join(folder, 'checkpoint.json')).json() as { format: string; signature: string };
  const digest = (data: unknown) => Bun.CryptoHasher.hash('sha256', JSON.stringify(data), 'hex');
  if (checkpoint.format !== formatid || checkpoint.signature !== digest([priors, { value: initialNet, actor: Array(actorWidth).fill(0) }])) {
    throw new Error('Current data does not match the saved league');
  }
  const { pool, id: teamPool } = await testTeamPool(priors);
  const protocol = { version: 1, format: formatid, candidateGeneration, opponents, budget, seed,
    leagueSignature: checkpoint.signature, modelDigests: models.map(digest), teamPool };
  const output = join(folder, 'head-to-head', `gen-${candidateGeneration}-${digest(protocol).slice(0, 16)}.json`);
  mkdirSync(dirname(output), { recursive: true });
  const lock = output + '.lock';
  writeFileSync(lock, String(process.pid), { flag: 'wx' });
  try {
    const state: { protocol: typeof protocol; tallies: Tally[] } = existsSync(output) ? await Bun.file(output).json() :
      { protocol, tallies: opponents.map(() => ({ attempted: 0, completed: 0, points: 0 })) };
    if (digest(state.protocol) !== digest(protocol)) throw new Error('Comparison report uses different inputs');
    const report = () => ({ ...state, results: state.tallies.map((tally, index) => ({
      generation: opponents[index], ...tally, ...headToHeadResult(tally, budget, opponents.length),
    })) });
    console.log(JSON.stringify({ event: 'started', output, workers, ...report() }));
    for (const [index, tally] of state.tallies.entries()) {
      while (tally.attempted < budget) {
        const jobs = Array.from({ length: Math.min(48, budget - tally.attempted) }, (_, offset): Job => {
          const id = tally.attempted + offset;
          const pairSeed = scramble(scramble(seed, candidateGeneration, 0x1327de9b), id, 0x3e7d6581);
          const rng = new PRNG(battleSeed(scramble(pairSeed, 0, 0xb432ac7e)));
          const team = () => {
            for (;;) {
              const roster = pool.drawTeam(rng);
              if (holdoutRoster(roster)) return roster;
            }
          };
          return { id, stage: 'holdout', teams: [team(), team()], seed: pairSeed, maxTurns: 120,
            candidate: frozenPolicies[0]!, opponent: frozenPolicies[0]!, valuePriors: priors,
            league: { candidate: models[0]!, opponent: models[index + 1]!, collect: false } };
        });
        for (const pair of await runPairJobs(jobs, workers)) {
          tally.attempted++;
          const scores = pair.games.map(game => game.score);
          if (scores.some(score => score === null)) continue;
          tally.completed++;
          tally.points += scores.reduce<number>((sum, score) => sum + score!, 0) / 2;
        }
        writeFileSync(output + '.partial', JSON.stringify(report(), null, 2));
        renameSync(output + '.partial', output);
      }
    }
    console.log(JSON.stringify({ event: 'complete', output, ...report() }));
  } finally {
    unlinkSync(lock);
  }
}

if (import.meta.main) await main();
