import type { Battle } from 'pokemon-showdown';
import type { Player } from '../src/choices';
import type { Choice } from '../src/simulator';
import { predictValue, type ValueNet } from '../src/value-net';

export type LeaguePolicy = { value: ValueNet; actor: number[] };
export type Transition = { x: number[]; gradient: number[]; baseline: number };
export const actorWidth = 24;

function actionFeatures(battle: Battle, side: Player, choice: Choice, x: number[]) {
  const v = Array<number>(actorWidth).fill(0);
  for (const [slot, action] of choice.protocol.split(', ').entries()) {
    const [command, index, loc] = action.split(' ');
    const mon = battle[side].active[slot];
    if (command === 'switch') {
      const reserve = battle[side].pokemon[Number(index) - 1];
      v[0]! += 1;
      v[1]! += reserve.hp / reserve.maxhp;
      v[2]! += reserve.storedStats.spe / 200;
      v[3]! += mon ? mon.hp / mon.maxhp : 0;
    }
    if (command !== 'move' || !mon) continue;
    const requested = mon.getMoveRequestData().moves[Number(index) - 1];
    if (!requested) continue;
    const move = battle.dex.moves.get(requested.id);
    const powered = move.category !== 'Status';
    const physical = move.category === 'Physical';
    const power = Number.isFinite(move.basePower) ? move.basePower / 150 : 0;
    v[4]! += Number(action.endsWith(' mega'));
    v[5]! += power;
    v[6]! += power * Number(mon.hasType(move.type));
    v[7]! += power * (physical ? mon.storedStats.atk : mon.storedStats.spa) / 200;
    v[8]! += Number(!powered);
    v[9]! += Number(Boolean(move.stallingMove));
    v[10]! += Number(Boolean(move.sideCondition || move.pseudoWeather));
    v[11]! += Number(Boolean(move.priority > 0));
    v[12]! += Number(move.target === 'allAdjacent' || move.target === 'allAdjacentFoes');
    v[13]! += Number(powered && Number(loc) < 0);
    v[14]! += Number(Boolean(move.recoil));
    v[15]! += Number(Boolean(move.selfSwitch));
    v[16]! += Number(Boolean(move.boosts || move.self?.boosts));
    v[17]! += Number(Boolean(move.status || move.volatileStatus));
    v[18]! += power * (typeof move.accuracy === 'number' ? move.accuracy / 100 : 1);
    v[19]! += power * x[17]!; // Public average HP of active opponents.
    v[20]! += power * x[24]!; // Active Trick Room.
    v[21]! += Number(!powered) * (1 - mon.hp / mon.maxhp);
    v[22]! += Number(move.id === 'fakeout' && !mon.activeMoveActions);
    v[23]! += Number(Boolean(move.heal || move.drain));
  }
  return v;
}

export function chooseLeagueMove(battle: Battle, side: Player, choices: Choice[], x: number[],
  model: LeaguePolicy, draw: number, shortlistSize = 0) {
  const features = choices.map(choice => actionFeatures(battle, side, choice, x));
  const logits = choices.map((choice, i) => Math.log(choice.weight) - (choice.policyPenalty ?? 0) +
    features[i]!.reduce((sum, value, j) => sum + value * model.actor[j]!, 0));
  if (!logits.length || !logits.every(Number.isFinite)) {
    const index = logits.findIndex(value => !Number.isFinite(value));
    throw new Error('Invalid league logits for ' + side + ' turn ' + battle.turn + ' ' +
      JSON.stringify({ protocol: choices[index]?.protocol, features: features[index], width: model.actor.length }));
  }
  const max = Math.max(...logits);
  const weights = logits.map(logit => Math.exp(logit - max));
  const mass = weights.reduce((sum, weight) => sum + weight, 0);
  let selected = weights.length - 1;
  for (const [i, weight] of weights.entries()) {
    draw -= weight / mass;
    if (draw < 0) { selected = i; break; }
  }
  const gradient = features[selected]!.map((value, j) =>
    value - features.reduce((sum, vector, i) => sum + vector[j]! * weights[i]! / mass, 0));
  const protocol = choices[selected]!.protocol;
  const shortlist = shortlistSize ? [protocol, ...choices.map((choice, i) => ({ choice, logit: logits[i]! }))
    .sort((a, b) => b.logit - a.logit || a.choice.protocol.localeCompare(b.choice.protocol))
    .map(row => row.choice.protocol).filter(other => other !== protocol)].slice(0, shortlistSize) : [];
  return { protocol, shortlist, transition: { x, gradient, baseline: predictValue(model.value, x) } };
}
