import { Battle, TeamValidator } from 'pokemon-showdown';
import { enumerateChoices, type Player } from './choices';
import { clearObservation, readReplayWindow, type ReplayRecord } from './replay';
import { agreesWithHp, positionFromBattle, type Choice, type ObservedHp, type SnapshotScenario } from './simulator';
import type { InputFile } from './types';

const format = 'gen9championsvgc2026regmd';
const players = ['p1', 'p2'] as const;
const requestRegion = 'move_request';
const phaseRegion = 'decision_phase';
const payloadVersion = 'champions-move-decision/1';
const id = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const boosts = ['atk', 'def', 'spa', 'spd', 'spe', 'accuracy', 'evasion'] as const;
const conditions = ['trickRoomTurns', 'tailwindTurnsP1', 'tailwindTurnsP2'] as const;
type Bounds = ObservedHp[Player][number];
type Active = { species: string; hpPercent: Bounds; hpRecordId: string; hpCoverage: ReplayRecord['coverage'];
  status: string; boosts: Record<typeof boosts[number], number> };
type Available = { move: string; targetLoc: number };

class Abstain extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function requireFact(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new Abstain(code, message);
}

function ownOptions(value: unknown, slot: number): Available[] {
  requireFact(Array.isArray(value) && value.length > 0, 'missing-own-choices',
    'A verified move and target are needed for own slot ' + slot);
  return value.map(entry => {
    const { move, targetLoc } = record(entry);
    requireFact(text(move) && id(move) && typeof targetLoc === 'number' && [-2, -1, 0, 1, 2].includes(targetLoc),
      'invalid-own-choice', 'Expected a move name and verified target for own slot ' + slot);
    return { move: id(move), targetLoc };
  });
}

function observedSlot(token: unknown, slot: number, own: boolean,
    window: ReturnType<typeof readReplayWindow>, anchor: ReplayRecord): Active {
  const { species, status, hpRecordId, boosts: stages } = record(token);
  const region = 'hp_' + (own ? 'player_' : 'opponent_') + slot;
  requireFact(text(species) && id(species) && typeof status === 'string' &&
    ['', 'brn', 'frz', 'par', 'psn', 'slp', 'tox'].includes(status) && text(hpRecordId),
  'missing-active-state', 'Active slot ' + region + ' needs species, status and an HP observation');
  const allStages = record(stages);
  const stageValues = boosts.map(stat => allStages[stat]);
  requireFact(stageValues.every(stage => typeof stage === 'number' && Number.isInteger(stage) && Math.abs(stage) <= 6),
    'missing-stat-stages', 'All stat stages must be verified for ' + region);
  const row = window.byId.get(hpRecordId);
  requireFact(row && row.turn === anchor.turn && clearObservation(row, region) && row.observation?.stable &&
    row.observation.hpPercent && !row.coverage.missedCallbacks &&
    record(row.observation.value).moveRequestId === anchor.id,
  'missing-current-hp', 'HP for ' + region + ' is absent, uncertain or outside this move request');
  return { species: id(species), status, hpRecordId, hpCoverage: row.coverage, hpPercent: row.observation.hpPercent,
    boosts: Object.fromEntries(boosts.map((stat, i) => [stat, stageValues[i]])) as Active['boosts'] };
}

function readField(value: unknown) {
  const field = record(value);
  requireFact(typeof field.weather === 'string' && typeof field.terrain === 'string' &&
    conditions.every(name => Number.isSafeInteger(field[name]) && (field[name] as number) >= 0),
  'missing-field-state', 'Weather, terrain, Trick Room and both Tailwind durations must be verified');
  const durations = Object.fromEntries(conditions.map(name => [name, field[name]])) as InputFile['position']['field'];
  return { weather: field.weather, terrain: field.terrain, ...durations };
}

function openModel(model: NonNullable<InputFile['openingScenarios']>[number]): SnapshotScenario {
  const validator = new TeamValidator(format);
  const teams = players.map(player => {
    const selection = model.teams?.[player];
    requireFact(selection && Array.isArray(selection.team) && selection.team.length === 6 &&
      Array.isArray(selection.picked) && selection.picked.length === 4 && new Set(selection.picked).size === 4 &&
      selection.picked.every(slot => Number.isInteger(slot) && slot >= 1 && slot <= 6),
    'invalid-opening-model', 'Each opening hypothesis requires six legal sets and four distinct pick indices per side');
    const team = structuredClone(selection.team);
    const errors = validator.validateTeam(team);
    requireFact(!errors?.length, 'invalid-opening-model', 'An opening hypothesis contains an illegal team');
    return { name: player, team, picked: selection.picked };
  });
  const battle = new Battle({ formatid: format, seed: [1, 2, 3, 4], p1: teams[0], p2: teams[1] });
  requireFact(battle.choose('p1', 'team ' + teams[0]!.picked.join('')) &&
    battle.choose('p2', 'team ' + teams[1]!.picked.join('')),
  'invalid-opening-model', 'Showdown rejected an opening team selection');
  return { setId: model.setId, battle: battle.toJSON() };
}

function verifiedChoices(battle: Battle, player: Player, slots: (Available[] | undefined)[]) {
  const requests = battle[player].active.map((pokemon: any) => pokemon.getMoveRequestData().moves);
  return enumerateChoices(battle, player).filter(choice => {
    const parts = choice.protocol.split(', ');
    return parts.length === 2 && parts.every((part, slot) => {
      const parsed = /^move ([1-9]\d*)(?: (-?[12]))?$/.exec(part);
      if (!parsed) return false;
      const move = requests[slot]?.[Number(parsed[1]) - 1];
      const observed = slots[slot];
      return move?.pp > 0 && !move.disabled && (!observed || observed.some(option =>
        option.move === id(move.id) && option.targetLoc === Number(parsed[2] ?? 0)));
    });
  });
}

function currentRequest(window: ReturnType<typeof readReplayWindow>, anchor: ReplayRecord) {
  return !window.activeRows.slice(window.activeRows.indexOf(anchor) + 1).some(row => {
    const observation = row.observation;
    if (!observation) return false;
    if (observation.region === requestRegion || observation.region === 'move_request_closed') return true;
    if (observation.region !== phaseRegion) return false;
    const phase = record(observation.value);
    return row.turn !== anchor.turn || !clearObservation(row, phaseRegion) || !observation.stable ||
      row.coverage.missedCallbacks || phase.phase !== 'move' || phase.moveRequestId !== anchor.id;
  });
}

export function verifyVideoPublication(initial: { turn: number; requestId: string; matchId?: string; generation: number | null;
  decisionAt: string; mediaTimeSeconds?: number; source: ReplayRecord['source'] }, jsonl: string, value: unknown) {
  const context = record(value);
  const { source, turn, requestId, matchId, generation } = initial;
  try {
    const window = readReplayWindow(jsonl, { ...context, source, matchId, generation });
    const anchor = window.byId.get(requestId);
    const latest = window.activeRows.at(-1);
    const phase = record(latest?.observation?.value);
    const fresh = latest && latest.time > Date.parse(initial.decisionAt) &&
      (initial.mediaTimeSeconds === undefined || (typeof latest.mediaTimeSeconds === 'number' &&
        latest.mediaTimeSeconds > initial.mediaTimeSeconds && typeof window.mediaLimit === 'number'));
    if (anchor?.turn === turn && fresh && latest.turn === turn && clearObservation(latest, phaseRegion) &&
        latest.observation?.stable && !latest.coverage.missedCallbacks && phase.phase === 'move' &&
        phase.moveRequestId === requestId && currentRequest(window, anchor) &&
        !window.activeRows.some(row => row.turn !== undefined && row.turn > turn)) {
      return { status: 'current' as const, checkedAt: window.decisionAt, mediaTimeSeconds: window.mediaLimit,
        observationId: latest.id };
    }
  } catch {
    // Capture may have changed source or stopped while search was running.
  }
  return { status: 'abstained' as const, code: 'stale-publication',
    reason: 'No fresh verified frame confirms the same open move request after search' };
}

export function prepareVideoDecision(input: InputFile, jsonl: string, value: unknown) {
  const started = performance.now();
  try {
    const context = record(value);
    requireFact(text(context.decisionRecordId) && text(context.matchId) &&
      typeof context.generation === 'number' && Number.isSafeInteger(context.generation) && context.generation >= 0,
    'missing-decision-binding', 'A move request ID, match ID and source generation are required');
    let window: ReturnType<typeof readReplayWindow>;
    try {
      window = readReplayWindow(jsonl, value);
    } catch (error) {
      throw new Abstain('invalid-observation-window', (error as Error).message);
    }
    requireFact(window.source.type !== 'file' || typeof window.mediaLimit === 'number',
      'missing-media-cutoff', 'File decisions require both wall-clock and media cutoffs');
    const anchor = window.byId.get(context.decisionRecordId);
    requireFact(anchor && clearObservation(anchor, requestRegion) && !anchor.coverage.missedCallbacks &&
      anchor.observation?.stable, 'missing-move-request', 'No verified open move request at the selected cutoff');
    requireFact(anchor.turn !== undefined, 'missing-turn', 'The move request has no verified turn');
    const turn = anchor.turn;
    requireFact((context.turn === undefined || turn === context.turn) &&
      !window.activeRows.some(row => row.turn !== undefined && row.turn > turn),
    'wrong-turn', 'The requested turn does not match the current decision window');
    requireFact(currentRequest(window, anchor), 'stale-move-request', 'The selected request has been closed or superseded');

    const payload = record(anchor.observation.value);
    requireFact(payload.contractVersion === payloadVersion && payload.phase === 'move' && payload.player === input.player,
      'invalid-request', 'Expected a versioned doubles move request for our player side');
    const field = readField(payload.field);
    const state = record(payload.active);
    const own = record(payload.ownChoices);
    const firstSlot = ownOptions(own.slot1, 1);
    const deriveSecondSlot = own.slot2 === undefined && context.usePreparedOpeningTeam === true && turn === 1 &&
      !input.search?.scenarios?.length && Boolean(input.openingScenarios?.length);
    const slots = [firstSlot, deriveSecondSlot ? undefined : ownOptions(own.slot2, 2)];
    const active = {} as Record<Player, Active[]>;
    for (const player of players) {
      const mons = state[player];
      requireFact(Array.isArray(mons) && mons.length === 2, 'missing-active-state', 'Two verified active slots are required on each side');
      active[player] = mons.map((mon, slot) => observedSlot(mon, slot + 1, player === input.player, window, anchor));
    }
    const observedHp: ObservedHp = { p1: active.p1.map(mon => mon.hpPercent), p2: active.p2.map(mon => mon.hpPercent) };
    const prior = input.opponentSets.filter(set => set.weight > 0);
    let sourceScenarios: SnapshotScenario[] | undefined = input.search?.scenarios;
    let model = 'saved-scenarios';
    if (!sourceScenarios?.length && turn === 1 && input.openingScenarios?.length) {
      sourceScenarios = input.openingScenarios.filter(scenario => prior.some(set => set.id === scenario.setId)).map(openModel);
      model = 'opening-team-hypotheses';
    }
    requireFact(prior.length && sourceScenarios?.length && prior.every(set =>
      sourceScenarios!.filter(scenario => scenario.setId === set.id).length === 1),
    'missing-battle-model', 'The verified decision needs matching battle scenarios or complete opening team hypotheses');
    const compatible = sourceScenarios.filter(scenario => prior.some(set => set.id === scenario.setId)).flatMap(scenario => {
      let battle: Battle;
      try {
        battle = Battle.fromJSON(structuredClone(scenario.battle));
      } catch {
        throw new Abstain('invalid-battle-model', 'A saved battle scenario could not be restored');
      }
      if (battle.format.id !== format || battle.ended || battle.turn !== turn || battle.requestState !== 'move') return [];
      const projected = positionFromBattle(battle, true);
      if (battle.field.weather !== field.weather || battle.field.terrain !== field.terrain ||
          conditions.some(name => projected.field[name] !== field[name])) return [];
      if (!players.every(player => battle[player].requestState === 'move' && !battle[player].choice.actions.length &&
        battle[player].active.length === 2 && active[player].every((mon, slot) => {
          const candidate = battle[player].active[slot];
          return candidate && candidate.hp > 0 && !candidate.fainted && !candidate.volatiles.commanding && candidate.species.id === mon.species &&
            candidate.status === mon.status && agreesWithHp(candidate, mon.hpPercent) &&
            boosts.every(stat => candidate.boosts[stat] === mon.boosts[stat]);
        }))) return [];
      return [{ scenario, battle, projected }];
    });
    requireFact(compatible.length, 'no-matching-scenario', 'No battle scenario agrees with the verified turn, participants, HP and field');
    const eligible = compatible.map(({ battle }) => verifiedChoices(battle, input.player, slots));
    const choices: Choice[] = eligible[0]!.filter(choice => eligible.every(list => list.some(other =>
      choice.protocol === other.protocol && choice.id === other.id)));
    requireFact(choices.length, 'no-common-legal-pair', 'No verified move pair is legal in every matching scenario');
    const models = new Set(compatible.map(({ scenario }) => scenario.setId));
    return {
      status: 'ready' as const,
      input: { ...input, evidence: [], position: compatible[0]!.projected, opponentSets: prior.filter(set => models.has(set.id)),
        search: { ...input.search, ownChoices: choices, scenarios: compatible.map(({ scenario }) => ({
          setId: scenario.setId, battle: scenario.battle,
        })) } },
      observedHp,
      report: { turn, model, secondSlotSource: deriveSecondSlot ? 'user-prepared opening team; common simulator legality' : 'verified observation',
        observationMethod: context.observationMethod === 'manual' ? 'manual video annotation' : 'reader export',
        requestId: anchor.id, decisionAt: window.decisionAt, mediaTimeSeconds: window.mediaLimit, source: window.source,
        generation: window.generation, matchId: window.matchId, requestCoverage: anchor.coverage, active, field, legalProtocols: choices.map(choice => choice.protocol),
        survivingScenarios: [...models], filtered: window.filtered, adapterMs: performance.now() - started },
    };
  } catch (error) {
    if (!(error instanceof Abstain)) throw error;
    return { status: 'abstained' as const, code: error.code, reason: error.message, adapterMs: performance.now() - started };
  }
}
