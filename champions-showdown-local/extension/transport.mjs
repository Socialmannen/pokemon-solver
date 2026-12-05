import { captureAddress, origin, wireObservation } from './protocol.mjs';

export async function activeCapture(tabs) {
  const [before] = await tabs.query({ active: true, currentWindow: true });
  const tab = captureAddress(before?.url);
  const response = await tabs.sendMessage(before.id, { type: 'read-local-capture', query: new URL(before.url).search });
  const input = JSON.parse(response?.text ?? 'null');
  if (response?.url !== before.url || input?.source?.tab !== tab) throw new Error('Fel lokal inspelningsflik');
  const verify = async () => {
    const [after] = await tabs.query({ active: true, currentWindow: true });
    if (after?.id !== before.id || after?.url !== before.url) throw new Error('Fliken ändrades under analysen');
    const current = await tabs.sendMessage(after.id, { type: 'read-local-capture', query: new URL(after.url).search });
    if (current?.url !== response.url || current?.text !== response.text) throw new Error('Beslutspunkten ändrades under analysen');
  };
  await verify();
  return { input, verify };
}

export async function requestAdvice(input, fetcher = fetch) {
  const expected = { room: input?.source?.room, tab: input?.source?.tab, capture: input?.source?.capture,
    side: input?.side, turn: input?.cutoff?.turn, through: input?.cutoff?.through, requestId: input?.own?.requestId };
  const observation = wireObservation(input, expected);
  const response = await fetcher(origin + '/recommend', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit', redirect: 'error',
    body: JSON.stringify({ expected, observation }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'Lokal analys misslyckades');
  return result;
}
