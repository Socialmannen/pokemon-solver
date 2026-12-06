import { Dex } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/dex.js';
import { formatid, other, start, type Set } from './coach';
import { ownRequest, readObservation } from './extension/protocol.mjs';

type Observation = ReturnType<typeof readObservation>;
const dex = Dex.forFormat(formatid);
const id = (value: string) => dex.toID(value);
const speciesOf = (details: string) => dex.species.get(details.split(',')[0]!);
const hp = (condition: string) => /^(\d+)\/\d+(?:[gyr])?(?: [a-z]+)?$/.exec(condition ?? '')?.[1];

export function preliminaryMoves(own: Set[], state: Observation, reason: string) {
  const { request } = state;
  if (request?.mode !== 'move' || request.active.length !== 2 ||
      request.side.pokemon.length !== 4 || request.side.pokemon.some(mon => mon.commanding || mon.reviving)) return null;

  // Verify the exact own set independently from the opponent hypotheses.
  const ownPreview = start(own, own, state.side, [1, 2, 3, 4]);
  const expected = ownRequest(ownPreview[state.side].activeRequest, state.side);
  const known = new Map(expected.side.pokemon.map(mon => [speciesOf(mon.details).id, mon]));
  for (const mon of request.side.pokemon) {
    const set = known.get(speciesOf(mon.details).id);
    if (!set || mon.baseAbility !== set.baseAbility || (mon.item && mon.item !== set.item) ||
        JSON.stringify(mon.stats) !== JSON.stringify(set.stats) || JSON.stringify(mon.moves) !== JSON.stringify(set.moves)) return null;
  }
  const active = request.side.pokemon.filter(mon => mon.active);
  if (active.length !== 2 || active.some(mon => !Number(hp(mon.condition)))) return null;

  const foe = other(state.side);
  const field = new Map<string, { details: string; ident: string }>();
  for (const row of state.events) {
    const [, event, ident, details] = row.split('|');
    const slot = /^(p[12][ab]): /.exec(ident ?? '')?.[1];
    if (['swap', '-transform'].includes(event!) || (event === '-start' && /typechange|typeadd/i.test(details ?? ''))) return null;
    if (!slot) continue;
    if (event === 'faint') field.delete(slot);
    if (['switch', 'drag', 'replace', 'detailschange', '-formechange'].includes(event!) && details) {
      field.set(slot, { details, ident: ident!.slice(5) });
    }
  }
  if (active.some((mon, index) => {
    const visible = field.get(state.side + (index === 0 ? 'a' : 'b'));
    return !visible || visible.ident !== mon.ident.slice(4) || speciesOf(visible.details).id !== speciesOf(mon.details).id;
  })) return null;
  const targets = ['a', 'b'].flatMap((slot, index) => {
    const visible = field.get(foe + slot);
    if (!visible) return [];
    const species = speciesOf(visible.details);
    return species.exists ? [{ species, index: index + 1 }] : [];
  });
  if (!targets.length || request.active.some(mon => !mon || !Array.isArray(mon.moves))) return null;

  const decisions = request.active.map((slot, slotIndex) => {
    const attacker = speciesOf(active[slotIndex]!.details);
    const choices = slot.moves.flatMap((move, index) => {
      const data = dex.moves.get(move.id);
      if (move.disabled !== false || !Number.isInteger(move.pp) || move.pp <= 0 ||
          !data.exists || data.category === 'Status' || !data.basePower || id(move.id) === 'fakeout') return [];
      const score = (target: typeof targets[number]) => dex.getImmunity(data.type, target.species)
        ? data.basePower * (attacker.types.includes(data.type) ? 1.5 : 1) *
          2 ** dex.getEffectiveness(data.type, target.species) * (data.accuracy === true ? 1 : data.accuracy / 100)
        : 0;
      const command = 'move ' + (index + 1);
      if (move.target === 'allAdjacentFoes') {
        return [{ protocol: command, label: data.name,
          score: targets.reduce((sum, target) => sum + score(target), 0) * (targets.length > 1 ? 0.75 : 1) }];
      }
      if (!['normal', 'adjacentFoe'].includes(move.target)) return [];
      return targets.map(target => ({ protocol: command + ' ' + target.index,
        label: data.name + ' → ' + target.species.name + ' (motståndarplats ' + target.index + ')', score: score(target) }));
    });
    return choices.filter(choice => choice.score > 0).sort((a, b) => b.score - a.score)[0];
  });
  if (decisions.some(choice => !choice)) return null;
  return { status: 'preliminary', phase: 'move', cutoff: state.cutoff, fallbackReason: reason,
    recommendation: { protocol: decisions.map(choice => choice!.protocol).join(', '),
      label: decisions.map(choice => choice!.label).join(' + ') } };
}
