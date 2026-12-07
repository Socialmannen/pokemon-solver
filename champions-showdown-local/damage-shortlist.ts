import { Battle } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/battle.js';
import type { Choice } from '../champions-coach/src/simulator';
import type { Side } from './coach';

const singleTargetMoves = new Set([
  'airslash', 'closecombat', 'darkpulse', 'dragonclaw', 'earthpower', 'energyball', 'flashcannon',
  'flamethrower', 'flareblitz', 'hydropump', 'icebeam', 'ironhead', 'shadowball', 'throatchop',
  'thunderbolt', 'wavecrash', 'woodhammer',
]);
const abilities = new Set([
  'adaptability', 'blaze', 'clearbody', 'competitive', 'cursedbody', 'defiant', 'drizzle', 'drought',
  'goodasgold', 'grassysurge', 'intimidate', 'overgrow', 'roughskin', 'sandstream',
  'snowwarning', 'solarpower', 'static', 'swiftswim', 'torrent', 'vitalspirit', 'waterveil',
]);
const items = new Set(['', 'choiceband', 'choicescarf', 'choicespecs', 'lifeorb', 'leftovers',
  'miracleseed', 'assaultvest', 'sitrusberry', 'scopelens', 'razorclaw']);
const volatiles = new Set(['choicelock', 'stall']);

function foe(side: Side) {
  return side === 'p1' ? 'p2' : 'p1';
}

// Mutates only an isolated simulator copy. This models a move reaching an unchanged target.
export function damageDistribution(battle: Battle, side: Side, slot: number, action: string) {
  const [_, moveIndex, loc] = /^move ([1-9]\d*) ([12])$/.exec(action) ?? [];
  const attacker = battle[side].active[slot];
  const target = battle[foe(side)].active[Number(loc) - 1];
  if (!attacker || !target?.hp || !attacker.hp || ['slp', 'frz', 'par'].includes(attacker.status)) return null;
  const requested = attacker.getMoveRequestData().moves[Number(moveIndex) - 1];
  if (!requested || requested.disabled || !singleTargetMoves.has(requested.id) ||
      ![...battle.p1.active, ...battle.p2.active].every(mon => !mon?.hp ||
        abilities.has(mon.ability) && (items.has(mon.item) || Boolean(mon.getItem().megaStone)) &&
        Object.keys(mon.volatiles).every(id => volatiles.has(id)))) return null;
  // Rooms affecting items or field targeting and nonstandard weather are left to the full turn.
  if (!['', 'raindance', 'sunnyday', 'sandstorm', 'snow', 'hail'].includes(battle.field.weather) ||
      !Object.keys(battle.field.pseudoWeather).every(id => id === 'trickroom')) return null;
  const active = () => battle.dex.getActiveMove(requested.id);
  const move = active();
  if (move.target !== 'normal' || move.multihit || move.basePowerCallback || move.basePower <= 0) return null;
  const originalChance = battle.randomChance;
  const originalRandom = battle.random;
  const previousTarget = battle.activeTarget;
  let accuracy = 1;
  let critChance = 0;
  let roll = 0;
  let unexpected = false;
  try {
    battle.randomChance = (numerator, denominator) => {
      if (denominator !== 100) unexpected = true;
      accuracy = Math.max(0, Math.min(1, numerator / denominator));
      return true;
    };
    battle.actions.hitStepAccuracy([target], attacker, move);
    battle.random = (from, to) => {
      if (from !== 16 || to !== undefined) unexpected = true;
      return roll;
    };
    const distribution = (crit: boolean) => Array.from({ length: 16 }, (_, index) => {
      roll = index;
      battle.randomChance = (numerator, denominator) => {
        if (numerator !== 1 || ![24, 8, 2, 1].includes(denominator)) unexpected = true;
        critChance = numerator / denominator;
        return crit;
      };
      const damage = battle.actions.getDamage(attacker, target, active(), true);
      if (damage === false) return 0; // Type immunity.
      if (typeof damage !== 'number' || !Number.isFinite(damage)) {
        unexpected = true;
        return 0;
      }
      return damage;
    });
    const normal = distribution(false);
    const critical = distribution(true);
    if (unexpected) return null;
    const ko = (rolls: number[]) => rolls.filter(damage => damage >= target.hp).length / rolls.length;
    const normalKo = ko(normal);
    const criticalKo = ko(critical);
    const koOnHit = (1 - critChance) * normalKo + critChance * criticalKo;
    return { accuracy, critChance, normal, critical, normalKo, criticalKo, koOnHit, koIncludingMiss: accuracy * koOnHit };
  } finally {
    battle.randomChance = originalChance;
    battle.random = originalRandom;
    battle.activeTarget = previousTarget;
  }
}

export function damageShortlist(legal: Choice[], limit: number, side: Side,
  scenarios: { battle: Battle; weight: number }[], deadline: number) {
  const baseline = legal.slice(0, limit);
  if (limit < 3 || legal.length <= limit || !scenarios.length) return baseline;
  const first = scenarios[0]!.battle;
  const actions = (choice: Choice) => choice.protocol.split(', ');
  const key = (slot: number, action: string) => slot + ':' + action;
  const candidates = new Map<string, { slot: number; action: string }>();
  let protect: Choice | undefined;
  let support: Choice | undefined;
  for (const choice of legal) {
    if (choice.policyPenalty !== baseline[0]!.policyPenalty) break;
    actions(choice).forEach((action, slot) => {
      const index = /^move (\d+)/.exec(action)?.[1];
      const request = first[side].active[slot]?.getMoveRequestData().moves[Number(index) - 1];
      if (!request || action.endsWith(' mega')) return;
      const move = first.dex.moves.get(request.id);
      if (move.stallingMove) protect ??= choice;
      else if (move.category === 'Status') support ??= choice;
      else if (singleTargetMoves.has(move.id) && /^move \d+ [12]$/.test(action)) {
        candidates.set(key(slot, action), { slot, action });
      }
    });
  }
  if (!candidates.size) return baseline;
  const scores = new Map<string, number>();
  const unsupported = new Set<string>();
  const totalWeight = scenarios.reduce((sum, scenario) => sum + scenario.weight, 0);
  for (const scenario of scenarios) {
    if (performance.now() >= deadline) return baseline;
    const copy = Battle.fromJSON(structuredClone(scenario.battle.toJSON()));
    for (const [id, { slot, action }] of candidates) {
      if (performance.now() >= deadline) return baseline;
      if (unsupported.has(id)) continue;
      const damage = damageDistribution(copy, side, slot, action);
      if (!damage) unsupported.add(id);
      else scores.set(id, (scores.get(id) ?? 0) + damage.koIncludingMiss * scenario.weight / totalWeight);
    }
  }
  // Use the best single KO opportunity, avoiding double credit for two moves into one target.
  const score = (choice: Choice) => Math.max(0, ...actions(choice).map((action, slot) =>
    unsupported.has(key(slot, action)) ? 0 : scores.get(key(slot, action)) ?? 0));
  const best = legal.filter(choice => choice.policyPenalty === baseline[0]!.policyPenalty)
    .map(choice => ({ choice, score: score(choice) })).sort((a, b) => b.score - a.score)[0];
  if (!best?.score) return baseline;
  return [...new Set([best.choice, protect, support, baseline[0], ...baseline]
    .filter((choice): choice is Choice => Boolean(choice)))].slice(0, limit);
}
