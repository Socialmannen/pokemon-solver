import { Battle, PRNG } from 'pokemon-showdown';
import { enumerateChoices, enumerateReplacements, type Player } from '../src/choices';
import { decisionLottery, decisionRng } from '../src/lottery';
import { previewOrders, previewProtocol } from '../src/preview';
import { scorePolicy, type Policy } from './experiment-policy';
import { formatid, type Entry } from './training-pool';
import { valueEncoder, type Prior } from '../src/value-net';
import { chooseLeagueMove, type LeaguePolicy, type Transition } from './league-policy';
import { eliteEncoder } from '../src/elite-observation';
import { weightedLeagueDecision, weightedPlay } from './league-weighted';

type BattleSeed = [number, number, number, number];
export type Job = {
  id: number; stage: 'development' | 'holdout'; teams: [Entry[], Entry[]]; seed: number;
  candidate: Policy; opponent: Policy; maxTurns: number;
  valuePriors?: Prior[]; openingMove?: Partial<Record<Player, string>>;
  elite?: true;
  league?: { candidate: LeaguePolicy; opponent?: LeaguePolicy; collect: boolean; weighted?: { both: boolean } };
};
const sides = ['p1', 'p2'] as const;
export function scramble(seed: number, index: number, stream: number): number {
  let state = (seed ^ Math.imul(index + 1, 0x9e3779b9) ^ stream) >>> 0;
  state = Math.imul(state ^ (state >>> 16), 0x21f0aaad);
  state = Math.imul(state ^ (state >>> 15), 0x735a2d97);
  return (state ^ (state >>> 15)) >>> 0;
}

export function battleSeed(seed: number): BattleSeed {
  return [0, 1, 2, 3].map(word => scramble(seed, word, 0x11977325) & 0xffff) as BattleSeed;
}

export function previewChoices(battle: Battle, player: Player) {
  const side = battle[player];
  return previewOrders(side.pokemon.length).map(order => {
    const leads = order.slice(0, 2).map(index => side.pokemon[index]!);
    const types = new Set(leads.flatMap(pokemon => pokemon.species.types));
    const support = leads.some(pokemon => pokemon.moves.some((move: string) =>
      ['tailwind', 'trickroom', 'fakeout', 'followme', 'ragepowder'].includes(move)));
    const value = types.size * 0.2 + Number(support) * 0.5;
    return { id: previewProtocol(order), protocol: previewProtocol(order), weight: Math.exp(value) };
  });
}

export type ReferenceChoice = (battle: Battle, side: Player, options: ReturnType<typeof enumerateChoices>) => string;

export function playPair(job: Job, referenceChoice?: ReferenceChoice, candidateChoice?: ReferenceChoice,
  encodeElite = eliteEncoder([])) {
  const seed = battleSeed(job.seed);
  const encode = job.valuePriors && valueEncoder(job.valuePriors);
  const games = sides.map(candidateSide => {
    const battle = new Battle({ formatid, seed: [...seed], p1: { name: 'p1', team: structuredClone(job.teams[0]) },
      p2: { name: 'p2', team: structuredClone(job.teams[1]) } });
    const candidateRng = decisionRng(scramble(job.seed, 0, 0x8439aa23));
    const opponentRng = decisionRng(scramble(job.seed, 1, 0x8439aa23));
    const steps = [];
    const elite: Array<ReturnType<typeof encodeElite> & { player: Player; selected: number }> = [];
    const positions: number[][] = [];
    const transitions: { player: Player; transition: Transition; fromSearch?: true }[] = [];
    const weighted = { attempted: 0, selected: 0, changed: 0 };
    while (!battle.ended && battle.turn <= job.maxTurns && steps.length < job.maxTurns * 8) {
      const turn = battle.turn;
      const request = battle.requestState;
      if (request === 'move' && encode && !job.league) {
        positions.push(encode(battle, 'p1'), encode(battle, 'p2'));
      }
      const startedAt = battle.log.length;
      const choices: Partial<Record<Player, unknown>> = {};
      const eliteOptions: Partial<Record<Player, string[]>> = {};
      const protocols: Partial<Record<Player, string>> = {};
      battle.sentLogPos = startedAt;
      for (const player of sides) {
        const mode = battle[player].requestState;
        const options = mode === 'teampreview' ? previewChoices(battle, player) :
          mode === 'switch' ? enumerateReplacements(battle, player) :
          mode === 'move' ? enumerateChoices(battle, player, true, true) : null;
        if (!options) continue;
        if (!options.length) {
          const own = battle[player];
          // Showdown can require a move to resolve and fail when its only
          // target is gone, e.g. Encore-locked Helping Hand with no partner.
          const defaultAccepted = own.choose('default') && own.isChoiceDone();
          const details = { pair: job.id, turn, player, mode, defaultAccepted,
            defaultChoice: defaultAccepted ? own.getChoice() : undefined, error: own.choice.error,
            active: own.activeRequest?.active, slots: own.active.map((mon: any) => mon && [mon.species.name, mon.hp]) };
          own.clearChoice();
          if (!defaultAccepted || (referenceChoice && player !== candidateSide && !candidateChoice)) {
            throw new Error('Empty league choices: ' + JSON.stringify(details));
          }
          protocols[player] = 'default';
          choices[player] = { selected: 'default', forcedChoice: details.defaultChoice };
          continue;
        }
        if (job.elite) eliteOptions[player] = options.map(option => option.protocol);
        const policy = mode === 'move' ? (player === candidateSide ? job.candidate : job.opponent) : frozenSelection;
        const random = player === candidateSide ? candidateRng : opponentRng;
        const overrideChoice = player === candidateSide ? candidateChoice : referenceChoice;
        if (overrideChoice && (mode === 'move' || mode === 'switch')) {
          const selected = overrideChoice(battle, player, options);
          if (!options.some(option => option.protocol === selected)) throw new Error('Policy produced no verified legal action');
          protocols[player] = selected;
          choices[player] = { selected };
          continue;
        }
        const actor = player === candidateSide ? job.league?.candidate : job.league?.opponent;
        if (actor && encode && (mode === 'move' || mode === 'switch')) {
          const search = job.league?.weighted && (job.league.weighted.both || player === candidateSide) &&
            mode === 'move' && battle.turn <= weightedPlay.openingTurns && options.length > 1;
          const choice = chooseLeagueMove(battle, player, options, encode(battle, player), actor, random.random(),
            search ? weightedPlay.ownChoices : 0);
          let ranked: ReturnType<typeof weightedLeagueDecision>;
          if (search) {
            weighted.attempted++;
            const searchRng = new PRNG(battleSeed(scramble(job.seed, steps.length, player === candidateSide ? 0x7d1b3d21 : 0xd93f159b)));
            ranked = weightedLeagueDecision(battle, player, choice.shortlist, actor.value, encode, searchRng);
            if (ranked) {
              weighted.selected++;
              weighted.changed += Number(ranked.protocol !== choice.protocol);
            }
          }
          const selected = ranked?.protocol ?? choice.protocol;
          protocols[player] = selected;
          choices[player] = ranked ? { selected, search: weightedPlay.variant } : { selected };
          if (job.league?.collect && player === candidateSide) {
            transitions.push({ player, transition: choice.transition, ...(ranked ? { fromSearch: true as const } : {}) });
          }
          continue;
        }
        const lottery = decisionLottery(scorePolicy(options, policy), { seed: job.seed, temperature: 1, pointTolerance: 12 }, random.random());
        const override = battle.turn === 1 && mode === 'move' && player === candidateSide ? job.openingMove?.[player] : undefined;
        const selected = override ?? lottery.selected?.choice ?? lottery.fallback?.choice;
        if (!selected) throw new Error('No legal selection for ' + player + ' in ' + mode);
        protocols[player] = selected;
        choices[player] = { selected, fallback: lottery.warning,
          ...(job.league ? {} : { options: lottery.weights.map(row => [row.choice, row.weight, row.value]) }) };
      }
      if (!Object.keys(protocols).length) throw new Error('No playable request: ' + request);
      for (const player of sides) {
        const selected = protocols[player];
        const legal = eliteOptions[player];
        if (legal && selected) {
          const target = legal.indexOf(selected);
          if (target < 0) throw new Error('Elite export target was not legal');
          elite.push({ ...encodeElite(battle, player, legal), player, selected: target });
        }
      }
      for (const player of sides) {
        const selected = protocols[player];
        if (selected && !battle.choose(player, selected)) throw new Error('Rejected ' + player + ': ' + battle[player].choice.error);
      }
      const events = battle.log.slice(startedAt).filter(line => !line.startsWith('|t:|'));
      if (events.some(line => /^\|(?:error|bigerror)\||STACK LIMIT EXCEEDED|LINE LIMIT EXCEEDED/.test(line))) {
        throw new Error('Showdown emitted an engine error: ' + events.join('\n'));
      }
      steps.push({ turn, request, choices, events });
    }
    return { candidateSide, steps, ...(job.elite ? { elite } : {}), ...(encode ? { positions } : {}), ...(job.league?.collect ? { transitions } : {}), ...(job.league?.weighted ? { weighted } : {}),
      winner: battle.ended ? battle.winner || 'tie' : null,
      turns: battle.turn, score: !battle.ended ? null : battle.winner ? Number(battle.winner === candidateSide) : 0.5 };
  });
  return { ...job, battleSeed: seed, games };
}

const frozenSelection = { name: 'common-preview-and-switch', exponent: 1 };
