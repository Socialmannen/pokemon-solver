import { expect, test } from 'bun:test';
import { openLocalRoom } from '../local-room';
import { recommend } from '../coach';
import { threeFixtures } from './fixtures';
import { publicProtocol } from '../extension/protocol.mjs';

const { models, frames } = threeFixtures();

test('spectator and own simulator channels reproduce all three independently saved decisions', async () => {
  for (const [index, phase] of ['teampreview', 'move', 'switch'].entries()) {
    const model = models[index]!;
    const room = await openLocalRoom(model);
    try {
      const observation = room.read();
      expect(observation?.own?.request.mode).toBe(phase);
      expect(observation?.own?.request.side.id).toBe(model.side);
      expect(observation?.lines.filter(Boolean)).toEqual(publicProtocol(frames[index]!.observation.lines));
      const result = recommend(model, observation, { ...model.source, side: model.side, ...observation!.cutoff });
      expect(result.status).toBe('complete');
      expect(result.phase).toBe(phase);
    } finally {
      await room.close();
      expect(room.read()).toBeNull();
    }
  }
}, 30_000);

test('new simulator request invalidates preview immediately and advances the request id', async () => {
  const room = await openLocalRoom(models[0]!);
  try {
    const before = room.read();
    expect(before?.cutoff.turn).toBe(0);
    const changing = room.advance({ p1: 'team 1234', p2: 'team 1234' });
    expect(room.read()).toBeNull();
    await changing;
    const after = room.read();
    expect(after?.cutoff.turn).toBe(1);
    expect(after?.cutoff.requestId).toBeGreaterThan(before!.cutoff.requestId!);
    expect(after?.own?.request.mode).toBe('move');
  } finally {
    await room.close();
  }
});
