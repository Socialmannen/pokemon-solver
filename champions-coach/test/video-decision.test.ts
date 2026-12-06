import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Battle } from 'pokemon-showdown';
import { positionFromBattle } from '../src/simulator';
import { prepareVideoDecision, verifyVideoPublication } from '../src/video-decision';
import type { InputFile } from '../src/types';
import fixture from '../examples/replay-base.json';

const source = { type: 'file', label: 'synthetic-decision.mp4' };
const decisionAt = '2026-12-05T11:00:00Z';
const context = { contractVersion: 'champions-observation/1', decisionRecordId: 'decision', matchId: 'fixture-battle',
  decisionAt, decisionMediaTimeSeconds: 12.5, source, generation: 1 };
const base = structuredClone(fixture) as unknown as InputFile;
type Observation = Record<string, unknown>;

function observations(input = base, battle = Battle.fromJSON(input.search!.scenarios[0]!.battle)) {
  const rows: Observation[] = [];
  const makeRow = (region: string, id: string, extra: Observation) => {
    const row = { contractVersion: context.contractVersion, id, kind: 'screen_observation', source,
      observedAt: decisionAt, mediaTimeSeconds: 12, turn: { status: 'known', value: battle.turn }, generation: 1,
      matchId: context.matchId, confidence: 1, coverage: { frame: 'clear', regions: { [region]: 'observed' } },
      observation: { region, status: 'observed', stable: true, ...extra } };
    rows.push(row);
    return row;
  };
  const active = Object.fromEntries((['p1', 'p2'] as const).map(side => [side, battle[side].active.map((mon: any, index: number) => {
    const hpRecordId = side + 'hp' + index;
    const hp = 100 * mon.hp / mon.maxhp;
    makeRow('hp_' + (side === input.player ? 'player' : 'opponent') + '_' + (index + 1), hpRecordId, {
      hpPercent: { min: Math.floor(hp), max: Math.max(2, Math.ceil(hp)) }, value: { moveRequestId: 'decision' },
    });
    return { species: mon.species.name, hpRecordId, status: mon.status, boosts: mon.boosts };
  })]));
  const payload = { contractVersion: 'champions-move-decision/1', player: input.player, phase: 'move', active,
    field: { ...positionFromBattle(battle).field, weather: battle.field.weather, terrain: battle.field.terrain },
    ownChoices: { slot1: [{ move: 'Protect', targetLoc: 0 }], slot2: [{ move: 'Throat Chop', targetLoc: 1 }] } };
  const anchor = makeRow('move_request', context.decisionRecordId, { value: payload });
  return { rows, payload, anchor };
}

const jsonl = (rows: Observation[]) => rows.map(row => JSON.stringify(row)).join('\n');

test('timed observations produce a verified legal pair through the public CLI and preserve HP uncertainty', async () => {
  const model = structuredClone(base);
  const scenario = model.search!.scenarios[1]!;
  const battle = Battle.fromJSON(scenario.battle);
  battle.p1.active[0].hp = 2;
  battle.p2.active[0].hp = 2;
  battle.makeRequest('move');
  scenario.battle = battle.toJSON();
  const data = observations(model);
  const exporterModule = '../../champions-video-lokal/src/decision-request.mjs';
  const { createDecisionRequestExporter } = await import(exporterModule) as {
    createDecisionRequestExporter: () => { update: (frame: Observation) => {
      rows: Observation[];
      context?: typeof context;
    } };
  };
  const panel = (value: unknown) => ({ status: 'observed', confidence: 1, value });
  const panels = Object.fromEntries(([model.player, model.player === 'p1' ? 'p2' : 'p1'] as const)
    .flatMap((side, index) => (data.payload.active[side] ?? []).map((active: { hpRecordId: string; species: string; status: string; boosts: unknown }, slot: number) => {
      const region = index === 0 ? 'player' : 'opponent';
      const hp = data.rows.find(row => row.id === active.hpRecordId)?.observation as { hpPercent: unknown };
      return [region + '_' + (slot + 1), panel({ ...active, hpPercent: hp.hpPercent })];
    })));
  const options = (slot: 'slot1' | 'slot2') => panel({ complete: true,
    options: data.payload.ownChoices[slot].map(choice => ({ ...choice, targetVerified: true })) });
  const exporter = createDecisionRequestExporter();
  const frame = (index: number, phase: string) => ({
    ...data.anchor, id: 'synthetic-panel-' + index, observedAt: new Date(Date.parse(decisionAt) + index * 250).toISOString(),
    mediaTimeSeconds: 12 + index / 4, presentedFrames: index,
    coverage: { frame: 'clear', regions: { move_menu_panels: 'observed' } },
    observation: { region: 'move_menu_panels', status: 'observed', stable: true, value: { phase,
      panels: { ...panels, player: panel(model.player), field: panel(data.payload.field), slot1: options('slot1'), slot2: options('slot2') } } },
    provenance: { role: 'input', fixture: true },
  });
  expect(exporter.update(frame(0, 'move')).rows).toHaveLength(0);
  const opened = exporter.update(frame(1, 'move'));
  expect(opened.rows).toHaveLength(5);
  if (!opened.context) throw new Error('Camera exporter did not produce a decision context');
  const freshFrame = frame(2, 'move');
  const fresh = exporter.update(freshFrame);
  const cameraRows = [...opened.rows, ...fresh.rows];
  const checked = prepareVideoDecision(model, jsonl(cameraRows), opened.context);
  if (checked.status !== 'ready') throw new Error(checked.reason);
  const publication = { ...opened.context, decisionAt: freshFrame.observedAt, decisionMediaTimeSeconds: freshFrame.mediaTimeSeconds };
  expect(verifyVideoPublication(checked.report, jsonl(cameraRows), publication)).toMatchObject({ status: 'current' });
  const closedFrame = frame(3, 'forced_switch');
  const closed = exporter.update(closedFrame);
  expect(verifyVideoPublication(checked.report, jsonl([...cameraRows, ...closed.rows]), {
    ...publication, decisionAt: closedFrame.observedAt, decisionMediaTimeSeconds: closedFrame.mediaTimeSeconds,
  })).toMatchObject({ code: 'stale-publication' });
  const temporary = mkdtempSync(join(tmpdir(), 'champions-video-decision-'));
  try {
    const input = join(temporary, 'model.json');
    const replay = join(temporary, 'video.jsonl');
    const timing = join(temporary, 'context.json');
    writeFileSync(input, JSON.stringify({ ...model, search: { ...model.search, samplesPerRound: 1 } }));
    const publicationFile = join(temporary, 'publication.json');
    writeFileSync(replay, jsonl(cameraRows));
    writeFileSync(timing, JSON.stringify(opened.context));
    writeFileSync(publicationFile, JSON.stringify(publication));
    const process = Bun.spawn([Bun.argv[0]!, 'run', 'src/cli.ts', 'analyze', '--input', input, '--replay', replay,
      '--replay-context', timing, '--video-decision', '--video-publication-context', publicationFile, '--hp-only', '--max-depth', '1', '--node-budget', '1200', '--time-ms', '8000', '--json'],
    { stdout: 'pipe', stderr: 'pipe' });
    const [code, stdout, stderr] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()]);
    if (code !== 0) throw new Error(stderr || stdout);
    const report = JSON.parse(stdout);
    expect(report.status).toBe('complete');
    expect(report.videoDecision.turn).toBe(4);
    expect(report.publication.status).toBe('current');
    expect(report.videoDecision.active.p2[0].hpPercent).toEqual({ min: 0, max: 2 });
    expect(report.videoDecision.requestCoverage.regions.move_request).toBe('observed');
    expect(report.videoDecision.active.p2[0].hpCoverage.regions.hp_opponent_1).toBe('observed');
    expect(report.videoDecision.survivingScenarios).toHaveLength(2);
    expect(report.videoDecision.legalProtocols).toEqual(['move 2, move 1 1']);
    expect(report.robustChoice.protocol).toBe('move 2, move 1 1');
    expect(report.videoDecision.adapterMs).toBeGreaterThan(0);
    expect(report.search.elapsedMs).toBeGreaterThan(0);
    if (Bun.env.CHAMPIONS_VIDEO_TIMING === '1') console.log(JSON.stringify({
      adapterMs: report.videoDecision.adapterMs, searchMs: report.search.elapsedMs,
      branches: report.search.totalBranches, samplesPerBranch: report.search.samplesPerBranch,
      protocol: report.robustChoice.protocol,
    }));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}, 20_000);

test('opening team hypotheses generate turn-one snapshots without a saved end state', () => {
  const model = structuredClone(base);
  const unselected = [
    { species: 'Scizor', ability: 'Technician', item: '', moves: ['Bullet Punch', 'Protect'], nature: 'Hardy', evs: { hp: 32, spe: 32 }, level: 50 },
    { species: 'Corviknight', ability: 'Pressure', item: '', moves: ['Brave Bird', 'Protect'], nature: 'Hardy', evs: { hp: 32, spe: 32 }, level: 50 },
  ];
  const teamsFor = (battle: Battle) => Object.fromEntries((['p1', 'p2'] as const).map(side => [side, {
    team: [...battle[side].team, ...unselected], picked: [1, 2, 3, 4],
  }])) as NonNullable<InputFile['openingScenarios']>[number]['teams'];
  model.openingScenarios = model.search!.scenarios.map(scenario => ({
    setId: scenario.setId, teams: teamsFor(Battle.fromJSON(scenario.battle)),
  }));
  const opening = model.openingScenarios[0]!.teams;
  const battle = new Battle({ formatid: 'gen9championsvgc2026regmd', seed: [1, 2, 3, 4],
    p1: { name: 'p1', team: opening.p1.team }, p2: { name: 'p2', team: opening.p2.team } });
  expect(battle.choose('p1', 'team 1234') && battle.choose('p2', 'team 1234')).toBe(true);
  model.search = undefined;
  const result = prepareVideoDecision(model, jsonl(observations(model, battle).rows), context);
  if (result.status !== 'ready') throw new Error(result.reason);
  expect(result.report.turn).toBe(1);
  expect(result.report.model).toBe('opening-team-hypotheses');
  expect(result.input.search.scenarios).toHaveLength(1);
  const annotation = observations(model, battle);
  Reflect.deleteProperty(annotation.payload.ownChoices, 'slot2');
  expect(prepareVideoDecision(model, jsonl(annotation.rows), context)).toMatchObject({ code: 'missing-own-choices' });
  const prepared = prepareVideoDecision(model, jsonl(annotation.rows), { ...context, usePreparedOpeningTeam: true,
    observationMethod: 'manual' });
  if (prepared.status !== 'ready') throw new Error(prepared.reason);
  expect(prepared.report.secondSlotSource).toContain('user-prepared');
  expect(prepared.report.observationMethod).toBe('manual video annotation');
  expect(prepared.report.legalProtocols).toContain('move 2, move 1 1');
  expect(prepared.report.legalProtocols.every(protocol => protocol.startsWith('move 2, '))).toBe(true);
});

test('missing or mismatched turn, missing or illegal choices and closed requests cause abstention', () => {
  const data = observations();
  const check = (rows: Observation[], input = context) => prepareVideoDecision(base, jsonl(rows), input);
  expect(prepareVideoDecision(base, jsonl(data.rows), { ...context, turn: 3 })).toMatchObject({ code: 'wrong-turn' });
  const withoutTurn = data.rows.map(row => row === data.anchor ? { ...row, turn: { status: 'unknown' } } : row);
  expect(check(withoutTurn)).toMatchObject({ code: 'missing-turn' });
  const oldTurn = { ...data.rows[0]!, id: 'later-turn', turn: { status: 'known', value: 5 } };
  expect(check([...data.rows, oldTurn])).toMatchObject({ code: 'wrong-turn' });
  const close = { ...data.anchor, id: 'closed', observation: { ...data.anchor.observation, region: 'move_request_closed' } };
  expect(check([...data.rows, close])).toMatchObject({ code: 'stale-move-request' });
  expect(check(data.rows, { ...context, matchId: 'another-match' })).toMatchObject({ code: 'invalid-observation-window' });
  const recapture = { ...data.anchor, id: 'different-take', generation: 2 };
  expect(check([...data.rows, recapture])).toMatchObject({ code: 'invalid-observation-window' });
  const wrongHpRequest = { ...data.rows[0]!, observation: { ...(data.rows[0]!.observation as Observation),
    value: { moveRequestId: 'old-request' } } };
  expect(check([wrongHpRequest, ...data.rows.slice(1)])).toMatchObject({ code: 'missing-current-hp' });
  data.payload.ownChoices.slot2 = [];
  expect(check(data.rows)).toMatchObject({ code: 'missing-own-choices' });
  data.payload.ownChoices.slot2 = [{ move: 'Throat Chop', targetLoc: 0 }];
  expect(check(data.rows)).toMatchObject({ code: 'no-common-legal-pair' });
});

test('a same-turn phase change cancels advice even if the old request is seen again', () => {
  const data = observations();
  const initial = prepareVideoDecision(base, jsonl(data.rows), context);
  if (initial.status !== 'ready') throw new Error(initial.reason);
  const phase = (id: string, value: string, milliseconds: number) => ({ ...data.anchor, id,
    observedAt: new Date(Date.parse(decisionAt) + milliseconds).toISOString(),
    mediaTimeSeconds: 12.5 + milliseconds / 1000, coverage: { frame: 'clear', regions: { decision_phase: 'observed' } },
    observation: { region: 'decision_phase', stable: true, status: 'observed',
      value: { phase: value, moveRequestId: 'decision' } } });
  const switchMenu = phase('switch-menu', 'forced_switch', 500);
  const nextFrame = phase('next-frame', 'move', 1000);
  const publication = { ...context, decisionAt: '2026-12-05T11:00:01Z', decisionMediaTimeSeconds: 13.5 };
  expect(verifyVideoPublication(initial.report, jsonl(data.rows), publication)).toMatchObject({ code: 'stale-publication' });
  expect(verifyVideoPublication(initial.report, jsonl([...data.rows, nextFrame]), publication)).toMatchObject({ status: 'current' });
  expect(verifyVideoPublication(initial.report, jsonl([...data.rows, switchMenu, nextFrame]), publication))
    .toMatchObject({ code: 'stale-publication' });
  expect(prepareVideoDecision(base, jsonl([...data.rows, switchMenu]), publication)).toMatchObject({ code: 'stale-move-request' });
});

test('future and oracle observations cannot complete a request', () => {
  const data = observations();
  const hp = data.rows[0]!;
  const rest = data.rows.slice(1);
  expect(prepareVideoDecision(base, jsonl([...rest, { ...hp, mediaTimeSeconds: 13 }]), context))
    .toMatchObject({ code: 'missing-current-hp' });
  expect(prepareVideoDecision(base, jsonl([...rest, { ...hp, observedAt: '2026-12-05T11:00:01Z' }]), context))
    .toMatchObject({ code: 'missing-current-hp' });
  expect(prepareVideoDecision(base, jsonl([...rest, { ...hp, provenance: { role: 'test_oracle' } }]), context))
    .toMatchObject({ code: 'missing-current-hp' });
  expect(prepareVideoDecision(base, jsonl([...data.rows, { ...data.anchor, id: 'future', mediaTimeSeconds: 13 }]), context))
    .toMatchObject({ status: 'ready', report: { requestId: 'decision', filtered: { future: 1 } } });
});
