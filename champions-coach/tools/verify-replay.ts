import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { strict as assert } from 'node:assert';
import { prepareReplay } from '../src/replay';
import type { InputFile } from '../src/types';

const video = resolve(process.argv[2] ?? '../champions-video-lokal');
const logPath = resolve(video, 'examples/pelipper-decision-v1.jsonl');
const fixture = await readFile(logPath, 'utf8');
const camera = await import(pathToFileURL(resolve(video, 'src/replay-adapter.mjs')).href);
const rows = fixture.trim().split(/\r?\n/).map(line => JSON.parse(line));
const base = JSON.parse(await readFile('examples/replay-base.json', 'utf8')) as InputFile;

for (const variant of ['clear', 'missed'] as const) {
  const contextPath = 'examples/replay-' + variant + '.context.json';
  const context = JSON.parse((await readFile(contextPath, 'utf8')).trim());
  const cameraIds = camera.replayForDecision(rows, context.decisionAt)
    .filter((row: typeof rows[number]) => row.provenance?.variant === variant).map((row: typeof rows[number]) => row.id);
  const run = Bun.spawnSync([process.execPath, 'run', 'src/cli.ts', 'analyze', '--input', 'examples/replay-base.json',
    '--replay', logPath, '--replay-context', contextPath, '--json']);
  assert.equal(run.exitCode, 0, run.stderr.toString());
  const result = JSON.parse(run.stdout.toString());
  assert.equal(result.status, 'complete');
  assert.ok(result.expectedChoice);
  assert.deepEqual(result.replay.replayRows.map((row: { id: string }) => row.id), cameraIds);
  assert.deepEqual(result.posteriorSets.map((set: { probability: number }) => set.probability), variant === 'clear' ? [1, 0] : [0.5, 0.5]);
  console.log(variant + ': ' + JSON.stringify({
    decisionAt: result.replay.decisionAt, rowIds: cameraIds, confirmed: result.replay.applied.length,
    setWeights: result.posteriorSets.map((set: { id: string; probability: number }) => [set.id, set.probability]),
  }));

  if (variant === 'clear') {
    const original = rows.find(row => row.provenance?.variant === 'clear');
    const changed = { ...original, generation: 1, id: 'later-camera-take', source: { type: 'camera', label: 'USB camera' } };
    const afterSwitch = prepareReplay(base, [original, changed].map(row => JSON.stringify(row)).join('\n'), {
      ...context, fixture: undefined, source: changed.source, generation: 1,
    });
    assert.equal(afterSwitch.report.filtered.sourceOrGeneration, 1);
    assert.deepEqual(afterSwitch.report.replayRows.map(row => row.id), [changed.id]);
    assert.deepEqual(afterSwitch.input.evidence, base.evidence);
    console.log('source switch: previous take excluded');
  }
}
