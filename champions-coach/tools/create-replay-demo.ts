import { readFile, writeFile } from 'node:fs/promises';
import { Battle, TeamValidator } from 'pokemon-showdown';
import type { InputFile } from '../src/types';

const base = JSON.parse(await readFile(new URL('../examples/speed.json', import.meta.url), 'utf8')) as InputFile;
const source = Battle.fromJSON(base.search!.scenarios[0]!.battle);
const original = base.opponentSets[0]!;
const formatid = 'gen9championsvgc2026regmd';
const validator = new TeamValidator(formatid);
const opponentSets = [
  { ...original, id: 'pelipper-drizzle', ability: 'Drizzle', weight: 0.5 },
  { ...original, id: 'pelipper-keen-eye', ability: 'Keen Eye', weight: 0.5 },
];
const scenarios = opponentSets.map(set => {
  const teams = structuredClone([source.p1.team, source.p2.team]);
  teams[1][0].ability = set.ability;
  for (const team of teams) {
    team.push(
      { species: 'Scizor', ability: 'Technician', item: '', moves: ['Bullet Punch', 'Protect'], nature: 'Hardy', evs: { hp: 32, spe: 32 }, level: 50 },
      { species: 'Corviknight', ability: 'Pressure', item: '', moves: ['Brave Bird', 'Protect'], nature: 'Hardy', evs: { hp: 32, spe: 32 }, level: 50 },
    );
    const errors = validator.validateTeam(team);
    if (errors) throw new Error(errors.join('\n'));
  }
  const battle = new Battle({ formatid, seed: [1, 2, 3, 4], p1: { name: 'Daniel', team: teams[0] }, p2: { name: 'Opponent', team: teams[1] } });
  if (!battle.choose('p1', 'team 1234') || !battle.choose('p2', 'team 1234')) throw new Error('Could not start replay fixture');
  // Synthetic turn-four scenarios with the same visible rain and HP at the decision.
  if (!battle.field.weather) battle.field.setWeather('raindance', battle.p2.active[0], battle.dex.moves.get('raindance'));
  battle.field.weatherState.duration = 4;
  for (const side of [battle.p1, battle.p2]) {
    for (const pokemon of side.pokemon.slice(2)) {
      pokemon.hp = 0;
      pokemon.fainted = true;
    }
    side.pokemonLeft = 2;
    for (const pokemon of side.active) pokemon.hp = 1;
  }
  battle.turn = 4;
  battle.makeRequest('move');
  return {
    ...base.search!.scenarios[0], setId: set.id, battle: battle.toJSON(),
    opponentChoices: [{ id: 'Weather Ball + Nasty Plot', protocol: 'move 1 1, move 1', weight: 1 }],
  };
});
base.opponentSets = opponentSets;
base.dataSource = { name: 'Synthetic replay regression', period: 'fixture only', checksum: 'not-usage-data' };
base.search = { ...base.search!, scenarios, maxDepth: 1, nodeBudget: 64 };
await writeFile(new URL('../examples/replay-base.json', import.meta.url), JSON.stringify(base, null, 2) + '\n');
