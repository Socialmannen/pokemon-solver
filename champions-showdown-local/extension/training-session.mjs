import { decisionKey, matchKey, MotorUnavailable } from './transport.mjs';

export const trainingTimeoutMs = 30_000;

function knownTargets(protocol, input) {
  if (input.own.request.mode !== 'move') return true;
  const slots = new Set();
  for (const line of input.lines) {
    const [, event, actor, value] = line.split('|');
    const slot = /^(p[12][ab]): /.exec(actor)?.[1];
    if (!slot) continue;
    if (['switch', 'replace', 'drag'].includes(event)) slots.add(slot);
    if (event === 'faint') slots.delete(slot);
    if (event === 'swap' && /^[01]$/.test(value)) {
      const to = slot.slice(0, 2) + 'ab'[Number(value)];
      const fromOccupied = slots.has(slot);
      const toOccupied = slots.has(to);
      if (fromOccupied) slots.add(to); else slots.delete(to);
      if (toOccupied) slots.add(slot); else slots.delete(slot);
    }
  }
  const foe = input.side === 'p1' ? 'p2' : 'p1';
  return protocol.split(', ').every(action => {
    if (!action.startsWith('move ')) return true;
    const parsed = /^move \d+(?: (-?[12]))?(?: mega)?$/.exec(action);
    if (!parsed) return false;
    const [, loc] = parsed;
    if (!loc) return true;
    return slots.has((Number(loc) > 0 ? foe : input.side) + (Math.abs(Number(loc)) === 1 ? 'a' : 'b'));
  });
}

export function trainingSession({ read, requestAdvice, write, render }) {
  let session;
  const isRunning = () => Boolean(session?.visible && session.running);
  const update = () => render({ running: isRunning(),
    previous: session?.visible && session.last !== session.current ? session.last : undefined });
  const retire = () => {
    if (!session) return;
    session.pending?.abort();
    session.pending = undefined;
    session.current = undefined;
    session.retry = undefined;
  };

  async function solve(state, marker, key) {
    const pending = new AbortController();
    let sent = false;
    state.pending = pending;
    const current = () => session === state && state.running && state.pending === pending && state.key === key;
    let timeout;
    const activity = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => pending.abort(), trainingTimeoutMs);
    };
    activity();
    if (!state.retry) write('Analyserar lokalt.');
    update();
    try {
      const capture = await read();
      if (!current() || capture.key !== key || pending.signal.aborted) return;
      const present = async (report, analysisOngoing) => {
        if (!current() || !report) return;
        if (pending.signal.aborted) throw new Error('Tidsgräns');
        await capture.verify();
        if (!current()) return;
        if (pending.signal.aborted) throw new Error('Tidsgräns');
        if (report.cutoff?.requestId !== marker.requestId || report.cutoff?.turn !== marker.turn ||
          report.recommendation && (report.phase !== marker.phase || !knownTargets(report.recommendation.protocol, capture.input))) {
          throw new Error('Rådet matchar inte det aktuella valet och dess synliga mål.');
        }
        write({ ...report, analysisOngoing });
        if (report.recommendation) {
          const advice = write({ ...report, analysisOngoing: false }, true);
          state.last = state.current = { advice, verify: capture.verify, turn: marker.turn, phase: marker.phase };
          update();
        }
      };
      const report = await requestAdvice(capture, state.team, pending.signal, () => {
        if (!current() || pending.signal.aborted) return false;
        sent = true;
        return true;
      }, { activity, progress: advice => present(advice, true) });
      await present(report, false);
      if (current()) {
        if (sent) state.sentThrough = marker.requestId;
        state.retry = undefined;
      }
    } catch (error) {
      if (current()) {
        const retryable = !pending.signal.aborted && error instanceof MotorUnavailable;
        const message = retryable ? 'Väntar på den lokala motorn. Försöker igen automatiskt.'
          : pending.signal.aborted ? 'Motorn svarade inte i tid. Väntar på nästa beslut.' : error.message;
        write(state.current ? state.current.advice + '\n' + message : message);
        if (retryable) {
          const delay = Math.min((state.retry?.delay ?? 500) * 2, 8_000);
          state.retry = { delay, at: Date.now() + delay };
        } else {
          if (sent) state.sentThrough = marker.requestId;
          state.retry = undefined;
          state.blocked = key;
        }
      }
    } finally {
      clearTimeout(timeout);
      if (state.pending === pending) state.pending = undefined;
      update();
    }
  }

  async function observe(marker, message) {
    const state = session;
    if (!state) return;
    const scope = matchKey(marker);
    if (!scope || state.scope !== scope) {
      retire();
      if (marker?.tabId !== state.tabId) {
        state.visible = false;
        update();
        return;
      }
      session = undefined;
      write('Matchen eller spelarsidan ändrades.');
      update();
      return;
    }
    const returned = !state.visible;
    state.visible = true;
    if (returned) {
      write('Rådgivning återupptagen för samma match.');
      update();
    }
    if (marker.unavailable === 'ended') {
      state.running = false;
      retire();
      write(message);
      update();
    }
    if (!state.running) {
      update();
      return;
    }
    const key = decisionKey(marker);
    if (state.key !== key) {
      retire();
      state.key = key;
      state.blocked = undefined;
      write(key ? 'Nytt beslut.' : message);
      update();
    }
    if (!key) return;
    if (state.current) {
      try {
        await state.current.verify();
      } catch {
        if (session === state && state.key === key && state.current) {
          retire();
          write('Beslutet ändrades. Väntar på nästa verifierade begäran.');
          update();
        }
      }
      if (session !== state || state.key !== key || !state.running || !state.retry) return;
    }
    if (state.pending) return;
    if (state.retry && Date.now() < state.retry.at) return;
    if (marker.requestId > state.sentThrough && state.blocked !== key) void solve(state, marker, key);
  }

  return {
    get running() { return isRunning(); },
    owns(tabId) { return session?.tabId === tabId; },
    start(marker, team) {
      if (!decisionKey(marker) || isRunning()) return;
      const scope = matchKey(marker);
      if (session?.scope !== scope) session = { scope, tabId: marker.tabId, sentThrough: -1 };
      session.running = true;
      session.visible = true;
      session.blocked = undefined;
      session.team = team;
      write('Rådgivning aktiv. Väntar på ett verifierat beslut.');
      update();
      void observe(marker, '');
    },
    observe,
    pause(message) {
      if (!isRunning()) return;
      session.running = false;
      retire();
      if (message) write(message);
      update();
    },
    suspend() {
      retire();
      if (session) session.visible = false;
      update();
    },
    clear() {
      retire();
      session = undefined;
      update();
    },
  };
}
