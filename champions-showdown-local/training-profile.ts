import { Teams } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/teams.js';
import { TeamValidator } from '../champions-coach/node_modules/pokemon-showdown/dist/sim/team-validator.js';
import pool from '../champions-coach/examples/self-play-pool.json';
import bundledCatalog from './catalogs/reg-md-doubles.json';
import { formatid, other, revision, type Model, type Set } from './coach';
import { format, readObservation, version } from './extension/protocol.mjs';

type Observation = ReturnType<typeof readObservation>;
type CatalogSet = Omit<Set, 'moves'> & { moves: string[]; weight: number; completeness?: string };
type WeightedSet = Set & { weight: number };
const id = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
const validator = new TeamValidator(formatid);
function complete(set: Omit<Set, 'moves'> & { moves: string[] }): set is Set {
  return typeof set?.species === 'string' && typeof set.item === 'string' &&
    typeof set.ability === 'string' && Boolean(set.ability) &&
    typeof set.nature === 'string' && Boolean(set.nature) &&
    Array.isArray(set.moves) && set.moves.length === 4 && set.moves.every(move => typeof move === 'string' && move) &&
    Boolean(set.evs) && typeof set.evs === 'object' && !Array.isArray(set.evs);
}

export function importTrainingTeam(text: string): Set[] {
  const own: Set[] = Teams.import(text);
  if (own?.length !== 6 || !own.every(complete)) throw new Error('Exportera ditt lag med sex kompletta set från Showdown Teambuilder.');
  if (validator.validateTeam(structuredClone(own))?.length) {
    throw new Error('Lagimporten är inte ett giltigt Reg M-D-lag. Kontrollera drag, nature och statspoäng.');
  }
  return own;
}

export function trainingCatalog(input?: { format: string; opponentSets: CatalogSet[] }) {
  if (input && (input.format !== format || !Array.isArray(input.opponentSets))) {
    throw new Error('Använd en Reg M-D-katalog från champions-coach import:sets.');
  }
  const entries: CatalogSet[] = input
    ? input.opponentSets.filter(set => set?.completeness === 'complete')
    : [...pool.entries.map(set => ({ ...set, weight: set.setWeight })), ...bundledCatalog.opponentSets as CatalogSet[]];
  const bySpecies = new Map<string, WeightedSet[]>();
  for (const set of entries) {
    if (!complete(set) || !Number.isFinite(set.weight) || set.weight <= 0 || set.weight > 1 ||
        validator.validateSet(structuredClone(set), {})?.length) continue;
    const key = id(set.species);
    const group = bySpecies.get(key) ?? [];
    group.push({ ...set, moves: set.moves as Set['moves'], level: set.level ?? 50 });
    bySpecies.set(key, group);
  }
  for (const group of bySpecies.values()) group.sort((a, b) => b.weight - a.weight);
  return bySpecies;
}

export function trainingModel(own: Set[], catalog: ReturnType<typeof trainingCatalog>, state: Observation): Model {
  const visible = (side: Model['side']) => state.events.flatMap(line => {
    const [, event, player, details] = line.split('|');
    return event === 'poke' && player === side && details ? [details.split(',')[0]!] : [];
  });
  const ownPreview = visible(state.side);
  if (ownPreview.length !== 6 || ownPreview.some((name, index) => id(name) !== id(own[index]!.species))) {
    throw new Error('Det importerade laget måste matcha dina sex Pokémon och deras ordning i lagförhandsvisningen.');
  }
  const foePreview = visible(other(state.side));
  if (foePreview.length !== 6 || new Set(foePreview.map(id)).size !== 6) {
    throw new Error('Hela motståndarens lagförhandsvisning behöver synas i matchloggen.');
  }
  const missing = foePreview.filter(name => !catalog.has(id(name)));
  if (missing.length) throw new Error('Kompletta motståndarset saknas i den lokala katalogen för ' + missing.join(', ') + '. Lägg till en katalog med --opponents.');
  let candidates: Array<{ opponent: Set[]; weight: number }> = [{ opponent: [], weight: 1 }];
  for (const name of foePreview) {
    const variants = catalog.get(id(name))!.slice(0, 12);
    candidates = candidates.flatMap(({ opponent, weight }) => variants
      .filter(set => !set.item || !opponent.some(mon => id(mon.item ?? '') === id(set.item!)))
      .map(set => ({ opponent: [...opponent, set], weight: weight * set.weight })))
      .sort((a, b) => b.weight - a.weight).slice(0, 48);
  }
  const hypotheses = candidates.filter(candidate => !validator.validateTeam(structuredClone(candidate.opponent))?.length)
    .slice(0, 12).map((candidate, index) => ({ ...candidate, id: 'catalog-' + (index + 1) }));
  if (!hypotheses.length) throw new Error('Katalogen saknar en komplett laglig motståndarhypotes för den synliga laguppställningen.');
  return { version, revision, provenance: 'model-hypotheses', source: state.source, side: state.side, own, hypotheses };
}
