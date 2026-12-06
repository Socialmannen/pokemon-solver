import type { Battle } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/battle.js';
import type { Side } from './coach';

const bypassesGhostImmunity = ['scrappy', 'mindseye', 'aerilate', 'galvanize', 'pixilate', 'refrigerate'];

export function wastesFakeOutOnGhost(battle: Battle, side: Side, protocol: string): boolean {
  return protocol.split(', ').some((action, index) => {
    const [, move, position, mega] = /^move (\d+) ([12])(?: (mega))?$/.exec(action) ?? [];
    if (!move || !position) return false;
    const attacker = battle[side].active[index];
    const target = battle[side === 'p1' ? 'p2' : 'p1'].active[Number(position) - 1];
    if (!attacker || !target || attacker.getMoveRequestData().moves[Number(move) - 1]?.id !== 'fakeout') return false;
    const megaAbility = mega && typeof attacker.canMegaEvo === 'string'
      ? battle.dex.toID(battle.dex.species.get(attacker.canMegaEvo).abilities[0]) : '';
    const targetCanLoseGhost = typeof target.canMegaEvo === 'string' &&
      !battle.dex.species.get(target.canMegaEvo).types.includes('Ghost');
    return target.hasType('Ghost') && !target.hasItem('ringtarget') &&
      !targetCanLoseGhost && !target.volatiles.foresight && !target.volatiles.odorsleuth &&
      !attacker.volatiles.electrify && !battle.field.pseudoWeather.iondeluge &&
      !(mega ? !megaAbility || bypassesGhostImmunity.includes(megaAbility) : attacker.hasAbility(bypassesGhostImmunity));
  });
}
