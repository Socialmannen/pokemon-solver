import { version, wireObservation } from './extension/protocol.mjs';

const flags = Bun.argv.slice(2);
function option(name: string, required = true) {
  const index = flags.indexOf(name);
  const value = index >= 0 ? flags[index + 1] : undefined;
  if (required && (!value || value.startsWith('--'))) throw new Error('Missing ' + name);
  return value;
}

const replay = (await Bun.file(option('--public')!).text()).trim();
const log = replay.startsWith('{') ? JSON.parse(replay).log : replay;
if (typeof log !== 'string') throw new Error('Expected a saved Showdown replay log');
const lines = log.split(/\r?\n/);
const source = { room: option('--room')!, tab: option('--tab')!, capture: option('--capture')! };
const side = option('--side')!;
const turn = Number(option('--turn'));
const through = Number(option('--through'));
const requestPath = option('--own-request', false);
let own;
if (requestPath) {
  const requestId = Number(option('--request-id'));
  const text = (await Bun.file(requestPath).text()).trim();
  const packet = /^sideupdate\r?\n(p[12])\r?\n\|request\|([^\r\n]+)$/.exec(text);
  if (packet && packet[1] !== side) throw new Error('Request packet belongs to the other side');
  if (!packet && !text.startsWith('{') && !text.startsWith('|request|')) throw new Error('Expected one own request');
  const request = JSON.parse(packet?.[2] ?? text.replace(/^\|request\|/, ''));
  own = { source, side, turn, through, requestId, request };
}
const cutoff = { through, turn, requestId: own?.requestId };
const observation = wireObservation({ version, source, side, cutoff, lines, own }, { ...source, side, ...cutoff });
const { writeFile } = await import('node:fs/promises');
await writeFile(option('--output')!, JSON.stringify(observation, null, 2) + '\n', { flag: 'wx' });
