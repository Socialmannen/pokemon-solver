import { Dex, PRNG, TeamValidator } from 'pokemon-showdown';
import usageSnapshot from './reg-md-usage.json';
import type { PokemonSetProfile } from '../src/types';
import type { TeammateCounts } from '../src/smogon-priors';
import { teammateAffinity } from './team-affinity';

export type Entry = PokemonSetProfile & { id: string; usage: number; setWeight: number; level: number };
export const formatid = 'gen9championsvgc2026regmd';
const dex = Dex.forFormat(formatid);
const id = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

export function pick<T>(items: T[], weight: (item: T) => number, rng: PRNG): T {
  let roll = rng.random() * items.reduce((sum, item) => sum + weight(item), 0);
  for (const item of items) {
    roll -= weight(item);
    if (roll < 0) return item;
  }
  return items[items.length - 1]!;
}

type Form = {
  key: string; name: string; base: string; usage: number;
  abilities: string[]; items: string[]; moves: string[];
};
type Template = { form: Form; fallback: Entry };

export function makeTrainingPool(known: Entry[], observed: Entry[] = [], smogonUsage?: Record<string, number>, teammates?: TeammateCounts) {
  const validator = new TeamValidator(formatid);
  const knownVariants = new Map<string, Entry[]>();
  for (const entry of known) {
    const key = id(entry.species);
    knownVariants.set(key, [...knownVariants.get(key) ?? [], entry]);
  }
  const observedVariants = new Map<string, Entry[]>();
  for (const entry of observed) {
    const key = id(entry.species);
    observedVariants.set(key, [...observedVariants.get(key) ?? [], entry]);
  }
  const weights = new Map(Object.entries(smogonUsage ?? usageSnapshot.usage).map(([name, value]) => [id(name), value]));
  const affinity = smogonUsage && teammates ? teammateAffinity(smogonUsage, teammates) : undefined;
  const templates: Template[] = [];
  const skipped: Record<string, string> = {};
  const fallbackRng = new PRNG([122, 287, 416, 527]);
  const popularItemOptions = ['', 'Sitrus Berry', 'Focus Sash', 'Leftovers', 'Life Orb', 'Covert Cloak', 'Clear Amulet'];

  function generate(form: Form, rng: PRNG, attempts: number): Entry | undefined {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const remaining = [...form.moves];
      const moves: string[] = [];
      while (moves.length < 4 && remaining.length) {
        const chosen = pick(remaining, move => {
          const info = dex.moves.get(move);
          return info.category === 'Status' ? (move === 'protect' ? 8 : 1) : 1 + (info.basePower ?? 0) / 25;
        }, rng);
        remaining.splice(remaining.indexOf(chosen), 1);
        moves.push(chosen);
      }
      const offensive = rng.random() < 0.5 ? 'atk' : 'spa';
      const secondary = rng.random() < 0.6 ? 'spe' : 'hp';
      const entry: Entry = {
        id: 'generated-' + form.key,
        species: form.name, moves: moves as Entry['moves'],
        ability: pick(form.abilities, () => 1, rng),
        item: pick(form.items, item => item === '' ? 7 : 1, rng),
        nature: pick(['Hardy', 'Jolly', 'Timid', 'Modest', 'Adamant', 'Quiet', 'Brave'], () => 1, rng),
        evs: { [offensive]: 32, [secondary]: 32, [secondary === 'spe' ? 'hp' : 'def']: 2 },
        usage: form.usage, setWeight: 1, level: 50,
      };
      if (!validator.validateSet(structuredClone(entry), {})) return entry;
    }
  }

  for (const species of dex.species.all()) {
    if (species.isNonstandard || (species.battleOnly && (smogonUsage || !species.requiredItems?.length))) continue;
    const battleBase = species.battleOnly;
    const movePool = dex.species.getMovePool(species.id);
    if (typeof battleBase === 'string') {
      for (const move of dex.species.getMovePool(id(battleBase))) movePool.add(move);
    }
    const moves = [...movePool].filter(move => dex.moves.get(move).exists && !dex.moves.get(move).isNonstandard);
    const form: Form = {
      key: species.id, name: species.name, base: id(species.baseSpecies),
      usage: weights.get(species.id) ?? 0.35,
      abilities: [...new Set(Object.values(species.abilities) as string[])],
      items: species.requiredItems?.length ? species.requiredItems : popularItemOptions,
      moves,
    };
    const existing = observedVariants.get(form.key)?.[0] ?? knownVariants.get(form.key)?.[0];
    const fallback = moves.length && form.abilities.length ? generate(form, fallbackRng, 32) : undefined;
    if (fallback || existing) templates.push({ form, fallback: fallback ?? existing! });
    else skipped[species.name] = moves.length ? 'no valid generated set after 32 attempts' : 'no available moves';
  }

  function drawTeam(rng: PRNG, include: (baseSpecies: string) => boolean = () => true): Entry[] {
    const eligible = templates.filter(template => include(template.form.base));
    if (new Set(eligible.map(template => template.form.base)).size < 6) throw new Error('Fewer than six eligible training species');
    for (let attempt = 0; attempt < 100; attempt++) {
      let available = [...eligible];
      const selected: Entry[] = [];
      const items = new Set<string>();
      while (selected.length < 6) {
        const partners = affinity ? selected.map(set => id(set.species)) : [];
        const template = pick(available, item => item.form.usage * (affinity?.(item.form.key, partners) ?? 1), rng);
        const { form, fallback } = template;
        available = available.filter(item => item.form.base !== form.base);
        const empirical = observedVariants.get(form.key);
        if (empirical) {
          const compatible = empirical.filter(set => !set.item || !items.has(id(set.item)));
          if (!compatible.length) break;
          const entry = structuredClone(pick(compatible, set => set.setWeight, rng));
          if (entry.item) items.add(id(entry.item));
          selected.push(entry);
          continue;
        }
        const variants = knownVariants.get(form.key);
        const candidate = variants && rng.random() < 0.25
          ? pick(variants, item => item.setWeight, rng) : generate(form, rng, 6) ?? fallback;
        const entry = structuredClone(candidate);
        if (entry.item && items.has(id(entry.item))) {
          if (form.items.includes('')) entry.item = '';
          else break;
        }
        if (entry.item) items.add(id(entry.item));
        selected.push(entry);
      }
      if (selected.length === 6 && !validator.validateTeam(selected)) return selected;
    }
    throw new Error('Unable to build legal team from generated catalog');
  }

  function inferRoster(roster: string[], rng: PRNG): Entry[] {
    const usedItems = new Set<string>();
    return roster.map(name => {
      const template = templates.find(candidate => candidate.form.key === id(name));
      if (!template) throw new Error('No legal set hypothesis for visible species ' + name);
      const variants = knownVariants.get(template.form.key);
      const entry = structuredClone(variants && rng.random() < 0.25 ? pick(variants, set => set.setWeight, rng) :
        generate(template.form, rng, 6) ?? template.fallback);
      if (entry.item && usedItems.has(id(entry.item)) && !template.form.items.includes('')) {
        throw new Error('Conflicting mandatory items in inferred team');
      }
      if (entry.item && usedItems.has(id(entry.item))) entry.item = '';
      if (entry.item) usedItems.add(id(entry.item));
      return entry;
    });
  }

  return {
    drawTeam,
    inferRoster,
    metadata: {
      source: smogonUsage ? 'Smogon usage' : usageSnapshot.source, date: smogonUsage ? undefined : usageSnapshot.date,
      games: smogonUsage ? undefined : usageSnapshot.games,
      usageWeights: weights.size, matchedUsageWeights: templates.filter(({ form }) => weights.has(form.key)).length,
      forms: templates.length, distinctMoves: new Set(templates.flatMap(x => x.form.moves)).size,
      skipped, unlistedUsageWeight: 0.35,
      setBasis: 'legal generated sets with modeled distributions and existing fixture variants',
    },
  };
}
