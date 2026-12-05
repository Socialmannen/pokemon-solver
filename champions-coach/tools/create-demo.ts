import { writeFile } from 'node:fs/promises';
import { Battle } from 'pokemon-showdown';

const teamOne = [
  { species: 'Gholdengo', ability: 'Good as Gold', item: 'Leftovers', moves: ['Make It Rain', 'Shadow Ball', 'Protect', 'Nasty Plot'], nature: 'Timid', evs: { hp: 2, spa: 32, spe: 32 }, level: 50 },
  { species: 'Incineroar', ability: 'Intimidate', item: 'Sitrus Berry', moves: ['Fake Out', 'Flare Blitz', 'Knock Off', 'Protect'], nature: 'Careful', evs: { hp: 32, atk: 2, spd: 32 }, level: 50 },
];
const teamTwo = [
  { species: 'Pelipper', ability: 'Drizzle', item: 'Focus Sash', moves: ['Hurricane', 'Tailwind', 'Protect', 'Weather Ball'], nature: 'Timid', evs: { hp: 2, spa: 32, spe: 32 }, level: 50 },
  { species: 'Raichu', ability: 'Lightning Rod', item: 'Life Orb', moves: ['Fake Out', 'Thunderbolt', 'Protect', 'Nuzzle'], nature: 'Timid', evs: { hp: 2, spa: 32, spe: 32 }, level: 50 },
];
const battle = new Battle({
  formatid: 'gen9championsvgc2026regmd',
  seed: [0x12345678, 0x23456789, 0x3456789a, 0x456789ab],
  p1: { name: 'Daniel', team: teamOne },
  p2: { name: 'Opponent', team: teamTwo },
});
if (!battle.choose('p1', 'team 12') || !battle.choose('p2', 'team 12')) throw new Error('Could not complete 2v2 team preview');
const pokemon = (side: any) => side.pokemon.map((mon: any) => ({
  species: mon.species.name, hp: mon.hp, maxHp: mon.maxhp, alive: !mon.fainted,
  effectiveSpeed: mon.getStat('spe'), moves: mon.moveSlots.map((move: any) => move.move),
  boosts: { ...mon.boosts }, ability: mon.ability,
}));
const output = {
  schemaVersion: 1,
  format: '[Gen 9 Champions] VGC 2026 Reg M-D',
  simulatorRevision: '7aa073fb2e466ad984fa24619312f87e42543a46',
  dataSource: { name: 'synthetic regression fixture', period: 'fixture only', checksum: 'not-usage-data' },
  player: 'p1',
  opponentSets: [{ id: 'pelipper-synthetic-fast', species: 'Pelipper', moves: ['Hurricane', 'Tailwind', 'Protect', 'Weather Ball'], evs: { hp: 2, spa: 32, spe: 32 }, nature: 'Timid', ability: 'Drizzle', item: 'Focus Sash', effectiveSpeed: battle.p2.pokemon[0].getStat('spe'), weight: 1, completeness: 'complete' }],
  partialProfiles: [{ species: 'Pelipper', knownMoves: ['Hurricane', 'Tailwind', 'Protect', 'Weather Ball'], knownAbility: 'Drizzle', knownItem: 'Focus Sash', evs: null, nature: 'Timid', source: 'Caneko M-D Limitless team sheets do not include Stat Points', frequency: null, completeness: 'partial' }],
  evidence: [],
  position: { p1: pokemon(battle.p1), p2: pokemon(battle.p2), field: { trickRoomTurns: 0, tailwindTurnsP1: 0, tailwindTurnsP2: 0 } },
  search: {
    ownChoices: [
      { id: 'make-it-rain + fake-out', protocol: 'move 1, move 1 1', weight: 1 },
      { id: 'protect + fake-out', protocol: 'move 3, move 1 1', weight: 1 },
    ],
    scenarios: [{ setId: 'pelipper-synthetic-fast', battle: battle.toJSON(), opponentChoices: [
      { id: 'tailwind + fake-out', protocol: 'move 2, move 1 1', weight: 0.6 },
      { id: 'protect + thunderbolt', protocol: 'move 3, move 2 1', weight: 0.4 },
    ] }],
    timeMs: 5000,
    nodeBudget: 10000,
    samplesPerRound: 8,
    seed: 42,
  },
};
await writeFile(new URL('../examples/saved-position.json', import.meta.url), JSON.stringify(output, null, 2));
console.log('Wrote examples/saved-position.json');




