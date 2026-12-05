import { publicProtocol } from './protocol.mjs';
import { activeCapture, requestAdvice } from './transport.mjs';

const result = document.querySelector('#result');
let generation = 0;
async function show(operation) {
  const token = ++generation;
  result.textContent = 'Analyserar lokalt…';
  try {
    const report = await operation();
    if (token !== generation) return;
    const recommendation = report.recommendation;
    result.textContent = recommendation ? [
      'Rekommendation  ' + (recommendation.label ?? recommendation.protocol),
      recommendation.leads ? 'Leads  ' + recommendation.leads.join(' + ') : '',
      recommendation.reserves ? 'Reserver  ' + recommendation.reserves.join(' + ') : '',
      'Tur ' + report.cutoff.turn + ' · ' + report.compatible + ' kompatibla hypoteser',
      report.coverage?.scope === 'shortlisted-move-pairs' ? 'Upp till 12 föreslagna dragpar per sida.' : '',
    ].filter(Boolean).join('\n') : report.reason;
  } catch (error) {
    if (token === generation) result.textContent = error.message;
  }
}

document.querySelector('#from-tab').addEventListener('click', () => show(async () => {
  const { input, verify } = await activeCapture(chrome.tabs);
  const report = await requestAdvice(input);
  await verify();
  return report;
}));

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
