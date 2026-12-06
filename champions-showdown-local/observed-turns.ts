import { Battle, extractChannelMessages } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/battle.js';
import { PRNG } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/prng.js';
import { enumerateChoices, enumerateReplacements } from '../champions-coach/src/choices';
import { publicProtocol } from './extension/protocol.mjs';

type Side = 'p1' | 'p2';
const players = ['p1', 'p2'] as const;
const slot = (ident?: string) => /^(p[12][ab]): /.exec(ident ?? '')?.[1];
const at = (side: Side, index: number) => side + (index === 0 ? 'a' : 'b');
const visible = (battle: Battle) => publicProtocol(extractChannelMessages(battle.log.join('\n'), [0])[0]);
const matchesPrefix = (events: string[], prefix: string[]) =>
  prefix.length <= events.length && prefix.every((line, i) => line === events[i]);
const unsupported = new Set(['drag', 'replace', 'swap', '-transform', '-formechange', '-mega', 'detailschange']);

export function openingPrefix(events: string[]) {
  const end = events.indexOf('|turn|1');
  return end < 0 ? null : events.slice(0, end + 1);
}

function turnEvidence(lines: string[]) {
  const moves = new Map<string, { name: string; target?: string }>();
  const entrants = new Map<string, { species: string; name: string }>();
  const interrupted = new Set<string>();
  for (const line of lines) {
    const [, event, actor, data, target, ...tags] = line.split('|');
    const key = slot(actor);
    if (unsupported.has(event ?? '')) return null;
    if (event === 'switch' && key && actor && data && moves.size === 0 && !entrants.has(key)) {
      entrants.set(key, { species: data.split(',')[0]!, name: actor.slice(5) });
    }
    if (event === 'cant' && (!key || data !== 'flinch' || moves.has(key))) return null;
    if ((event === 'faint' || event === 'cant') && key) interrupted.add(key);
    if (event !== 'move') continue;
    if (!key || !data || moves.has(key) || interrupted.has(key) || tags.some(tag => tag.startsWith('[from]'))) return null;
    moves.set(key, { name: data, target: slot(target) });
  }
  return { moves, entrants, interrupted, samples: lines.some(line => line.startsWith('|-damage|')) ? 16 : 4 };
}

function targetSlot(side: Side, location: number) {
  const targetSide = location < 0 ? side : side === 'p1' ? 'p2' : 'p1';
  return at(targetSide, Math.abs(location) - 1);
}

function historicalChoices(battle: Battle, side: Side, evidence: NonNullable<ReturnType<typeof turnEvidence>>) {
  const team = battle[side];
  if (!team.requestState) return [''];
  const matchesSwitch = (action: string, key: string) => {
    const match = /^switch (\d+)$/.exec(action);
    const expected = evidence.entrants.get(key);
    const mon = match && team.pokemon[Number(match[1]) - 1];
    return Boolean(expected && mon && mon.species.name === expected.species && mon.name === expected.name);
  };
  if (team.requestState === 'switch') {
    return enumerateReplacements(battle, side).map(choice => choice.protocol).filter(protocol =>
      protocol.split(', ').every((action, i) => action === 'pass' || matchesSwitch(action, at(side, i))));
  }
  if (team.requestState !== 'move') return [];
  const names = team.active.map(mon => mon?.getMoveRequestData().moves);
  return enumerateChoices(battle, side, false, evidence.entrants.size > 0).map(choice => choice.protocol)
    .filter(protocol => protocol.split(', ').every((action, i) => {
      const key = at(side, i);
      if (evidence.entrants.has(key)) return matchesSwitch(action, key);
      const mon = team.active[i];
      if (!mon || mon.fainted) return action === 'pass';
      const [, number, location] = /^move (\d+)(?: (-?\d+))?$/.exec(action) ?? [];
      if (!number) return false;
      const observed = evidence.moves.get(key);
      if (!observed) return evidence.interrupted.has(key);
      return names[i]?.[Number(number) - 1]?.id === battle.dex.moves.get(observed.name).id &&
        (!location || observed.target === targetSlot(side, Number(location)));
    }));
}

export function continueFromObservation(battle: Battle, events: string[], deadline: number) {
  const initial = visible(battle);
  if (!matchesPrefix(events, initial)) return [];
  const pending = new Map([[initial.length, new Map([['initial', battle]])]]);
  while (pending.size) {
    const offset = Math.min(...pending.keys());
    const states = pending.get(offset)!;
    if (offset === events.length) return [...states.values()];
    pending.delete(offset);
    const nextTurn = events.findIndex((line, i) => i >= offset && line.startsWith('|turn|'));
    const evidence = turnEvidence(events.slice(offset, nextTurn < 0 ? undefined : nextTurn + 1));
    if (!evidence) continue;
    for (const state of states.values()) {
      const p1 = historicalChoices(state, 'p1', evidence);
      const p2 = historicalChoices(state, 'p2', evidence);
      const from = state.toJSON();
      for (const a of p1) for (const b of p2) for (let sample = 0; sample < evidence.samples; sample++) {
        if (performance.now() >= deadline) return null;
        const copy = Battle.fromJSON(structuredClone(from));
        // Sample outcomes locally. The match RNG seed is unavailable to the coach.
        copy.prng = new PRNG([317 + sample * 2191, 1419 + sample * 131, 97 + sample * 2731, 4051 + sample * 1013]);
        if ((!a && !b) || (a && !copy.choose('p1', a)) || (b && !copy.choose('p2', b))) continue;
        const projected = visible(copy);
        if (projected.length <= offset || !matchesPrefix(events, projected)) continue;
        const { prng: _rng, log: _log, inputLog: _inputs, ...stateData } = copy.toJSON();
        const key = JSON.stringify(stateData);
        const branch = pending.get(projected.length) ?? new Map<string, Battle>();
        if (!branch.has(key)) branch.set(key, copy);
        if (branch.size > 12) return null;
        pending.set(projected.length, branch);
      }
    }
  }
  return [];
}
