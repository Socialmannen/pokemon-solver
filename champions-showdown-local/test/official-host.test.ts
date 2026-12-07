import { expect, test } from 'bun:test';
import { readStandardClient } from '../extension/standard-client.mjs';
import { activeOfficialReplay, reviewReplay } from '../extension/official-replay.mjs';
import { activeStandardClient, requestAdvice, requestInspection, requestTrainingAdvice } from '../extension/transport.mjs';
import { officialFormatId, officialPlayOrigin, officialTiers, publicCommands } from '../extension/protocol.mjs';

const id = officialFormatId + '-123';
const liveUrl = officialPlayOrigin + '/battle-' + id;
const replayUrl = 'https://replay.pokemonshowdown.com/' + id;
const snapshot = await Bun.file('fixtures/move-capture.json').json();
const replay = [...snapshot.lines, '|c|DoNotCopy|private-note',
  '|move|p1a: NicknameSecret|Protect|p1a: NicknameSecret',
  '|-sidestart|p1: FixturePlayer|move: Tailwind', '|win|FixturePlayer'].join('\n');

test('hosted client reads only the own decision and never enables advice from claimed room type', async () => {
  const official = { origin: officialPlayOrigin, formatId: officialFormatId, tiers: officialTiers };
  const get = Function('location', 'globalThis', 'return (' + readStandardClient.toString() + ')');
  const queue = [...snapshot.lines.slice(0, -1), '|c|PlayerSecret|ChatSecret',
    '|request|OpponentSecret', ...snapshot.lines.slice(-1)];
  const room = { connected: true, id: 'battle-' + id, side: { id: snapshot.side },
    request: { ...snapshot.own.request, rqid: 9, opponent: 'PrivateStats' },
    battle: { stepQueue: queue, currentStep: queue.length } };
  const read = (url: string) => get(new URL(url), { PS: { room, connection: { connected: true },
    get user() { throw new Error('Account access'); }, get rooms() { throw new Error('Other room access'); } } });
  const actual = () => read(liveUrl)(publicCommands, official);
  expect(read(liveUrl)(publicCommands)).toBeNull();
  for (const url of ['https://testclient.pokemonshowdown.com/', 'http://play.pokemonshowdown.com/', 'https://play.pokemonshowdown.com.example.org/']) {
    expect(read(url)(publicCommands, official)).toBeNull();
  }
  const tab = { id: 6, url: liveUrl };
  const tabs = { query: async () => [tab] };
  const scripting = { executeScript: async () => [{ documentId: 'fixture-doc', result: actual() }] };
  const observed = await activeStandardClient(tabs, scripting, true);
  expect(observed.input.own.request.side.id).toBe('p1');
  await expect(requestTrainingAdvice(observed.input, false, async () => { throw new Error('Unexpected request'); }))
    .rejects.toThrow('Bekräfta');
  const training = await requestTrainingAdvice(observed.input, true, async (url, options) => {
    expect(url).toBe('http://127.0.0.1:48731/training');
    expect(JSON.parse(options.body).trainingConfirmed).toBe(true);
    expect(options.credentials).toBe('omit');
    return Response.json({ status: 'fixture-ok' });
  });
  expect(training.status).toBe('fixture-ok');
  for (const secret of ['PlayerSecret', 'ChatSecret', 'OpponentSecret', 'PrivateStats']) {
    expect(JSON.stringify(observed.input)).not.toContain(secret);
  }
  for (const type of ['ladder', 'tournament', 'unrated', 'unknown']) {
    const input = { ...observed.input, type, consent: true };
    await expect(requestAdvice(input, async () => { throw new Error('Unexpected recommendation request'); }))
      .rejects.toThrow('skrivskyddad');
    const inspection = await requestInspection(input, async (url, options) => {
      expect(url).toBe('http://127.0.0.1:48731/inspect');
      expect(options.credentials).toBe('omit');
      expect(JSON.parse(options.body).observation.type).toBeUndefined();
      return Response.json({ status: 'inspected' });
    });
    expect(inspection).toEqual({ status: 'inspected' });
  }
  room.request.rqid++;
  await expect(observed.verify()).rejects.toThrow('ändrades');
  room.id = 'battle-gen9championsbssregmd-123';
  expect(actual()).toEqual({ unavailable: 'format' });
});

test('classic hosted team preview is readable before a pick, including in the side pane', async () => {
  const preview = await Bun.file('fixtures/preview-capture.json').json();
  const room = { id: 'battle-' + id, side: 'p1', request: { ...preview.own.request, rqid: 20 },
    choice: { count: 4, done: 0, teamPreview: [1, 2, 3, 4, 5, 6], choices: [] },
    battle: { stepQueue: preview.lines, currentStep: preview.lines.length, ended: false } };
  const app = { socket: { readyState: 1 }, curRoom: { id: '' }, curSideRoom: room };
  const get = Function('location', 'globalThis', 'return (' + readStandardClient.toString() + ')');
  const read = get(new URL(liveUrl), { app });
  const official = { origin: officialPlayOrigin, formatId: officialFormatId, tiers: officialTiers };
  expect(read(publicCommands, official).request.teamPreview).toBe(true);
  expect(read(publicCommands, official).request.maxTeamSize).toBe(4);
  room.battle.stepQueue = [...preview.lines, '|uhtml|otsrequest|Fiktiv HTML', '|uhtmlchange|otsrequest|'];
  const duringPrompt = read(publicCommands, official);
  expect(duringPrompt.request.maxTeamSize).toBe(4);
  expect(duringPrompt.lines).not.toContain('|uhtml|otsrequest|Fiktiv HTML');
  room.battle.stepQueue = preview.lines;
  room.choice.done = 1;
  expect(read(publicCommands, official)).toEqual({ unavailable: 'choice' });
  room.choice.done = 0;
  room.battle.currentStep--;
  expect(read(publicCommands, official)).toEqual({ unavailable: 'catchup' });
  room.battle.currentStep++;
  room.battle.ended = true;
  expect(read(publicCommands, official)).toEqual({ unavailable: 'ended' });
});

test('loopback transport failures give mode-specific guidance and preserve server refusals', async () => {
  const source = { room: 'battle-' + id, tab: 'official-client', capture: 'official-client' };
  const input = { ...snapshot, source, own: { ...snapshot.own, source } };
  const offline = async () => { throw new TypeError('Failed to fetch'); };
  await expect(requestTrainingAdvice(input, true, offline))
    .rejects.toThrow(/127\.0\.0\.1:48731.*bun run server\.ts/);
  await expect(requestInspection(input, offline)).rejects.toThrow('--inspect-only');
  const refusal = async () => Response.json({ error: 'Modellen gäller ett annat rum' }, { status: 409 });
  await expect(requestTrainingAdvice(input, true, refusal)).rejects.toThrow('Modellen gäller ett annat rum');
});

test('replay review summarizes a completed doubles log without account names or chat', () => {
  const result = reviewReplay(replay);
  expect(result).toContain('Avslutad Reg M-D-dubbel');
  expect(result).toContain('Gholdengo');
  expect(result).toContain('Tailwind');
  for (const secret of ['FixturePlayer', 'NicknameSecret', 'private-note']) expect(result).not.toContain(secret);
  expect(() => reviewReplay(replay.replace('|gametype|doubles', '|gametype|singles'))).toThrow('dubblar');
  expect(() => reviewReplay(replay.replace('|win|FixturePlayer', ''))).toThrow('slutresultat');
  expect(() => reviewReplay(replay + '\n|turn|99')).toThrow('slutresultat');
});

test('only active public replay pages can issue a credential-free GET, and changed tabs discard it', async () => {
  const tab = { id: 9, url: replayUrl + '?tracking=omit', status: 'complete' };
  const tabs = { query: async () => [tab] };
  const binding = await activeOfficialReplay(tabs, async (url, options) => {
    expect(url).toBe(replayUrl + '.log');
    expect(options.credentials).toBe('omit');
    expect(options.redirect).toBe('error');
    expect(options.referrerPolicy).toBe('no-referrer');
    return new Response(replay);
  });
  expect(await binding.read()).toContain('Avslutad Reg M-D');
  const pending = await activeOfficialReplay(tabs, async () => {
    tab.id++;
    return new Response(replay);
  });
  await expect(pending.read()).rejects.toThrow('ändrades');
  tab.status = 'loading';
  await expect(pending.verify()).rejects.toThrow('ändrades');
  for (const url of [liveUrl, replayUrl + '-passwordpw', replayUrl + '.json', 'https://replay.pokemonshowdown.com.evil/' + id]) {
    tab.url = url;
    await expect(activeOfficialReplay(tabs)).rejects.toThrow('offentlig');
  }
});
