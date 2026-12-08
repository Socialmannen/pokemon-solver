import { mkdirSync, renameSync, rmSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { PRNG } from 'pokemon-showdown';
import { buckets, eliteSchema, scalars, tokenFields } from '../src/elite-observation';
import { loadSmogonPriors } from '../src/smogon-priors';
import { runPairJobs } from './experiment';
import { smogonTeamPool } from './league-team-pool';
import { battleSeed, scramble, type Job } from './paired-match';

const [path, pairArg = '64', workerArg = '8', seedArg = '60419'] = Bun.argv.slice(2);
const pairs = Number(pairArg), workers = Number(workerArg), seed = Number(seedArg);
if (!path || !Number.isSafeInteger(pairs) || pairs < 2 || !Number.isInteger(workers) || workers < 1 ||
    workers > 16 || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
  throw new Error('Usage: bun run tools/export-elite.ts OUTPUT [PAIRS>=2] [WORKERS=1..16] [SEED]');
}
if (existsSync(path)) throw new Error('Output already exists: ' + path);
const catalog = await loadSmogonPriors();
if (!catalog) throw new Error('Import the local Smogon prior catalog before exporting training positions');
const { pool, id: teamPool } = smogonTeamPool(catalog);
const source = { schema: eliteSchema, buckets, scalars, tokenFields, teamPool, seed, pairs,
  validation: 'whole species-group holdout, both mirrors travel together',
  teacher: 'legacy exponent 1 vs 1.8; policy labels are imitation' };
const speciesGroup = (base: string) => {
  let hash = 2166136261;
  for (const char of base) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0) % 4 === 0;
};
mkdirSync(dirname(path), { recursive: true });
const staging = path + '.' + crypto.randomUUID() + '.partial';
const output = Bun.file(staging).writer();
const started = performance.now();
const counts = { train: 0, validation: 0, cappedPairs: 0 };
try {
  output.write(JSON.stringify(source) + '\n');
  for (let start = 0; start < pairs; start += workers * 2) {
    const jobs: Job[] = Array.from({ length: Math.min(workers * 2, pairs - start) }, (_, index) => {
      const job = start + index;
      const validation = job % 4 === 1;
      const pairSeed = scramble(seed, job, 0x21089758);
      const rng = new PRNG(battleSeed(scramble(pairSeed, 0, 0x423da519)));
      const include = (base: string) => speciesGroup(base) === validation;
      return { id: job, stage: validation ? 'holdout' : 'development',
        teams: [pool.drawTeam(rng, include), pool.drawTeam(rng, include)], seed: pairSeed, maxTurns: 120,
        candidate: { name: 'exponent-1', exponent: 1 }, opponent: { name: 'exponent-1.8', exponent: 1.8 }, elite: true };
    });
    for (const pair of await runPairJobs(jobs, workers, catalog.opponentSets)) {
      if (pair.games.some(game => game.score === null)) {
        counts.cappedPairs++;
        continue;
      }
      const split = pair.stage === 'holdout' ? 'validation' : 'train';
      for (const [mirror, game] of pair.games.entries()) {
        for (const { player, ...position } of game.elite ?? []) {
          output.write(JSON.stringify({ split, pair: pair.id, mirror, ...position,
            y: game.winner === 'tie' ? 0.5 : Number(game.winner === player) }) + '\n');
          counts[split]++;
        }
      }
    }
    await output.flush();
  }
  if (!counts.train || !counts.validation) throw new Error('Export contains no complete games in one partition');
  await output.end();
  renameSync(staging, path);
} catch (error) {
  await output.end();
  rmSync(staging, { force: true });
  throw error;
}
console.log(JSON.stringify({ path, ...counts, seconds: (performance.now() - started) / 1000 }));
