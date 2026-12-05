import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Battle, PRNG, TeamValidator } from 'pokemon-showdown';
import { enumerateChoices, sampleChoice, type Player } from '../src/choices';
import { formatid, makeTrainingPool, pick, type Entry } from './training-pool';

type Pool = { dataSource: { name: string; usageBasis: string; setBasis: string }; entries: Entry[] };
const sides = ['p1', 'p2'] as const;
const flags = process.argv.slice(2);
const option = (name: string, fallback: string) => {
  const index = flags.indexOf(name);
  return index < 0 ? fallback : flags[index + 1] ?? '';
};
const games = Number(option('--games', '100'));
const trainSeconds = Number(option('--train-seconds', '0'));
if (!Number.isFinite(trainSeconds) || trainSeconds < 0) throw new Error('Invalid training duration');
const screenPairs = Number(option('--screen-pairs', '0'));
const holdoutPairs = Number(option('--holdout-pairs', '0'));
const baseline = Number(option('--baseline', '1'));
if (![screenPairs, holdoutPairs].every(value => Number.isSafeInteger(value) && value >= 0) ||
    Boolean(screenPairs) !== Boolean(holdoutPairs) || (screenPairs > 0 && trainSeconds > 0) ||
    !Number.isFinite(baseline) || baseline <= 0) throw new Error('Invalid training competition settings');
const training = trainSeconds > 0 || screenPairs > 0;
const seed = Number(option('--seed', '2081'));
const maxTurns = Number(option('--max-turns', '200'));
const path = option('--log', 'runs/self-play-' + seed + '-' + Date.now() + '.jsonl');
const pool = JSON.parse(readFileSync(option('--pool', 'examples/self-play-pool.json'), 'utf8')) as Pool;
if (!Number.isSafeInteger(games) || games < 1 || !Number.isSafeInteger(seed) ||
    !Number.isSafeInteger(maxTurns) || maxTurns < 1 || !path) throw new Error('Invalid games, seed, max-turns or log path');
if (!pool.dataSource?.name || !Array.isArray(pool.entries)) throw new Error('Invalid self-play pool');
if (pool.entries.some(entry => entry.completeness === 'partial' || !entry.evs || !entry.nature || !entry.ability ||
    typeof entry.item !== 'string' || entry.moves.length !== 4 || !(entry.usage > 0) || !(entry.setWeight > 0) ||
    !Number.isFinite(entry.usage + entry.setWeight))) throw new Error('Pool requires complete sets and positive usage and set weights');

const validator = new TeamValidator(formatid);
const species = new Map<string, Entry[]>();
const rejectedTeams = new Map<string, number>();
for (const entry of pool.entries) {
  const problems = validator.validateSet(structuredClone(entry), {});
  if (problems) throw new Error('Invalid pool set ' + entry.id + ': ' + problems.join('; '));
  const id = entry.species.toLowerCase().replace(/[^a-z0-9]/g, '');
  const variants = species.get(id) ?? [];
  if (variants.length && variants[0]!.usage !== entry.usage) throw new Error('Conflicting species usages: ' + entry.species);
  variants.push(entry);
  species.set(id, variants);
}
if (species.size < 6) throw new Error('Reg M-D requires six different species per team');

function seedWords(value: number, game: number, stream: number): [number, number, number, number] {
  let state = (value ^ Math.imul(game, 0x9e3779b9) ^ stream) >>> 0 || 1;
  const words = Array.from({ length: 4 }, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 0xffff;
  });
  return words as [number, number, number, number];
}

function drawTeam(rng: PRNG) {
  if (expandedPool) {
    const drawn = expandedPool.drawTeam(rng);
    const team = drawn.map(({ id: _id, usage: _usage, setWeight: _setWeight, ...set }) => set);
    return { team, sampled: drawn.map(({ id, species }) => ({ id, species })) };
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    const available = [...species.values()];
    const drawn: Entry[] = [];
    while (drawn.length < 6) {
      const variants = pick(available, list => list[0]!.usage, rng);
      available.splice(available.indexOf(variants), 1);
      drawn.push(pick(variants, set => set.setWeight, rng));
    }
    const team = drawn.map(({ id: _id, usage: _usage, setWeight: _setWeight, ...set }) => set);
    const errors = validator.validateTeam(team);
    if (!errors) return { team, sampled: drawn.map(({ id, species }) => ({ id, species })) };
    const reason = errors.join('; ');
    rejectedTeams.set(reason, (rejectedTeams.get(reason) ?? 0) + 1);
    if (attempt === 99) throw new Error('Unable to build legal team after 100 attempts: ' + errors.join('; '));
  }
  throw new Error('Team sampling exhausted');
}

const expandedPool = training ? makeTrainingPool(pool.entries) : undefined;
const candidates = [...new Set(option('--candidates', '0.45,1.65,2.4').split(',').map(Number))];
if (training && (!candidates.length || candidates.some(candidate =>
  !Number.isFinite(candidate) || candidate <= 0 || candidate === baseline))) throw new Error('Invalid candidate exponents');
type Score = { wins: number; draws: number; losses: number; pairs: number[] };
const score = (): Score => ({ wins: 0, draws: 0, losses: 0, pairs: [] });
const trials = new Map(candidates.map(candidate => [candidate, score()]));
const holdout = score();
const average = (s: Score) => s.pairs.reduce((sum, pair) => sum + pair, 0) / Math.max(1, s.pairs.length);
const seenMoves = new Set<string>();
const seenSets = new Set<string>();
let chosen: number | undefined;
let pairScore = 0;
let pairDraws = 0;
let pairComplete = true;
let exponent = 1;
let stage: 'train' | 'holdout' = 'train';
if (expandedPool) console.log(JSON.stringify({ kind: 'pool', ...expandedPool.metadata }));
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, '', { flag: 'wx' });
function save(records: unknown[]) {
  appendFileSync(path, records.map(record => JSON.stringify(record)).join('\n') + '\n');
}

let completed = 0;
let errors = 0;
let capped = 0;
let totalTurns = 0;
const wins = { p1: 0, p2: 0, tie: 0 };
const issues = new Map<string, number>();
const selected = new Map<string, number>();
save([{ kind: 'run', games, seed, maxTurns, formatid, dataSource: pool.dataSource, policy: 'shared weighted continuation with context penalties', trainSeconds, baseline, screenPairs, holdoutPairs, expandedPool: expandedPool?.metadata, candidates: training ? candidates : undefined }]);
const started = performance.now();
const progressEvery = 45_000;
let reportAt = started + progressEvery;
for (let game = 1; training ? true : game <= games; game++) {
  const firstInPair = game % 2 === 1;
  const pair = Math.ceil(game / 2);
  if (training && firstInPair) {
    const elapsed = performance.now() - started;
    if (screenPairs ? (pair > screenPairs * candidates.length + holdoutPairs) : elapsed >= trainSeconds * 1000) break;
    const screeningFinished = screenPairs ? pair > screenPairs * candidates.length : elapsed >= trainSeconds * 600;
    if (screeningFinished && chosen === undefined) {
      chosen = [...trials].filter(([, result]) => result.pairs.length > 0)
        .sort((a, b) => average(b[1]) - average(a[1]))[0]?.[0] ?? candidates[0]!;
      stage = 'holdout';
      const selection = { kind: 'selection', chosen, afterPairs: pair - 1, elapsedSeconds: elapsed / 1000 };
      console.log(JSON.stringify(selection));
      save([selection]);
    }
    exponent = chosen ?? candidates[(pair - 1) % candidates.length]!;
    pairScore = 0;
    pairDraws = 0;
    pairComplete = true;
  }
  if (training && performance.now() >= reportAt) {
    console.log(JSON.stringify({ kind: 'progress', stage, completed, errors, capped }));
    reportAt += progressEvery;
  }
  const seedIndex = training ? pair : game;
  const candidatePlayer = firstInPair ? 'p1' : 'p2';
  let battle: Battle | undefined;
  let choices: Partial<Record<Player, string>> = {};
  const records: unknown[] = [];
  try {
    const teamRng = new PRNG(seedWords(seed, seedIndex, 0x32b36b91));
    const a = drawTeam(teamRng);
    const b = drawTeam(teamRng);
    const battleSeed = seedWords(seed, seedIndex, 0x11a43287);
    const policies = {
      p1: new PRNG(seedWords(seed, seedIndex, 0x198de781)),
      p2: new PRNG(seedWords(seed, seedIndex, 0x407a721b)),
    };
    battle = new Battle({ formatid, seed: battleSeed, p1: { name: 'p1', team: a.team }, p2: { name: 'p2', team: b.team } });
    records.push({ kind: 'match-start', game, battleSeed, trial: training ? { pair, stage, exponent, baseline, candidatePlayer } : undefined, p1: a.team, p2: b.team, sampled: { p1: a.sampled, p2: b.sampled } });
    for (const entry of [...a.sampled, ...b.sampled]) selected.set(entry.species, (selected.get(entry.species) ?? 0) + 1);
    if (training) for (const set of [...a.team, ...b.team]) {
      for (const move of set.moves) seenMoves.add(move.toLowerCase().replace(/[^a-z0-9]/g, ''));
      seenSets.add(JSON.stringify(set));
    }
    let steps = 0;
    while (!battle.ended && battle.turn <= maxTurns && steps++ < maxTurns * 8) {
      const turn = battle.turn;
      const request = battle.requestState;
      const logStart = battle.log.length;
      const start = request === 'teampreview' ? 0 : logStart;
      choices = {};
      battle.sentLogPos = logStart;
      for (const player of sides) {
        const mode = battle[player].requestState;
        if (mode === 'teampreview') choices[player] = 'team 1234';
        else if (mode === 'switch') choices[player] = 'default';
        else if (mode === 'move') {
          const options = enumerateChoices(battle, player, training);
          const power = training ? (player === candidatePlayer ? exponent : baseline) : 1;
          const weighted = power === 1 ? options : options.map(choice => ({ ...choice, weight: choice.weight ** power }));
          choices[player] = sampleChoice(weighted, policies[player].random(), false).protocol;
        }
      }
      if (!Object.keys(choices).length) throw new Error('No actionable request: ' + request);
      for (const player of sides) {
        const choice = choices[player];
        if (choice && !battle.choose(player, choice)) throw new Error('Choice rejected for ' + player + ': ' + battle[player].choice.error);
      }
      const events = battle.log.slice(start).filter(line => !line.startsWith('|t:|'));
      const engineError = events.find(line => line.startsWith('|error|') || line.startsWith('|bigerror|') ||
        /(?:STACK LIMIT EXCEEDED|LINE LIMIT EXCEEDED|PLEASE REPORT IN BUG THREAD)/.test(line));
      records.push({ kind: 'step', game, turn, request, choices, events });
      if (engineError) throw new Error(engineError);
    }
    if (battle.ended) {
      const winner = battle.winner === 'p1' || battle.winner === 'p2' ? battle.winner : 'tie';
      wins[winner]++;
      if (training) {
        pairDraws += Number(winner === 'tie');
        pairScore += winner === 'tie' ? 0.5 : Number(winner === candidatePlayer);
      }
      completed++;
      totalTurns += battle.turn;
      records.push({ kind: 'match-end', game, winner, turns: battle.turn });
    } else {
      capped++;
      pairComplete = false;
      records.push({ kind: 'limit', game, turn: battle.turn, steps });
    }
  } catch (error) {
    errors++;
    pairComplete = false;
    const message = error instanceof Error ? error.message : String(error);
    issues.set(message, (issues.get(message) ?? 0) + 1);
    records.push({ kind: 'error', game, turn: battle?.turn, request: battle?.requestState, choices, message,
      stack: error instanceof Error ? error.stack : undefined, lastEvents: battle?.log.slice(-30) });
    console.error('Game ' + game + ', turn ' + (battle?.turn ?? '?') + ': ' + message);
  }
  if (training && !firstInPair && pairComplete) {
    const result = stage === 'holdout' ? holdout : trials.get(exponent)!;
    result.pairs.push(pairScore / 2);
    result.wins += pairScore - pairDraws / 2;
    result.draws += pairDraws;
    result.losses += 2 - pairScore - pairDraws / 2;
  }
  save(records);
}
const describe = (result: Score) => {
  const n = result.pairs.length;
  const mean = average(result);
  const variance = n > 1 ? result.pairs.reduce((sum, pair) => sum + (pair - mean) ** 2, 0) / (n - 1) : 0;
  const radius = 1.96 * Math.sqrt(variance / Math.max(1, n));
  return { pairs: n, wins: result.wins, draws: result.draws, losses: result.losses, score: n ? mean : null,
    approximate95CI: n > 1 ? [Math.max(0, mean - radius), Math.min(1, mean + radius)] : null };
};
const summary = { kind: 'summary', games: completed + errors + capped, seed, completed, errors, capped, wins, totalTurns,
  elapsedSeconds: (performance.now() - started) / 1000,
  training: training ? { chosen, baseline, trials: Object.fromEntries([...trials].map(([key, result]) => [key, describe(result)])), holdout: describe(holdout),
    coveredSpecies: selected.size, seenMoves: seenMoves.size, seenSets: seenSets.size } : undefined,
  selected: Object.fromEntries([...selected].sort((a, b) => b[1] - a[1])),
  rejectedTeams: Object.fromEntries(rejectedTeams), issues: Object.fromEntries(issues), log: path };
save([summary]);
const summaryPath = option('--summary', '');
if (summaryPath) writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ ...summary, selected: training ? undefined : summary.selected }, null, 2));
if (errors || capped) process.exitCode = 1;
