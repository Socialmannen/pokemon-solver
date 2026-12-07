import { Dex } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/dex.js';
import { TeamValidator } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/team-validator.js';
import { formatid, other, type Model, type Set } from './coach';
import { readObservation } from './extension/protocol.mjs';
import { readOpponentSheet } from './training-profile';
import { observedMega } from './observed-turns';

type Observation = ReturnType<typeof readObservation>;
type AttackStat = 'atk' | 'spa';
const dex = Dex.forFormat(formatid);
const validator = new TeamValidator(formatid);
const id = (value: string) => dex.toID(value);
const stats = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const;

function damageEvidence(state: Observation) {
  const foe = other(state.side);
  const actorSpecies = new Map<string, string>();
  const hits = new Map<string, AttackStat>();
  const lifeOrb = new Set<string>();
  const megaItems = new Map<string, string>();
  let attack: { species: string; stat: AttackStat } | undefined;
  for (const [index, line] of state.events.entries()) {
    const [, event, actor, value, ...tags] = line.split('|');
    if (['switch', 'drag', 'replace', 'detailschange', '-formechange'].includes(event!) && actor && value) {
      attack = undefined;
      if (actor.startsWith(foe)) {
        const mega = observedMega(line, state.events[index + 1]);
        const form = dex.species.get(value.split(',')[0]!);
        const species = id(mega?.base ?? (form.isMega && megaItems.has(id(form.baseSpecies)) ? form.baseSpecies : form.name));
        if (species) actorSpecies.set(actor, species);
        else actorSpecies.delete(actor);
        if (mega) megaItems.set(species, mega.item);
      }
    }
    if (event === '-transform' && actor) actorSpecies.delete(actor);
    if (event === 'swap') actorSpecies.clear();
    if (event === 'turn' || event === 'cant' || event === '-transform' || event === 'swap') attack = undefined;
    if (event === 'move') {
      attack = undefined;
      const species = actorSpecies.get(actor ?? '');
      const move = dex.moves.get(value ?? '');
      if (species && move.exists && move.category !== 'Status' && move.basePower > 0 &&
          !move.overrideOffensiveStat && !move.overrideOffensivePokemon &&
          !tags.some(tag => tag.startsWith('[from]'))) {
        attack = { species, stat: move.category === 'Physical' ? 'atk' : 'spa' };
      }
    }
    if (attack && event === '-damage' && actor?.startsWith(state.side) &&
        !tags.some(tag => tag.startsWith('[from]'))) {
      // Reinsert so the most recent direct hits are tried first.
      hits.delete(attack.species);
      hits.set(attack.species, attack.stat);
    }
    if (event === '-damage' && tags.includes('[from] item: Life Orb')) {
      const species = actorSpecies.get(actor ?? '');
      if (species) lifeOrb.add(species);
    }
  }
  return { hits: [...hits].reverse(), lifeOrb, megaItems };
}

function strongerSet(set: Set, stat: AttackStat, amount: number, nature: string): Set {
  const evs = { ...set.evs, [stat]: amount };
  let excess = stats.reduce((sum, key) => sum + (evs[key] ?? 0), 0) - 66;
  // Keep the starting Speed where possible. Changes must replay turn order too.
  for (const key of stats.filter(key => key !== stat)) {
    if (excess <= 0) break;
    const removed = Math.min(evs[key] ?? 0, excess);
    evs[key] = (evs[key] ?? 0) - removed;
    excess -= removed;
  }
  return { ...set, evs, nature };
}

export function damageHypotheses(model: Model, state: Observation): Model | null {
  const { hits, lifeOrb, megaItems } = damageEvidence(state);
  if (!hits.length) return null;
  const sheet = new Map(readOpponentSheet(state)?.map(set => [id(set.species), set]));
  const hypotheses: Model['hypotheses'] = [];
  const seen = new Set<string>();
  for (const [species, stat] of hits) {
    const revealed = sheet.get(species);
    for (const hypothesis of model.hypotheses.slice(0, 3)) {
      const original = hypothesis.opponent.find(set => id(set.species) === species);
      if (!original) continue;
      const boostingNature = revealed?.nature || (stat === 'atk' ? 'Adamant' : 'Modest');
      const megaItem = megaItems.get(species);
      const items = revealed ? [revealed.item ?? ''] : megaItem ? [megaItem] : lifeOrb.has(species) ? ['Life Orb'] :
        [...new Set([stat === 'atk' ? 'Choice Band' : 'Choice Specs', original.item ?? '', 'Life Orb'])];
      const alternatives = items.flatMap(item => {
        const base = { ...original, item };
        return [
          base,
          strongerSet(base, stat, 32, boostingNature),
          strongerSet(base, stat, 32, original.nature ?? boostingNature),
          strongerSet(base, stat, 16, boostingNature),
          strongerSet(base, stat, 32, revealed?.nature || (stat === 'atk' ? 'Brave' : 'Quiet')),
        ];
      });
      for (const alternative of alternatives) {
        if (hypotheses.length === 12) break;
        const opponent = hypothesis.opponent.map(set => set === original ? alternative : set);
        const key = JSON.stringify(opponent.map(set => [id(set.species), id(set.item ?? ''), id(set.nature ?? ''),
          id(set.ability ?? ''), set.moves, stats.map(stat => set.evs?.[stat] ?? 0)]));
        if (seen.has(key) || JSON.stringify(original) === JSON.stringify(alternative) ||
            validator.validateTeam(structuredClone(opponent))?.length) continue;
        seen.add(key);
        hypotheses.push({ id: 'damage-' + hypotheses.length, weight: hypothesis.weight, opponent });
      }
    }
  }
  return hypotheses.length ? { ...model, hypotheses } : null;
}
