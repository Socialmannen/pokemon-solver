import { BattleStream, getPlayerStreams } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/battle-stream.js';
import { formatid, type Model, type Scenario, type Side, type Source } from './coach';
import { publicProtocol, version, wireObservation } from './extension/protocol.mjs';

const requestPrefix = '|request|';

export async function openLocalRoom(model: Model) {
  const hypothesis = model.hypotheses[0];
  if (!hypothesis?.seed || !hypothesis.history || !['p1', 'p2'].includes(model.side)) {
    throw new Error('Det förberedda simulatorrummet kräver egen sida, seed och valhistorik');
  }
  const stream = new BattleStream({ keepAlive: true });
  const channels = getPlayerStreams(stream);
  const source: Source = model.source;
  const side: Side = model.side;
  const lines: string[] = [];
  let ended = false;
  let request: { value: any; id: number } | undefined;
  let serial = 0;
  let available = false;
  let closed = false;
  let busy = false;
  const consume = async (channel: AsyncIterable<string>, onChunk: (chunk: string) => void) => {
    try {
      for await (const chunk of channel) onChunk(chunk);
    } catch {
      closed = true;
      request = undefined;
    }
  };
  const readers = [
    consume(channels.spectator, chunk => {
      const events = publicProtocol(chunk.split('\n'));
      lines.push(...events);
      if (events.some(line => /^\|(?:win|tie)(?:\||$)/.test(line))) ended = true;
    }),
    consume(channels[side], chunk => {
      for (const line of chunk.split('\n')) {
        if (!line.startsWith(requestPrefix)) continue;
        const raw = line.slice(requestPrefix.length);
        const value = raw ? JSON.parse(raw) : null;
        request = value && !value.wait && value.side?.id === side
          ? { value, id: Number.isSafeInteger(value.rqid) && value.rqid >= 0 ? value.rqid : ++serial } : undefined;
      }
    }),
  ];

  async function write(batch: string) {
    if (closed || busy) throw new Error('Det lokala rummet är stängt eller ändras');
    busy = true;
    available = false;
    request = undefined;
    try {
      await stream.write(batch);
      // The local simulator sends each batch synchronously. Drain both projected
      // channels before allowing a browser read of the new decision.
      await new Promise<void>(resolve => setImmediate(resolve));
      available = !closed;
    } finally {
      busy = false;
    }
  }

  const team = (player: Side) => ({ name: player, team: player === side ? model.own : hypothesis.opponent });
  async function close() {
    closed = true;
    available = false;
    request = undefined;
    await stream.writeEnd();
    await Promise.all(readers);
  }

  const advance = (step: Scenario['history'][number]) => {
    const commands = (['p1', 'p2'] as const).flatMap(player => step[player] ? ['>' + player + ' ' + step[player]] : []);
    if (!commands.length || commands.some(command => /[\r\n]/.test(command))) throw new Error('Ogiltigt lokalt teststeg');
    return write(commands.join('\n'));
  };
  try {
    await write('>start ' + JSON.stringify({ formatid, seed: hypothesis.seed, p1: team('p1'), p2: team('p2') }));
    for (const step of hypothesis.history) await advance(step);
  } catch (error) {
    await close();
    throw error;
  }

  return {
    advance, close,
    read() {
      if (!available || closed || ended || !request) return null;
      const turn = Number(lines.findLast(line => line.startsWith('|turn|'))?.slice(6) ?? 0);
      const cutoff = { turn, through: lines.length, requestId: request.id };
      try {
        return wireObservation({ version, source, side, cutoff, lines, own: { source, side, ...cutoff, request: request.value } },
          { ...source, side, ...cutoff });
      } catch {
        return null;
      }
    },
  };
}
