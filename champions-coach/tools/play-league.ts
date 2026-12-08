import { randomInt, randomUUID } from 'node:crypto';
import { Battle, PRNG } from 'pokemon-showdown';
import { extractChannelMessages } from 'pokemon-showdown/dist/sim/battle.js';
import { enumerateChoices, enumerateReplacements, type Player } from '../src/choices';
import { decisionLottery, decisionRng } from '../src/lottery';
import type { Choice } from '../src/simulator';
import { valueEncoder, valueSchema, type ValueNet } from '../src/value-net';
import { scorePolicy } from './experiment-policy';
import { actorWidth, chooseLeagueMove, type LeaguePolicy } from './league-policy';
import { searchLeagueDecision } from './league-search';
import { battleSeed, previewChoices, scramble } from './paired-match';
import { formatid, makeTrainingPool, type Entry } from './training-pool';
import { loadLeaguePriors } from './value-league';

type Settings = { model: LeaguePolicy; priors: Entry[]; generation: number; search?: boolean };
type Pokemon = { species: { name: string }; hp: number; maxhp: number; status: string;
  illusion?: { species: { name: string } }; getHealth(): { shared: string } };

export async function savedMatchSettings(generation: number): Promise<Settings> {
  const { model, signature, format, generation: saved } = await Bun.file(
    `runs/value-league/checkpoint-paused-gen${generation}.json`).json();
  const { priors } = await loadLeaguePriors();
  const initial = await Bun.file('runs/value-67381/checkpoint.json').json() as ValueNet;
  const expected = Bun.CryptoHasher.hash('sha256', JSON.stringify([priors, { value: initial, actor: Array(actorWidth).fill(0) }]), 'hex');
  if (saved !== generation || format !== formatid || signature !== expected || model.value?.schema !== valueSchema ||
      model.actor?.length !== actorWidth || !model.actor.every(Number.isFinite)) {
    throw new Error('The saved generation does not match the current league inputs');
  }
  return { model, priors, generation };
}

export function leagueMatch(settings: Settings, seed: number) {
  const rng = new PRNG(battleSeed(scramble(seed, 0, 0x7d35a212)));
  const pool = makeTrainingPool(settings.priors);
  const team = pool.drawTeam(rng);
  const foeTeam = pool.drawTeam(rng);
  const battle = new Battle({ formatid, seed: battleSeed(seed),
    p1: { name: 'Du', team }, p2: { name: 'Generation ' + settings.generation, team: foeTeam } });
  const encode = valueEncoder(settings.priors);
  const botRng = decisionRng(scramble(seed, 0, 0x8439aa23));
  let version = 0;
  let choices: Choice[] = [];
  let botAnalysis = '';

  function options(side: Player) {
    const request = battle[side].requestState;
    if (!request) return [];
    if (request === 'teampreview') {
      return previewChoices(battle, side).map(choice => {
        const order = choice.protocol.slice(5).split('').map(index => battle[side].pokemon[Number(index) - 1]!.species.name);
        return { ...choice, id: order.slice(0, 2).join(' + ') + ' | ' + order.slice(2).join(' + ') };
      });
    }
    const legal = request === 'switch' ? enumerateReplacements(battle, side) : enumerateChoices(battle, side, true, true);
    if (legal.length) return legal.map(choice => request !== 'switch' ? choice : { ...choice,
      id: choice.protocol.split(', ').map(action => action === 'pass' ? 'Pass' :
        'Byt till ' + battle[side].pokemon[Number(action.slice(7)) - 1]!.species.name).join(' + ') });
    const player = battle[side];
    const accepted = player.choose('default') && player.isChoiceDone();
    player.clearChoice();
    if (!accepted) throw new Error('No legal action for ' + side);
    return [{ id: 'Utför tvingat val', protocol: 'default', weight: 1 }];
  }

  function botDecision() {
    const legal = options('p2');
    if (!legal.length) return undefined;
    if (legal.length === 1 && legal[0]!.protocol === 'default') return 'default';
    if (battle.p2.requestState === 'teampreview') {
      const ranked = scorePolicy(legal, { name: 'common-preview-and-switch', exponent: 1 });
      const lottery = decisionLottery(ranked, { seed, temperature: 1, pointTolerance: 12 }, botRng.random());
      return lottery.selected?.choice ?? lottery.fallback?.choice;
    }
    if (settings.search) {
      try {
        const search = searchLeagueDecision(battle, 'p2', legal, settings.model.value, encode,
          scramble(seed, version, 0x3fca42d9));
        if (search?.protocol) {
          botAnalysis = `Motståndarens senaste sökning · ${search.ranked.length} lagliga alternativ, ${search.replies} motdrag, ${search.samples} slumputfall per kombination, ${search.elapsedMs} ms`;
          return search.protocol;
        }
      } catch (error) {
        console.error('Local search:', error);
      }
      botAnalysis = 'Motståndarens senaste sökning gav ingen fullständig jämförelse. Dragpolicyn valde.';
    }
    return chooseLeagueMove(battle, 'p2', legal, encode(battle, 'p2'), settings.model, botRng.random()).protocol;
  }

  function submit(side: Player, protocol: string) {
    if (!battle.choose(side, protocol)) throw new Error('Showdown rejected ' + side + ': ' + battle[side].choice.error);
  }

  function advance() {
    while (!battle.ended && !battle.p1.requestState && battle.p2.requestState) {
      const bot = botDecision();
      if (!bot) throw new Error('Missing forced opponent action');
      submit('p2', bot);
    }
    choices = battle.ended ? [] : options('p1');
  }

  advance();
  return {
    get version() { return version; },
    get choices() { return choices; },
    get ended() { return battle.ended; },
    get botAnalysis() { return botAnalysis; },
    get title() { return battle.ended ? battle.winner ? 'Vinnare · ' + battle.winner : 'Oavgjort' :
      battle.p1.requestState === 'teampreview' ? 'Välj dina fyra · två leads först' :
      `Tur ${battle.turn} · ${battle.p1.requestState === 'switch' ? 'Tvingat byte' : 'Dragval'}`; },
    own() {
      if (battle.p1.requestState === 'teampreview') return team.map(mon =>
        `${mon.species} · ${mon.item || 'utan föremål'} · ${mon.ability} · ${mon.moves.join(', ')}`);
      return battle.p1.pokemon.map((mon: Pokemon) => `${battle.p1.active.includes(mon) ? 'Aktiv · ' : ''}${mon.species.name} · ${mon.hp}/${mon.maxhp} HP${mon.status ? ' · ' + mon.status : ''}`);
    },
    sheets() {
      const stats = (mon: Entry) => Object.entries(mon.evs ?? {}).filter(([, value]) => value).map(row => row.join(' ')).join(', ');
      return settings.search ? [team, foeTeam].map(roster => roster.map(mon =>
        `${mon.species} · ${mon.item || 'utan föremål'} · ${mon.ability} · ${mon.nature} · ${stats(mon)} · ${mon.moves.join(', ')}`)) : [];
    },
    foe() {
      if (battle.p1.requestState === 'teampreview') return foeTeam.map(mon => mon.species);
      return battle.p2.active.flatMap((mon: Pokemon | null) => mon ?
        [`${(mon.illusion ?? mon).species.name} · ${mon.getHealth().shared}`] : []);
    },
    recent() {
      const publicLog = extractChannelMessages(battle.log.join('\n'), [0])[0] ?? [];
      return publicLog.filter(line => /^\|(?:turn|move|switch|faint|detailschange|-damage|-heal|-status|-boost|-unboost|-weather|-sidestart|-sideend|-fieldstart|-fieldend|win|tie)\|/.test(line))
        .slice(-20).map(line => line.split('|').slice(1).map(part => part.replace(/^p[12][ab]?: /, '')).join(' · '));
    },
    play(step: number, protocol: string) {
      if (step !== version || !choices.some(choice => choice.protocol === protocol)) return false;
      const bot = botDecision();
      submit('p1', protocol);
      if (bot) submit('p2', bot);
      version++;
      advance();
      return true;
    },
  };
}

const escape = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));

export function leaguePage(settings: Settings) {
  const origin = `http://127.0.0.1:${settings.search ? 46318 : 46317}`;
  let match = leagueMatch(settings, randomInt(0x1_0000_0000));
  let token = randomUUID();
  const items = (rows: string[]) => rows.map(row => `<li>${escape(row)}</li>`).join('');
  const render = () => `<!doctype html><html lang="sv"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Pokémon · Generation ${settings.generation}</title><style>
body{font:1rem/1.5 system-ui;background:#f4f3ef;color:#242c26;margin:2rem auto;max-width:65rem;padding:0 1rem}
h1,h2,h3{line-height:1.15}h1{font-size:clamp(2rem,6vw,4rem);margin-bottom:.75rem}
section{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:1rem}
article{background:white;border:1px solid #d6ddd4;padding:1rem;border-radius:.65rem}
form{margin:1rem 0}select,button{font:inherit;padding:.45rem .65rem}select{max-width:100%;margin-right:.5rem}
button{background:#214432;color:white;border:1px solid #214432;border-radius:.3rem;cursor:pointer}
li{margin-bottom:.25rem}pre{white-space:pre-wrap;background:#e8eee8;padding:1rem}
</style><main><h1>Spela mot generation ${settings.generation}</h1>
${settings.search ? '<p>Showdown-sökning med värdenätet · båda lagens set är öppna.</p>' : ''}
<h2>${escape(match.title)}</h2>
<section><article><h3>Ditt lag</h3><ul>${items(match.own())}</ul></article>
<article><h3>Motståndare</h3><ul>${items(match.foe())}</ul></article></section>
${match.choices.length ? `<form method="post" action="/play"><input type="hidden" name="token" value="${token}">
<input type="hidden" name="step" value="${match.version}"><label for="choice">Ditt val</label>
<select id="choice" name="choice" required><option value="" selected disabled>Välj ett lag eller dragpar</option>
${match.choices.map(choice => `<option value="${escape(choice.protocol)}">${escape(choice.id)}</option>`).join('')}</select>
<button type="submit">Spela</button></form>` : ''}
${match.botAnalysis ? `<p>${escape(match.botAnalysis)}</p>` : ''}
${match.sheets().map((rows, index) => `<details><summary>${index ? 'Motståndarens set' : 'Dina set'}</summary><ul>${items(rows)}</ul></details>`).join('')}
<h3>Matchlogg</h3><pre>${escape(match.recent().join('\n'))}</pre>
<form method="post" action="/new"><input type="hidden" name="token" value="${token}">
<button type="submit">Ny match med slumpade lag</button></form></main></html>`;
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== origin) return new Response('Wrong host', { status: 403 });
    if (request.method === 'GET' && url.pathname === '/') {
      return new Response(render(), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (request.method !== 'POST' || !['/play', '/new'].includes(url.pathname)) return new Response('Not found', { status: 404 });
    if (request.headers.get('origin') !== origin) return new Response('Wrong origin', { status: 403 });
    const data = await request.formData();
    if (data.get('token') !== token) return new Response('Wrong token', { status: 403 });
    if (url.pathname === '/new') {
      match = leagueMatch(settings, randomInt(0x1_0000_0000));
      token = randomUUID();
    } else if (data.get('step') === null || !match.play(Number(data.get('step')), String(data.get('choice')))) {
      return new Response('Inaktuellt eller olagligt val. Gå tillbaka till matchsidan.', { status: 409 });
    }
    return new Response(null, { status: 303, headers: { Location: '/' } });
  };
}

if (import.meta.main) {
  const generation = Number(Bun.argv[2]);
  if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('Supply the paused generation number');
  const search = Bun.argv.includes('--search');
  const settings = { ...await savedMatchSettings(generation), search };
  const port = search ? 46318 : 46317;
  Bun.serve({ hostname: '127.0.0.1', port, fetch: leaguePage(settings) });
  console.log(`Generation ${generation} · http://127.0.0.1:${port}`);
}
