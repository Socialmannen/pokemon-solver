import { Dex, type Battle } from 'pokemon-showdown';
import { extractChannelMessages } from 'pokemon-showdown/dist/sim/battle.js';
import type { Player } from './choices';
import type { PokemonSetProfile } from './types';

export const valueSchema = 'reg-md-visible-value/1';
const dex = Dex.forFormat('gen9championsvgc2026regmd');
export type Prior = PokemonSetProfile & { setWeight: number };
type OwnPokemon = {
  hp: number; maxhp: number; status: string;
  storedStats: Record<'atk' | 'spa' | 'spe', number>;
  boosts: Record<'atk' | 'spa' | 'spe', number>;
};

export function valueEncoder(priors: Prior[]) {
  const traits = new Map<string, number[]>();
  const priorsBySpecies = new Map<string, Prior[]>();
  for (const set of priors) {
    const species = dex.species.get(set.species).id as string;
    const variants = priorsBySpecies.get(species) ?? [];
    variants.push(set);
    priorsBySpecies.set(species, variants);
  }
  const rating = (name: string) => {
    const species = dex.species.get(name);
    const cached = traits.get(species.id);
    if (cached) return cached;
    const sets = (priorsBySpecies.get(species.id) ?? []).filter(set => set.setWeight > 0);
    const mass = sets.reduce((sum, set) => sum + set.setWeight, 0);
    const result = (['atk', 'spa', 'spe'] as const).map(stat => {
      const base = species.baseStats[stat] / 200;
      return base + (mass ? sets.reduce((sum, set) => sum +
        set.setWeight * (set.evs?.[stat] ?? 0), 0) / mass / 100 : 0);
    });
    traits.set(species.id, result);
    return result;
  };
  return (battle: Battle, player: Player) => {
    const foe = player === 'p1' ? 'p2' : 'p1';
    // Use only the spectator channel for the other side, including its rounded HP.
    const rows = extractChannelMessages(battle.log.join('\n'), [0])[0]!;
    const preview: string[] = [];
    const visible = new Map<string, { species: string; hp: number; impaired: boolean }>();
    const slots = new Map<string, string>();
    for (const line of rows) {
      const [, event, actor, value, condition] = line.split('|');
      if (event === 'poke' && actor === foe && value) preview.push(value.split(',')[0]!);
      if (!actor?.startsWith(foe) || actor[3] !== ':') continue;
      const key = actor.slice(5);
      if ((event === 'switch' || event === 'drag' || event === 'replace') && value && condition) {
        if (event === 'replace') {
          const previous = slots.get(actor.slice(0, 3));
          if (previous !== undefined) visible.delete(previous);
        }
        slots.set(actor.slice(0, 3), key);
        visible.set(key, { species: value.split(',')[0]!, hp: 1, impaired: false });
      }
      const mon = visible.get(key);
      if (!mon) continue;
      if ((event === 'detailschange' || event === '-formechange') && value) mon.species = value.split(',')[0]!;
      if (event === 'faint') mon.hp = 0;
      if (event === '-status') mon.impaired = true;
      if (event === '-curestatus') mon.impaired = false;
      const bars = ['switch', 'drag', 'replace'].includes(event ?? '') ? condition :
        ['-damage', '-heal', '-sethp'].includes(event ?? '') ? value : undefined;
      const match = /^(\d+)\/(\d+)(?: (\w+))?/.exec(bars ?? '');
      if (match && Number(match[2]) > 0) {
        mon.hp = Number(match[1]) / Number(match[2]);
        mon.impaired = Boolean(match[3]);
      }
    }
    const own: OwnPokemon[] = battle[player].pokemon;
    const active = (battle[player].active as (OwnPokemon | null)[]).filter((mon): mon is OwnPokemon => Boolean(mon?.hp));
    const observed = [...visible.values()];
    const opponentActive = [...slots.values()].flatMap(key => {
      const mon = visible.get(key);
      return mon?.hp ? [mon] : [];
    });
    const mean = <T>(xs: T[], f: (x: T) => number) => xs.reduce((sum, x) => sum + f(x), 0) / Math.max(1, xs.length);
    return [
      Math.min(battle.turn, 30) / 30,
      mean(own, mon => mon.hp / mon.maxhp), mean(own, mon => Number(mon.hp > 0)),
      mean(own, mon => Number(Boolean(mon.status))),
      mean(active, mon => mon.hp / mon.maxhp), active.length / 2,
      ...(['atk', 'spa', 'spe'] as const).map(stat => mean(active, mon => mon.storedStats[stat] / 200)),
      ...(['atk', 'spa', 'spe'] as const).map(stat => mean(active, mon => mon.boosts[stat] / 6)),
      observed.length / 4, mean(observed, mon => mon.hp),
      observed.filter(mon => !mon.hp).length / 4, mean(observed, mon => Number(mon.impaired)),
      opponentActive.length / 2, mean(opponentActive, mon => mon.hp),
      ...[0, 1, 2].map(index => mean(opponentActive, mon => rating(mon.species)[index]!)),
      ...[0, 1, 2].map(index => mean(preview, species => rating(species)[index]!)),
      Number(Boolean(battle.field.pseudoWeather.trickroom)),
      Number(Boolean(battle[player].sideConditions.tailwind)),
      Number(Boolean(battle[foe].sideConditions.tailwind)),
    ];
  };
}

export type ValueNet = { schema: typeof valueSchema; hidden: number[][]; output: number[] };
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const affine = (weights: number[], x: number[]) => x.reduce((sum, value, i) => sum + value * weights[i + 1]!, weights[0]!);
export function predictValue(net: ValueNet, x: number[]) {
  if (net.schema !== valueSchema || net.hidden[0]?.length !== x.length + 1) throw new Error('Value encoder mismatch');
  return sigmoid(affine(net.output, net.hidden.map(weights => Math.tanh(affine(weights, x)))));
}

export function fitValueNet(rows: { x: number[]; y: number }[], draw: () => number, epochs: number, previous?: ValueNet): ValueNet {
  const width = rows[0]?.x.length;
  if (!width) throw new Error('No completed positions to train on');
  const init = (_: unknown, index: number) => index === 0 ? 0 : 0.2 * (draw() - 0.5);
  const net: ValueNet = previous ? structuredClone(previous) : { schema: valueSchema,
    hidden: Array.from({ length: 12 }, () => Array.from({ length: width + 1 }, init)),
    output: Array.from({ length: 13 }, init) };
  const order = rows.map((_, i) => i);
  if (previous) predictValue(net, rows[0]!.x);
  for (let epoch = 0; epoch < epochs; epoch++) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(draw() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    const rate = 0.015 / Math.sqrt(1 + epoch / 8);
    for (const index of order) {
      const { x, y } = rows[index]!;
      const hidden = net.hidden.map(weights => Math.tanh(affine(weights, x)));
      const error = sigmoid(affine(net.output, hidden)) - y;
      net.hidden.forEach((weights, i) => {
        const gradient = error * net.output[i + 1]! * (1 - hidden[i]! ** 2);
        weights[0] = weights[0]! - rate * gradient;
        x.forEach((v, j) => { weights[j + 1] = weights[j + 1]! - rate * (gradient * v + 0.001 * weights[j + 1]!); });
      });
      net.output[0] = net.output[0]! - rate * error;
      hidden.forEach((v, i) => {
        net.output[i + 1] = net.output[i + 1]! - rate * (error * v + 0.001 * net.output[i + 1]!);
      });
    }
  }
  return net;
}
