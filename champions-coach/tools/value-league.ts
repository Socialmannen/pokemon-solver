import { appendFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
import { parseArgs } from 'node:util';
import { Dex, PRNG, TeamValidator } from 'pokemon-showdown';
import { fitValueNet, valueSchema, type ValueNet } from '../src/value-net';
import { runPairJobs } from './experiment';
import { frozenPolicies } from './experiment-policy';
import { actorWidth, type LeaguePolicy } from './league-policy';
import { battleSeed, scramble, type Job } from './paired-match';
import { formatid, makeTrainingPool, type Entry } from './training-pool';
import { weightedPlay } from './league-weighted';
import { loadObservedSets } from '../src/observed-sets';
import { loadSmogonPriors } from '../src/smogon-priors';
import { smogonTeamPool } from './league-team-pool';

type Row = { x: number[]; y: number };
type Reference = 'previous' | 'initial' | 'exponent-1' | 'exponent-4.8';
type Tally = { tried: number; count: number; sum: number };
type Arena = { generation: number; challenger: LeaguePolicy; previous: LeaguePolicy;
  results: Record<Reference, Tally>; historical?: Record<string, Tally>; teamPoolId?: string };
type ArenaEvent = { event?: string; checkpoint?: number; reference?: string; count?: number; required?: number };
type Checkpoint = { format: string; signature: string; generation: number; model: LeaguePolicy; history: LeaguePolicy[];
  buffer: Row[]; arena?: Arena; weightedTrainingSince?: number };
const references: Reference[] = ['previous', 'initial', 'exponent-1', 'exponent-4.8'];
const dex = Dex.forFormat(formatid);
const target = 0.02;
const seed = 75231;

export function holdoutRoster(team: Entry[]) {
  const species = team.map(set => dex.species.get(set.species).baseSpecies as string).sort();
  return Number.parseInt(Bun.CryptoHasher.hash('sha256', species.join('/'), 'hex').slice(0, 8), 16) % 5 === 0;
}

export function checkRoster(team: Entry[], held: boolean) {
  if (holdoutRoster(team) !== held) throw new Error('Roster leaks across training and evaluation');
}

export function arenaBounds(generation: number, count: number, score: number, historicalReferences = 0) {
  // Spend family-wise alpha across future frozen checkpoints and reference policies.
  const look = 1 + Math.floor(generation / 8);
  const alpha = 0.05 / ((historicalReferences || references.length) * look * (look + 1));
  const required = Math.ceil(Math.log(2 / alpha) / (2 * target ** 2));
  if (count < required) return { required, verdict: 'inconclusive', interval: null };
  const mean = score / count - 0.5;
  const margin = Math.sqrt(Math.log(2 / alpha) / (2 * count));
  const lower = Math.max(-0.5, mean - margin);
  const upper = Math.min(0.5, mean + margin);
  return { required, interval: [lower, upper], verdict: lower > target ? 'better' : upper < -target ? 'worse' :
    lower >= -target && upper <= target ? 'equivalent' : 'inconclusive' };
}

export function completedGenerations(events: ArenaEvent[], candidate: number) {
  const completed = new Map<number, Set<string>>();
  for (const { event, checkpoint, reference, count, required } of events) {
    if (event !== 'arena' || !checkpoint || checkpoint >= candidate || !reference || !required || (count ?? 0) < required) continue;
    const refs = completed.get(checkpoint) ?? new Set<string>();
    refs.add(reference);
    completed.set(checkpoint, refs);
  }
  return [...completed].filter(([, refs]) => references.every(reference => refs.has(reference)))
    .map(([generation]) => generation).sort((a, b) => a - b);
}

export async function readArenaEvents(folder: string): Promise<ArenaEvent[]> {
  const file = Bun.file(join(folder, 'progress.jsonl'));
  if (!await file.exists()) return [];
  const progress = await file.text();
  return progress.slice(0, progress.lastIndexOf('\n') + 1).split(/\r?\n/)
    .filter(Boolean).map(line => JSON.parse(line) as ArenaEvent);
}

const trainingPairCount = 24;
const frozenPairCount = 6;

export function drawFrozenGenerations(generations: readonly number[], generation: number): number[] {
  if (!generations.length) return [];
  const rng = new PRNG(battleSeed(scramble(seed, generation, 0x59d4c82f)));
  const selected: number[] = [];
  while (selected.length < frozenPairCount) {
    const remaining = [...generations];
    while (remaining.length && selected.length < frozenPairCount) {
      const index = Math.floor(rng.random() * remaining.length);
      selected.push(remaining.splice(index, 1)[0]!);
    }
  }
  return selected;
}

export async function loadLeaguePriors(root = process.cwd()) {
  const { entries } = await Bun.file(join(root, 'examples/self-play-pool.json')).json() as { entries: Entry[] };
  const validator = new TeamValidator(formatid);
  const paths = ['../champions-showdown-local/catalogs/reg-md-doubles.json', 'runs/league-sources/regmc-validated.json',
    'runs/league-sources/champions-vgc2026-validated.json', 'runs/league-sources/regmd-validated.json'];
  const variants = new Map<string, Entry>();
  const key = (set: Entry) => JSON.stringify([set.species, set.item, set.ability, set.nature, [...set.moves].sort(),
    (['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const).map(stat => set.evs?.[stat] ?? 0),
    (set as Entry & { gender?: string }).gender ?? '']);
  for (const set of entries) variants.set(key(set), set);
  const coverage = [];
  for (const path of paths) {
    if (!existsSync(join(root, path))) continue;
    const { opponentSets } = await Bun.file(join(root, path)).json() as { opponentSets: (Entry & { weight: number })[] };
    let accepted = 0;
    const rejected = [];
    for (const raw of opponentSets) {
      const { species, moves, item, nature, ability, evs, level } = raw;
      const set = { ...raw, species, moves, item, nature, ability, evs, level: level ?? 50,
        id: path + '#' + accepted, usage: 1, setWeight: raw.weight || 1 };
      const errors = validator.validateSet(structuredClone(set), {});
      if (errors?.length) rejected.push({ species, errors });
      else { variants.set(key(set), set); accepted++; }
    }
    coverage.push({ path, accepted, rejected });
  }
  return { priors: [...variants.values()], coverage };
}

export function leagueOptions(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    workers: { type: 'string' },
    'benchmark-workers': { type: 'boolean', default: false },
    'weighted-search': { type: 'boolean', default: false },
  } });
  const [folder = 'runs/value-league', rawLimit] = positionals;
  if (positionals.length > 2 || (values['benchmark-workers'] && (rawLimit !== undefined || values.workers !== undefined || values['weighted-search']))) {
    throw new Error('Usage: value-league.ts [folder] [smoke-test limit] [--workers N] [--weighted-search] | [--benchmark-workers]');
  }
  const workers = Number(values.workers ?? '3');
  if (!Number.isInteger(workers) || workers < 1 || workers > 16) throw new Error('Workers must be between 1 and 16');
  const limit = rawLimit === undefined ? Infinity : Number(rawLimit);
  if (rawLimit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('Invalid smoke-test iteration limit');
  return { folder, limit, workers, benchmark: values['benchmark-workers'], weightedSearch: values['weighted-search'] };
}

async function main() {
  const { folder, limit, workers, benchmark, weightedSearch } = leagueOptions(Bun.argv.slice(2));
  if (benchmark && !existsSync(join(folder, 'checkpoint.json'))) throw new Error('Benchmark requires an existing checkpoint');
  mkdirSync(folder, { recursive: true });
  const lock = join(folder, 'running.pid');
  if (existsSync(lock)) {
    if (benchmark) throw new Error('Benchmark requires an idle league folder');
    const pid = Number(await Bun.file(lock).text());
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid league PID file');
    let active = true;
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      active = false;
    }
    if (active) throw new Error('League is already running under PID ' + pid);
    unlinkSync(lock);
  }
  writeFileSync(lock, String(process.pid), { flag: 'wx' });
  const log = (event: object) => {
    const line = JSON.stringify({ at: new Date().toISOString(), ...event });
    appendFileSync(join(folder, 'progress.jsonl'), line + '\n');
    console.log(line);
  };
  try {
    const initialNet = await Bun.file('runs/value-67381/checkpoint.json').json() as ValueNet;
    if (initialNet.schema !== valueSchema) throw new Error('Wrong initial checkpoint encoder');
    const initial: LeaguePolicy = { value: initialNet, actor: Array(actorWidth).fill(0) };
    const { priors, coverage } = await loadLeaguePriors();
    const pool = makeTrainingPool(priors);
    const smogon = await loadSmogonPriors();
    const observed = smogon ? undefined : await loadObservedSets();
    const smogonPool = smogon ? smogonTeamPool(smogon) : undefined;
    const trainingPool = smogonPool?.pool ?? (observed ? makeTrainingPool(priors, observed.opponentSets.map(set => ({
      ...set, usage: 1, setWeight: set.weight,
    }))) : pool);
    const signature = Bun.CryptoHasher.hash('sha256', JSON.stringify([priors, initial]), 'hex');
    const path = join(folder, 'checkpoint.json');
    const state: Checkpoint = existsSync(path) ? await Bun.file(path).json() :
      { format: formatid, signature, generation: 0, model: initial, history: [], buffer: [] };
    if (state.format !== formatid || state.signature !== signature) throw new Error('Checkpoint uses different format or input data');
    if (state.arena?.teamPoolId && state.arena.teamPoolId !== smogonPool?.id) {
      throw new Error('Smogon roster catalog changed during a saved arena. Restore the original catalog to resume it.');
    }
    const weightedTraining = !benchmark && (weightedSearch || state.weightedTrainingSince !== undefined);
    const save = () => {
      writeFileSync(path + '.partial', JSON.stringify(state));
      renameSync(path + '.partial', path);
    };
    const jobs = (generation: number, start: number, n: number, stream: number, held: boolean,
      candidate: LeaguePolicy, opponent: LeaguePolicy | undefined, reference = 0, arenaPool = pool) => {
      return Array.from({ length: n }, (_, index): Job => {
        const id = start + index;
        const pairSeed = scramble(scramble(seed, generation, stream), id, 0xb629a044);
        const rng = new PRNG(battleSeed(scramble(pairSeed, 0, 0xb7685c49)));
        const team = () => {
          for (;;) {
            const roster = (held ? arenaPool : trainingPool).drawTeam(rng);
            if (holdoutRoster(roster) === held) return roster;
          }
        };
        const teams: Job['teams'] = [team(), team()];
        teams.forEach(roster => checkRoster(roster, held));
        return { id, stage: held ? 'holdout' : 'development', teams, seed: pairSeed, maxTurns: 120,
          candidate: frozenPolicies[0]!, opponent: frozenPolicies[reference]!, valuePriors: priors,
          league: { candidate, opponent, collect: !held } };
      });
    };
    const historicalModels = new Map<number, LeaguePolicy>();
    const loadHistorical = async (generation: number) => {
      if (!historicalModels.has(generation)) {
        const model = await Bun.file(join(folder, 'model-' + generation + '.json')).json() as LeaguePolicy;
        if (model.value?.schema !== valueSchema || model.actor?.length !== actorWidth || !model.actor.every(Number.isFinite)) {
          throw new Error('Invalid historical model for generation ' + generation);
        }
        historicalModels.set(generation, model);
      }
      return historicalModels.get(generation)!;
    };
    const tested = completedGenerations(await readArenaEvents(folder), state.arena?.generation ?? state.generation + 1);
    const trainingJobs = async (generation: number, model: LeaguePolicy) => {
      const batch = jobs(generation, 0, trainingPairCount, 0x79166ded, false, model, model);
      const frozenGenerations = drawFrozenGenerations(tested, generation);
      const opponents = await Promise.all(frozenGenerations.map(loadHistorical));
      const fallback = state.history.at(-2) ?? initial;
      for (let slot = 0; slot < frozenPairCount; slot++) {
        batch[slot * 4 + 3]!.league!.opponent = opponents[slot] ?? fallback;
      }
      if (weightedTraining) {
        for (const job of batch) job.league!.weighted = { both: job.league!.opponent === model };
      }
      return { batch, frozenGenerations };
    };
    if (benchmark) {
      const { generation, model } = state;
      const { batch: train } = await trainingJobs(generation + 1, model);
      const arena = jobs(state.arena?.generation ?? generation, 0, 48, 0x7133481b, true,
        state.arena?.challenger ?? model, undefined, 1);
      let baseline: string | undefined;
      const logicalCpus = availableParallelism();
      for (const workers of [3, 6, 8, 12, 16]) {
        const cpuStarted = process.cpuUsage();
        const started = performance.now();
        const training = await runPairJobs(train, workers);
        const trainingMs = performance.now() - started;
        const evaluation = await runPairJobs(arena, workers);
        const totalMs = performance.now() - started;
        const cpu = process.cpuUsage(cpuStarted);
        const digest = Bun.CryptoHasher.hash('sha256', JSON.stringify([training, evaluation]), 'hex');
        baseline ??= digest;
        if (digest !== baseline) throw new Error('Worker counts produced different match records');
        console.log(JSON.stringify({ generation, workers, pairs: training.length + evaluation.length, trainingMs,
          arenaMs: totalMs - trainingMs, pairsPerMinute: (training.length + evaluation.length) * 60_000 / totalMs,
          processCpuPercent: (cpu.user + cpu.system) / (totalMs * 10 * logicalCpus), logicalCpus, digest }));
      }
      return;
    }
    log({ event: 'started', pid: process.pid, generation: state.generation, workers, sets: priors.length, coverage,
      selectableForms: trainingPool.metadata.forms, sourceDigest: signature, testedTrainingGenerations: tested,
      ...(smogon ? { smogonPriors: smogon.dataSource, trainingTeamPool: smogonPool?.id } : {}),
      ...(observed ? { observedSets: { checksum: observed.dataSource.checksum, ...observed.coverage } } : {}),
      ...(weightedTraining ? { trainingPolicy: weightedPlay } : {}) });
    const prepareArena = async (arena: Arena) => {
      const added = arena.historical === undefined;
      const generations = added ? completedGenerations(await readArenaEvents(folder), arena.generation) :
        Object.keys(arena.historical!).map(Number);
      await Promise.all(generations.map(loadHistorical));
      if (added) {
        arena.historical = Object.fromEntries(generations.map(generation => [generation, { tried: 0, count: 0, sum: 0 }]));
        save();
        log({ event: 'arena-references', checkpoint: arena.generation, historical: generations });
      }
    };
    const run = async (label: string, matches: Job[]) => {
      try { return await runPairJobs(matches, workers); }
      catch (error) {
        const repro = join(folder, 'failed-' + state.generation + '-' + label + '.json');
        writeFileSync(repro, JSON.stringify(matches), { flag: 'wx' });
        log({ event: 'batch-error', label, repro, error: String(error) });
        throw error;
      }
    };
    if (state.arena) await prepareArena(state.arena);
    for (let iteration = 0; iteration < limit && !existsSync(join(folder, 'STOP')); iteration++) {
      const before = state.model;
      const generation = state.generation + 1;
      const { batch, frozenGenerations } = await trainingJobs(generation, before);
      const results = await run('train', batch);
      const complete = results.filter(pair => pair.games.every(game => game.score !== null));
      const observations = complete.flatMap(pair => pair.games.flatMap(game =>
        (game.transitions ?? []).map(({ transition, fromSearch }) => ({ ...transition, fromSearch, y: game.score! }))));
      if (!observations.length) throw new Error('Training batch produced no complete positions');
      state.buffer = [...state.buffer, ...observations.map(({ x, y }) => ({ x, y }))].slice(-16_000);
      const rng = new PRNG(battleSeed(scramble(seed, generation, 0x348777bb)));
      const actorObservations = observations.filter(row => !row.fromSearch);
      const actor = before.actor.map((old, i) => {
        if (!actorObservations.length) return old;
        const gradient = actorObservations.reduce((sum, row) => sum + (row.y - row.baseline) * row.gradient[i]!, 0) / actorObservations.length;
        return Math.max(-3, Math.min(3, old + 0.4 * (gradient - 0.002 * old)));
      });
      state.model = { actor, value: fitValueNet(state.buffer, () => rng.random(), 1, before.value) };
      if (![...actor, ...state.model.value.hidden.flat(), ...state.model.value.output].every(Number.isFinite)) {
        throw new Error('Training produced nonfinite parameters; previous checkpoint preserved');
      }
      state.generation = generation;
      if (weightedTraining) state.weightedTrainingSince ??= generation;
      if (generation === 1 || generation % 8 === 0) {
        writeFileSync(join(folder, 'model-' + generation + '.json'), JSON.stringify(state.model));
        state.history = [...state.history, state.model].slice(-4);
      }
      if (!state.arena && (generation === 1 || generation % 8 === 0)) {
        state.arena = { generation, challenger: state.model, previous: before, teamPoolId: smogonPool?.id, results: Object.fromEntries(references.map(reference =>
          [reference, { tried: 0, count: 0, sum: 0 }])) as Arena['results'] };
        await prepareArena(state.arena);
      }
      save();
      log({ event: 'generation', generation, completePairs: complete.length, cappedPairs: batch.length - complete.length,
        selfPlayPairs: batch.filter(job => job.league?.opponent === before).length,
        frozenOpponentGenerations: frozenGenerations,
        ...(weightedTraining ? { weightedSearch: results.flatMap(pair => pair.games).reduce((total, game) => ({
          attempted: total.attempted + (game.weighted?.attempted ?? 0),
          selected: total.selected + (game.weighted?.selected ?? 0),
          changed: total.changed + (game.weighted?.changed ?? 0),
        }), { attempted: 0, selected: 0, changed: 0 }), valuePositionsFromSearch: observations.filter(row => row.fromSearch).length } : {}),
        positions: observations.length, buffer: state.buffer.length, actorDelta: Math.hypot(...actor.map((value, i) => value - before.actor[i]!)) });
      if (state.arena) {
        const arena = state.arena;
        const historical = Object.entries(arena.historical ?? {});
        const order = [
          ...references.map(ref => ({ ref: String(ref), tally: arena.results[ref], historicalGeneration: 0 })),
          ...historical.map(([id, tally]) => ({ ref: 'generation-' + id, tally, historicalGeneration: Number(id) })),
        ];
        const bounds = (slot: typeof order[number]) => arenaBounds(arena.generation, slot.tally.count, slot.tally.sum,
          slot.historicalGeneration ? historical.length : 0);
        const offset = generation % order.length;
        const slot = [...order.slice(offset), ...order.slice(0, offset)].find(entry => entry.tally.count < bounds(entry).required);
        if (slot) {
          const { ref, tally, historicalGeneration } = slot;
          const opponents = historicalGeneration ? historicalModels.get(historicalGeneration)! :
            ref === 'previous' ? arena.previous : ref === 'initial' ? initial : undefined;
          const runs = await run('arena-' + ref, jobs(arena.generation, tally.tried, 48, 0x7133481b, true,
            arena.challenger, opponents, ref === 'exponent-4.8' ? 1 : 0, arena.teamPoolId ? smogonPool!.pool : pool));
          for (const pair of runs) {
            tally.tried++;
            if (!pair.games.every(game => game.score !== null)) continue;
            tally.count++;
            tally.sum += pair.games.reduce((sum, game) => sum + game.score!, 0) / 2;
          }
          log({ event: 'arena', checkpoint: arena.generation, reference: ref, teamPool: arena.teamPoolId ?? 'legacy', ...tally,
            score: tally.count ? tally.sum / tally.count : null, ...bounds(slot) });
        } else {
          state.arena = undefined;
          tested.push(arena.generation);
          log({ event: 'training-opponents', completedArena: arena.generation, testedTrainingGenerations: tested });
        }
        save();
      }
    }
    log({ event: 'stopped', generation: state.generation, reason: Number.isFinite(limit) ? 'smoke-test-limit' : 'stop-file' });
  } finally {
    unlinkSync(lock);
  }
}

if (import.meta.main) await main();
