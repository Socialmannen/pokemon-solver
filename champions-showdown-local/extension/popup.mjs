import { publicProtocol } from './protocol.mjs';
import { activeCapture, activeStandardClient, requestAdvice, requestInspection, requestTrainingAdvice } from './transport.mjs';
import { activeOfficialReplay } from './official-replay.mjs';
import { activeContext, matchSavedTeam, saveTeambuilder, savedTeams } from './page-context.mjs';

const result = document.querySelector('#result');
let generation = 0;
let stopWatching;
async function show(operation) {
  stopWatching?.();
  const token = ++generation;
  result.textContent = 'Analyserar lokalt…';
  try {
    const report = await operation(token);
    if (token !== generation) return;
    const recommendation = report.recommendation;
    result.textContent = recommendation ? [
      (report.status === 'preliminary' ? 'Preliminärt råd  ' : 'Rekommendation  ') + (recommendation.label ?? recommendation.protocol),
      recommendation.leads ? 'Leads  ' + recommendation.leads.join(' + ') : '',
      recommendation.reserves ? 'Reserver  ' + recommendation.reserves.join(' + ') : '',
      report.status === 'preliminary' ? 'Tur ' + report.cutoff.turn + (report.phase === 'switch'
        ? ' · tillgängliga ersättare rangordnade efter återstående HP.'
        : report.phase === 'teampreview' ? ' · typtäckning mot synliga arter.'
          : ' · drag och mål från din aktuella begäran och den synliga planen.') :
        'Tur ' + report.cutoff.turn + ' · ' + report.compatible + ' kompatibla hypoteser',
      report.fallbackReason ? 'Simuleringen gav inget råd. ' + report.fallbackReason : '',
      report.unknownEvent ? 'Okänd händelse på tur ' + report.unknownEvent.turn + ' (' + report.unknownEvent.kind + ').' : '',
      report.hypothesisSource === 'bundled-assumptions' ? 'Motståndarens set bygger på antaganden från den medföljande katalogen.' : '',
      report.hypothesisSource === 'local-set-catalog' ? 'Motståndarens set bygger på den lokala katalogen. Lagkombinationerna är hypoteser.' : '',
      report.hypothesisSource === 'open-team-sheet' ? 'Motståndarens öppna lagblad används. Statspoängen är antaganden.' : '',
      report.hypothesisSource === 'damage-adjusted' ? 'Skadan stämde med alternativa antaganden om motståndarens set.' : '',
      report.reconstructionPartial ? 'Tidsgränsen nåddes. Rådet använder de scenarier som hann verifieras.' : '',
      report.modelBasis === 'observed-opening' ? 'Tur ett utifrån synlig öppning. Motståndarens set och reserver är hypoteser.' : '',
      report.modelBasis === 'observed-continuation' ? 'Bygger på den offentliga matchloggen. Motståndarens set och reserver är hypoteser.' : '',
      report.coverage?.scope === 'shortlisted-move-pairs'
        ? 'Upp till ' + report.coverage.maxPairsPerSide + ' föreslagna dragpar per sida.' : '',
    ].filter(Boolean).join('\n') : report.reason;
  } catch (error) {
    if (token === generation) result.textContent = error.message;
  }
}

function watch(token, verify) {
  let checking = false;
  const check = async () => {
    if (token !== generation || checking) return;
    checking = true;
    try {
      await verify();
    } catch {
      if (token !== generation) return;
      ++generation;
      stopWatching?.();
      result.textContent = 'Beslutspunkten är inaktuell eller stängd.';
    } finally {
      checking = false;
    }
  };
  const interval = setInterval(check, 250);
  const events = [chrome.tabs.onActivated, chrome.tabs.onRemoved, chrome.tabs.onUpdated];
  for (const event of events) event.addListener(check);
  stopWatching = () => {
    clearInterval(interval);
    for (const event of events) event.removeListener(check);
    stopWatching = undefined;
  };
}

function analyzeTab(kind) {
  return show(async token => {
    const { input, verify } = await (kind === 'standard' ? activeStandardClient(chrome.tabs, chrome.scripting) : activeCapture(chrome.tabs, kind));
    if (token !== generation) return {};
    watch(token, verify);
    const report = await requestAdvice(input);
    await verify();
    return report;
  });
}

const inspect = () => show(async token => {
  const { input, verify } = await activeStandardClient(chrome.tabs, chrome.scripting, true);
  if (token !== generation) return {};
  watch(token, verify);
  const report = await requestInspection(input);
  await verify();
  const phase = { teampreview: 'Lagval', move: 'Dragval', switch: 'Tvingat byte' }[report.phase];
  const sheet = report.opponentSheet?.map(set => [set.species, set.item, set.ability, set.nature, set.moves.join(', ')]
    .filter(Boolean).join(' · ')).join('\n');
  return { reason: phase + ' · tur ' + report.cutoff.turn + ' · ' + report.visibleEvents + ' offentliga händelser\n' +
    report.room + ' · ' + report.side + (sheet ? '\n\nMotståndarens öppna lagblad\n' + sheet : '') };
});

const teams = document.querySelector('#saved-team');
const review = () => show(async token => {
  const { verify, read } = await activeOfficialReplay(chrome.tabs);
  if (token !== generation) return {};
  watch(token, verify);
  return { reason: await read() };
});
const actions = {
  official: ['Läs matchläge', inspect],
  replay: ['Granska replay', review],
  saved: ['Analysera sparat läge', () => analyzeTab('saved')],
  room: ['Analysera lokalt rum', () => analyzeTab('room')],
  standard: ['Analysera lokalt matchläge', () => analyzeTab('standard')],
  teambuilder: ['Spara Teambuilder-lag', () => show(async () => ({
    reason: (await saveTeambuilder(chrome.tabs, chrome.scripting, chrome.storage.local)) + ' lag har sparats lokalt i tillägget.',
  }))],
};
const primary = document.querySelector('#context-action');
let contextGeneration = 0;
async function updateContext() {
  const stamp = ++contextGeneration;
  const kind = await activeContext(chrome.tabs, chrome.scripting).catch(() => 'file');
  const stored = kind === 'official' ? await savedTeams(chrome.storage.local) : [];
  if (stamp !== contextGeneration) return;
  const action = actions[kind];
  primary.hidden = !action;
  primary.textContent = action?.[0] ?? '';
  primary.onclick = action?.[1] ?? null;
  document.querySelector('#from-file').hidden = kind !== 'file';
  document.querySelector('#training').hidden = kind !== 'official';
  document.querySelector('#team-choice').hidden = stored.length < 2;
  const selected = teams.value;
  teams.replaceChildren(new Option('Matcha automatiskt', ''), ...stored.map((team, index) => new Option(team.name, String(index + 1))));
  if (selected && Number(selected) <= stored.length) teams.value = selected;
}
chrome.tabs.onActivated.addListener(updateContext);
chrome.tabs.onUpdated.addListener(updateContext);
updateContext();

document.querySelector('#official-training').addEventListener('submit', event => {
  event.preventDefault();
  const consent = document.querySelector('#training-consent');
  const confirmed = consent.checked;
  consent.checked = false;
  show(async token => {
    if (!confirmed) throw new Error('Bekräfta träning med införstådd motståndare.');
    const { input, verify } = await activeStandardClient(chrome.tabs, chrome.scripting, true);
    if (token !== generation) return {};
    watch(token, verify);
    const saved = matchSavedTeam(await savedTeams(chrome.storage.local), input, teams.value);
    const report = await requestTrainingAdvice(input, confirmed, fetch, saved);
    await verify();
    return report;
  });
});
addEventListener('pagehide', () => stopWatching?.());

document.querySelector('#from-file').addEventListener('submit', event => {
  event.preventDefault();
  show(async () => {
    const file = document.querySelector('#capture-file').files[0];
    if (!file || file.size > 2 * 1024 * 1024) throw new Error('Välj en sparad fil på högst 2 MiB');
    const text = (await file.text()).trim();
    const input = text.startsWith('{') ? JSON.parse(text) : { log: text };
    if (!Object.hasOwn(input, 'log')) return requestAdvice(input);
    if (typeof input.log !== 'string') throw new Error('Replayfilen saknar en offentlig logg');
    const events = publicProtocol(input.log.split(/\r?\n/));
    const last = events.findLast(line => line.startsWith('|turn|'));
    return { reason: 'Offentlig replay läst · ' + events.length + ' händelser · tur ' + (last?.slice(6) ?? '0') +
      '. Importera en lokal beslutspunkt för rekommendationer.' };
  });
});
