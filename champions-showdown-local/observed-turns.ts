import { Battle, extractChannelMessages } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/battle.js';
import { PRNG } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/prng.js';
import { enumerateChoices } from '../champions-coach/src/choices';
import { publicProtocol } from './extension/protocol.mjs';

type Side = 'p1' | 'p2';
const players = ['p1', 'p2'] as const;
const slot = (ident?: string) => /^(p[12][ab]): /.exec(ident ?? '')?.[1];
const visible = (battle: Battle) => publicProtocol(extractChannelMessages(battle.log.join('\n'), [0])[0]);
const same = (left: string[], right: string[]) => left.length === right.length && left.every((line, i) => line === right[i]);

// Only replay a turn that exposes every executed choice, or a faint before its action.
// Switches, transformations and extra/called actions need a richer decoder.
export function observedTurns(events: string[], turn: number) {
  const openingEnd = events.indexOf('|turn|1') + 1;
  if (!openingEnd || turn < 1 || turn > 2) return null;
  const second = events.indexOf('|turn|2', openingEnd) + 1;
  const ends = second ? [second] : [];
  if (events.length > (second || openingEnd)) ends.push(events.length);
  let offset = openingEnd;
  const steps = [];
  for (const end of ends) {
    const lines = events.slice(offset, end);
    const moves = new Map<string, { name: string; target?: string }>();
    const fainted = new Set<string>();
    for (const line of lines) {
      const [, event, actor, move, target, ...tags] = line.split('|');
      const key = slot(actor);
      if (['switch', 'drag', 'replace', 'swap', 'cant', '-transform', '-formechange', '-mega'].includes(event ?? '')) return null;
      if (event === 'faint' && key) fainted.add(key);
      if (event !== 'move') continue;
      if (!key || !move || moves.has(key) || fainted.has(key) || tags.some(tag => tag.startsWith('[from]'))) return null;
      moves.set(key, { name: move, target: slot(target) });
    }
    if (players.some(side => ['a', 'b'].some(letter => !moves.has(side + letter) && !fainted.has(side + letter)))) return null;
    steps.push({ prefix: events.slice(0, end), moves, samples: lines.some(line => line.startsWith('|-damage|')) ? 16 : 4 });
    offset = end;
  }
  return { opening: events.slice(0, openingEnd), steps };
}

function choices(battle: Battle, side: Side, moves: NonNullable<ReturnType<typeof observedTurns>>['steps'][number]['moves']) {
  // Cached request slots supply move IDs. A target is interpreted relative to its actor.
  const names = battle[side].active.map(mon => mon?.getMoveRequestData().moves);
  return enumerateChoices(battle, side).filter(({ protocol }) => protocol.split(', ').every((action, index) => {
    const [, number, location] = /^move (\d+)(?: (-?\d+))?$/.exec(action) ?? [];
    if (!number) return false;
    const observed = moves.get(side + (index === 0 ? 'a' : 'b'));
    if (!observed) return true;
    if (names[index]?.[Number(number) - 1]?.id !== battle.dex.moves.get(observed.name).id) return false;
    if (!location) return true;
    const loc = Number(location);
    const targetSide = loc < 0 ? side : side === 'p1' ? 'p2' : 'p1';
    return observed.target === targetSide + (Math.abs(loc) === 1 ? 'a' : 'b');
  }));
}

export function continueFromOpening(battle: Battle, trace: NonNullable<ReturnType<typeof observedTurns>>, deadline: number) {
  if (!same(visible(battle), trace.opening)) return [];
  let states = [battle];
  for (const step of trace.steps) {
    const next = new Map<string, Battle>();
    for (const state of states) {
      if (players.some(side => state[side].requestState !== 'move')) continue;
      const p1 = choices(state, 'p1', step.moves);
      const p2 = choices(state, 'p2', step.moves);
      const from = state.toJSON();
      for (const a of p1) for (const b of p2) for (let sample = 0; sample < step.samples; sample++) {
        if (performance.now() >= deadline) return null;
        const copy = Battle.fromJSON(structuredClone(from));
        // Reproducible outcome samples; no reconstruction of the server's RNG seed.
        copy.prng = new PRNG([317 + sample * 2191, 1419 + sample * 131, 97 + sample * 2731, 4051 + sample * 1013]);
        if (!copy.choose('p1', a.protocol) || !copy.choose('p2', b.protocol) || !same(visible(copy), step.prefix)) continue;
        const snapshot = copy.toJSON();
        const { prng: _rng, log: _log, inputLog: _inputs, ...stateData } = snapshot;
        const key = JSON.stringify(stateData);
        if (!next.has(key)) next.set(key, copy);
        if (next.size > 12) return null;
      }
    }
    states = [...next.values()];
  }
  return states;
}
