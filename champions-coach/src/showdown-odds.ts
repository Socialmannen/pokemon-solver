
import { Battle, PRNG } from 'pokemon-showdown';

const rawCount = 2 ** 32;
const maxOutcomes = 256;
export type Draw = { key: string; value: number };
type Outcome = { value: number; probability: number };
type ChoicePair = { p1: string; p2: string };
type ChanceSample = { seed: [number, number, number, number]; splits: readonly Draw[]; maxSplits: number; stratifyDamage?: boolean };

export function uniformBucket(end: number, size: number) {
  return Math.ceil(end * rawCount / size) / rawCount;
}

export function chanceOutcomes(numerator: number, denominator: number): Outcome[] {
  const success = uniformBucket(Math.min(denominator, Math.max(0, Math.ceil(numerator))), denominator);
  return [{ value: 1, probability: success }, { value: 0, probability: 1 - success }]
    .filter(outcome => outcome.probability > 0);
}

class NeedDraw {
  constructor(readonly key: string, readonly outcomes: Outcome[]) {}
}

class UnresolvedDraw {}

export function playWithOdds(snapshot: unknown, pair: ChoicePair, prefix: readonly Draw[], recording?: Draw[],
  chanceSample?: ChanceSample) {
  const battle = Battle.fromJSON(typeof snapshot === 'string' ? snapshot : structuredClone(snapshot));
  if (chanceSample) battle.prng = new PRNG(chanceSample.seed);
  const rng = battle.prng;
  const original = rng.random.bind(rng);
  const originalDamage = battle.randomizer;
  let index = 0;
  let unsupported = false;
  let splitsUsed = 0;
  let chanceSplits = 0;
  let damageSplit = false;

  function forcedSample(key: string, outcomes: Outcome[]) {
    const split = chanceSample?.splits[splitsUsed];
    if (!split) throw new NeedDraw(key, outcomes);
    if (key !== split.key || !outcomes.some(outcome => outcome.value === split.value)) {
      throw new Error('Sampled Showdown chance diverged');
    }
    splitsUsed++;
    return split.value;
  }

  function choose(key: string, actual: () => number, outcomes: () => Outcome[]) {
    // Capture the engine callsite, including its caller when the call went via a Battle/PRNG helper.
    const site = new Error().stack?.split('\n').slice(3, 6).join('\n');
    if (!site) throw new UnresolvedDraw();
    key += ' ' + site;
    if (recording) {
      const value = actual();
      recording.push({ key, value });
      return value;
    }
    const step = prefix[index];
    if (!step) {
      const options = outcomes();
      if (!options.length) throw new UnresolvedDraw();
      throw new NeedDraw(key, options);
    }
    if (step.key !== key || !outcomes().some(outcome => outcome.value === step.value)) {
      throw new Error('Showdown RNG prefix diverged');
    }
    index++;
    original(); // Keep the simulator seed cursor aligned with the number of draws.
    return step.value;
  }

  if (!chanceSample) rng.random = (from?: number, to?: number) => choose('random ' + from + '/' + to, () => original(from, to), () => {
    if (from === undefined || !Number.isSafeInteger(from) || (to !== undefined && !Number.isSafeInteger(to))) return [];
    const low = to ? from : 0;
    const size = to ? to - low : from;
    if (!Number.isSafeInteger(low) || !(size > 0 && size <= maxOutcomes)) return [];
    return Array.from({ length: size }, (_, i) => ({
      value: low + i, probability: uniformBucket(i + 1, size) - uniformBucket(i, size),
    }));
  });
  rng.randomChance = (numerator: number, denominator: number) => {
    const actual = () => original(denominator) < numerator;
    const valid = Number.isFinite(numerator) && Number.isSafeInteger(denominator) && denominator > 0 && denominator <= 2 ** 20;
    const outcomes = valid ? chanceOutcomes(numerator, denominator) : [];
    if (outcomes.length === 1) return actual();
    if (chanceSample) {
      if (chanceSplits >= chanceSample.maxSplits || !outcomes.length) return actual();
      const forced = forcedSample('chance ' + numerator + '/' + denominator, outcomes);
      chanceSplits++;
      actual(); // Consume the same draw before sampling the rest of the turn.
      return Boolean(forced);
    }
    return Boolean(choose('chance ' + numerator + '/' + denominator, () => Number(actual()), () => outcomes));
  };

  // Calculate the distribution of the randomized damage using Showdown itself
  // at its damage-roll boundary. Identical damage values have identical effects
  // at this boundary, and all consume one draw. Crits and damage modifiers
  // happen in the engine around this call.
  if (!chanceSample || chanceSample.stratifyDamage) battle.randomizer = function (baseDamage: number) {
    const intercepted = rng.random;
    const calculate = (roll: (from?: number, to?: number) => number) => {
      let calls = 0;
      rng.random = (from?: number, to?: number) => {
        if (from !== 16 || to !== undefined || ++calls !== 1) {
          unsupported = true;
          throw new UnresolvedDraw();
        }
        return roll(from, to);
      };
      try {
        const damage = originalDamage.call(this, baseDamage);
        if (calls !== 1) {
          unsupported = true;
          throw new UnresolvedDraw();
        }
        return damage;
      } finally {
        rng.random = intercepted;
      }
    };
    if (chanceSample) {
      if (damageSplit) return originalDamage.call(this, baseDamage);
      const half = forcedSample('damage stratum ' + baseDamage, [
        { value: 0, probability: 0.5 }, { value: 1, probability: 0.5 },
      ]);
      damageSplit = true;
      return calculate(() => half * 8 + original(8));
    }
    return choose('damage ' + baseDamage, () => calculate(original), () => {
      const masses = new Map<number, number>();
      for (let i = 0; i < 16; i++) {
        const value = calculate(() => i);
        masses.set(value, (masses.get(value) ?? 0) + 1 / 16);
      }
      return [...masses].map(([value, probability]) => ({ value, probability }));
    });
  };

  try {
    if (!pair.p1 && !pair.p2) return { kind: 'unresolved' as const };
    for (const side of ['p1', 'p2'] as const) {
      if (pair[side] && !battle.choose(side, pair[side])) return { kind: 'unresolved' as const };
    }
    if (unsupported || battle.prng !== rng || (chanceSample && splitsUsed !== chanceSample.splits.length)) return { kind: 'unresolved' as const };
    if (!recording && index !== prefix.length) throw new Error('Showdown RNG prefix was not consumed');
    return { kind: 'leaf' as const, battle };
  } catch (error) {
    if (error instanceof NeedDraw) return { kind: 'branch' as const, key: error.key, outcomes: error.outcomes };
    if (error instanceof UnresolvedDraw) return { kind: 'unresolved' as const };
    throw error;
  }
}
