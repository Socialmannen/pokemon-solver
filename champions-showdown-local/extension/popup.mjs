import { trainingSession, trainingStatusText } from './training-session.mjs';
import { publicProtocol } from './protocol.mjs';
import { activeCapture, activeDecisionStatus, activeStandardClient, decisionKey, requestAdvice, requestInspection,
  requestTrainingAdvice, saveTrainingMatch } from './transport.mjs';
import { activeOfficialReplay } from './official-replay.mjs';
import { activeBattleTeams, activeContext, matchSavedTeam, saveTeambuilder, savedTeams } from './page-context.mjs';

const result = document.querySelector('#result');
const progressPanel = document.querySelector('#analysis-progress');
const progressStage = document.querySelector('#analysis-stage');
const progressBar = document.querySelector('#analysis-bar');
const progressDetail = document.querySelector('#analysis-detail');
let currentAnalysis;

function showAnalysisProgress() {
  progressPanel.hidden = !currentAnalysis;
  if (!currentAnalysis) return;
  const { title, detail } = trainingStatusText(currentAnalysis);
  if (progressStage.textContent !== title) progressStage.textContent = title;
  progressDetail.textContent = detail;
  const { completed, total } = currentAnalysis.status;
  if (Number.isSafeInteger(completed) && Number.isSafeInteger(total) && total > 0) {
    progressBar.max = total;
    progressBar.value = completed;
  } else progressBar.removeAttribute('value');
}
const statusLine = document.querySelector('#decision-status');
const solve = document.querySelector('#solve');
const autoplay = document.querySelector('#autoplay');
const skipAnimations = document.querySelector('#skip-animations');
const history = document.querySelector('#previous');
const rosterPanel = document.querySelector('#own-roster');
const rosterStats = document.querySelector('#own-roster-stats');
const { id: windowId } = await chrome.windows.getCurrent();
const tabs = {
  query: () => chrome.tabs.query({ active: true, windowId }),
  sendMessage: (...args) => chrome.tabs.sendMessage(...args),
};
const phases = { teampreview: 'Lagval', move: 'Dragval', switch: 'Tvingat byte' };
let generation = 0;
let stopWatching;
let displayedStatus;
let activeKind;
let activeTabId;
let markerInFlight = false;
let rosterKey;

function showOwnTeam(input) {
  const pokemon = input?.own?.request?.side?.pokemon;
  rosterPanel.hidden = !pokemon?.length;
  rosterStats.textContent = pokemon?.map(mon => {
    const stats = ['atk', 'def', 'spa', 'spd', 'spe'].map((key, index) =>
      ['Atk', 'Def', 'SpA', 'SpD', 'Spe'][index] + ' ' + (mon.stats?.[key] ?? '?'));
    const item = mon.item === '' ? 'inget föremål' : mon.item ?? 'föremål okänt';
    const hp = mon.condition === '0 fnt' ? 'KO' : 'HP ' + (mon.condition ?? '?');
    return [mon.details.split(',')[0] + ' · ' + item, [hp, ...stats].join(' · ')].join('\n');
  }).join('\n\n') ?? '';
}

const structuredBot = document.querySelector('#structured-bot');
const training = trainingSession({
  saveMatch: saveTrainingMatch,
  read: () => activeStandardClient(tabs, chrome.scripting, true, training.playback),
  requestAdvice: async (capture, team, signal, authorize, updates) => {
    const { input, verify } = capture;
    const site = team ? [] : await activeBattleTeams(tabs, chrome.scripting, capture).catch(() => []);
    const saved = site.length ? undefined : matchSavedTeam(await savedTeams(chrome.storage.local), input, team);
    await verify();
    if (!authorize()) return null;
    showOwnTeam(input);
    return requestTrainingAdvice(input, true, (url, options) => fetch(url, { ...options, signal }), saved, site, { ...updates, neural: true });
  },
  write: (report, textOnly = false) => {
    const text = typeof report === 'string' ? report : reportText(report);
    if (!textOnly) result.textContent = text;
    return text;
  },
  render: ({ running, previous, analysis }) => {
    currentAnalysis = analysis;
    showAnalysisProgress();
    autoplay.disabled = running || !displayedStatus?.autoplayEligible || !decisionKey(displayedStatus);
    solve.textContent = running ? 'Pausa' : 'Lös';
    solve.disabled = !running && !decisionKey(displayedStatus);
    history.hidden = !previous;
    document.querySelector('#previous-title').textContent = previous ?
      'Föregående råd · tur ' + previous.turn + ' · ' + phases[previous.phase] + ' · inaktuellt' : '';
    document.querySelector('#previous-result').textContent = previous?.advice ?? '';
  },
});

function invalidate(suspend = false) {
  if (result.textContent) result.textContent = 'Beslutspunkten är inaktuell eller stängd.';
  ++generation;
  displayedStatus = undefined;
  rosterKey = undefined;
  showOwnTeam();
  if (!statusLine.hidden) statusLine.textContent = 'Kontrollerar aktuellt val.';
  if (suspend) training.suspend();
  else training.clear();
  stopWatching?.();
}

function reportText(report) {
  const recommendation = report.recommendation;
  return recommendation ? [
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
      report.hypothesisSource === 'smogon-marginals' ? 'Setvikterna uppskattas från Smogons separata frekvenser.' : '',
      report.hypothesisSource === 'smogon-regmc-proxy' ? 'Setvikterna uppskattas från Smogon Reg M-C. Seten har kontrollerats för Reg M-D.' : '',
      report.hypothesisSource === 'pokepaste-frequencies' ? 'Setfrekvenser från de importerade PokéPaste-lagen används där underlag finns.' : '',
      report.hypothesisSource === 'local-set-catalog' ? 'Motståndarens set bygger på den lokala katalogen. Lagkombinationerna är hypoteser.' : '',
      report.hypothesisSource === 'open-team-sheet' ? 'Motståndarens öppna lagblad används. Statspoängen är antaganden.' : '',
      report.hypothesisSource === 'damage-adjusted' ? 'Skadan stämde med alternativa antaganden om motståndarens set.' : '',
      report.reconstructionPartial ? 'Rådet bygger på en del av de kompatibla scenarierna.' : '',
      report.analysisOngoing ? 'Analysen fortsätter i bakgrunden.' : '',
      report.modelBasis === 'observed-opening' ? 'Tur ett utifrån synlig öppning. Motståndarens set och reserver är hypoteser.' : '',
      report.modelBasis === 'observed-continuation' ? 'Bygger på den offentliga matchloggen. Motståndarens set och reserver är hypoteser.' : '',
      report.structuredPolicy ? 'Ligans policy · generation ' + report.neuralGeneration :
      !report.probability && report.neuralGeneration ? 'Värdenät generation ' + report.neuralGeneration +
        ' · förväntat nätvärde ' + recommendation.value.toFixed(2) : '',
      recommendation.lottery ? 'Förväntat positionsvärde ' + recommendation.heuristic.toFixed(2) +
        ' · bäst ' + recommendation.lottery.best.toFixed(2) + ' poäng' : '',
      report.coverage?.replyPairsPerScenario ? report.coverage.ownPairs + ' egna dragpar · ' +
        report.coverage.replyPairsPerScenario.join('–') + ' motdrag per scenario · ' +
        report.coverage.samplesPerBranch + ' slumputfall per kombination.' :
        report.coverage?.scope === 'shortlisted-move-pairs'
        ? 'Upp till ' + report.coverage.maxPairsPerSide + ' föreslagna dragpar per sida.' : '',
      report.probability?.certified ? 'Värdenät generation ' + report.neuralGeneration + ' · nätvärde mellan ' + report.probability.certified.lower.toFixed(2) + ' och ' +
        report.probability.certified.upper.toFixed(2) + ' · experimentell skrivskyddad analys.' : '',
  ].filter(Boolean).join('\n') : [
    report.reason ?? 'Inget råd kunde verifieras.',
    report.probability?.rows.length ? 'Högsta verifierade sannolikhetstäckning för ett dragpar: ' +
      (100 * Math.max(...report.probability.rows.map(row => 1 - row.remaining))).toFixed(2) + ' %.' : '',
    report.analysisOngoing ? 'Analysen fortsätter i bakgrunden.' : '',
  ].filter(Boolean).join('\n');
}

async function show(operation) {
  stopWatching?.();
  training.pause();
  const token = ++generation;
  result.textContent = 'Analyserar lokalt.';
  try {
    const report = await operation(token);
    if (token === generation) result.textContent = reportText(report);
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
  if (token === generation) showOwnTeam(input);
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
  statusLine.hidden = Boolean(tab?.url) && kind !== 'unsupported';
  statusLine.textContent = tab?.url ? '' : 'Klicka på tilläggsikonen i den här fliken för att ge coachen åtkomst.';
  if (kind === 'unsupported') statusLine.textContent = 'Välj en Showdown-flik, en replay eller den lokala simulatorn.';
  const action = actions[kind];
  primary.hidden = !action;
  primary.textContent = action?.[0] ?? '';
  primary.onclick = action?.[1] ?? null;
  document.querySelector('#from-file').hidden = !tab?.url ||
    !(['saved', 'room', 'standard', 'replay'].includes(kind) || tab.url.startsWith(chrome.runtime.getURL('')));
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
    const playback = training.playback;
    const status = await activeDecisionStatus(tabs, chrome.scripting, activeKind === 'official',
      playback && { ...playback, skip: skipAnimations.checked }).catch(() => null);
    if (stamp !== contextGeneration) return;
    const key = decisionKey(status);
    if (decisionKey(displayedStatus) !== key) {
      rosterKey = undefined;
      showOwnTeam();
    }
    displayedStatus = status;
    const explanation = {
      choice: 'Val påbörjat eller skickat. Väntar på nästa beslut.',
      catchup: 'Väntar på att matchanimationen hinner ikapp.',
      ended: 'Matchen är avslutad.',
      disconnected: 'Showdown är frånkopplat.',
      format: 'Välj ett matchrum för Champions Reg M-D-dubblar.',
      targets: 'Väntar tills dragens mål kan verifieras.',
      ots: 'Väntar på din lagvalsbegäran från Showdown medan frågan om öppet lagblad visas.',
      'team-size': 'Väntar på en egen komplett begäran om att välja fyra av sex Pokémon.',
    };
    statusLine.hidden = false;
    statusLine.textContent = key ? phases[status.phase] + ' · tur ' + status.turn : explanation[status?.unavailable] ??
      'Väntar på ett eget val i den aktiva matchfliken.';
    if (!training.running) solve.disabled = !key || activeKind !== 'official';
    autoplay.disabled = training.running || !key || activeKind !== 'official' || !status?.autoplayEligible;
    if (activeKind === 'official') await training.observe(status, statusLine.textContent);
    if (activeKind === 'official' && key && rosterKey !== key) {
      const capture = await activeStandardClient(tabs, chrome.scripting, true).catch(() => null);
      if (stamp === contextGeneration && capture?.key === key) {
        rosterKey = key;
        showOwnTeam(capture.input);
      }
    }
  } finally {
    markerInFlight = false;
  }
}

chrome.tabs.onActivated.addListener(info => {
  if (info.windowId !== windowId) return;
  invalidate(true);
  void updateContext();
});
chrome.tabs.onUpdated.addListener((tabId, changes) => {
  if (!changes.url && !changes.status) return;
  const navigating = changes.url || changes.status === 'loading';
  if (tabId !== activeTabId) {
    if (navigating && training.owns(tabId)) training.clear();
    return;
  }
  if (navigating) invalidate(!training.owns(tabId));
  void updateContext();
});
chrome.tabs.onRemoved.addListener(tabId => {
  if (training.owns(tabId)) training.clear();
});
chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'coach-access-granted' && message.windowId === windowId) void updateContext();
});
const statusTimer = setInterval(updateDecisionStatus, 300);
const progressTimer = setInterval(showAnalysisProgress, 1000);
void updateContext();

async function startTraining(playAutomatically) {
  if (training.running) {
    training.pause('Pausad.');
    return;
  }
  const shown = decisionKey(displayedStatus);
  if (!shown || activeKind !== 'official') return;
  const stamp = contextGeneration;
  const status = await activeDecisionStatus(tabs, chrome.scripting, true).catch(() => null);
  if (stamp !== contextGeneration || decisionKey(status) !== shown || training.running || (playAutomatically && !status?.autoplayEligible)) return;
  stopWatching?.();
  ++generation;
  training.start(status, teams.value, playAutomatically, structuredBot.checked);
}
solve.addEventListener('click', () => void startTraining(false));
autoplay.addEventListener('click', () => void startTraining(true));
addEventListener('pagehide', () => {
  training.clear();
  stopWatching?.();
  clearInterval(statusTimer);
  clearInterval(progressTimer);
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
