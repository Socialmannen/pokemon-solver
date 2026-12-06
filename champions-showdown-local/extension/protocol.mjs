export const version = 'champions-showdown/1';
export const format = '[Gen 9 Champions] VGC 2026 Reg M-D';
export const origin = 'http://127.0.0.1:48731';
export const officialCapture = 'official-client';
export const officialPlayOrigin = 'https://play.pokemonshowdown.com';
export const officialFormatId = 'gen9championsvgc2026regmd';
export const officialTiers = [format, '[Champions] VGC 2026 Reg M-D', '[Champions] VGC Reg M-D'];

const commands = new Set((
  'teamsize gametype gen tier clearpoke poke teampreview start turn switch drag replace detailschange faint move cant upkeep win tie swap ' +
  '-damage -heal -sethp -status -curestatus -cureteam -boost -unboost -setboost -swapboost -copyboost -clearboost ' +
  '-clearallboost -clearnegativeboost -invertboost -weather -fieldstart -fieldend -sidestart -sideend -swapsideconditions ' +
  '-start -end -ability -endability -item -enditem -activate -miss -fail -immune -crit -supereffective -resisted ' +
  '-transform -formechange -mega -prepare -mustrecharge -singleturn -singlemove -hitcount -block -notarget'
).split(' '));

export const publicCommands = [...commands];

const fields = (value, keys) => Object.fromEntries(keys.filter(key => {
  const item = value?.[key];
  return typeof item === 'string' || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item));
}).map(key => [key, value[key]]));
const string = (value, name) => {
  if (typeof value !== 'string' || !value || value.length > 160) throw new Error('Ogiltigt ' + name);
  return value;
};
const natural = (value, name) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Ogiltigt ' + name);
  return value;
};
const same = (a, b) => a.room === b.room && a.tab === b.tab && a.capture === b.capture;

export function publicProtocol(lines, through = lines.length) {
  if (!Array.isArray(lines) || through > lines.length || through > 15_000) throw new Error('Ogiltig logggräns');
  const events = [];
  for (let index = 0; index < through; index++) {
    let line = lines[index];
    if (typeof line !== 'string' || line.length > 16_000 || /[\r\n]/.test(line)) throw new Error('Ogiltig protokollrad');
    if (line.startsWith('|split|')) {
      if (!/^\|split\|p[12]$/.test(line) || index + 2 >= through) throw new Error('Ofullständig Showdown-split');
      line = lines[index + 2];
      index += 2;
      if (typeof line !== 'string' || /[\r\n]/.test(line) || (line && !/^\|(?:switch|drag|replace|\-damage|\-heal|\-sethp)\|/.test(line))) {
        throw new Error('Ogiltig publik split-rad');
      }
    }
    if (!line.startsWith('|')) continue;
    const [, event, ...args] = line.split('|');
    if (!commands.has(event)) continue;
    // Public Showdown HP is 0/fainted, percentage or 48 pixels, never an exact max-HP denominator.
    const health = ['switch', 'drag', 'replace'].includes(event) ? [args[2]] :
      ['-damage', '-heal'].includes(event) ? [args[1]] : event === '-sethp' ?
        [args[1], args[2]?.match(/^p[12][ab]?: /) ? args[3] : undefined] : [];
    if (health.some(value => value && !/^(0|\d+\/(?:100|48)[gyr]?)(?: [a-z]+)?$/.test(value))) {
      throw new Error('Exakt eller okänd HP-format i offentlig logg');
    }
    // Side conditions identify a side. Display names vary between rooms and simulations.
    if (event === '-sidestart' || event === '-sideend') {
      const side = /^(p[12])(?:: .+)?$/.exec(args[0] ?? '')?.[1];
      if (side) line = '|' + event + '|' + [side, ...args.slice(1)].join('|');
    }
    events.push(line);
  }
  return events;
}

export function ownRequest(request, side) {
  if (!request || request.wait || request.side?.id !== side || !Array.isArray(request.side.pokemon)) {
    throw new Error('Request saknar ett aktivt val för din spelarsida');
  }
  const pokemon = request.side.pokemon.map(mon => {
    if (!mon || typeof mon.ident !== 'string' || !mon.ident.startsWith(side + ': ')) throw new Error('Främmande identitet i egen request');
    const result = fields(mon, ['ident', 'details', 'condition', 'active', 'baseAbility', 'item', 'ability', 'commanding', 'reviving']);
    if (Array.isArray(mon.moves)) result.moves = mon.moves.map(move => string(move, 'move'));
    if (mon.stats) result.stats = fields(mon.stats, ['atk', 'def', 'spa', 'spd', 'spe']);
    return result;
  });
  const mode = request.teamPreview === true ? 'teampreview' :
    Array.isArray(request.forceSwitch) && request.forceSwitch.some(flag => flag === true) ? 'switch' :
      Array.isArray(request.active) && request.active.length === 2 ? 'move' : null;
  if (!mode) throw new Error('Okänd requesttyp');
  const result = { mode, side: { id: side, pokemon } };
  if (mode === 'teampreview') result.maxTeamSize = natural(request.maxTeamSize ?? 4, 'lagstorlek');
  if (mode === 'switch') result.forceSwitch = request.forceSwitch.map(flag => flag === true);
  if (mode === 'move') result.active = request.active.map(mon => mon && ({
    ...fields(mon, ['trapped', 'maybeTrapped', 'maybeDisabled', 'canMegaEvo']),
    moves: mon.moves.map(move => fields(move, ['id', 'move', 'pp', 'maxpp', 'target', 'disabled'])),
  }));
  return result;
}

export function readObservation(input, expected) {
  if (input?.version !== version || !['p1', 'p2'].includes(expected?.side) ||
      !same(input.source ?? {}, expected) || input.side !== expected.side) throw new Error('Fel flik, rum, inspelning eller spelarsida');
  const source = { room: string(input.source.room, 'rum'), tab: string(input.source.tab, 'flik'), capture: string(input.source.capture, 'inspelning') };
  const turn = natural(expected.turn, 'tur');
  const through = natural(expected.through, 'logggräns');
  if (input.cutoff?.through !== through || input.cutoff?.turn !== turn) throw new Error('Fel tur eller beslutspunkt');
  const events = publicProtocol(input.lines, through);
  const turns = events.filter(line => line.startsWith('|turn|')).map(line => Number(line.slice(6)));
  if (turns.some((value, index) => value !== index + 1) || (turns.at(-1) ?? 0) !== turn ||
      !events.includes('|tier|' + format) || !events.includes('|gametype|doubles') ||
      events.some(line => /^\|(?:win|tie)(?:\||$)/.test(line))) throw new Error('Loggen matchar inte ett öppet Reg M-D-beslut');
  const entry = input.own;
  let request = null;
  if (entry !== undefined) {
    if (!same(entry.source ?? {}, source) || entry.turn !== turn || entry.through !== through || entry.side !== expected.side ||
        entry.requestId !== expected.requestId || !Number.isSafeInteger(entry.requestId) || entry.requestId < 0 ||
        (input.cutoff?.requestId !== undefined && input.cutoff.requestId !== entry.requestId) ||
        (entry.request?.rqid !== undefined && entry.request.rqid !== entry.requestId)) throw new Error('Främmande eller föråldrad request');
    request = ownRequest(entry.request, expected.side);
    if ((request.mode === 'teampreview') !== (turn === 0 && !events.includes('|start')) ||
        (request.mode === 'move' && events.at(-1) !== '|turn|' + turn)) throw new Error('Request matchar inte aktuell loggfas');
  }
  return { version, source, side: expected.side, cutoff: { turn, through, requestId: request ? entry.requestId : null }, events, request };
}

export function captureAddress(url, kind = 'saved') {
  if (typeof url !== 'string') throw new Error('Byt till en lokal inspelningsflik');
  const address = new URL(url);
  const path = kind === 'room' ? '/battle-coach' : '/capture';
  if (address.origin !== origin || address.pathname !== path) throw new Error(kind === 'room' ? 'Byt till ett lokalt matchrum' : 'Byt till en lokal inspelningsflik');
  const tab = string(address.searchParams.get('tab'), 'flik');
  return kind === 'room' ? { tab, room: string(address.searchParams.get('room'), 'rum') } : tab;
}

export function wireObservation(input, expected) {
  const observation = readObservation(input, expected);
  const { source, side, cutoff, events, request } = observation;
  const lines = [...events, ...Array(cutoff.through - events.length).fill('')];
  return { version, source, side, cutoff, lines,
    own: request ? { source, side, ...cutoff, request: { ...request, teamPreview: request.mode === 'teampreview' } } : undefined };
}
