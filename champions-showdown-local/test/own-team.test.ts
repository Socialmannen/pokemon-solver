import { expect, test } from 'bun:test';
import { Teams } from '../../champions-coach/node_modules/pokemon-showdown/dist/sim/teams.js';
import { readBattleTeams } from '../extension/page-context.mjs';
import { officialFormatId, officialPlayOrigin, readObservation } from '../extension/protocol.mjs';
import { start } from '../coach';
import { teamFromSite } from '../training-profile';
import { fixturesModel, snapshot } from './fixtures';

test('selects the Showdown roster using exact own stats and held items', () => {
  const team = structuredClone(fixturesModel.own);
  team[0]!.item = 'Life Orb';
  const battle = start(team, fixturesModel.hypotheses[0]!.opponent, 'p1', [1, 2, 3, 4]);
  const { observation, expected } = snapshot(battle, fixturesModel, 1);
  const state = readObservation(observation, expected);
  const wrongItem = structuredClone(team);
  wrongItem[0]!.item = 'Choice Specs';
  const wrongSpeed = structuredClone(team);
  wrongSpeed[0]!.evs!.spe = 2;
  const packed = Teams.pack(team);
  const otherPacks = [Teams.pack(wrongSpeed), Teams.pack(wrongItem)];
  const resolved = teamFromSite([...otherPacks, packed], state);
  expect(resolved).toMatchObject({ packed });
  expect(resolved && typeof resolved !== 'string' && resolved.team[0]!.item).toBe('Life Orb');
  expect(teamFromSite(otherPacks, state)).toBeNull();
  const sameStats = structuredClone(team);
  sameStats[0]!.nature = 'Docile';
  expect(teamFromSite([packed, Teams.pack(sameStats)], state)).toBe('ambiguous');
  const noStats = structuredClone(state);
  delete noStats.request.side.pokemon[0].stats.spe;
  expect(teamFromSite([packed], noStats)).toBeNull();
});

test('only returns candidate packs for the verified own room and request', () => {
  const pack = Teams.pack(fixturesModel.own);
  const wrongOrder = Teams.pack(fixturesModel.own.toReversed());
  const format = officialFormatId;
  const roster = fixturesModel.own.map(set => set.species.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const room = { id: 'battle-fixture', request: { rqid: 15, side: { id: 'p1' }, opponent: 'PRIVATE' } };
  const browser = { PS: { room, teams: { list: [{ format, packedTeam: pack }, { format, packedTeam: wrongOrder },
    { format: 'gen9ou', packedTeam: pack }] } } };
  const load = Function('location', 'globalThis', 'return (' + readBattleTeams.toString() + ')');
  const run = load(new URL(officialPlayOrigin), browser);
  expect(run(officialPlayOrigin, format, room.id, 'p1', 15, roster)).toEqual([pack]);
  expect(run(officialPlayOrigin, format, room.id, 'p2', 15, roster)).toEqual([]);
  expect(run(officialPlayOrigin, format, room.id, 'p1', 16, roster)).toEqual([]);
  expect(run(officialPlayOrigin, format, 'battle-other', 'p1', 15, roster)).toEqual([]);
});
