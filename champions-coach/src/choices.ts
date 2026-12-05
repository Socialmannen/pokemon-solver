import type { Battle } from 'pokemon-showdown';
import type { Choice } from './simulator';

export type Player = 'p1' | 'p2';
export const otherSide = (player: Player): Player => player === 'p1' ? 'p2' : 'p1';

type RequestedMove = { id: string; move: string; target: string; disabled?: boolean | string };

export function enumerateChoices(battle: Battle, player: Player): Choice[] {
  const side = battle[player];
  if (side.requestState !== 'move') throw new Error('Expected a Showdown move request for ' + player);
  const foe = battle[otherSide(player)];
  const slots: Choice[][] = side.active.map((pokemon: any, slot: number) => {
    if (!pokemon || pokemon.fainted || pokemon.volatiles.commanding) {
      return [{ id: 'Pass', protocol: 'pass', weight: 1 }];
    }
    const moves: RequestedMove[] = pokemon.getMoveRequestData().moves;
    const legal = moves.flatMap((move, index) => {
      if (move.disabled) return [];
      const protocol = 'move ' + (index + 1);
      const moveType = battle.dex.moves.get(move.id).category;
      if (!battle.actions.targetTypeChoices(move.target)) {
        const weight = moveType === 'Status' ? 1 : 4;
        return [{ id: move.move, protocol, weight }];
      }
      const targets = [
        ...foe.active.map((target: any, i: number) => ({ target, loc: i + 1 })),
        ...side.active.map((target: any, i: number) => ({ target, loc: -i - 1 })),
      ].filter(({ target, loc }) => target && !target.fainted && battle.validTargetLoc(loc, pokemon, move.target));
      if (!targets.length) return [];
      return targets.map(({ target, loc }) => ({
        id: move.move + ' → ' + target.name + ' (' + loc + ')',
        protocol: protocol + ' ' + loc,
        weight: (loc > 0 && moveType !== 'Status' ? 4 : 1) / targets.length,
      }));
    });
    if (!legal.length && (pokemon.getLockedMove() || !moves.some(move => !move.disabled))) {
      return [{ id: 'Forced move in slot ' + (slot + 1), protocol: 'default', weight: 1 }];
    }
    return legal;
  });
  const result: Choice[] = [];
  for (const first of slots[0] ?? []) {
    for (const second of slots[1] ?? []) {
      const pair = {
        id: first.id + ' + ' + second.id,
        protocol: first.protocol + ', ' + second.protocol,
        weight: first.weight * second.weight,
      };
      if (side.choose(pair.protocol) && side.isChoiceDone()) result.push(pair);
    }
  }
  side.clearChoice();
  return result;
}

export function sampleChoice(choices: Choice[], fraction: number, uniform: boolean): Choice {
  if (!choices.length) throw new Error('Showdown has no supported move pair');
  let draw = fraction * choices.reduce((sum, choice) => sum + (uniform ? 1 : choice.weight), 0);
  for (const choice of choices) {
    draw -= uniform ? 1 : choice.weight;
    if (draw < 0) return choice;
  }
  return choices[choices.length - 1]!;
}

