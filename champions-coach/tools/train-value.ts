import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Battle, PRNG } from 'pokemon-showdown';
import { extractChannelMessages } from 'pokemon-showdown/dist/sim/battle.js';
import { enumerateChoices, type Player } from '../src/choices';
import { evaluatePosition } from '../src/evaluation';
import { rankCandidates } from '../src/matrix';
import { searchOneTurn, type Choice } from '../src/simulator';
import { fitValueNet, predictValue, valueEncoder, valueSchema, type ValueNet } from '../src/value-net';
import { runPairJobs } from './experiment';
import { frozenPolicies, trialPolicies } from './experiment-policy';
import { battleSeed, scramble, type Job, type playPair } from './paired-match';
import { formatid, makeTrainingPool, type Entry } from './training-pool';

type Pair = ReturnType<typeof playPair>;
type Split = 'train' | 'validation' | 'holdout';
const players = ['p1', 'p2'] as const;
const partitions = ['train', 'validation', 'holdout'] as const;

export function valueRows(pairs: Pair[], split: Split) {
  return pairs.filter(pair => pair.games.every(game => game.score !== null)).flatMap(pair =>
    pair.games.flatMap((game, mirror) => (game.positions ?? []).map((x, index) => ({
      schema: valueSchema, split, pair: pair.id, mirror, position: Math.floor(index / 2),
      side: players[index % 2]!, x, y: game.winner === 'tie' ? 0.5 : Number(game.winner === players[index % 2]),
    }))));
}

function sampleChoices(choices: Choice[], size: number) {
  return Array.from({ length: Math.min(size, choices.length) }, (_, i) =>
    choices[Math.floor(i * choices.length / Math.min(size, choices.length))]!);
}

function openingEffects(log: string[]) {
  return extractChannelMessages(log.join('\n'), [0])[0]!.filter(line =>
    /^\|-(?:ability|weather|fieldstart|sidestart|boost|unboost|item|enditem|start|activate|status|damage|heal)\|/.test(line));
}

function openingComparison(pair: Pair, pool: ReturnType<typeof makeTrainingPool>, net: ValueNet,
  encode: ReturnType<typeof valueEncoder>) {
  const heuristic: Partial<Record<Player, string>> = {};
  const network: Partial<Record<Player, string>> = {};
  const trials = [];
  for (const game of pair.games) {
    const player = game.candidateSide;
    const other = player === 'p1' ? 'p2' : 'p1';
    const picks = game.steps[0]!.choices as Record<Player, { selected: string }>;
    // Only the public preview and the two visible lead indexes enter the opponent model.
    const visibleRoster = pair.teams[other === 'p1' ? 0 : 1].map(set => set.species);
    const own = pair.teams[player === 'p1' ? 0 : 1];
    const leads = picks[other].selected.slice(5, 7);
    const reserves = '123456'.split('').filter(index => !leads.includes(index));
    const seed = scramble(pair.seed, player === 'p1' ? 0 : 1, 0x49b7de05);
    const hypotheses = reserves.map((reserve, index) => leads + reserve + reserves[(index + 1) % reserves.length]);
    const createWorld = (opponent: Entry[], order: string) => {
      const sides = player === 'p1' ? [own, opponent] : [opponent, own];
      const battle = new Battle({ formatid, seed: battleSeed(seed),
        p1: { name: 'p1', team: structuredClone(sides[0]!) }, p2: { name: 'p2', team: structuredClone(sides[1]!) } });
      for (const side of players) if (!battle.choose(side, side === player ? picks[player].selected : 'team ' + order)) {
        throw new Error('Opening reconstruction rejected');
      }
      return battle;
    };
    const observedEffects = JSON.stringify(openingEffects(game.steps[0]!.events));
    const rng = new PRNG(battleSeed(seed));
    const opponents: Entry[][] = [];
    const seen = new Set<string>();
    for (let attempt = 0; attempt < 16; attempt++) {
      const proposed = pool.inferRoster(visibleRoster, rng);
      const key = JSON.stringify(proposed);
      if (seen.has(key)) continue;
      seen.add(key);
      if (JSON.stringify(openingEffects(createWorld(proposed, hypotheses[0]!).log)) !== observedEffects) continue;
      opponents.push(proposed);
      if (opponents.length === 2) break;
    }
    if (!opponents.length) throw new Error('No hypothesis matches the public opening effects');
    const worlds = hypotheses.map((order, index) =>
      ({ battle: createWorld(opponents[index % opponents.length]!, order), setId: String(index) }));
    const ownLegal = worlds.map(({ battle }) => enumerateChoices(battle, player, true, true));
    const common = ownLegal[0]!.filter(choice => ownLegal.every(options => options.some(row => row.protocol === choice.protocol)));
    const candidates = sampleChoices(common, 6);
    const protocolWeights = new Map(worlds.map(({ setId }) => [setId, 1 / worlds.length]));
    const scenarios = worlds.map(({ battle, setId }) => ({ setId, battle: battle.toJSON(),
      opponentChoices: sampleChoices(enumerateChoices(battle, other, true, true), 4) }));
    const input = { player, allowReserves: true, ownChoices: candidates, scenarios,
      minSamples: 2, sampleLimit: 2, nodeBudget: candidates.length * 4 * scenarios.length * 8, timeMs: 6_000, seed };
    const evaluateNet = (_: unknown, side: Player, battle: Battle) =>
      ({ total: 200 * (predictValue(net, encode(battle, side)) - 0.5) });
    const left = searchOneTurn(input, protocolWeights, evaluatePosition);
    const right = searchOneTurn(input, protocolWeights, evaluateNet);
    if (!left.minimumSamplesComplete || !right.minimumSamplesComplete || left.samplesPerBranch !== right.samplesPerBranch) {
      throw new Error('Evaluation budgets diverged');
    }
    const rank = (rows: typeof left.rows) => rankCandidates(rows.map(row =>
      ({ ...row, ownPair: row.ownProtocol, opponentReply: row.replyProtocol }))).expected[0]!.protocol!;
    heuristic[player] = rank(left.rows);
    network[player] = rank(right.rows);
    trials.push({ heuristicMs: left.elapsedMs, networkMs: right.elapsedMs, disagreement: heuristic[player] !== network[player],
      branches: left.totalBranches, samples: left.samplesPerBranch });
  }
  const { games: _games, battleSeed: _seed, valuePriors: _priors, ...job } = pair;
  return { trials, heuristicJob: { ...job, openingMove: heuristic }, networkJob: { ...job, openingMove: network } };
}

function metrics(rows: ReturnType<typeof valueRows>, net: ValueNet) {
  const samples = rows.map(({ x, y }) => ({ y, p: predictValue(net, x) }));
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  return { positions: samples.length, brier: mean(samples.map(({ y, p }) => (y - p) ** 2)),
    logLoss: mean(samples.map(({ y, p }) => -y * Math.log(Math.max(p, 1e-8)) - (1 - y) * Math.log(Math.max(1 - p, 1e-8)))),
    bins: Array.from({ length: 5 }, (_, i) => {
      const bin = samples.filter(({ p }) => Math.min(4, Math.floor(p * 5)) === i);
      return { count: bin.length, predicted: bin.length ? mean(bin.map(({ p }) => p)) : null,
        observed: bin.length ? mean(bin.map(({ y }) => y)) : null };
    }) };
}

async function main() {
  const flags = Bun.argv.slice(2);
  const pilot = flags.includes('--pilot');
  const out = flags.find(flag => !flag.startsWith('--')) ?? 'runs/value-' + Date.now();
  const seed = 67381;
  const workers = 3;
  const sizes = pilot ? [3, 2, 2] : [60, 15, 18];
  const epochs = pilot ? 4 : 20;
  const priorsSource = await Bun.file('examples/self-play-pool.json').text();
  const { entries } = JSON.parse(priorsSource) as { entries: Entry[] };
  const pool = makeTrainingPool(entries);
  const started = performance.now();
  const jobs: Job[] = [];
  const groups: Record<Split, Job[]> = { train: [], validation: [], holdout: [] };
  const rosters: Record<Split, Set<string>> = { train: new Set(), validation: new Set(), holdout: new Set() };
  const groupKey = (team: Entry[]) => team.map(set => set.species).sort().join('/');
  for (const [part, split] of partitions.entries()) {
    while (groups[split].length < sizes[part]!) {
      const id = jobs.length;
      const pairSeed = scramble(seed, id, 0xd19340cb);
      const rng = new PRNG(battleSeed(pairSeed));
      const teams: Job['teams'] = [pool.drawTeam(rng), pool.drawTeam(rng)];
      for (const team of teams) {
        const key = groupKey(team);
        if (partitions.some(other => other !== split && rosters[other].has(key))) throw new Error('Roster leakage across splits');
        rosters[split].add(key);
      }
      const job: Job = { id, teams, seed: pairSeed, stage: split === 'holdout' ? 'holdout' : 'development',
        maxTurns: 120, candidate: split === 'holdout' ? trialPolicies[2]! : frozenPolicies[id % 2]!,
        opponent: split === 'holdout' ? trialPolicies[1]! : frozenPolicies[(id + 1) % 2]!, valuePriors: entries };
      groups[split].push(job);
      jobs.push(job);
    }
  }
  if (new Set(jobs.map(job => job.seed)).size !== jobs.length) throw new Error('Seed leakage between pairs');
  console.log(JSON.stringify({ phase: 'self-play', seed, workers, sizes }));
  const games = await runPairJobs(jobs, workers);
  const splitPairs = (split: Split) => games.filter(pair => groups[split].some(job => job.id === pair.id));
  const rows = Object.fromEntries(partitions.map(split => [split, valueRows(splitPairs(split), split)])) as
    Record<Split, ReturnType<typeof valueRows>>;
  if (partitions.some(split => !rows[split].length)) throw new Error('A split has no completed games');
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
  for (const split of partitions) writeFileSync(join(out, split + '.jsonl'), rows[split].map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ phase: 'train', positions: rows.train.length, epochs }));
  const rng = new PRNG(battleSeed(scramble(seed, 0, 0xc708e91b)));
  const net = fitValueNet(rows.train, () => rng.random(), epochs);
  const priorsSha256 = Bun.CryptoHasher.hash('sha256', priorsSource, 'hex');
  writeFileSync(join(out, 'checkpoint.json'), JSON.stringify({ ...net, seed, epochs, formatid, priorsSha256 }, null, 2), { flag: 'wx' });
  const comparisons = [];
  const skipped = [];
  const encode = valueEncoder(entries);
  for (const pair of splitPairs('holdout').slice(0, pilot ? 2 : 10)) {
    try { comparisons.push(openingComparison(pair, pool, net, encode)); }
    catch (error) { skipped.push({ pair: pair.id, reason: String(error) }); }
  }
  const [heuristicGames, networkGames] = await Promise.all([
    runPairJobs(comparisons.map(record => record.heuristicJob), workers),
    runPairJobs(comparisons.map(record => record.networkJob), workers),
  ]);
  const gains = heuristicGames.flatMap((pair, index) => {
    const network = networkGames[index]!;
    if (pair.id !== network.id) throw new Error('Paired results out of order');
    return [...pair.games, ...network.games].some(game => game.score === null) ? [] :
      [network.games.reduce((sum, game, mirror) => sum + game.score! - pair.games[mirror]!.score!, 0) / 2];
  });
  const trials = comparisons.flatMap(record => record.trials);
  const meanMs = (key: 'networkMs' | 'heuristicMs') => trials.length ?
    trials.reduce((sum, trial) => sum + trial[key], 0) / trials.length : null;
  const gain = gains.length ? gains.reduce((sum, pairGain) => sum + pairGain, 0) / gains.length : null;
  const margin = 2 * Math.sqrt(Math.log(40) / (2 * gains.length));
  const summary = { schema: valueSchema, seed, workers, epochs, pairs: Object.fromEntries(partitions.map(split =>
    [split, { attempted: splitPairs(split).length, complete: new Set(rows[split].map(row => row.pair)).size }])),
    validation: metrics(rows.validation, net), holdout: metrics(rows.holdout, net),
    openingAB: { completePairs: gains.length, attempts: comparisons.length + skipped.length, compared: trials.length,
      disagreement: trials.filter(trial => trial.disagreement).length, meanHeuristicMs: meanMs('heuristicMs'),
      meanNetworkMs: meanMs('networkMs'), gain,
      paired95Bound: gain === null ? null : [Math.max(-1, gain - margin), Math.min(1, gain + margin)],
      pairGains: gains, trials, skipped }, seconds: (performance.now() - started) / 1000 };
  writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2), { flag: 'wx' });
  console.log(JSON.stringify(summary));
}

if (import.meta.main) await main();
