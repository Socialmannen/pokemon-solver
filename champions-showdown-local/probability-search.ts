
import type { Battle } from '../champions-coach/node_modules/pokemon-showdown';
import { otherSide, type Player } from '../champions-coach/src/choices';
import { predictValue, valueEncoder } from '../champions-coach/src/value-net';
import { neutralChoices, type Candidate, type NeuralAdvice } from './neural-advice';
import { playWithOdds, type Draw } from './showdown-odds';

const valueLimit = 100;
const tolerance = 0.5;
type Interval = { lower: number; upper: number };
type Root = { snapshot: string; reply: string; mass: Interval };
type Path = { draw: Draw; parent?: Path };
type Work = { root: Root; mass: Interval; path: Path; depth: number };
type Row = { protocol: string; cursor: number; frontier: Work[]; preferred?: Work; settledLower: number; value: Interval };
type ResultRow = Interval & { protocol: string; remaining: number };

const float = new DataView(new ArrayBuffer(8));
function up(value: number) {
  if (value === 0) return Number.MIN_VALUE;
  float.setFloat64(0, value);
  float.setBigUint64(0, float.getBigUint64(0) + (value > 0 ? 1n : -1n));
  return float.getFloat64(0);
}
const down = (value: number) => -up(-value);
const scale = (mass: Interval, factor: number) =>
  ({ lower: Math.max(0, down(mass.lower * factor)), upper: up(mass.upper * factor) });

function priority(a: Work, b: Work) {
  return a.mass.upper - b.mass.upper || a.depth - b.depth;
}

function push(heap: Work[], work: Work) {
  let index = heap.length;
  heap.push(work);
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (priority(heap[parent]!, work) >= 0) break;
    heap[index] = heap[parent]!;
    index = parent;
  }
  heap[index] = work;
}

function pop(heap: Work[]) {
  const best = heap[0]!;
  const last = heap.pop()!;
  if (!heap.length) return best;
  let index = 0;
  while (2 * index + 1 < heap.length) {
    const left = 2 * index + 1;
    const right = left + 1;
    const child = right < heap.length && priority(heap[right]!, heap[left]!) > 0 ? right : left;
    if (priority(last, heap[child]!) >= 0) break;
    heap[index] = heap[child]!;
    index = child;
  }
  heap[index] = last;
  return best;
}

function bounds(row: Row): ResultRow {
  const remaining = Math.min(1, up(1 - row.settledLower));
  const unknown = up(valueLimit * remaining);
  return { protocol: row.protocol, remaining,
    lower: Math.max(-valueLimit, down(row.value.lower - unknown)),
    upper: Math.min(valueLimit, up(row.value.upper + unknown)) };
}

export function certifiedChoice(rows: ResultRow[]) {
  const sorted = rows.slice().sort((a, b) => b.lower - a.lower || a.protocol.localeCompare(b.protocol));
  const candidate = sorted[0];
  return candidate && candidate.remaining < 1 && sorted.every(row => row === candidate || up(row.upper - candidate.lower) <= tolerance) ? candidate : undefined;
}

function account(row: Row, mass: Interval, value: number) {
  if (!Number.isFinite(value) || Math.abs(value) > valueLimit) throw new Error('Value outside probability search range');
  row.settledLower = Math.max(row.settledLower, down(row.settledLower + mass.lower));
  const lo = (value >= 0 ? mass.lower : mass.upper) * value;
  const hi = (value >= 0 ? mass.upper : mass.lower) * value;
  row.value.lower = down(row.value.lower + down(lo));
  row.value.upper = up(row.value.upper + up(hi));
}

export function probabilitySearch(
  protocols: string[], scenarios: { snapshot: unknown; replies: string[]; weight: number }[], side: Player,
  evaluate: (battle: Battle) => number, deadline: number,
  onProgress?: (progress: ReturnType<typeof progressReport>) => void,
  maxAttempts = 200_000,
) {
  let denominator = { lower: 0, upper: 0 };
  for (const { weight } of scenarios) {
    denominator = { lower: down(denominator.lower + weight), upper: up(denominator.upper + weight) };
  }
  if (!(denominator.lower > 0) || !Number.isFinite(denominator.upper)) throw new Error('Invalid scenario weights');
  const roots = scenarios.flatMap(({ snapshot, replies, weight }) => {
    const distinct = [...new Set(replies)].sort();
    if (!distinct.length) return [];
    const mass = { lower: Math.max(0, down(down(weight / denominator.upper) / distinct.length)),
      upper: up(up(weight / denominator.lower) / distinct.length) };
    const serialized = typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot);
    return distinct.map(reply => ({ snapshot: serialized, reply, mass }));
  }).sort((a, b) => b.mass.upper - a.mass.upper);

  const rows: Row[] = protocols.map(protocol => ({ protocol, cursor: 0, frontier: [],
    settledLower: 0, value: { lower: 0, upper: 0 } }));
  let attempts = 0;
  let outstanding = 0;
  let opaquePaths = 0;
  let nextUpdate = performance.now() + 2_000;
  let reports = rows.map(bounds);

  while (attempts < maxAttempts && performance.now() < deadline) {
    const bestLower = reports.reduce((best, row) => Math.max(best, row.lower), -valueLimit);
    let workDone = false;
    for (const [i, row] of rows.entries()) {
      if (attempts >= maxAttempts || performance.now() >= deadline) break;
      if (reports[i]!.upper < bestLower) continue;
      const root = roots[row.cursor];
      const work = row.frontier[0];
      if (!root && !work && !row.preferred) continue;
      let job: Root;
      let mass: Interval;
      let path: Path | undefined;
      let depth = 1;
      if (row.preferred) {
        ({ root: job, path, mass, depth } = row.preferred);
        row.preferred = undefined;
        outstanding--;
        depth++;
      } else if (root && (!work || root.mass.upper > work.mass.upper)) {
        job = root;
        mass = root.mass;
        row.cursor++;
      } else {
        const child = pop(row.frontier);
        outstanding--;
        ({ root: job, mass, path, depth } = child);
        depth++;
      }
      const prefix: Draw[] = [];
      for (let node = path; node; node = node.parent) prefix.push(node.draw);
      const pair = side === 'p1' ? { p1: row.protocol, p2: job.reply } : { p1: job.reply, p2: row.protocol };
      const result = playWithOdds(job.snapshot, pair, prefix.reverse());
      attempts++;
      workDone = true;
      if (result.kind === 'leaf') {
        const { battle } = result;
        account(row, mass, battle.ended ? (!battle.winner ? 0 : battle.winner === battle[side].name ? 100 : -100) : evaluate(battle));
      } else if (result.kind === 'branch' && outstanding + result.outcomes.length <= maxAttempts) {
        // Follow one high-mass continuation to a leaf before opening another
        // root. Siblings remain on the frontier with their original masses.
        const children = result.outcomes.map(outcome => ({ root: job, depth, mass: scale(mass, outcome.probability),
          path: { draw: { key: result.key, value: outcome.value }, parent: path } }));
        children.sort((a, b) => priority(b, a));
        row.preferred = children.shift();
        for (const child of children) push(row.frontier, child);
        outstanding += result.outcomes.length;
      } else {
        opaquePaths++;
      }
    }
    reports = rows.map(bounds);
    if (!workDone || (rows.length > 1 && certifiedChoice(reports))) break;
    if (onProgress && performance.now() >= nextUpdate) {
      onProgress(progressReport(reports, attempts, opaquePaths));
      nextUpdate = performance.now() + 2_000;
    }
  }
  return progressReport(reports, attempts, opaquePaths);
}

function progressReport(rows: ResultRow[], attempts: number, opaquePaths: number) {
  return { rows, attempts, opaquePaths, certified: certifiedChoice(rows) ?? null, tolerance,
    opponentPolicy: 'uniform-legal' as const, randomModel: 'independent-uniform-u32' as const };
}

export type ProbabilityReport = ReturnType<typeof progressReport>;

export function probabilityDecision(candidates: Candidate[], side: Player, model: NeuralAdvice, deadline: number,
  onProgress?: (progress: ProbabilityReport) => void) {
  const first = candidates[0]!.battle;
  const preview = first[side].requestState === 'teampreview';
  const menus = candidates.map(({ battle }) => new Map(neutralChoices(battle, side).map(choice => [choice.protocol, choice])));
  const own = [...menus[0]!.values()].filter(choice => menus.every(menu => menu.has(choice.protocol)));
  if (!own.length) return null;
  const scenarios = candidates.map(({ battle, hypothesis }) => ({ snapshot: battle.toJSON(), weight: hypothesis.weight,
    replies: neutralChoices(battle, otherSide(side)).map(choice => choice.protocol) }));
  const encode = valueEncoder(model.priors);
  const probability = probabilitySearch(own.map(choice => choice.protocol), scenarios, side,
    battle => 200 * predictValue(model.value, encode(battle, side)) - 100, deadline, onProgress);
  const certified = probability.certified;
  if (!certified) return { probability, recommendation: null };
  const pokemon = preview ? [...certified.protocol.slice(5)].map(slot => first[side].pokemon[Number(slot) - 1]!.species.name) : [];
  return { probability, recommendation: { protocol: certified.protocol, value: (certified.lower + certified.upper) / 2,
    label: preview ? 'Välj ' + pokemon.join(', ') : menus[0]!.get(certified.protocol)!.id,
    ...(preview ? { leads: pokemon.slice(0, 2), reserves: pokemon.slice(2) } : {}) } };
}
