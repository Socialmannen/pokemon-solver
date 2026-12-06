const assert = require('node:assert/strict');
const { writeFile } = require('node:fs/promises');
const { join } = require('node:path');

// These choices belong to the two synthetic players in the browser test only.
async function advance(page, room, after = -1) {
  await page.waitForFunction(({ room, after }) => {
    const state = globalThis.PS.rooms[room];
    return state?.battle.currentStep >= state?.battle.stepQueue.length &&
      (state?.battle.ended || state?.request?.rqid > after);
  }, { room, after }, { timeout: 12000 });
  return page.evaluate(room => {
    const state = globalThis.PS.rooms[room];
    return { done: state.battle.ended, request: state.request };
  }, room);
}

function otherMove(request, turn) {
  if (request.requestType === 'switch') return 'default';
  return liveSlots(request).map(active => {
    if (!active) return 'pass';
    const id = turn === 1 && active.moves.some(move => move.id === 'fakeout') ? 'fakeout' : null;
    const supported = ['nastyplot', 'tailwind', 'bulkup', 'swordsdance'];
    const move = active.moves.findIndex(move => !move.disabled && (id ? move.id === id : supported.includes(move.id)));
    assert.ok(move >= 0, 'The synthetic opponent has a legal scripted move');
    return 'move ' + (move + 1) + (id ? ' 2' : '');
  }).join(', ');
}

function liveSlots(request) {
  return request.active?.map((active, index) => request.side.pokemon[index]?.condition?.startsWith('0') ? null : active);
}

async function completeMatch({ actors, format, coachUrl, popup, dir, Teams, send, decision, read, prepare, model, start }) {
  model.own[0].moves = ['Night Shade', 'Protect', 'Nasty Plot', 'Recover'];
  // Shell Armor rules out a critical hit in the opening flinch fixture.
  model.own[1] = { ...model.own[1], species: 'Torkoal', ability: 'Shell Armor', nature: 'Bold',
    evs: { hp: 32, def: 32 }, item: '', moves: ['Heat Wave', 'Earthquake', 'Eruption', 'Protect'] };
  model.own[2] = { ...model.own[2], species: 'Gengar', ability: 'Cursed Body', nature: 'Timid',
    evs: { hp: 32, spe: 30, spd: 2 }, item: '', moves: ['Night Shade', 'Protect', 'Nasty Plot', 'Haze'] };
  // Bench selection is hidden even with a single complete candidate roster.
  const opponent = model.hypotheses[0].opponent;
  model.hypotheses = [{ id: 'complete-match-roster', weight: 1, opponent }];
  opponent[3].moves = ['Fake Out', 'Nasty Plot', 'Protect', 'Thunderbolt'];
  opponent[2].moves = ['Earthquake', 'Dragon Claw', 'Protect', 'Swords Dance'];
  opponent[1].moves = ['Throat Chop', 'Bulk Up', 'Flare Blitz', 'Protect'];
  const p1 = await prepare(actors[0], Teams.pack(model.own));
  const p2 = await prepare(actors[1], Teams.pack(opponent));
  await send(p1, '/challenge ' + actors[1] + ', ' + format);
  await p2.waitForFunction(name => Object.values(globalThis.PS.rooms).some(room => room.challenged &&
    room.pmTarget?.toLowerCase().trim() === name.toLowerCase()), actors[0], { timeout: 8000 });
  await send(p2, '/accept ' + actors[0]);
  const first = await decision(p1, 'team');
  assert.equal(first.side, model.side);
  const room = first.room;
  model.source = { room, tab: 'standard-client', capture: 'standard-client' };
  const filename = join(dir, 'complete-model.json');
  await writeFile(filename, JSON.stringify(model));
  const close = await start('bun', 'server.ts', ['--model', filename], 'Local coach listening');
  try {
    let [own, foe] = await Promise.all([advance(p1, room), advance(p2, room)]);
    let turn = 0;
    let accepted = 0;
    let decisions = 0;
    let abstained = 0;
    let sawFlinch = false;
    let sawReplacement = false;
    let opponentReplacements = 0;
    const received = new Set();
    while (!own.done && decisions < 30) {
      const mine = own.request;
      const theirs = foe.request;
      if (mine.requestType === 'wait') {
        assert.equal(theirs.requestType, 'switch');
        opponentReplacements++;
        await send(p2, '/choose default|' + theirs.rqid, room);
        console.log(JSON.stringify({ scope: 'complete-match', turn, rqid: mine.rqid,
          phase: 'wait', shown: false, accepted: null, reason: 'opponent-replacement' }));
        [own, foe] = await Promise.all([advance(p1, room, mine.rqid), advance(p2, room, theirs.rqid)]);
        continue;
      }
      decisions++;
      const report = await read(p1);
      turn = report.observation.cutoff.turn;
      received.add(turn);
      assert.equal(report.observation.cutoff.requestId, mine.rqid);
      assert.equal(report.shown, Boolean(report.result.recommendation));
      if (turn === 2 && !sawFlinch) {
        assert.ok(report.observation.lines.some(line => line.startsWith('|cant|p1b: ') && line.endsWith('|flinch')));
        sawFlinch = true;
        assert.equal(report.result.status, 'complete', report.result.reason);
        const missing = { ...report.observation, lines: report.observation.lines.map(line => line.startsWith('|cant|p1b: ') ? '' : line) };
        const rejected = await fetch(coachUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ observation: missing, expected: report.expected }) }).then(response => response.json());
        assert.equal(rejected.status, 'unmatched');
        assert.equal(rejected.recommendation, undefined);
      }
      const forcedTest = turn === 0 ? 'team 1234' : turn === 1 ? 'move 1 1, move 1' :
        turn === 2 && mine.requestType === 'move' ? 'move 1 1, switch 3' : null;
      const advice = report.result.recommendation?.protocol;
      if (!advice) {
        assert.ok(['unmatched', 'incomplete'].includes(report.result.status), report.result.reason);
        abstained++;
      }
      // The two setup turns deliberately exercise Fake Out and a voluntary switch.
      // Fixed-damage fallback keeps the fixture bounded if a recommendation abstains.
      const target = liveSlots(theirs)?.[0] ? 1 : 2;
      const fallback = mine.requestType === 'switch' ? 'default' :
        liveSlots(mine)?.map(active => active ? 'move 1 ' + target : 'pass').join(', ');
      const choice = forcedTest || advice || fallback;
      assert.ok(choice);
      await send(p1, '/choose ' + choice + '|' + mine.rqid, room);
      if (theirs.requestType === 'team') await send(p2, '/choose team 4523|' + theirs.rqid, room);
      else if (theirs.requestType !== 'wait') await send(p2, '/choose ' + otherMove(theirs, turn) + '|' + theirs.rqid, room);
      [own, foe] = await Promise.all([advance(p1, room, mine.rqid), advance(p2, room, theirs.rqid)]);
      const adviceAccepted = Boolean(advice && choice === advice);
      if (adviceAccepted) accepted++;
      console.log(JSON.stringify({ scope: 'complete-match', turn, rqid: mine.rqid, phase: mine.requestType,
        shown: report.shown, accepted: adviceAccepted ? true : null, wallMs: report.wallMs, engineMs: report.result.elapsedMs,
        reason: report.result.reason ?? (forcedTest && !adviceAccepted ? 'scripted-fixture-choice' : undefined) }));
      sawReplacement ||= report.observation.lines.slice(report.observation.lines.indexOf('|turn|1') + 1)
        .some(line => line.startsWith('|switch|'));
    }
    assert.equal(own.done, true, 'The full-server match ended within the decision limit');
    const terminal = await p1.evaluate(room => globalThis.PS.rooms[room].battle.stepQueue.filter(line =>
      /^\|(?:faint|win|tie)\|/.test(line)), room);
    assert.equal(terminal.at(-1), '|win|' + actors[0]);
    assert.equal(terminal.filter(line => line.startsWith('|faint|p2')).length, 4);
    assert.ok(sawFlinch && sawReplacement && received.has(2) && accepted >= 3 && opponentReplacements >= 1);
    await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'), null, { timeout: 7000 });
    console.log(JSON.stringify({ scope: 'complete-match', terminal: 'win-by-knockout', turn, decisions, accepted, abstained,
      flinchVerified: sawFlinch, replacementVerified: sawReplacement, opponentReplacements, adviceCleared: true }));
  } finally {
    await close();
  }
}

module.exports = { completeMatch };
