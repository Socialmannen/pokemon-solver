import { createWriteStream, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { finished } from 'node:stream/promises';
import { once } from 'node:events';
import { PRNG } from 'pokemon-showdown';
import type { SmogonSet } from '../src/smogon-priors';
import { complexity, frozenPolicies, scorePolicy, trialPolicies, type Policy } from './experiment-policy';
import { battleSeed, playPair, scramble, type Job } from './paired-match';
import { makeTrainingPool, type Entry } from './training-pool';

type Pair = ReturnType<typeof playPair>;

export async function runPairJobs(jobs: Job[], workers: number, priors?: SmogonSet[]): Promise<Pair[]> {
  if (!Number.isInteger(workers) || workers < 1 || workers > 16) throw new Error('Workers must be between 1 and 16');
  if (new Set(jobs.map(job => job.id)).size !== jobs.length) throw new Error('Duplicate pair ID');
  const groups: Job[][] = Array.from({ length: Math.min(workers, jobs.length) }, () => []);
  jobs.forEach((job, index) => groups[index % groups.length]!.push(job));
  const running = groups.map(() => new Worker(new URL('./pair-worker.ts', import.meta.url).href));
  try {
    const parts = await Promise.all(running.map((worker, index) => new Promise<Pair[]>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<{ error?: string; results?: Pair[] }>) =>
        data.results ? resolve(data.results) : reject(new Error(data.error ?? 'Worker did not return results'));
      worker.onerror = error => reject(new Error(error.message));
      worker.postMessage({ jobs: groups[index], priors });
    })));
    return parts.flat().sort((a, b) => a.id - b.id);
  } finally {
    running.forEach(worker => worker.terminate());
  }
}

function groupByOpponent(pairs: Pair[]) {
  return frozenPolicies.map(opponent => {
    const attempted = pairs.filter(pair => pair.opponent.name === opponent.name);
    const complete = attempted.filter(pair => pair.games.every(game => game.score !== null));
    const samples = complete.map(pair => pair.games.reduce((sum, game) => sum + game.score!, 0) / 2);
    const wins = complete.flatMap(pair => pair.games).filter(game => game.score === 1).length;
    const draws = complete.flatMap(pair => pair.games).filter(game => game.score === 0.5).length;
    const n = samples.length;
    const mean = n ? samples.reduce((sum, score) => sum + score, 0) / n : null;
    const margin = Math.sqrt(Math.log(2 / 0.05) / (2 * n));
    return { opponent: opponent.name, pairs: n, cappedPairs: attempted.length - n, wins, draws,
      losses: n * 2 - wins - draws, score: mean, gainOverEven: mean === null ? null : mean - 0.5,
      paired95Bound: n ? [Math.max(0, mean! - margin), Math.min(1, mean! + margin)] : null };
  });
}

function splitSpecies(species: string) {
  let hash = 2166136261;
  for (const symbol of species) hash = Math.imul(hash ^ symbol.charCodeAt(0), 16777619);
  return (hash >>> 0) % 4 === 0 ? 'holdout' : 'development';
}

async function main() {
  const flags = Bun.argv.slice(2);
  const option = (name: string, fallback: string) => {
    const index = flags.indexOf(name);
    return index < 0 ? fallback : flags[index + 1] ?? '';
  };
  const workers = Number(option('--workers', '2'));
  const development = Number(option('--development-pairs', '12'));
  const holdout = Number(option('--holdout-pairs', '24'));
  const maxTurns = Number(option('--max-turns', '200'));
  const seed = Number(option('--seed', '58111'));
  const output = option('--log', 'runs/paired-' + seed + '-' + Date.now() + '.jsonl');
  const poolPath = option('--pool', 'examples/self-play-pool.json');
  const penalty = Number(option('--regularization', '0.008'));
  const policyPath = option('--policies', '');
  if (![workers, development, holdout, maxTurns].every(n => Number.isSafeInteger(n) && n >= 1) || workers > 16 ||
      !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff || !(penalty >= 0 && penalty <= 1) || !output) {
    throw new Error('Invalid experiment budget, seed or output');
  }
  const { entries } = JSON.parse(readFileSync(poolPath, 'utf8')) as { entries: Entry[] };
  const candidates = policyPath ? JSON.parse(readFileSync(policyPath, 'utf8')) as Policy[] : trialPolicies;
  if (!Array.isArray(candidates) || !candidates.length || candidates.length > 16 ||
      candidates.some(policy => !policy || typeof policy.name !== 'string' || !policy.name.trim()) ||
      new Set(candidates.map(policy => policy.name)).size !== candidates.length) throw new Error('Provide one to sixteen named candidate policies');
  candidates.forEach(policy => scorePolicy([], policy));
  const pool = makeTrainingPool(entries);
  const started = performance.now();
  let nextId = 0;
  function jobs(stage: Job['stage'], candidates: Policy[], pairs: number): Job[] {
    const plans: Job[] = [];
    const stream = stage === 'development' ? 0x54327534 : 0x9172fe86;
    for (const opponent of frozenPolicies) {
      for (let index = 0; index < pairs; index++) {
        const pairSeed = scramble(seed, index + (opponent.exponent === 1 ? 0 : pairs), stream);
        const rng = new PRNG(battleSeed(scramble(pairSeed, 0, 0x0c7a58af)));
        const include = (species: string) => splitSpecies(species) === stage;
        const teams: Job['teams'] = [pool.drawTeam(rng, include), pool.drawTeam(rng, include)];
        for (const candidate of candidates) plans.push({ id: nextId++, stage, teams, seed: pairSeed, candidate, opponent, maxTurns });
      }
    }
    return plans;
  }
  const developmentJobs = jobs('development', candidates, development);
  const dev = await runPairJobs(developmentJobs, workers);
  const screening = candidates.map(policy => {
    const results = groupByOpponent(dev.filter(pair => pair.candidate.name === policy.name));
    const utility = results.every(row => row.score !== null && row.cappedPairs === 0) ?
      results.reduce((sum, row) => sum + row.score!, 0) / results.length - penalty * complexity(policy) : null;
    return { policy, results, utility };
  }).sort((a, b) => (b.utility ?? -Infinity) - (a.utility ?? -Infinity));
  const chosen = screening[0]?.utility === null ? undefined : screening[0]?.policy;
  const held = chosen ? await runPairJobs(jobs('holdout', [chosen], holdout), workers) : [];
  const final = groupByOpponent(held);
  const devSeeds = new Set(dev.map(pair => pair.seed));
  if (held.some(pair => devSeeds.has(pair.seed))) throw new Error('Seed overlap across stages');
  const summary = { kind: 'summary', screening, chosen, holdout: final,
    stopRule: 'fixed pair budgets per opponent, no holdout reselection',
    games: (dev.length + held.length) * 2, simulatedTurns: [...dev, ...held].reduce((sum, pair) =>
      sum + pair.games.reduce((turns, game) => turns + game.turns, 0), 0),
    elapsedSeconds: (performance.now() - started) / 1000, output };
  mkdirSync(dirname(output), { recursive: true });
  const writer = createWriteStream(output, { flags: 'wx' });
  const done = finished(writer);
  // The parent alone writes. Every pair carries its seed, teams, policies and per-turn choices.
  async function record(value: unknown) {
    if (!writer.write(JSON.stringify(value) + '\n')) await Promise.race([once(writer, 'drain'), done]);
  }
  try {
    await record({ kind: 'run', seed, workers, development, holdout, penalty, maxTurns, format: pool.metadata, poolPath, candidates, frozenPolicies });
    for (const pair of [...dev, ...held]) await record({ kind: 'pair', ...pair });
    await record(summary);
    writer.end();
    await done;
  } finally {
    writer.destroy();
  }
  console.log(JSON.stringify(summary, null, 2));
  if (!chosen || final.some(score => score.cappedPairs > 0)) process.exitCode = 1;
}

if (import.meta.main) await main();
