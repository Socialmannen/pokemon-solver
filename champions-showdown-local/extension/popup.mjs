import { publicProtocol } from './protocol.mjs';
import { activeCapture, activeDecisionStatus, activeStandardClient, decisionKey, requestAdvice, requestInspection,
  requestTrainingAdvice } from './transport.mjs';
import { activeOfficialReplay } from './official-replay.mjs';
import { activeContext, matchSavedTeam, saveTeambuilder, savedTeams } from './page-context.mjs';

const result = document.querySelector('#result');
const statusLine = document.querySelector('#decision-status');
const consent = document.querySelector('#training-consent');
const { id: windowId } = await chrome.windows.getCurrent();
const tabs = {
  query: () => chrome.tabs.query({ active: true, windowId }),
  sendMessage: (...args) => chrome.tabs.sendMessage(...args),
};
const phases = { teampreview: 'Lagval', move: 'Dragval', switch: 'Tvingat byte' };
let generation = 0;
let stopWatching;
let consentBinding;
let consentKey;
let displayedDecisionKey;
let activeKind;
let activeTabId;
let markerInFlight = false;

function resetConsent() {
  consent.checked = false;
  consentBinding = undefined;
  consentKey = undefined;
}

function invalidate() {
  if (result.textContent) result.textContent = 'Beslutspunkten är inaktuell eller stängd.';
  ++generation;
  displayedDecisionKey = undefined;
  if (!statusLine.hidden) statusLine.textContent = 'Kontrollerar aktuellt val.';
  resetConsent();
  stopWatching?.();
}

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
      invalidate();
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
    const { input, verify } = await (kind === 'standard' ? activeStandardClient(tabs, chrome.scripting) : activeCapture(tabs, kind));
    if (token !== generation) return {};
    watch(token, verify);
    const report = await requestAdvice(input);
    await verify();
    return report;
  });
}

const inspect = () => show(async token => {
  const { input, verify } = await activeStandardClient(tabs, chrome.scripting, true);
  if (token !== generation) return {};
  watch(token, verify);
  const report = await requestInspection(input);
  await verify();
  const phase = phases[report.phase];
  const sheet = report.opponentSheet?.map(set => [set.species, set.item, set.ability, set.nature, set.moves.join(', ')]
    .filter(Boolean).join(' · ')).join('\n');
  return { reason: phase + ' · tur ' + report.cutoff.turn + ' · ' + report.visibleEvents + ' offentliga händelser\n' +
    report.room + ' · ' + report.side + (sheet ? '\n\nMotståndarens öppna lagblad\n' + sheet : '') };
});

const teams = document.querySelector('#saved-team');
const review = () => show(async token => {
  const { verify, read } = await activeOfficialReplay(tabs);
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
    reason: (await saveTeambuilder(tabs, chrome.scripting, chrome.storage.local)) + ' lag har sparats lokalt i tillägget.',
  }))],
};
const primary = document.querySelector('#context-action');
let contextGeneration = 0;
async function updateContext() {
  const stamp = ++contextGeneration;
  const [tab] = await tabs.query();
  const kind = await activeContext(tabs, chrome.scripting).catch(() => 'file');
  const stored = kind === 'official' ? await savedTeams(chrome.storage.local) : [];
  if (stamp !== contextGeneration) return;
  activeKind = kind;
  activeTabId = tab?.id;
  statusLine.hidden = Boolean(tab?.url);
  statusLine.textContent = tab?.url ? '' : 'Klicka på tilläggsikonen i den här fliken för att ge coachen åtkomst.';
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
  void updateDecisionStatus();
}

async function updateDecisionStatus() {
  if (markerInFlight || !['official', 'standard'].includes(activeKind)) return;
  markerInFlight = true;
  const stamp = contextGeneration;
  try {
    const status = await activeDecisionStatus(tabs, chrome.scripting, activeKind === 'official').catch(() => null);
    if (stamp !== contextGeneration) return;
    const key = decisionKey(status);
    displayedDecisionKey = key;
    if (consentKey && consentKey !== key) resetConsent();
    const explanation = {
      choice: 'Val påbörjat eller skickat. Väntar på nästa beslut.',
      catchup: 'Väntar på att matchanimationen hinner ikapp.',
      ended: 'Matchen är avslutad.',
      disconnected: 'Showdown är frånkopplat.',
      format: 'Välj ett matchrum för Champions Reg M-D-dubblar.',
    };
    statusLine.hidden = false;
    statusLine.textContent = key ? phases[status.phase] + ' · tur ' + status.turn : explanation[status?.unavailable] ??
      'Väntar på ett eget val i den aktiva matchfliken.';
  } finally {
    markerInFlight = false;
  }
}

chrome.tabs.onActivated.addListener(info => {
  if (info.windowId !== windowId) return;
  invalidate();
  void updateContext();
});
chrome.tabs.onUpdated.addListener((tabId, changes) => {
  if (tabId !== activeTabId || (!changes.url && !changes.status)) return;
  if (changes.url || changes.status === 'loading') invalidate();
  void updateContext();
});
chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'coach-access-granted' && message.windowId === windowId) void updateContext();
});
const statusTimer = setInterval(updateDecisionStatus, 750);
void updateContext();

consent.addEventListener('change', () => {
  if (!consent.checked) {
    resetConsent();
    return;
  }
  const visibleDecision = displayedDecisionKey;
  if (!visibleDecision) {
    resetConsent();
    return;
  }
  const pending = activeDecisionStatus(tabs, chrome.scripting, true)
    .then(status => decisionKey(status) === visibleDecision ? visibleDecision : null).catch(() => null);
  consentBinding = pending;
  pending.then(key => {
    if (consentBinding !== pending) return;
    if (key) consentKey = key;
    else resetConsent();
  });
});

document.querySelector('#official-training').addEventListener('submit', event => {
  event.preventDefault();
  const accepted = consent.checked ? consentBinding : undefined;
  resetConsent();
  show(async token => {
    const confirmedFor = await accepted;
    if (!confirmedFor) throw new Error('Bekräfta träning med införstådd motståndare när ditt val är öppet.');
    const { input, key, verify } = await activeStandardClient(tabs, chrome.scripting, true);
    if (token !== generation) return {};
    if (key !== confirmedFor) throw new Error('Beslutet ändrades. Bekräfta träningsläget för det nya valet.');
    watch(token, verify);
    const saved = matchSavedTeam(await savedTeams(chrome.storage.local), input, teams.value);
    if (token !== generation) return {};
    await verify();
    const report = await requestTrainingAdvice(input, true, fetch, saved);
    await verify();
    return report;
  });
});
addEventListener('pagehide', () => {
  stopWatching?.();
  clearInterval(statusTimer);
});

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
