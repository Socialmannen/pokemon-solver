import { Battle, Dex, TeamValidator } from 'pokemon-showdown';
import { calibratedWin, decisionLottery, type LotteryOptions } from './lottery';
import type { PokemonSetProfile } from './types';

const format = 'gen9championsvgc2026regmd';
const dex = Dex.forFormat(format);
type SetProfile = PokemonSetProfile & { level?: number };
type Visible = string | { species: string; moves?: string[]; ability?: string; item?: string };
export type PreviewInput = {
  schemaVersion: 1;
  own: SetProfile[];
  visible: Visible[];
  hypotheses: Array<{ id: string; weight: number; team: SetProfile[] }>;
};
type Order = [number, number, number, number];
type MatchupSet = { set: SetProfile; species: any; stats: Record<string, number> };
const id = (name: string) => dex.toID(name) as string;

export function previewOrders(size: number): Order[] {
  if (!Number.isInteger(size) || size < 4 || size > 6) throw new Error('A preview roster must contain four to six Pokémon');
  const indexes = Array.from({ length: size }, (_, index) => index);
  const plans: Order[] = [];
  for (const a of indexes) for (const b of indexes) for (const c of indexes) for (const d of indexes) {
    if (new Set([a, b, c, d]).size === 4) plans.push([a, b, c, d]);
  }
  return plans;
}

export function previewProtocol(order: Order) {
  return 'team ' + order.map(index => index + 1).join('');
}

function teamForPreview(team: SetProfile[], validator: TeamValidator) {
  previewOrders(team.length);
  if (team.some(set => !set.evs || !set.nature || !set.ability || typeof set.item !== 'string' ||
      !Array.isArray(set.moves) || set.moves.length !== 4)) throw new Error('Preview simulation hypotheses need complete sets');
  const validated = structuredClone(team);
  const errors = validator.validateTeam(validated);
  if (errors) throw new Error('Illegal preview roster: ' + errors.join('; '));
  return validated;
}

function pressure(attacker: MatchupSet, defender: MatchupSet) {
  const powers = attacker.set.moves.map(name => {
    const move = dex.moves.get(name);
    if (move.category === 'Status' || !move.basePower || !dex.getImmunity(move, defender.species)) return 0;
    const stab = attacker.species.types.includes(move.type) ? 1.5 : 1;
    const effectiveness = 2 ** dex.getEffectiveness(move, defender.species);
    const accuracy = move.accuracy === true ? 1 : move.accuracy / 100;
    const physical = move.category === 'Physical';
    const stats = attacker.stats[physical ? 'atk' : 'spa']! / defender.stats[physical ? 'def' : 'spd']!;
    const pace = attacker.stats.spe! > defender.stats.spe! ? 1.12 : 1;
    return Math.log1p(move.basePower * accuracy * stab * effectiveness * stats * pace / 100);
  });
  return Math.min(2, Math.max(...powers));
}

export function previewMatchup(own: SetProfile[], opponent: SetProfile[]) {
  const battle = new Battle({ formatid: format, seed: [1, 2, 3, 4] });
  const prepare = (set: SetProfile): MatchupSet => {
    const species = dex.species.get(set.species);
    const evs = { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0, ...set.evs };
    const stats = battle.spreadModify(species.baseStats, { ...set, evs, level: 50 });
    return { set, species, stats };
  };
  const opposing = opponent.map(prepare);
  const edge = own.map(prepare).map(a => opposing.map(b => pressure(a, b) - pressure(b, a)));
  // Symmetric weights for the two cross terms preserve perspective reversal.
  const pairOrder = ([a, b, c, d]: Order) => [Math.min(a, b), Math.max(a, b), Math.min(c, d), Math.max(c, d)];
  return (plan: Order, reply: Order) => pairOrder(plan).reduce((total, member, i) =>
    total + pairOrder(reply).reduce((sum, foe, j) => {
      const weight = i < 2 && j < 2 ? 0.55 : 0.15;
      return sum + weight * edge[member]![foe]!;
    }, 0), 0) * 12.5;
}

export function rankPreview(input: PreviewInput, lottery?: LotteryOptions) {
  if (input.schemaVersion !== 1 || input.own.length !== 6 || input.visible.length > 6 ||
      !input.hypotheses.length || new Set(input.hypotheses.map(row => row.id)).size !== input.hypotheses.length) {
    throw new Error('Preview requires six own Pokémon, up to six visible opponents and unique hypotheses');
  }
  const validator = new TeamValidator(format);
  const own = teamForPreview(input.own, validator);
  const hypotheses = input.hypotheses.map(({ id: setId, weight, team }) => {
    if (!setId || !Number.isFinite(weight) || weight <= 0) throw new Error('Preview hypotheses require positive weights');
    const opponent = teamForPreview(team, validator);
    const matches = input.visible.every((entry, index) => {
      const known = typeof entry === 'string' ? { species: entry } : entry;
      const set = opponent[index];
      return set && id(set.species) === id(known.species) &&
        (known.ability === undefined || id(set.ability!) === id(known.ability)) &&
        (known.item === undefined || id(set.item!) === id(known.item)) &&
        (known.moves === undefined || known.moves.every(move => set.moves.some(candidate => id(candidate) === id(move))));
    });
    if (!matches) throw new Error('Hypothesis disagrees with visible team preview: ' + setId);
    return { setId, weight, plans: previewOrders(opponent.length), score: previewMatchup(own, opponent) };
  });
  const totalWeight = hypotheses.reduce((total, row) => total + row.weight, 0);
  if (!Number.isFinite(totalWeight)) throw new Error('Preview weights overflow');
  const rankings = previewOrders(own.length).map(plan => {
    const scenarios = hypotheses.map(({ score, plans, setId, weight }) => {
      let worst = Infinity;
      let mean = 0;
      let counter = plans[0]!;
      for (const reply of plans) {
        const value = score(plan, reply);
        mean += value / plans.length;
        if (value < worst) {
          worst = value;
          counter = reply;
        }
      }
      return { setId, probability: weight / totalWeight, worst, mean, counter: previewProtocol(counter) };
    });
    const names = plan.map(index => own[index]!.species);
    return { protocol: previewProtocol(plan), leads: names.slice(0, 2), reserves: names.slice(2),
      robust: Math.min(...scenarios.map(row => row.worst)),
      weightedWorst: scenarios.reduce((total, row) => total + row.worst * row.probability, 0),
      expected: scenarios.reduce((total, row) => total + row.mean * row.probability, 0), scenarios };
  }).sort((a, b) => b.robust - a.robust || b.expected - a.expected || a.protocol.localeCompare(b.protocol));
  const expectedBest = rankings.reduce((best, choice) => choice.expected > best.expected ? choice : best);
  return { scoreType: 'heuristic preview advantage', best: rankings[0], expectedBest, rankings,
    lottery: lottery ? decisionLottery(rankings.map(plan => ({ choice: plan.protocol, value: plan.robust, legal: true,
      calibratedWin: calibratedWin(lottery, plan.protocol) })), lottery) : null };
}
