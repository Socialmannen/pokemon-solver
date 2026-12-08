import { expect, test } from 'bun:test';
import { enumerateChoices } from '../../champions-coach/src/choices';
import { evaluatePosition } from '../../champions-coach/src/evaluation';
import { rankCandidates, type Outcome } from '../../champions-coach/src/matrix';
import { searchOneTurn } from '../../champions-coach/src/simulator';
import { Battle } from '../../champions-coach/node_modules/pokemon-showdown/dist/sim/battle.js';
import { applyStep, publicLog, start, type Set } from '../coach';
import catalog from '../catalogs/reg-md-doubles.json';
import { chooseExpectedMove, moveCoverage, moveDecisionSeed, probeMoveAlternatives } from '../move-ranking';
import { fixturesModel } from './fixtures';
import { continueFromObservation } from '../observed-turns';
import { publicProtocol } from '../extension/protocol.mjs';

const row = (action: string, score: number, reply = 'r1', setId = 'a', setWeight = 1, opponentReplyWeight = 1): Outcome =>
  ({ ownPair: action, ownProtocol: action, opponentReply: reply, replyProtocol: reply, setId, score, setWeight, opponentReplyWeight });

test('expected value averages sampled payoffs, replies within each set, then the weighted sets', () => {
  const rows = [row('risk', 20, 'r1', 'a', 3, 3), row('risk', 28, 'r1', 'a', 3, 3),
    row('risk', -8, 'r2', 'a', 3, 1), row('risk', 0, 'r3', 'b', 1),
    row('safe', 10, 'r1', 'a', 3, 3), row('safe', 10, 'r2', 'a', 3, 1), row('safe', 10, 'r3', 'b', 1)];
  expect(rankCandidates(rows).robust[0]?.ownPair).toBe('safe');
  expect(chooseExpectedMove(rows, 17)).toMatchObject({ protocol: 'risk', heuristic: 12,
    lottery: { best: 12, options: [{ protocol: 'risk', weight: 1 }] } });
});

test('the stable lottery favors higher scores, excludes values below the floor and caps a wide menu', () => {
  const sameDecision = moveDecisionSeed('synthetic', 'p1', 4, 11);
  const scores = (best: number) => {
    const band = 0.03 * Math.max(1, Math.abs(best));
    return [row('best', best), row('near', best - band / 4), row('edge', best - band),
      row('outside', best - band * 1.001)];
  };
  for (const best of [-10, 0, 10]) {
    const rows = scores(best);
    const result = chooseExpectedMove(rows, sameDecision)!;
    expect(chooseExpectedMove([...rows].reverse(), sameDecision)).toEqual(result);
    expect(result.lottery.options.map(option => option.protocol)).toEqual(['best', 'near', 'edge']);
    const [first, near, edge] = result.lottery.options;
    expect(first!.weight).toBeGreaterThan(near!.weight);
    expect(near!.weight).toBeGreaterThan(edge!.weight);
    const samples = Array.from({ length: 512 }, (_, index) =>
      chooseExpectedMove(rows, moveDecisionSeed('synthetic', 'p1', 4, index))!.protocol);
    expect(samples).not.toContain('outside');
    expect(samples.filter(protocol => protocol === 'best').length).toBeGreaterThan(samples.filter(protocol => protocol === 'near').length);
  }
  const wide = chooseExpectedMove([row('best', 10), ...Array.from({ length: 30 }, (_, index) =>
    row('alt-' + index, 9.7))], sameDecision)!;
  expect(wide.lottery.options).toHaveLength(4);
  expect(wide.lottery.options[0]!.weight).toBeGreaterThan(0.9);
  expect(chooseExpectedMove([row('best', 10), row('near', 9.8)], sameDecision)?.protocol).not.toBe('outside');
  expect(chooseExpectedMove([row('replacement', 11)], sameDecision)?.protocol).toBe('replacement');
});

const species = (name: string) => structuredClone(catalog.opponentSets.find(set => set.species === name)) as Set;

test('Showdown resolves Mega Staraptor immunity, Mega Lopunny Scrappy and the same target slot after a switch', () => {
  const staraptor = species('Staraptor');
  const lopunny = { ...staraptor, species: 'Lopunny', item: 'Lopunnite', ability: 'Limber',
    moves: ['Close Combat', 'Fake Out', 'Quick Attack', 'Protect'] };
  const froslass = { ...species('Froslass'), moves: ['Blizzard', 'Shadow Ball', 'Aurora Veil', 'Icy Wind'] };
  const opponent = [froslass, species('Heatran'), species('Kingambit'), ...fixturesModel.hypotheses[0]!.opponent.slice(3)];
  const opening = (attacker: Set) => {
    const own = [attacker, species('Heatran'), ...fixturesModel.own.slice(2)];
    const battle = start(own, opponent, 'p1', [1, 2, 3, 4]);
    applyStep(battle, { p1: 'team 1234', p2: 'team 1234' });
    return battle;
  };
  const star = opening(staraptor);
  const own = 'move 1 1 mega, move 4';
  const simulated = (initial: Battle, reply: string) => {
    const battle = Battle.fromJSON(structuredClone(initial.toJSON()));
    applyStep(battle, { p1: own, p2: reply });
    return { battle, log: publicLog(battle).join('\n') };
  };
  const immune = simulated(star, 'move 3, move 4');
  expect(immune.battle.p1.active[0]!.ability).toBe('contrary');
  expect(immune.log).toContain('|-immune|p2a: Froslass');
  const switchIn = simulated(star, 'switch 3, move 4');
  expect(switchIn.log).toContain('|-damage|p2a: Kingambit|');
  const scrappy = simulated(opening(lopunny), 'move 3, move 4');
  expect(scrappy.battle.p1.active[0]!.ability).toBe('scrappy');
  expect(scrappy.log).toContain('|-damage|p2a: Froslass|');

  const choices = enumerateChoices(star, 'p2', true, true)
    .sort((a, b) => b.weight - a.weight || a.protocol.localeCompare(b.protocol));
  const shortlist = moveCoverage(star, 'p2', choices, 2).map(choice => choice.protocol);
  expect(shortlist.some(protocol => protocol.includes('switch '))).toBe(true);
  expect(shortlist.some(protocol => protocol.split(', ')[0]?.startsWith('move 3'))).toBe(true); // Aurora Veil
  expect(shortlist.some(protocol => protocol.split(', ')[1]?.startsWith('move 4'))).toBe(true); // Protect
  expect(shortlist.some(protocol => /^move 1 \d mega, move [123]/.test(protocol) ||
    /^move [124](?: [12])?, move [123](?: [12])?$/.test(protocol))).toBe(true);
});

test('a same-target probe brings High Horsepower into the shortlist against healthy Heatran', () => {
  const own = [species('Rillaboom'), species('Froslass'), ...fixturesModel.own.slice(2)];
  const heatran = { ...species('Heatran'), moves: ['Stealth Rock'] };
  const slowReserve = { ...species('Kingambit'), species: 'Torkoal', ability: 'White Smoke', item: '', moves: ['Protect'] };
  const opponent = [heatran, { ...species('Staraptor'), moves: ['Protect'] },
    species('Kingambit'), slowReserve, ...fixturesModel.hypotheses[0]!.opponent.slice(4)];
  const battle = start(own, opponent, 'p1', [1, 2, 3, 4]);
  applyStep(battle, { p1: 'team 1234', p2: 'team 1234' });
  const baselineMove = 'move 2 1, move 4';
  const coverageMove = 'move 4 1, move 4';
  const reply = { id: 'Set hazards and protect', protocol: 'move 1, move 1', weight: 1 };
  const all = enumerateChoices(battle, 'p1', true);
  const baseline = all.filter(choice => choice.protocol === baselineMove);
  expect(baseline).toHaveLength(1);
  const simulate = (protocol: string, hp: number) => {
    const copy = Battle.fromJSON(structuredClone(battle.toJSON()));
    copy.p2.active[0]!.hp = hp;
    applyStep(copy, { p1: protocol, p2: reply.protocol });
    return publicLog(copy);
  };
  const targetFainted = (log: string) => log.includes('|faint|p2a: Heatran');
  expect(targetFainted(simulate(baselineMove, 65))).toBe(false);
  expect(targetFainted(simulate(coverageMove, 65))).toBe(true);
  expect(targetFainted(simulate(baselineMove, 5))).toBe(true);
  battle.p2.active[0]!.hp = 65;
  const shortlist = probeMoveAlternatives('p1', { setId: 'heatran', battle: battle.toJSON(), opponentChoices: [reply] },
    all, baseline, 3, 2_000);
  expect(shortlist.map(choice => choice.protocol)).toContain(coverageMove);

  const rankAt = (hp: number) => {
    battle.p2.active[0]!.hp = hp;
    const result = searchOneTurn({ player: 'p1', ownChoices: all.filter(choice =>
      [baselineMove, coverageMove].includes(choice.protocol)), scenarios: [
      { setId: 'heatran', battle: battle.toJSON(), opponentChoices: [reply] },
    ], allowReserves: true, minSamples: 32, nodeBudget: 192, timeMs: 5_000, seed: 116 },
    new Map([['heatran', 1]]), evaluatePosition);
    expect(result.minimumSamplesComplete).toBe(true);
    return rankCandidates(result.rows).expected[0]?.protocol;
  };
  expect(rankAt(65)).toBe(coverageMove);
  expect(rankAt(5)).toBe(baselineMove);
});

test('Heat Wave models Flash Fire on each target, including activation and an already charged target', () => {
  const attacker = species('Heatran');
  const heatran = { ...species('Heatran'), moves: ['Heat Wave', 'Stealth Rock', 'Earth Power', 'Protect'] } as Set;
  const immunePartner = { ...species('Froslass'), species: 'Armarouge', ability: 'Flash Fire', item: '',
    moves: ['Reflect'] } as Set;
  const vulnerablePartner = { ...species('Rillaboom'), moves: ['Swords Dance'] } as Set;
  const opening = (partner: Set, ability = heatran.ability) => {
    const battle = start([attacker, species('Froslass'), ...fixturesModel.own.slice(2)],
      [{ ...heatran, ability }, partner, ...fixturesModel.hypotheses[0]!.opponent.slice(2)], 'p1', [4, 3, 2, 1]);
    applyStep(battle, { p1: 'team 1234', p2: 'team 1234' });
    return battle;
  };

  const immune = opening(immunePartner);
  const p1 = 'move 1, move 4';
  const p2 = 'move 2, move 1';
  const legal = enumerateChoices(immune, 'p1', true);
  expect(legal.some(choice => choice.protocol === p1)).toBe(true);
  expect(legal.some(choice => choice.protocol === 'move 3 1, move 4')).toBe(true);

  const stay = { id: 'Hazards and Reflect', protocol: p2, weight: 1 };
  const shortlist = probeMoveAlternatives('p1', { setId: 'flash-fire', battle: immune.toJSON(), opponentChoices: [stay] },
    legal, legal.filter(choice => choice.protocol === p1), 4, 2_000);
  expect(shortlist.some(choice => choice.protocol === 'move 3 1, move 4')).toBe(true);

  const first = Battle.fromJSON(structuredClone(immune.toJSON()));
  applyStep(first, { p1, p2 });
  expect(first.p2.active[0]!.hp).toBe(first.p2.active[0]!.maxhp);
  expect(publicLog(first)).toContain('|-start|p2a: Heatran|ability: Flash Fire');

  applyStep(first, { p1: 'move 1, move 3', p2 });
  const events = publicProtocol(publicLog(first));
  expect(events).toContain('|-immune|p2a: Heatran|[from] ability: Flash Fire');
  expect(continueFromObservation(immune, events, Infinity).some(state =>
    state.p2.active[0]!.ability === 'flashfire' && Boolean(state.p2.active[0]!.volatiles.flashfire))).toBe(true);
  expect(continueFromObservation(opening(immunePartner, 'Flame Body'), events, Infinity)).toHaveLength(0);

  const mixed = opening(vulnerablePartner);
  applyStep(mixed, { p1, p2 });
  expect(mixed.p2.active[0]!.hp).toBe(mixed.p2.active[0]!.maxhp);
  expect(mixed.p2.active[1]!.hp).toBeLessThan(mixed.p2.active[1]!.maxhp);
});
