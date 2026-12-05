import { PRNG } from 'pokemon-showdown';

export type LotteryOptions = {
  seed: number;
  temperature?: number;
  pointTolerance?: number;
  relativeLimit?: number;
  winFloor?: number;
  calibration?: { source: string; probabilities: Record<string, number> };
};

export function calibratedWin(options: LotteryOptions, protocol: string) {
  if (!options.calibration) return undefined;
  const probability = Object.hasOwn(options.calibration.probabilities, protocol) ? options.calibration.probabilities[protocol]! : NaN;
  if (!(probability >= 0 && probability <= 1)) throw new Error('Missing calibrated probability for ' + protocol);
  return probability;
}

export function decisionRng(seed: number) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Policy seed must be an unsigned 32-bit integer');
  return new PRNG([seed >>> 16, seed & 0xffff, 41321, 11939]);
}

export function decisionLottery<T>(
  candidates: Array<{ choice: T; value: number; legal: boolean; calibratedWin?: number }>,
  options: LotteryOptions,
  draw = decisionRng(options.seed).random(),
) {
  const calibrated = candidates.some(row => row.calibratedWin !== undefined);
  const temperature = options.temperature ?? (calibrated ? 0.05 : 5);
  const tolerance = options.pointTolerance ?? 10;
  const floor = options.winFloor ?? 0.1;
  if (!(temperature > 0 && Number.isFinite(temperature)) || !(tolerance >= 0 && Number.isFinite(tolerance)) ||
      !(floor >= 0 && floor <= 1) || !(draw >= 0 && draw < 1) ||
      (options.relativeLimit !== undefined && !(options.relativeLimit >= 0 && options.relativeLimit <= 1))) {
    throw new Error('Invalid lottery temperature, threshold or draw');
  }
  const strength = (row: typeof candidates[number]) => calibrated ? row.calibratedWin! : row.value;
  const legal = candidates.filter(row => row.legal);
  if (legal.some(row => !Number.isFinite(row.value) ||
      (calibrated && !(row.calibratedWin! >= 0 && row.calibratedWin! <= 1)))) {
    throw new Error('Every legal option requires a finite score and, in calibrated mode, a probability');
  }
  const best = legal.reduce<typeof legal[number] | undefined>((highest, row) =>
    highest && strength(highest) >= strength(row) ? highest : row, undefined);
  const bestValue = best ? strength(best) : 0;
  const limit = calibrated ? Math.max(floor, bestValue * (1 - (options.relativeLimit ?? 1))) :
    bestValue - Math.min(tolerance, options.relativeLimit === undefined ? Infinity : Math.abs(bestValue) * options.relativeLimit);
  const weighted = candidates.map(row => ({ ...row, weight: row.legal && strength(row) >= limit ?
    Math.exp((strength(row) - bestValue) / temperature) : 0 }));
  const total = weighted.reduce((sum, row) => sum + row.weight, 0);
  const weights = weighted.map(row => ({ ...row, weight: total ? row.weight / total : 0 }));
  let remaining = draw;
  let selected = null;
  for (const row of weights) {
    if (!row.weight) continue;
    selected = row;
    remaining -= row.weight;
    if (remaining < 0) break;
  }
  return { scale: calibrated ? 'calibrated-win-probability' : 'heuristic-points', source: options.calibration?.source, limit, weights, selected,
    fallback: selected ? null : best ?? null, warning: selected ? null : 'No legal option passed the quality filter',
    lossVsPureMaximin: selected ? Math.max(...legal.map(row => row.value)) - selected.value : null };
}
