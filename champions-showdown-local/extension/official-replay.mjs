import { officialFormatId, officialTiers, publicProtocol } from './protocol.mjs';

const replayOrigin = 'https://replay.pokemonshowdown.com';
const limit = 2 * 1024 * 1024;
const slot = value => /^(p[12][ab]): /.exec(value ?? '')?.[1];
const side = value => /^(p[12])$/.test(value ?? '') ? value : null;
const value = text => /^[\p{L}\p{N} .:'’%+-]{1,64}$/u.test(text ?? '') ? text : null;

function replayAddress(url) {
  const address = new URL(url ?? 'about:blank');
  if (address.origin !== replayOrigin || address.username || address.password ||
      !new RegExp('^/' + officialFormatId + '-[0-9]{1,20}/?$').test(address.pathname)) {
    throw new Error('Öppna en offentlig Champions Reg M-D-dubbelreplay på replay.pokemonshowdown.com');
  }
  return new URL(address.pathname.replace(/\/$/, '') + '.log', replayOrigin).href;
}

async function readLog(response) {
  const reader = response.body?.getReader();
  if (!response.ok || !reader) throw new Error('Den offentliga replayloggen gick inte att läsa');
  const decoder = new TextDecoder();
  let bytes = 0;
  let log = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return log + decoder.decode();
      bytes += value.length;
      if (bytes > limit) throw new Error('Replayloggen överskrider 2 MiB');
      log += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function reviewReplay(log) {
  const events = publicProtocol(log.split(/\r?\n/));
  const modes = events.filter(line => line.startsWith('|gametype|'));
  const tiers = events.filter(line => line.startsWith('|tier|'));
  if (modes.length !== 1 || modes[0] !== '|gametype|doubles' || tiers.length !== 1 ||
      !officialTiers.includes(tiers[0].slice(6))) {
    throw new Error('Replayloggen gäller inte Champions Reg M-D-dubblar');
  }
  const turns = events.filter(line => line.startsWith('|turn|'));
  const start = events.indexOf('|start');
  const firstTurn = events.indexOf('|turn|1');
  const stops = events.flatMap((line, index) => /^\|(?:win\|[^|]+|tie)$/.test(line) ? [index] : []);
  if (start < 0 || firstTurn <= start || turns.some((line, i) => line !== '|turn|' + (i + 1)) ||
      stops.length !== 1 || stops[0] !== events.length - 1 || stops[0] <= firstTurn) {
    throw new Error('Replayloggen saknar ett verifierbart matchförlopp eller slutresultat');
  }

  const active = new Map();
  const opening = new Map();
  const timeline = [];
  const counts = { moves: 0, switches: 0, faints: 0 };
  let turn = 0;
  for (const line of events.slice(start + 1)) {
    const [, event, actor, detail, target] = line.split('|');
    const position = slot(actor);
    if (event === 'turn') turn = Number(actor);
    const label = key => key && (active.get(key) ? active.get(key) + ' (' + key + ')' : key);
    if (['switch', 'drag', 'replace'].includes(event) && position) {
      const species = value(detail?.split(',')[0]);
      if (!species) continue;
      if (turn === 0) opening.set(position, species);
      if (turn && event !== 'replace') {
        counts.switches++;
        timeline.push([turn, position + ' byter in ' + species]);
      }
      active.set(position, species);
    }
    if (turn && event === 'move' && position && value(detail)) {
      counts.moves++;
      const destination = label(slot(target));
      timeline.push([turn, label(position) + ' · ' + detail + (destination ? ' → ' + destination : '')]);
    }
    if (turn && event === 'faint' && position) {
      counts.faints++;
      timeline.push([turn, label(position) + ' slås ut']);
    }
    if ((event === '-sidestart' || event === '-sideend') && side(actor) && value(detail)) {
      timeline.push([turn, actor + ' · ' + detail + (event === '-sideend' ? ' upphör' : ' startar')]);
    }
    if (event === '-weather' && detail !== '[upkeep]' && value(actor)) timeline.push([turn, 'Väder · ' + actor]);
    if ((event === '-fieldstart' || event === '-fieldend') && value(actor)) {
      timeline.push([turn, actor + (event === '-fieldend' ? ' upphör' : ' startar')]);
    }
  }
  if (opening.size !== 4) throw new Error('Fyra synliga startpositioner krävs för efteranalysen');
  const shown = timeline.slice(0, 250);
  return ['Avslutad Reg M-D-dubbel · ' + turns.length + ' turer',
    'p1 · ' + [opening.get('p1a'), opening.get('p1b')].join(' + '),
    'p2 · ' + [opening.get('p2a'), opening.get('p2b')].join(' + '),
    counts.moves + ' drag · ' + counts.switches + ' byten · ' + counts.faints + ' utslagningar',
    'Offentlig efteranalys. Dragförslag kräver en egen sparad beslutspunkt.', '',
    ...shown.map(([number, text]) => (number ? 'Tur ' + number : 'Öppning') + ' · ' + text),
    ...(timeline.length > shown.length ? ['Visar de första ' + shown.length + ' händelserna.'] : [])].join('\n');
}

export async function activeOfficialReplay(tabs, fetcher = fetch) {
  const [before] = await tabs.query({ active: true, currentWindow: true });
  const { id, url } = before ?? {};
  const endpoint = replayAddress(url);
  const verify = async () => {
    const [after] = await tabs.query({ active: true, currentWindow: true });
    if (!Number.isInteger(id) || after?.id !== id || after?.url !== url || after?.status === 'loading') {
      throw new Error('Replayfliken ändrades under analysen');
    }
  };
  return { verify, read: async () => {
    await verify();
    const response = await fetcher(endpoint, { credentials: 'omit', redirect: 'error', cache: 'no-store',
      referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10_000) });
    const summary = reviewReplay(await readLog(response));
    await verify();
    return summary;
  } };
}
