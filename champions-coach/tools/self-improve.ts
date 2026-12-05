import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

type Trial = {
  pairs: number; wins: number; draws: number; losses: number;
  score: number | null; approximate95CI: [number, number] | null;
};
type Result = {
  games: number; errors: number; capped: number; elapsedSeconds: number;
  training: { chosen: number; holdout: Trial; trials: Record<string, Trial> };
};

const args = process.argv.slice(2);
const get = (name: string, fallback: string) => {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1] ?? '';
};
const start = Number(get('--baseline', '2.4'));
const seed = Number(get('--seed', '60771'));
const screenPairs = Number(get('--screen-pairs', '225'));
const holdoutPairs = Number(get('--holdout-pairs', '700'));
const destination = get('--output', join('runs', 'plateau-' + seed + '-' + Date.now()));

if (!(start >= 0.4 && start <= 6) || !Number.isSafeInteger(seed) ||
    ![screenPairs, holdoutPairs].every(value => Number.isSafeInteger(value) && value >= 1)) {
  throw new Error('Invalid baseline, seed or pair counts');
}
mkdirSync(dirname(destination), { recursive: true });
mkdirSync(destination, { recursive: false });
const started = performance.now();
const history = [];
const accepted = new Set([start]);
let baseline = start;
let reason = 'no-new-candidates';
let matches = 0;

for (let round = 1; ; round++) {
  const candidates = [...new Set([0.75, 4 / 3, 2].map(factor =>
    Number(Math.max(0.4, Math.min(6, baseline * factor)).toFixed(2)),
  ))].filter(candidate => !accepted.has(candidate));
  if (!candidates.length) break;
  const name = 'round-' + round;
  const log = join(destination, name + '.jsonl');
  const summaryPath = join(destination, name + '-summary.json');
  console.log(JSON.stringify({ kind: 'round-start', round, baseline, candidates, screenPairs, holdoutPairs }));
  const run = Bun.spawn([
    process.execPath, 'run', 'tools/self-play.ts', '--baseline', String(baseline), '--candidates', candidates.join(','),
    '--screen-pairs', String(screenPairs), '--holdout-pairs', String(holdoutPairs), '--seed', String(seed + round - 1),
    '--log', log, '--summary', summaryPath,
  ], { stdout: 'inherit', stderr: 'inherit' });
  const exitCode = await run.exited;
  const result = JSON.parse(readFileSync(summaryPath, 'utf8')) as Result;
  matches += result.games;
  const { chosen, holdout } = result.training;
  const promoted = exitCode === 0 && holdout.pairs === holdoutPairs &&
    holdout.score !== null && holdout.score >= 0.51 && Boolean(holdout.approximate95CI && holdout.approximate95CI[0] > 0.5);
  history.push({ round, baseline, candidates, chosen, promoted, holdout, games: result.games, log, summaryPath });
  console.log(JSON.stringify({ kind: 'round-end', round, chosen, promoted, holdout }));
  if (!promoted) {
    reason = exitCode === 0 ? 'no-confirmed-improvement' : 'simulation-errors-or-capped-games';
    if (exitCode) process.exitCode = exitCode;
    break;
  }
  baseline = chosen;
  accepted.add(chosen);
}
const report = { initial: start, best: baseline, reason, matches, elapsedSeconds: (performance.now() - started) / 1000, history };
const path = join(destination, 'result.json');
writeFileSync(path, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ kind: 'plateau', ...report, path }));
