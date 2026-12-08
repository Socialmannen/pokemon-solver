import { Dex, type Battle } from 'pokemon-showdown';
import { extractChannelMessages } from 'pokemon-showdown/dist/sim/battle.js';
import type { Player } from './choices';
import type { SmogonSet } from './smogon-priors';

export const eliteSchema = 'reg-md-relational/1';
export const tokenFields = 8;
export const scalars = 18;
export const buckets = 32768;
const dex = Dex.forFormat('gen9championsvgc2026regmd');
const stats = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const;
const id = (value: string) => dex.toID(value) as string;
const statVector = (record?: Record<string, number>, scale = 200) =>
  stats.map(stat => (record?.[stat] ?? 0) / scale);

type Token = { cat: number[]; num: number[] };
function token(kind: string, attrs: string[] = [], values: number[] = []): Token {
  return {
    cat: Array.from({ length: tokenFields }, (_, i) => {
      const key = i === 0 ? kind : attrs[i - 1];
      if (!key) return 0;
      let hash = 2166136261;
      for (const char of key) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
      return 1 + (hash >>> 0) % (buckets - 1);
    }),
    num: Array.from({ length: scalars }, (_, i) => values[i] ?? 0),
  };
}
const tagged = (kind: string, value: string | undefined) => value ? kind + ':' + id(value) : '';
function moveToken(move: string, slot: string, pp?: number, maxpp?: number, disabled = false, weight = 1) {
  const data = dex.moves.get(move);
  return token('move', [slot, tagged('move', move), tagged('type', data.type), tagged('category', data.category),
    tagged('target', data.target)], [data.basePower / 200 || 0, data.accuracy === true ? 1 : (data.accuracy || 0) / 100,
    data.priority / 7 || 0, pp === undefined ? -1 : pp / Math.max(1, maxpp ?? pp), Number(disabled), weight]);
}

type Seen = {
  key: string; species: string; base: string; hp?: [number, number]; status?: string; faint?: boolean;
  statusKnown?: boolean; ability?: string; item?: string; consumed?: boolean; moves: Set<string>;
  boosts: Record<string, number>; effects: Set<string>; types?: string[];
};
const knownEvents = new Set([
  'switch', 'drag', 'replace', 'detailschange', '-formechange', '-mega', 'move', 'faint', '-damage', '-heal', '-sethp',
  '-status', '-curestatus', '-boost', '-unboost', '-setboost', '-clearboost', '-clearallboost', '-swapboost',
  '-copyboost', '-clearnegativeboost', '-invertboost', '-ability', '-endability', '-item', '-enditem', '-weather',
  '-fieldstart', '-fieldend', '-sidestart', '-sideend', '-start', '-end', '-activate', '-miss', '-fail', '-crit',
  '-immune', 'cant', '-singleturn', '-singlemove', '-supereffective', '-resisted',
]);

function observed(log: readonly string[], player: Player) {
  const opponent = player === 'p1' ? 'p2' : 'p1';
  const lines = extractChannelMessages(log.join('\n'), [0])[0]!;
  const preview: string[] = [];
  const mons = new Map<string, Seen>();
  const slots = new Map<string, string>();
  const field = new Map<string, number>();
  const history: Token[] = [];
  let turn = 0;
  const last = (actor: string) => mons.get(actor.slice(5));
  for (const line of lines) {
    const [, event, subject = '', value = '', detail = '', ...extra] = line.split('|');
    const tags = [detail, ...extra];
    const sourced = tags.some(tag => tag.startsWith('[from]'));
    if (event === 'turn') turn = Number(subject) || turn;
    if (event === 'poke' && subject === opponent) preview.push(value.split(',')[0]!);
    if (!event || !knownEvents.has(event)) continue;
    const position = subject.slice(0, 3);
    const foe = subject.startsWith(opponent) && subject[3] === ':';
    const effect = id(value.replace(/^(?:move|ability|item): /, ''));
    const fieldSide = subject.startsWith(player) ? 'own' : subject.startsWith(opponent) ? 'foe' : 'field';
    if (event === '-weather') {
      if (!tags.includes('[upkeep]')) {
        for (const name of field.keys()) if (name.startsWith('weather:')) field.delete(name);
        if (id(subject) !== 'none') field.set('weather:' + id(subject), turn);
      }
    }
    if (event === '-fieldstart') field.set('field:' + id(subject.replace(/^move: /, '')), turn);
    if (event === '-fieldend') field.delete('field:' + id(subject.replace(/^move: /, '')));
    if (event === '-sidestart') field.set(fieldSide + ':' + effect, turn);
    if (event === '-sideend') field.delete(fieldSide + ':' + effect);
    const ref = (text: string) => /^(p[12])([ab]):/.test(text)
      ? (text.startsWith(player) ? 'own:' : 'foe:') + text[2] : '';
    const entityValue = ['switch', 'drag', 'replace', 'detailschange', '-formechange', 'move',
      '-ability', '-endability', '-item', '-enditem', '-status', '-curestatus', '-start', '-end', '-activate',
      '-weather', '-fieldstart', '-fieldend', '-sidestart', '-sideend', '-boost', '-unboost', '-setboost',
      '-singleturn', '-singlemove'].includes(event);
    history.push(token('history', [tagged('event', event), ref(subject) || fieldSide,
      entityValue ? tagged('event-value', event.startsWith('-weather') || event.startsWith('-field') ? subject : value.split(',')[0]) : '',
      ref(detail)], [turn / 30]));
    if (event === '-clearallboost') for (const mon of mons.values()) mon.boosts = {};
    if (!foe) continue;
    if (['switch', 'drag', 'replace'].includes(event)) {
      const key = subject.slice(5);
      const old = last(subject);
      if (event === 'replace') mons.delete(slots.get(position) ?? '');
      const species = value.split(',')[0]!;
      const base = dex.species.get(species).baseSpecies;
      mons.set(key, { key, species, base, item: old?.item, consumed: old?.consumed, ability: old?.ability,
        moves: old?.moves ?? new Set(), boosts: {}, effects: new Set() });
      slots.set(position, key);
    }
    const mon = last(subject);
    if (!mon) continue;
    if (event === 'detailschange' || event === '-formechange') {
      mon.species = value.split(',')[0]!;
      mon.ability = undefined;
      mon.types = undefined;
    }
    if (event === 'move' && !sourced && !mon.effects.has('transform')) mon.moves.add(value);
    if (event === '-ability') mon.ability = effect;
    if (event === '-activate' && value.startsWith('ability:')) {
      mon.ability ??= effect;
      mon.effects.add(effect);
    }
    if (event === '-item' || event === '-enditem') {
      mon.item = effect;
      mon.consumed = event === '-enditem';
    }
    if (event === 'faint') {
      mon.faint = true;
      mon.hp = [0, 0];
    }
    if (event === '-status' || event === '-curestatus') {
      mon.status = event === '-status' ? value : undefined;
      mon.statusKnown = true;
    }
    if (event === '-boost' || event === '-unboost' || event === '-setboost') {
      const delta = Number(detail);
      if (Number.isFinite(delta)) mon.boosts[value] = Math.max(-6, Math.min(6,
        event === '-setboost' ? delta : (mon.boosts[value] ?? 0) + (event === '-boost' ? delta : -delta)));
    }
    if (event === '-clearboost') mon.boosts = {};
    if (event === '-clearnegativeboost') for (const key of Object.keys(mon.boosts)) mon.boosts[key] = Math.max(0, mon.boosts[key]!);
    if (event === '-invertboost') for (const key of Object.keys(mon.boosts)) mon.boosts[key] = -mon.boosts[key]!;
    if (event === '-start' || event === '-end') {
      if (effect === 'typechange') mon.types = event === '-start' ? detail.split('/') : undefined;
      if (event === '-start') mon.effects.add(effect);
      else mon.effects.delete(effect);
    }
    const bar = ['switch', 'drag', 'replace'].includes(event) ? detail :
      ['-damage', '-heal', '-sethp'].includes(event) ? value : '';
    const hp = /^(\d+)\/(\d+)(?: (\w+))?/.exec(bar);
    if (hp && Number(hp[2]) > 0) {
      // Public Showdown bars are quantized. Never feed an opponent's exact HP.
      const current = Number(hp[1]), max = Number(hp[2]);
      mon.hp = [Math.max(0, current - 1) / max, current / max];
      mon.status = hp[3];
      mon.statusKnown = true;
    }
  }
  return { preview, mons, slots, field, history };
}

type SetPrior = Pick<SmogonSet, 'species' | 'moves' | 'ability' | 'item' | 'nature' | 'weight' | 'evs'>;
export function eliteEncoder(priors: readonly SetPrior[]) {
  const bySpecies = new Map<string, SetPrior[]>();
  for (const set of priors) {
    const key = id(set.species);
    const rows = bySpecies.get(key) ?? [];
    rows.push(set);
    bySpecies.set(key, rows);
  }
  for (const rows of bySpecies.values()) rows.sort((a, b) => b.weight - a.weight);
  return (battle: Battle, player: Player, protocols: readonly string[]) => {
    const own = battle[player];
    const foe = player === 'p1' ? 'p2' : 'p1';
    const view = observed(battle.log, player);
    const state = [token('position', [tagged('phase', own.requestState)], [battle.turn / 30])];
    for (const [effect, started] of view.field) state.push(token('field', [effect], [(battle.turn - started) / 8]));
    const ownRefs = new Map<any, string>();
    for (const [i, mon] of own.pokemon.entries()) {
      const link = 'own-member:' + i;
      ownRefs.set(mon, link);
      const position = own.active.indexOf(mon);
      const types = mon.types as string[];
      state.push(token('own-mon', [link, tagged('species', mon.species.name), tagged('ability', mon.ability),
        tagged('item', mon.item), tagged('type', types[0]), tagged('type', types[1]), tagged('status', mon.status)],
      [mon.hp / mon.maxhp, Number(mon.fainted), position + 1, mon.level / 100,
        ...statVector({ ...mon.storedStats, hp: mon.maxhp }), ...statVector(mon.boosts, 6),
        (mon.boosts.accuracy ?? 0) / 6, (mon.boosts.evasion ?? 0) / 6]));
      state.push(token('own-base', [link, tagged('nature', mon.set.nature), tagged('ability', mon.baseAbility)],
        [...statVector(mon.species.baseStats), ...statVector(mon.set.evs, 32)]));
      for (const effect of Object.keys(mon.volatiles).sort()) state.push(token('own-effect', [link, tagged('effect', effect)]));
      if (mon.lastItem) state.push(token('own-used-item', [link, tagged('item', mon.lastItem)]));
      for (const [index, move] of mon.moveSlots.entries()) {
        state.push(moveToken(move.id, link, move.pp, move.maxpp, Boolean(own.activeRequest?.active?.[position]?.moves?.[index]?.disabled)));
      }
    }

    const remaining = [...view.preview];
    const visible = [...view.mons.values()].map(mon => {
      const index = remaining.findIndex(species => id(dex.species.get(species).baseSpecies) === id(mon.base));
      if (index >= 0) remaining.splice(index, 1);
      return mon;
    });
    const foes = [...visible, ...remaining.map((species): Seen => ({
      key: '', species, base: species, moves: new Set(), boosts: {}, effects: new Set(),
    }))];
    for (const [index, mon] of foes.entries()) {
      const link = 'foe-member:' + index;
      const species = dex.species.get(mon.species);
      const active = mon.key ? ['a', 'b'].findIndex(slot => view.slots.get(foe + slot) === mon.key) + 1 : 0;
      const types = mon.types ?? species.types;
      state.push(token('foe-mon', [link, tagged('species', mon.species), tagged('ability', mon.ability), tagged('item', mon.item),
        tagged('type', types[0]), tagged('type', types[1]), tagged('status', mon.status)],
      [...mon.hp ?? [-1, -1], Number(mon.faint ?? false), active, Number(mon.statusKnown ?? false),
        ...statVector(species.baseStats), ...statVector(mon.boosts, 6), Number(mon.consumed ?? false)]));
      for (const effect of [...mon.effects].sort()) state.push(token('foe-effect', [link, tagged('effect', effect)]));
      for (const move of mon.moves) state.push(moveToken(move, link));
      // Weights here represent catalog assumptions, with residual/unknown mass.
      // Keep hypotheses separate and do not read simulated opponent sets.
      const changedForm = id(mon.base) !== id(mon.species);
      const matches = (bySpecies.get(id(changedForm ? mon.base : mon.species)) ?? []).filter(set =>
        (!mon.ability || changedForm || id(set.ability) === mon.ability) &&
        (!mon.item || id(set.item) === mon.item) &&
        [...mon.moves].every(move => set.moves.some(candidate => id(candidate) === id(move))));
      const total = matches.reduce((sum, set) => sum + set.weight, 0);
      let residual = 1;
      for (const [rank, set] of matches.slice(0, 2).entries()) {
        const weight = 0.9 * set.weight / total;
        residual -= weight;
        const hypothesis = link + ':set:' + rank;
        state.push(token('foe-hypothesis', [link, hypothesis, tagged('ability', set.ability), tagged('item', set.item),
          tagged('nature', set.nature)], [weight, ...statVector(set.evs, 32)]));
        for (const move of set.moves) state.push(moveToken(move, hypothesis, undefined, undefined, false, weight));
      }
      state.push(token('foe-unknown-set', [link], [residual]));
    }
    state.push(...view.history.slice(-24).map((entry, index, history) => ({
      ...entry, num: entry.num.map((value, i) => i === 1 ? (history.length - 1 - index) / 24 : value),
    })));

    const actions = protocols.map(protocol => {
      if (protocol.startsWith('team ')) {
        return token('preview-action', [...protocol.slice(5)].map(digit => 'own-member:' + (Number(digit) - 1)));
      }
      const fields = protocol.split(', ').flatMap((choice, slot) => {
        const [kind, index, target] = choice.split(' ');
        if (kind === 'move') {
          return [tagged('move', own.active[slot]?.moveSlots[Number(index) - 1]?.id),
            /^-?\d+$/.test(target ?? '') ? 'target:' + target : '', choice.endsWith(' mega') ? 'mega' : ''];
        }
        if (kind === 'switch') return [ownRefs.get(own.pokemon[Number(index) - 1]) ?? '', 'switch', ''];
        return [kind ?? '', '', ''];
      });
      return token('joint-action', fields);
    });
    return { state, actions };
  };
}
