import { officialFormatId, officialPlayOrigin, origin } from './protocol.mjs';

const key = 'championsTeams';
const id = value => value.toLowerCase().replace(/[^a-z0-9]/g, '');

export function tabContext(raw) {
  if (!raw) return 'file';
  const url = new URL(raw);
  if (url.protocol === 'chrome-extension:') return 'file';
  if (url.origin === 'https://replay.pokemonshowdown.com') return 'replay';
  if (url.origin === officialPlayOrigin) return 'official';
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) {
    if (url.origin === origin && url.pathname === '/capture') return 'saved';
    if (url.origin === origin && url.pathname === '/battle-coach') return 'room';
    return 'standard';
  }
  return 'unsupported';
}

// Serialized into the selected Showdown tab. Read the client's teams only after
// the import button is clicked and the Teambuilder is still the active room.
export function readTeambuilder(host, format, importTeams) {
  if (location.origin !== host) return null;
  const active = globalThis.PS?.room?.id ?? globalThis.app?.curRoom?.id;
  const area = /^(?:teambuilder|team)(?:$|[-/])/;
  if (!area.test(active ?? location.pathname.slice(1))) return null;
  if (!importTeams) return true;
  const source = globalThis.PS?.teams?.list ?? globalThis.Storage?.teams;
  if (!Array.isArray(source)) return [];
  return source.flatMap(row => {
    const packed = row?.packedTeam ?? row?.team;
    if (row?.format !== format || typeof packed !== 'string' || packed.length > 16_000 ||
        packed.split(']').length !== 6) return [];
    return [{ name: typeof row.name === 'string' ? row.name.slice(0, 100) : 'Namnlöst lag', packed }];
  }).slice(0, 300);
}

export async function activeContext(tabs, scripting) {
  const [tab] = await tabs.query({ active: true, currentWindow: true });
  const kind = tabContext(tab?.url);
  if (kind !== 'official') return kind;
  const [frame] = await scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN',
    func: readTeambuilder, args: [officialPlayOrigin, officialFormatId, false] });
  return frame?.result ? 'teambuilder' : 'official';
}

export async function saveTeambuilder(tabs, scripting, storage) {
  const [tab] = await tabs.query({ active: true, currentWindow: true });
  if (tabContext(tab?.url) !== 'official') throw new Error('Öppna Showdown Teambuilder.');
  const [frame] = await scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN',
    func: readTeambuilder, args: [officialPlayOrigin, officialFormatId, true] });
  const [current] = await tabs.query({ active: true, currentWindow: true });
  if (current?.id !== tab.id || current.url !== tab.url || !frame?.result) throw new Error('Teambuilder-fliken ändrades.');
  if (!frame.result.length) throw new Error('Inga sparade sexmannalag för Champions VGC Reg M-D hittades i Teambuilder.');
  const unique = [...new Map(frame.result.map(team => [team.packed, team])).values()];
  await storage.set({ [key]: unique });
  return unique.length;
}

export async function savedTeams(storage) {
  return (await storage.get(key))[key] ?? [];
}

// Reads only candidate teams for this decision, from the client's own Teambuilder.
export function readBattleTeams(host, format, roomId, side, requestId, roster) {
  if (location.origin !== host || roster.length !== 6) return [];
  const modern = globalThis.PS?.room;
  const app = globalThis.app;
  const room = modern ?? (app?.curSideRoom?.id === roomId ? app.curSideRoom : app?.curRoom);
  if (room?.id !== roomId || room.request?.side?.id !== side || room.request.rqid !== requestId) return [];
  const source = globalThis.PS?.teams?.list ?? globalThis.Storage?.teams;
  if (!Array.isArray(source)) return [];
  const normalize = value => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const packed = new Set();
  for (const entry of source) {
    const team = entry?.packedTeam ?? entry?.team;
    if (entry?.format !== format || typeof team !== 'string' || team.length > 16_000) continue;
    const sets = team.split(']');
    if (sets.length !== 6 || !sets.every((set, index) => {
      const [name, species] = set.split('|');
      return normalize(species || name) === roster[index];
    })) continue;
    packed.add(team);
    if (packed.size > 24) break;
  }
  return [...packed];
}

export async function activeBattleTeams(tabs, scripting, capture) {
  const { input, tabId, documentId } = capture;
  const roster = input.lines.flatMap(line => {
    const [, event, side, details] = line.split('|');
    return event === 'poke' && side === input.side && details ? [id(details.split(',')[0])] : [];
  });
  if (roster.length !== 6) return [];
  // Compare exact stats, item and ability on the server with the pinned Dex.
  const [frame] = await scripting.executeScript({ target: { tabId, documentIds: [documentId] }, world: 'MAIN',
    func: readBattleTeams, args: [officialPlayOrigin, officialFormatId, input.source.room, input.side, input.cutoff.requestId, roster] });
  const [current] = await tabs.query({ active: true, currentWindow: true });
  return current?.id === tabId && frame?.documentId === documentId ? frame.result ?? [] : [];
}

export function matchSavedTeam(teams, input, chosen = '') {
  const own = input.lines.flatMap(line => {
    const [, event, side, details] = line.split('|');
    return event === 'poke' && side === input.side && details ? [id(details.split(',')[0])] : [];
  });
  const matching = teams.filter(({ packed }) => {
    const roster = packed.split(']').map(set => {
      const [name, species] = set.split('|');
      return id(species || name);
    });
    return own.length === 6 && roster.length === 6 && roster.every((species, index) => species === own[index]);
  });
  if (chosen) {
    const selected = teams[Number(chosen) - 1];
    if (!matching.includes(selected)) throw new Error('Det valda sparade laget matchar inte din laguppställning.');
    return selected.packed;
  }
  if (matching.length > 1) throw new Error('Flera sparade lag matchar. Välj rätt lag i listan.');
  return matching[0]?.packed;
}
