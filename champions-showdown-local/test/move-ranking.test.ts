import { expect, test } from 'bun:test';
import { enumerateChoices } from '../../champions-coach/src/choices';
import { rankCandidates, type Outcome } from '../../champions-coach/src/matrix';
import { Battle } from '../../champions-coach/node_modules/pokemon-showdown/dist/sim/battle.js';
import { applyStep, publicLog, start, type Set } from '../coach';
import catalog from '../catalogs/reg-md-doubles.json';
import { chooseExpectedMove, moveCoverage, moveDecisionSeed } from '../move-ranking';
import { fixturesModel } from './fixtures';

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
