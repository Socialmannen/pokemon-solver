import { expect, test } from 'bun:test';
import { requestAdvice, requestInspection, requestTrainingAdvice } from '../extension/transport.mjs';
import { officialCapture, officialFormatId, origin } from '../extension/protocol.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('loopback serves a sanitized capture and accepts a deliberate local recommendation request', async () => {
  const process = Bun.spawn([Bun.argv[0]!, 'run', 'server.ts', '--model', 'fixtures/preview-model.json',
    '--capture', 'fixtures/preview-capture.json', '--local-room'], { stdout: 'pipe', stderr: 'pipe' });
  try {
    const reader = process.stdout.getReader();
    try {
      const ready = await Promise.race([reader.read(), Bun.sleep(5000).then(() => null)]);
      expect(new TextDecoder().decode(ready?.value)).toContain('Local coach listening');
    } finally {
      reader.releaseLock();
    }
    const address = origin + '/capture?tab=capture-a';
    const response = await fetch(address);
    expect(response.ok).toBe(true);
    const body = await response.text();
    const match = /<script id="showdown-observation" type="application\/json">([^<]+)<\/script>/.exec(body);
    expect(match).toBeTruthy();
    const capture = JSON.parse(match![1]!);
    expect((await requestAdvice(capture)).recommendation.protocol).toStartWith('team ');
    expect((await fetch(origin + '/capture?tab=wrong-tab')).status).toBe(404);
    const room = origin + '/battle-coach?tab=capture-a&room=battle-local-regmd-1';
    expect((await fetch(room)).status).toBe(200);
    const state = room.replace('/battle-coach?', '/battle-coach/state?');
    const observation = await (await fetch(state)).json();
    expect(observation.own.side).toBe('p1');
    expect(observation.own.request.side.id).toBe('p1');
    expect(observation.lines).not.toContain('|split|p2');
    expect((await requestAdvice(observation)).phase).toBe('teampreview');
    expect((await fetch(state.replace('capture-a', 'other-tab'))).status).toBe(404);
    expect((await fetch(state, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(origin + '/recommend', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://play.pokemonshowdown.com' }, body: '{}',
    })).status).toBe(403);
    const source = { room: 'battle-' + officialFormatId + '-123', tab: officialCapture, capture: officialCapture };
    const hosted = { ...observation, source, own: { ...observation.own, source } };
    const inspection = await requestInspection(hosted);
    expect(inspection).toMatchObject({ status: 'inspected', phase: 'teampreview' });
    expect(inspection.recommendation).toBeUndefined();
    expect((await fetch(origin + '/recommend', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ observation: hosted, expected: { ...source, ...hosted.cutoff, side: hosted.side }, consent: true }),
    })).status).toBe(403);
  } finally {
    process.kill();
    await process.exited;
  }
}, 15_000);

test('official training can start without a team and still inspect an own decision', async () => {
  const server = Bun.spawn([Bun.argv[0]!, 'run', 'server.ts', '--official-training'], { stdout: 'pipe' });
  try {
    const reader = server.stdout.getReader();
    try {
      const ready = await Promise.race([reader.read(), Bun.sleep(5000).then(() => null)]);
      expect(new TextDecoder().decode(ready?.value)).toContain('Local coach listening');
    } finally {
      reader.releaseLock();
    }
    const input = await Bun.file('fixtures/preview-capture.json').json();
    const source = { room: 'battle-' + officialFormatId + '-123', tab: officialCapture, capture: officialCapture };
    const hosted = { ...input, source, own: { ...input.own, source } };
    expect(await requestInspection(hosted)).toMatchObject({ status: 'inspected', phase: 'teampreview' });
    await expect(requestTrainingAdvice(hosted, true)).rejects.toThrow('Showdown Teambuilder');
  } finally {
    server.kill();
    await server.exited;
  }
}, 15_000);

test('imports a saved public replay and an optional own Showdown sideupdate packet', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'champions-replay-test-'));
  try {
    const fixture = await Bun.file('fixtures/move-capture.json').json();
    const publicFile = join(folder, 'replay.json');
    const requestFile = join(folder, 'request.txt');
    const output = join(folder, 'imported.json');
    await Bun.write(publicFile, JSON.stringify({ log: fixture.lines.join('\n') + '\n|turn|99' }));
    await Bun.write(requestFile, 'sideupdate\np1\n|request|' + JSON.stringify(fixture.own.request));
    const process = Bun.spawn([Bun.argv[0]!, 'run', 'import-replay.ts', '--public', publicFile, '--own-request', requestFile,
      '--room', fixture.source.room, '--tab', fixture.source.tab, '--capture', fixture.source.capture,
      '--side', fixture.side, '--turn', String(fixture.cutoff.turn), '--through', String(fixture.cutoff.through),
      '--request-id', String(fixture.cutoff.requestId), '--output', output], { stderr: 'pipe' });
    expect(await process.exited).toBe(0);
    const imported = await Bun.file(output).json();
    expect(imported.own.request.side.id).toBe('p1');
    expect(imported.lines).not.toContain('|turn|99');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
