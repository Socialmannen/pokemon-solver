import { Battle, PRNG } from 'pokemon-showdown';
import { applyContinuationWeights, enumerateChoices, enumerateReplacements, otherSide, sampleChoice, type Player } from './choices';
import type { Position, SetHypothesis } from './types';

export type Choice = { id: string; protocol: string; weight: number; policyPenalty?: number };
export type SnapshotScenario = { setId: string; battle: unknown; opponentChoices?: Choice[] };
export type ObservedHp = Record<Player, Array<{ min: number; max: number }>>;
export type SearchProgress = { depth: number; completed: number; total: number; elapsedMs: number };
export type SearchInput = {
  player: Player; ownChoices?: Choice[]; scenarios: SnapshotScenario[];
  timeMs: number; nodeBudget: number; minSamples: number; seed: number;
  maxDepth?: number; sampleLimit?: number; tactical?: boolean; expectedFormat?: string; hypotheses?: SetHypothesis[];
  allowReserves?: boolean;
  observedHp?: ObservedHp;
  evaluateAtReplacement?: boolean;
  allowTeamPreview?: boolean;
  onProgress?: (progress: SearchProgress) => void;
};
export type SearchRow = {
  ownPair: string; ownProtocol: string; opponentReply: string; replyProtocol: string;
  setId: string; score: number; opponentReplyWeight: number; setWeight: number; samples: number;
};
type Branch = { own: Choice; scenario: SnapshotScenario; reply: Choice; replyTotal: number };
type Seed = [number, number, number, number];

function seedWords(seed: number, sample: number): Seed {
  let value = ((seed ^ Math.imul(sample + 1, 0x9e3779b9)) >>> 0) || 1;
  const words: number[] = [];
  for (let index = 0; index < 4; index++) {
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    words.push(value & 0xffff);
  }
  return words as Seed;
}

function restore(snapshot: unknown): Battle {
  return Battle.fromJSON(structuredClone(snapshot));
}

function sideState(pokemonList: any[]): Position['p1'] {
  return pokemonList.map((pokemon: any) => pokemon ? ({
    species: pokemon.species.name,
    hp: pokemon.hp,
    maxHp: pokemon.maxhp,
    alive: !pokemon.fainted && pokemon.hp > 0,
    effectiveSpeed: pokemon.getStat('spe'),
  }) : ({ species: '', hp: 0, maxHp: 1, alive: false }));
}

export function positionFromBattle(battle: Battle, allowReserves?: boolean): Position {
  const reserveState = (side: any) => sideState(side.pokemon.filter((pokemon: any) => !side.active.includes(pokemon)));
  return {
    p1: sideState(battle.p1.active),
    p2: sideState(battle.p2.active),
    reserves: allowReserves ? { p1: reserveState(battle.p1), p2: reserveState(battle.p2) } : undefined,
    speedIncludesTailwind: true,
    field: {
      trickRoomTurns: battle.field.pseudoWeather.trickroom?.duration ?? 0,
      tailwindTurnsP1: battle.p1.sideConditions.tailwind?.duration ?? 0,
      tailwindTurnsP2: battle.p2.sideConditions.tailwind?.duration ?? 0,
    },
  };
}

export function agreesWithHp(pokemon: { hp: number; maxhp: number }, bounds: { min: number; max: number }) {
  return pokemon.maxhp > 0 && pokemon.hp * 100 >= bounds.min * pokemon.maxhp &&
    pokemon.hp * 100 <= bounds.max * pokemon.maxhp;
}

function applyRequest(battle: Battle, p1: string, p2: string) {
  if (!p1 && !p2) throw new Error('No actionable Showdown request');
  battle.sentLogPos = battle.log.length;
  if (p1 && !battle.choose('p1', p1)) throw new Error('Showdown rejected p1 choice: ' + p1);
  if (p2 && !battle.choose('p2', p2)) throw new Error('Showdown rejected p2 choice: ' + p2);
}

function choicesAtRequest(battle: Battle, player: Player, allowReserves?: boolean): Choice[] {
  const request = battle[player].requestState;
  if (allowReserves && request === 'switch') return enumerateReplacements(battle, player);
  if (allowReserves && request === '') return [{ id: 'Wait', protocol: '', weight: 1 }];
  return enumerateChoices(battle, player, allowReserves, allowReserves);
}

function terminalScore(battle: Battle, player: Player): number | undefined {
  if (!battle.ended) return undefined;
  return !battle.winner ? 0 : battle.winner === battle[player].name ? 100 : -100;
}

function countActions(log: string[], player: Player) {
  const acted = new Set<string>();
  for (const line of log) {
    const match = /^\|move\|(p[12][ab]):/.exec(line);
    if (match?.[1]?.startsWith(player)) acted.add(match[1]);
  }
  return acted.size / 2;
}

export function searchOneTurn(input: SearchInput, setWeights: Map<string, number>,
  evaluate: (position: Position, perspective: Player, battle: Battle) => { total: number }) {
  const started = performance.now();
  const maxDepth = input.maxDepth ?? 1;
  for (const number of [maxDepth, input.nodeBudget, input.minSamples]) {
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('Depth, node budget and minimum samples must be positive integers');
  }
  const sampleLimit = input.sampleLimit ?? Infinity;
  if (input.sampleLimit !== undefined && (!Number.isSafeInteger(sampleLimit) || sampleLimit < input.minSamples)) {
    throw new Error('Sample limit must cover the minimum number of samples');
  }
  if (!Number.isFinite(input.timeMs) || input.timeMs <= 0 || !Number.isSafeInteger(input.seed)) {
    throw new Error('Time must be positive and the seed must be an integer');
  }
  const scenarios = input.scenarios.filter(scenario => (setWeights.get(scenario.setId) ?? 0) > 0);
  for (const id of setWeights.keys()) {
    if (setWeights.get(id)! > 0 && scenarios.filter(scenario => scenario.setId === id).length !== 1) {
      throw new Error('Each surviving set requires exactly one snapshot: ' + id);
    }
  }
  let sharedObservation: string | undefined;
  const catalogs = scenarios.map(scenario => {
    const battle = restore(scenario.battle);
    if (input.expectedFormat && battle.format.id !== input.expectedFormat) {
      throw new Error('Snapshot format mismatch for ' + scenario.setId);
    }
    for (const player of ['p1', 'p2'] as const) {
      const side = battle[player];
      const restricted = side.requestState !== 'move' || side.pokemon.some((pokemon: any) => !pokemon.fainted && !side.active.includes(pokemon));
      const expanded = !(input.allowTeamPreview ? ['teampreview'] : ['move', 'switch', '']).includes(side.requestState) || (player === input.player && !side.requestState);
      if ((input.allowReserves ? expanded : restricted) || side.choice.actions.length || side.active.length !== 2) {
        throw new Error(input.allowReserves ? 'Expected an open doubles move or replacement request: ' + scenario.setId :
          'Expected an open doubles move request with no living reserves: ' + scenario.setId);
      }
    }
    const hypothesis = input.hypotheses?.find(set => set.id === scenario.setId);
    if (hypothesis) {
      const id = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
      const opponent = battle[otherSide(input.player)];
      const opponents = (input.allowReserves ? opponent.pokemon : opponent.active).filter(Boolean);
      for (const profile of [hypothesis, ...(hypothesis.partner ? [hypothesis.partner] : [])]) {
        const pokemon = opponents.find((opponent: any) => id(opponent.set.species) === id(profile.species));
        const set = pokemon?.set;
        if (!set || id(set.nature) !== id(profile.nature ?? '') ||
            id(set.ability) !== id(profile.ability ?? '') || id(set.item) !== id(profile.item ?? '') ||
            set.moves.map(id).sort().join(',') !== profile.moves.map(id).sort().join(',') ||
            ['hp', 'atk', 'def', 'spa', 'spd', 'spe'].some(stat => (set.evs[stat] ?? 0) !==
              (profile.evs?.[stat as keyof NonNullable<typeof profile.evs>] ?? 0))) {
          throw new Error('Snapshot set disagrees with the declared scenario: ' + scenario.setId);
        }
      }
    }
    const ownRequest = battle[input.player].getRequestData();
    const foe = otherSide(input.player);
    if (input.observedHp) {
      for (const player of ['p1', 'p2'] as const) {
        if (!battle[player].active.every((pokemon: any, slot: number) =>
          pokemon && input.observedHp?.[player][slot] && agreesWithHp(pokemon, input.observedHp[player][slot]!))) {
          throw new Error('Snapshot disagrees with observed HP intervals: ' + scenario.setId);
        }
      }
      for (const [slot, pokemon] of battle[input.player].active.entries()) {
        const active = ownRequest.pokemon[battle[input.player].pokemon.indexOf(pokemon)];
        active.condition = [input.observedHp[input.player][slot], pokemon.status, pokemon.fainted];
      }
    }
    const observation = JSON.stringify({
      turn: battle.turn,
      own: ownRequest,
      foe: battle[foe].active.map((pokemon: any, slot: number) => pokemon && [
        pokemon.species.id, input.observedHp ? [input.observedHp[foe][slot], pokemon.status, pokemon.fainted] :
          pokemon.getHealth().shared, pokemon.boosts,
      ]),
      weather: battle.field.weather,
      terrain: battle.field.terrain,
      field: positionFromBattle(battle).field,
    });
    if (sharedObservation !== undefined && sharedObservation !== observation) {
      throw new Error('Scenario disagrees with the shared observation: ' + scenario.setId);
    }
    sharedObservation = observation;
    return {
      scenario,
      speed: {
        setId: scenario.setId,
        probability: setWeights.get(scenario.setId)!,
        trickRoom: Boolean(battle.field.getPseudoWeather('trickroom')),
        pokemon: (['p1', 'p2'] as const).flatMap(side => battle[side].active.flatMap((pokemon: any, index: number) =>
          pokemon && !pokemon.fainted ? [{
            side, slot: index + 1, species: pokemon.species.name as string,
            unmodified: pokemon.getStat('spe', true, true) as number,
            effective: pokemon.getStat('spe') as number,
            samePriorityOrder: pokemon.getActionSpeed() as number,
          }] : [])),
      },
      own: input.ownChoices ?? choicesAtRequest(battle, input.player, input.allowReserves),
      replies: scenario.opponentChoices ?? applyContinuationWeights(choicesAtRequest(battle, otherSide(input.player), input.allowReserves)),
    };
  });
  const ownChoices = (catalogs[0]?.own ?? []).filter(choice =>
    catalogs.every(catalog => catalog.own.some(other => other.protocol === choice.protocol)));
  if (!ownChoices.length) throw new Error('No common own move pair across the surviving scenarios');

  const branches: Branch[] = [];
  for (const own of ownChoices) {
    for (const { scenario, replies } of catalogs) {
      const replyTotal = replies.reduce((sum, choice) => sum + choice.weight, 0);
      if (!(replyTotal > 0) || replies.some(reply => !Number.isFinite(reply.weight) || reply.weight < 0)) {
        throw new Error('Invalid or empty reply distribution for ' + scenario.setId);
      }
      for (const reply of replies) branches.push({ own, scenario, reply, replyTotal });
    }
  }

  let attempted = 0;
  let deepest = 0;
  const canPlay = () => attempted < input.nodeBudget && performance.now() - started < input.timeMs;
  const runBranch = (branch: Branch, depth: number, sample: number): number | undefined => {
    if (!canPlay()) return undefined;
    const battle = restore(branch.scenario.battle);
    battle.prng = new PRNG(seedWords(input.seed, sample));
    const policies = {
      p1: new PRNG(seedWords(input.seed ^ 0x4ab63912, sample)),
      p2: new PRNG(seedWords(input.seed ^ 0x71d81203, sample)),
    };
    const continuation = (player: Player) => sampleChoice(
      choicesAtRequest(battle, player, input.allowReserves), policies[player].random(), false,
    ).protocol;
    const advance = (p1: string, p2: string) => {
      applyRequest(battle, p1, p2);
      attempted++;
      if (!input.allowReserves && !battle.ended && battle.requestState !== 'move') {
        throw new Error('Unsupported request during the turn: ' + battle.requestState);
      }
      while (!input.evaluateAtReplacement && !battle.ended && battle.requestState === 'switch') {
        if (!canPlay()) return false;
        applyRequest(battle, continuation('p1'), continuation('p2'));
        attempted++;
      }
      return true;
    };
    for (let ply = 0; ply < depth; ply++) {
      if (!canPlay()) return undefined;
      const p1 = ply ? continuation('p1') : input.player === 'p1' ? branch.own.protocol : branch.reply.protocol;
      const p2 = ply ? continuation('p2') : input.player === 'p2' ? branch.own.protocol : branch.reply.protocol;
      if (!advance(p1, p2)) return undefined;
      deepest = Math.max(deepest, ply + 1);
      const terminal = terminalScore(battle, input.player);
      if (terminal !== undefined) return terminal;
    }

    const position = positionFromBattle(battle, input.allowReserves);
    if (!input.tactical) return evaluate(position, input.player, battle).total;

    if (!canPlay()) return undefined;
    const p1 = continuation('p1');
    const p2 = continuation('p2');
    const logStart = battle.log.length;
    if (!advance(p1, p2)) return undefined;
    const score = evaluate(position, input.player, battle);
    const foe = otherSide(input.player);
    const surviving = (team: Position['p1']) => team.filter(pokemon => pokemon.alive).length;
    const after = positionFromBattle(battle, input.allowReserves);
    const knockouts = (player: Player) => surviving([...position[player], ...(position.reserves?.[player] ?? [])]) -
      surviving([...after[player], ...(after.reserves?.[player] ?? [])]);
    const koThreat = (knockouts(foe) - knockouts(input.player)) / 2;
    const log = battle.log.slice(logStart);
    const actionAbility = countActions(log, input.player) - countActions(log, foe);
    const material = 'material' in score ? Number(score.material) : score.total / 100;
    return Math.max(-99, Math.min(99, 100 * (0.35 * material + 0.45 * koThreat + 0.20 * actionAbility)));
  };

  let best = { depth: 0, samples: 0, totals: [] as number[] };
  let committed = 0;
  for (let depth = 1; depth <= maxDepth && canPlay(); depth++) {
    const totals = branches.map(() => 0);
    const passStarted = performance.now();
    const planned = (depth === maxDepth ? sampleLimit : input.minSamples) * branches.length;
    const publish = input.onProgress && Number.isFinite(planned) ? input.onProgress : undefined;
    publish?.({ depth, completed: 0, total: planned, elapsedMs: 0 });
    let nextUpdate = passStarted + 500;
    for (let sample = 0; sample < sampleLimit && (sample < input.minSamples || depth === maxDepth); sample++) {
      const scores: number[] = [];
      for (const branch of branches) {
        try {
          const value = runBranch(branch, depth, sample);
          if (value === undefined) break;
          scores.push(value);
          if (publish && performance.now() >= nextUpdate) {
            const now = performance.now();
            publish({ depth, completed: sample * branches.length + scores.length, total: planned, elapsedMs: now - passStarted });
            nextUpdate = now + 500;
          }
        } catch (error) {
          throw new Error('Scenario ' + branch.scenario.setId + ' at depth ' + depth + ', sample ' + sample +
            ', ' + branch.own.protocol + ' vs ' + branch.reply.protocol + ': ' + String(error));
        }
      }
      if (scores.length !== branches.length) break;
      for (const [index, score] of scores.entries()) totals[index]! += score;
      if (depth === 1 || sample + 1 >= input.minSamples) {
        best = { depth, samples: sample + 1, totals: [...totals] };
        committed = attempted;
      }
    }
    if (best.depth < depth || best.samples < input.minSamples) break;
  }
  const rows: SearchRow[] = best.samples ? branches.map((branch, index) => ({
    ownPair: branch.own.id,
    ownProtocol: branch.own.protocol,
    opponentReply: branch.reply.id,
    replyProtocol: branch.reply.protocol,
    setId: branch.scenario.setId,
    score: best.totals[index]! / best.samples,
    opponentReplyWeight: branch.reply.weight / branch.replyTotal,
    setWeight: setWeights.get(branch.scenario.setId)!,
    samples: best.samples,
  })) : [];
  return {
    rows, completed: best.samples * branches.length, simulatedTurns: attempted, committedTurns: committed,
    speedByScenario: catalogs.map(catalog => catalog.speed),
    attempted, elapsedMs: Math.round(performance.now() - started), firstRoundComplete: best.samples > 0,
    minimumSamplesComplete: best.samples >= input.minSamples,
    depth: best.depth, deepest, samplesPerBranch: best.samples, totalBranches: branches.length,
  };
}
