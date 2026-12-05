import { writeFile } from 'node:fs/promises';
import { Battle, TeamValidator } from 'pokemon-showdown';
import type { InputFile, SetHypothesis } from '../src/types';

const format = '[Gen 9 Champions] VGC 2026 Reg M-D';
const formatid = 'gen9championsvgc2026regmd';
const p1 = [
  { species: 'Gholdengo', ability: 'Good as Gold', item: 'Leftovers', moves: ['Thunderbolt', 'Protect', 'Shadow Ball', 'Make It Rain'], nature: 'Hardy', evs: { hp: 32, spa: 31, spe: 3 }, level: 50 },
  { species: 'Incineroar', ability: 'Intimidate', item: 'Sitrus Berry', moves: ['Throat Chop', 'Fake Out', 'Flare Blitz', 'Protect'], nature: 'Careful', evs: { hp: 32, atk: 2, spd: 32 }, level: 50 },
];
const partner = { species: 'Raichu', ability: 'Static', item: 'Life Orb', moves: ['Nasty Plot', 'Thunderbolt', 'Protect', 'Nuzzle'], nature: 'Hardy', evs: { hp: 32, spa: 32, spe: 2 }, level: 50 };
const base = {
  species: 'Pelipper', ability: 'Drizzle', item: 'Damp Rock',
  moves: ['Weather Ball', 'Tailwind', 'Protect', 'Hurricane'] as SetHypothesis['moves'], nature: 'Hardy', level: 50,
};
const sets = [
  { ...base, id: 'pelipper-slow', evs: { hp: 2, spa: 32, spe: 0 }, weight: 0.5 },
  { ...base, id: 'pelipper-fast', evs: { hp: 2, spa: 32, spe: 32 }, weight: 0.5 },
];
const reserve = (species: string, ability: string, move: string) => ({
  species, ability, item: '', moves: [move, 'Protect'], nature: 'Hardy', evs: { hp: 32, spe: 32 }, level: 50,
});
const reserves = [
  reserve('Garchomp', 'Rough Skin', 'Earthquake'),
  reserve('Salamence', 'Intimidate', 'Dragon Claw'),
  reserve('Scizor', 'Technician', 'Bullet Punch'),
  reserve('Corviknight', 'Pressure', 'Brave Bird'),
];
const scenarios = sets.map(set => {
  const teams = structuredClone([[...p1, ...reserves], [set, partner, ...reserves]]);
  const validator = new TeamValidator(formatid);
  for (const team of teams) {
    const problems = validator.validateTeam(team);
    if (problems) throw new Error(problems.join('\n'));
  }
  const battle = new Battle({ formatid, seed: [1, 2, 3, 4], p1: { name: 'Daniel', team: teams[0] }, p2: { name: 'Opponent', team: teams[1] } });
  if (!battle.choose('p1', 'team 1234') || !battle.choose('p2', 'team 1234')) throw new Error('Failed to start fixture');
  for (const side of [battle.p1, battle.p2]) {
    for (const pokemon of side.pokemon.slice(2)) {
      pokemon.hp = 0;
      pokemon.fainted = true;
    }
    side.pokemonLeft = 2;
  }
  // Arrange a synthetic endgame decision at 1 HP for all slots. Both hypotheses expose the same HP.
  for (const side of [battle.p1, battle.p2]) for (const pokemon of side.active) pokemon.hp = 1;
  battle.makeRequest('move');
  return {
    setId: set.id,
    effectiveSpeed: battle.p2.active[0].getStat('spe') as number,
    ownSpeed: battle.p1.active[0].getStat('spe') as number,
    battle: battle.toJSON(),
    opponentChoices: [{ id: 'Weather Ball → Gholdengo + Nasty Plot', protocol: 'move 1 1, move 1', weight: 1 }],
  };
});
const position = (team: typeof p1) => team.map(({ species }) => ({ species, hp: 1, maxHp: 100, alive: true }));
const output: InputFile = {
  schemaVersion: 1,
  format,
  simulatorRevision: '7aa073fb2e466ad984fa24619312f87e42543a46',
  dataSource: { name: 'synthetic Speed regression', period: 'fixture only', checksum: 'not-usage-data' },
  player: 'p1',
  opponentSets: sets.map((set, index) => ({ ...set, effectiveSpeed: scenarios[index]!.effectiveSpeed })),
  evidence: [],
  position: {
    p1: position(p1), p2: position([sets[0]!, partner]),
    field: { trickRoomTurns: 0, tailwindTurnsP1: 0, tailwindTurnsP2: 0 },
  },
  search: {
    ownChoices: [
      { id: 'Thunderbolt + Throat Chop', protocol: 'move 1 1, move 1 1', weight: 1 },
      { id: 'Protect + Throat Chop', protocol: 'move 2, move 1 1', weight: 1 },
    ],
    scenarios,
    nodeBudget: 64, samplesPerRound: 8, maxDepth: 1,
  },
};
await writeFile(new URL('../examples/speed.json', import.meta.url), JSON.stringify(output, null, 2));



