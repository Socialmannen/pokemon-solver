const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { cp, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require(process.env.CHAMPIONS_PLAYWRIGHT_MODULE || 'playwright');
const { completeMatch } = require('./complete-match.cjs');

const root = resolve(__dirname, '..');
const showdown = resolve(root, '../champions-coach/node_modules/pokemon-showdown');
const checkout = resolve(process.env.CHAMPIONS_OFFICIAL_CLIENT || '');
const upstream = join(checkout, 'play.pokemonshowdown.com');
const extension = join(root, 'extension');
const clientUrl = 'http://127.0.0.1:48733/testclient-new.html?~~127.0.0.1:48732';
const autoplay = process.argv.includes('--autoplay');
const mega = autoplay || process.argv.includes('--mega');
const coachPort = mega ? 48740 : 48731;
const coachUrl = 'http://127.0.0.1:' + coachPort + '/recommend';
const format = 'gen9championsvgc2026regmd';
const actors = ['FixtureAster', 'FixtureClover'];

async function start(command, file, args, readyText) {
  const child = spawn(command, [file, ...args], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, CHAMPIONS_COACH_CONFIG: join(tmpdir(), 'champions-full-config-' + process.pid + '.json') } });
  const exited = once(child, 'exit');
  let timer;
  try {
    await Promise.race([new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { if (String(chunk).includes(readyText)) resolve(); });
      child.once('error', reject);
      child.once('exit', code => reject(new Error(file + ' stopped before startup: ' + code)));
    }), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(file + ' did not start')), 15000); })]);
    return async () => { child.kill(); await exited; };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function send(page, command, room) {
  await page.evaluate(({ command, room }) => globalThis.PS.send(command, room), { command, room });
}

async function prepareClient(browser, name, team) {
  const page = await browser.newPage();
  await page.goto(clientUrl);
  await page.waitForFunction(() => globalThis.PS?.connection?.connected && globalThis.PS.roomTypes.battle, null, { timeout: 20000 });
  await page.evaluate(() => globalThis.PS.prefs.set('noanim', true));
  // Synthetic unregistered names on our loopback development server.
  await send(page, '/trn ' + name);
  await page.waitForFunction(name => globalThis.PS.user.name === name, name, { timeout: 8000 });
  await send(page, '/utm ' + team);
  return page;
}

async function decision(page, mode) {
  await page.waitForFunction(mode => {
    const room = globalThis.PS.room;
    return room?.classType === 'battle' && room.request?.requestType === mode && room.side &&
      room.battle.currentStep >= room.battle.stepQueue.length;
  }, mode, { timeout: 12000 });
  return page.evaluate(() => ({ room: globalThis.PS.room.id, side: globalThis.PS.room.side.id,
    rqid: globalThis.PS.room.request.rqid }));
}

async function analyze(popup, page) {
  await page.bringToFront();
  const started = performance.now();
  const sent = popup.waitForRequest(request => request.url() === coachUrl && request.method() === 'POST', { timeout: 7000 });
  const reply = popup.waitForResponse(response => response.url() === coachUrl, { timeout: 20000 });
  await popup.waitForFunction(() => document.querySelector('#context-action').textContent === 'Analysera lokalt matchläge');
  await popup.locator('#context-action').evaluate(button => button.click());
  const observation = (await sent).postDataJSON().observation;
  const expected = (await sent).postDataJSON().expected;
  const result = await (await reply).json();
  await popup.waitForFunction(() => document.querySelector('#result').textContent &&
    !document.querySelector('#result').textContent.startsWith('Analyserar lokalt'), null, { timeout: 8000 });
  const shown = (await popup.locator('#result').textContent()).startsWith('Rekommendation');
  return { result, observation, expected, shown, wallMs: Math.round(performance.now() - started) };
}

async function main() {
  assert.ok(process.env.CHAMPIONS_OFFICIAL_CLIENT, 'Set CHAMPIONS_OFFICIAL_CLIENT');
  const dir = await mkdtemp(join(process.env.CHAMPIONS_BROWSER_PROFILE_ROOT || tmpdir(), 'champions-full-'));
  const stop = [];
  let browser;
  try {
    stop.push(await start(process.execPath, 'test/full-server.cjs', [showdown], 'Full Showdown test listening'));
    stop.push(await start('bun', 'test/official-client-fixture.ts', [checkout, '--assets-only'], 'Official client fixture listening'));
    let browserExtension = extension;
    if (mega) {
      browserExtension = join(dir, 'extension');
      await cp(extension, browserExtension, { recursive: true });
      for (const name of ['manifest.json', 'protocol.mjs', 'capture.js']) {
        const path = join(browserExtension, name);
        await writeFile(path, (await readFile(path, 'utf8')).replace('48731', String(coachPort)));
      }
    }
    browser = await chromium.launchPersistentContext(join(dir, 'profile'), {
      channel: 'chromium', chromiumSandbox: true, headless: true, timeout: 20000,
      args: ['--disable-extensions-except=' + browserExtension, '--load-extension=' + browserExtension],
    });
    await browser.route(/^https?:/, async route => {
      const url = new URL(route.request().url());
      if (url.hostname === '127.0.0.1') return route.continue();
      if (url.hostname === 'play.pokemonshowdown.com' && url.pathname.startsWith('/data/')) {
        try { return await route.fulfill({ path: join(upstream, ...url.pathname.split('/').filter(Boolean)), contentType: 'text/javascript' }); }
        catch { /* optional assets */ }
      }
      return route.abort('blockedbyclient');
    });
    const popup = browser.pages()[0];
    await popup.goto('chrome://extensions/');
    const item = popup.locator('extensions-item').filter({ hasText: 'Champions Coach Local' });
    await item.waitFor();
    await popup.goto('chrome-extension://' + await item.getAttribute('id') + '/popup.html');
    const { Teams } = require(join(showdown, 'dist/sim/teams.js'));
    if (process.argv.includes('--complete')) {
      await completeMatch({ actors, format, coachUrl, popup, dir, Teams, send, decision,
        read: page => analyze(popup, page), prepare: (name, team) => prepareClient(browser, name, team),
        model: JSON.parse(await readFile(join(root, 'fixtures', 'move-model.json'), 'utf8')), start });
      return;
    }
    async function fixture(phase) {
      const model = JSON.parse(await readFile(join(root, 'fixtures', phase + '-model.json'), 'utf8'));
      model.own.find(set => set.species === 'Incineroar').moves[0] = 'Parting Shot';
      model.own.find(set => set.species === 'Gholdengo').moves[0] = 'Nasty Plot';
      model.own.find(set => set.species === 'Gholdengo').moves[3] = 'Steel Beam';
      // Distinct speeds allow a stable test of the full public order.
      for (const row of model.hypotheses) {
        const lead = row.opponent.find(set => set.species === 'Incineroar');
        lead.evs.atk -= 1;
        lead.evs.spe = 1;
        lead.moves[1] = 'Bulk Up';
        const gholdengo = row.opponent.find(set => set.species === 'Gholdengo');
        gholdengo.evs.spa -= 1;
        gholdengo.evs.spe += 1;
        gholdengo.moves[0] = 'Night Shade';
      }
      if (mega) {
        const { opponentSets } = JSON.parse(await readFile(join(root, 'catalogs', 'reg-md-doubles.json'), 'utf8'));
        const set = name => opponentSets.find(row => row.species === name);
        model.own[0] = set(autoplay ? 'Staraptor' : 'Froslass');
        model.own[2].moves[3] = 'Swords Dance';
        model.hypotheses = model.hypotheses.slice(0, 1);
        model.hypotheses[0].opponent[0] = set('Staraptor');
      }
      return model;
    }
    const preview = await fixture('preview');
    const p1 = await prepareClient(browser, actors[0], Teams.pack(preview.own));
    const p2 = await prepareClient(browser, actors[1], Teams.pack(preview.hypotheses[0].opponent));
    let lastChallengeAt = -Infinity;
    async function challenge() {
      // The official server rejects repeat challenges from one user within ten seconds.
      await delay(Math.max(0, 10_500 - (performance.now() - lastChallengeAt)));
      await send(p1, '/challenge ' + actors[1] + ', ' + format);
      await p2.waitForFunction(name => Object.values(globalThis.PS.rooms).some(room => room.challenged && room.pmTarget?.toLowerCase().trim() === name.toLowerCase()),
        actors[0], { timeout: 8000 });
      lastChallengeAt = performance.now();
      await send(p2, '/accept ' + actors[0]);
      const match = await decision(p1, 'team');
      console.log(JSON.stringify({ fullServer: true, stage: 'team', rqid: match.rqid }));
      return match;
    }
    let first = await challenge();

    async function coach(phase, check) {
      const model = await fixture(phase);
      model.source = { room: first.room, tab: 'standard-client', capture: 'standard-client' };
      if (first.side !== model.side) throw Error('The synthetic challenger must be the first side');
      for (const hypothesis of model.hypotheses) {
        delete hypothesis.seed;
        delete hypothesis.history;
      }
      const filename = join(dir, phase + '-model.json');
      await writeFile(filename, JSON.stringify(model));
      const close = await start('bun', 'server.ts', ['--model', filename, '--port', String(coachPort)], 'Local coach listening');
      try {
        const read = async () => {
          const report = await analyze(popup, p1);
          console.log(JSON.stringify({ phase, modelBasis: report.result.modelBasis, status: report.result.status,
            phaseReported: report.result.phase, cutoff: report.observation.cutoff, advice: Boolean(report.result.recommendation),
            reusedObservation: report.result.reusedObservation, wallMs: report.wallMs, engineMs: report.result.elapsedMs }));
          return report;
        };
        const report = await read();
        if (check) await check(report, read);
        return report.result;
      } finally {
        await close();
      }
    }

    if (autoplay) {
      const { readStandardClient } = await import('../extension/standard-client.mjs');
      const { publicCommands } = await import('../extension/protocol.mjs');
      const official = { origin: new URL(clientUrl).origin, formatId: format, tiers: [] };
      await send(p1, '/choose team 2134|' + first.rqid, first.room);
      await send(p2, '/choose team 1234', first.room);
      const one = await decision(p1, 'move');
      const result = await p1.evaluate(({ source, publicCommands, official }) => {
        const read = new Function('return (' + source + ')')();
        const view = read(publicCommands, official);
        const fakeOut = view.request.active[0].moves.findIndex(move => move.id === 'fakeout') + 1;
        const tailwind = view.request.active[1].moves.findIndex(move => move.id === 'tailwind') + 1;
        if (!fakeOut || !tailwind || !view.request.active[1].canMegaEvo) throw Error('Expected Fake Out and Mega Tailwind');
        const protocol = 'move ' + fakeOut + ' 1, move ' + tailwind + ' mega';
        return read(publicCommands, official, false, { snapshot: view.snapshot, protocol });
      }, { source: readStandardClient.toString(), publicCommands, official });
      assert.equal(result?.submitted, true);
      await p1.waitForFunction(() => PS.room.choices?.isDone());
      await send(p2, '/choose move 4, move 4', one.room);
      await p1.waitForFunction(rqid => PS.room.request?.rqid > rqid, one.rqid);
      const lines = await p1.evaluate(() => PS.room.battle.stepQueue);
      assert.ok(lines.some(line => /^\|move\|p1a: .+\|Fake Out\|/.test(line)));
      assert.ok(lines.some(line => /^\|move\|p1b: .+\|Tailwind\|/.test(line)));
      assert.ok(lines.some(line => /^\|-mega\|p1b: /.test(line)));
      console.log(JSON.stringify({ fullServerAutoplay: true, fakeOut: true, megaTailwind: true, nextRequest: true }));
      return;
    }
    const previewAdvice = await coach('preview');
    assert.equal(previewAdvice.status, 'complete');
    if (mega) {
      await send(p1, '/choose team 1324|' + first.rqid, first.room);
      await send(p2, '/choose team 1234', first.room);
      const one = await decision(p1, 'move');
      await coach('move', async ({ result, observation }) => {
        assert.equal(result.status, 'complete', result.reason);
        assert.equal(observation.own.request.active[0].canMegaEvo, true);
      });
      await send(p1, '/choose move 4 mega, move 4|' + one.rqid, one.room);
      await send(p2, '/choose move 1 2 mega, move 4', one.room);
      await p1.waitForFunction(rqid => PS.room.request?.rqid > rqid, one.rqid);
      const two = await decision(p1, 'move');
      await coach('move', async ({ result, observation }) => {
        assert.equal(result.status, 'complete', result.reason);
        assert.equal(observation.lines.filter(line => line.startsWith('|-mega|')).length, 2);
        assert.equal(observation.own.request.active[0].canMegaEvo, undefined);
        assert.ok(observation.lines.some(line => line.startsWith('|-boost|p2a: Staraptor|def|1')));
      });
      await send(p1, '/choose move 4, move 4|' + two.rqid, two.room);
      await send(p2, '/choose move 4, move 4', two.room);
      await p1.waitForFunction(rqid => PS.room.request?.rqid > rqid, two.rqid);
      await decision(p1, 'move');
      await coach('move', async ({ result, observation }) => {
        assert.equal(result.status, 'complete', result.reason);
        assert.equal(observation.cutoff.turn, 3);
      });
      console.log(JSON.stringify({ fullServerMega: true, preview: true, observedMega: 2, lastVerifiedTurn: 3 }));
      return;
    }
    // Only the synthetic players know these picks. The coach never submits a choice.
    await send(p1, '/choose team 2143|' + first.rqid, first.room);
    await send(p2, '/choose team 2156', first.room);
    const move = await decision(p1, 'move');
    const openingMove = await coach('move', async ({ result, observation, expected }) => {
      assert.equal(result.status, 'complete', result.reason);
      assert.equal(result.modelBasis, 'observed-opening');
      assert.ok(result.compatible >= 6, 'All six hidden reserve pairs should be represented');
      const incomplete = { ...observation, lines: observation.lines.map(line =>
        line.startsWith('|switch|p2a:') ? '' : line) };
      assert.notDeepEqual(incomplete.lines, observation.lines);
      const rejected = await fetch(coachUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ observation: incomplete, expected }) }).then(response => response.json());
      assert.equal(rejected.status, 'unmatched');
      assert.equal(rejected.recommendation, undefined);
      const sent = popup.waitForRequest(request => request.url() === coachUrl && request.method() === 'POST', { timeout: 7000 });
      const reply = popup.waitForResponse(response => response.url() === coachUrl, { timeout: 20000 });
      await popup.locator('#context-action').evaluate(button => button.click());
      await sent;
      await send(p1, '/choose ' + result.recommendation.protocol + '|' + move.rqid, move.room);
      await send(p2, '/choose default', move.room);
      const lateResult = await (await reply).json();
      assert.equal(lateResult.status, 'complete');
      await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'), null, { timeout: 7000 });
      await p1.waitForFunction(id => globalThis.PS.room.request?.rqid > id, move.rqid, { timeout: 7000 });
      console.log(JSON.stringify({ acceptedSyntheticChoice: true, staleReplyHidden: true, nextRqId:
        await p1.evaluate(() => globalThis.PS.room.request.rqid) }));
    });
    console.log(JSON.stringify({ seedlessPreview: previewAdvice.status, seedlessOpening: openingMove.status,
      compatibleScenarios: openingMove.compatible, incompleteOpeningRejected: true }));

    for (const knockout of [false, true]) {
      const previousRoom = first.room;
      await send(p1, '/forfeit', previousRoom);
      await p1.waitForFunction(id => globalThis.PS.rooms[id]?.battle?.ended, previousRoom, { timeout: 7000 });
      await p2.waitForFunction(id => globalThis.PS.rooms[id]?.battle?.ended, previousRoom, { timeout: 7000 });
      await send(p1, '/utm ' + Teams.pack(preview.own));
      await send(p2, '/utm ' + Teams.pack(preview.hypotheses[0].opponent));
      first = await challenge();
      assert.notEqual(first.room, previousRoom);
      await send(p1, '/choose team 2143|' + first.rqid, first.room);
      await send(p2, '/choose team 2156', first.room);
      const one = await decision(p1, 'move');
      // Steel Beam recoil and Night Shade make the knockout independent of a damage roll.
      await send(p1, '/choose ' + (knockout ? 'move 3 1, move 4 1' : 'move 4, move 2') + '|' + one.rqid, one.room);
      await send(p2, '/choose ' + (knockout ? 'move 4, move 1 2' : 'move 4, move 2'), one.room);
      await p1.waitForFunction(id => globalThis.PS.room.request?.rqid > id, one.rqid, { timeout: 7000 });
      const two = await decision(p1, 'move');
      await coach('move', async ({ result, expected, observation }, read) => {
        assert.equal(observation.cutoff.turn, 2);
        assert.equal(result.status, 'complete', result.reason);
        assert.equal(result.modelBasis, 'observed-continuation');
        const missing = { ...observation, lines: observation.lines.map(line => line.startsWith('|move|p2a:') ? '' : line) };
        assert.notDeepEqual(missing.lines, observation.lines);
        const rejected = await fetch(coachUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ observation: missing, expected }) }).then(response => response.json());
        assert.equal(rejected.status, 'unmatched');
        assert.equal(rejected.recommendation, undefined);
        await send(p1, '/choose ' + (knockout ? 'move 4, move 3 2' : 'move 1 1, move 1') + '|' + two.rqid, two.room);
        await send(p2, '/choose ' + (knockout ? 'move 2, move 1 2' : 'move 2, move 1 1'), two.room);
        const replacement = await decision(p1, 'switch');
        const switching = await read();
        assert.equal(switching.observation.cutoff.turn, 2);
        assert.equal(switching.observation.lines.some(line => line.startsWith('|faint|p1b:')), knockout);
        assert.equal(switching.result.status, 'complete', switching.result.reason);
        assert.equal(switching.result.phase, 'switch');
        assert.equal(switching.result.reusedObservation, true);
        await send(p1, '/choose ' + switching.result.recommendation.protocol + '|' + replacement.rqid, replacement.room);
        await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'), null, { timeout: 7000 });
        const three = await decision(p1, 'move');
        const later = await read();
        assert.equal(later.observation.cutoff.turn, 3);
        assert.equal(later.result.status, 'complete', later.result.reason);
        assert.equal(later.result.reusedObservation, true);

        // A voluntary replacement on the pivot path and a second forced one on the knockout path.
        await send(p1, '/choose ' + (knockout ? 'move 1 1, move 3' : 'switch 3, move 2') + '|' + three.rqid, three.room);
        await send(p2, '/choose move 2, move 1 2', three.room);
        if (knockout) {
          const secondReplacement = await decision(p1, 'switch');
          const pivot = await read();
          assert.equal(pivot.result.status, 'complete', pivot.result.reason);
          assert.equal(pivot.result.phase, 'switch');
          assert.equal(pivot.result.reusedObservation, true);
          await send(p1, '/choose ' + pivot.result.recommendation.protocol + '|' + secondReplacement.rqid, secondReplacement.room);
        }
        await p1.waitForFunction(id => globalThis.PS.room.request?.rqid > id, three.rqid, { timeout: 7000 });
        await decision(p1, 'move');
        const four = await read();
        assert.equal(four.observation.cutoff.turn, 4);
        assert.equal(four.result.status, 'complete', four.result.reason);
        assert.equal(four.result.reusedObservation, true);
        console.log(JSON.stringify({ reasonForFirstSwitch: knockout ? 'knockout' : 'pivot', turnFourAfterSecondSwitch: true }));
      });
      if (!knockout) await coach('move', async ({ result, observation, expected }) => {
        assert.equal(observation.cutoff.turn, 4);
        assert.equal(result.status, 'complete', result.reason);
        assert.equal(result.reusedObservation, false);
        const lastSwitch = observation.lines.findLastIndex(line => line.startsWith('|switch|p1'));
        assert.ok(lastSwitch > observation.lines.indexOf('|turn|3'));
        const missing = { ...observation, lines: observation.lines.map((line, index) => index === lastSwitch ? '' : line) };
        const rejected = await fetch(coachUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ observation: missing, expected }) }).then(response => response.json());
        assert.equal(rejected.status, 'unmatched');
        assert.equal(rejected.recommendation, undefined);
        const four = await decision(p1, 'move');
        await send(p1, '/choose ' + result.recommendation.protocol + '|' + four.rqid, four.room);
        await send(p2, '/choose default', four.room);
        await p1.waitForFunction(id => globalThis.PS.room.request?.rqid > id, four.rqid, { timeout: 7000 });
        await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'), null, { timeout: 7000 });
        console.log(JSON.stringify({ coldTurnFourChoiceAccepted: true, missingHistoricalSwitchRejected: true }));
      });
    }
    await send(p1, '/forfeit', first.room);
    await p1.waitForFunction(id => globalThis.PS.rooms[id]?.battle?.ended, first.room, { timeout: 7000 });
  } finally {
    await browser?.close();
    for (const close of stop.reverse()) await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
