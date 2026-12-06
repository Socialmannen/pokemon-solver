const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { chromium } = require(process.env.CHAMPIONS_PLAYWRIGHT_MODULE || 'playwright');

const root = resolve(__dirname, '..');
const showdown = resolve(root, '../champions-coach/node_modules/pokemon-showdown');
const checkout = resolve(process.env.CHAMPIONS_OFFICIAL_CLIENT || '');
const upstream = join(checkout, 'play.pokemonshowdown.com');
const extension = join(root, 'extension');
const clientUrl = 'http://127.0.0.1:48733/testclient-new.html?~~127.0.0.1:48732';
const coachUrl = 'http://127.0.0.1:48731/recommend';
const format = 'gen9championsvgc2026regmd';
const actors = ['FixtureAster', 'FixtureClover'];

async function start(command, file, args, readyText) {
  const child = spawn(command, [file, ...args], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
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
  const sent = popup.waitForRequest(request => request.url() === coachUrl && request.method() === 'POST', { timeout: 7000 });
  const reply = popup.waitForResponse(response => response.url() === coachUrl, { timeout: 20000 });
  await popup.locator('#from-client').evaluate(button => button.click());
  const observation = (await sent).postDataJSON().observation;
  const expected = (await sent).postDataJSON().expected;
  const result = await (await reply).json();
  await popup.waitForFunction(() => document.querySelector('#result').textContent &&
    !document.querySelector('#result').textContent.startsWith('Analyserar lokalt'), null, { timeout: 8000 });
  return { result, observation, expected };
}

async function main() {
  assert.ok(process.env.CHAMPIONS_OFFICIAL_CLIENT, 'Set CHAMPIONS_OFFICIAL_CLIENT');
  const dir = await mkdtemp(join(process.env.CHAMPIONS_BROWSER_PROFILE_ROOT || tmpdir(), 'champions-full-'));
  const stop = [];
  let browser;
  try {
    stop.push(await start(process.execPath, 'test/full-server.cjs', [showdown], 'Full Showdown test listening'));
    stop.push(await start('bun', 'test/official-client-fixture.ts', [checkout, '--assets-only'], 'Official client fixture listening'));
    browser = await chromium.launchPersistentContext(join(dir, 'profile'), {
      channel: 'chromium', chromiumSandbox: true, headless: true, timeout: 20000,
      args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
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
    async function fixture(phase) {
      const model = JSON.parse(await readFile(join(root, 'fixtures', phase + '-model.json'), 'utf8'));
      // Deliberately avoid a dual Intimidate Speed tie in this synthetic trial.
      for (const row of model.hypotheses) {
        const lead = row.opponent.find(set => set.species === 'Incineroar');
        lead.evs.atk -= 1;
        lead.evs.spe = 1;
      }
      return model;
    }
    const preview = await fixture('preview');
    const p1 = await prepareClient(browser, actors[0], Teams.pack(preview.own));
    const p2 = await prepareClient(browser, actors[1], Teams.pack(preview.hypotheses[0].opponent));
    await send(p1, '/challenge ' + actors[1] + ', ' + format);
    await p2.waitForFunction(name => Object.values(globalThis.PS.rooms).some(room => room.challenged && room.pmTarget?.toLowerCase().trim() === name.toLowerCase()),
      actors[0], { timeout: 8000 });
    await send(p2, '/accept ' + actors[0]);
    const first = await decision(p1, 'team');
    console.log(JSON.stringify({ fullServer: true, stage: 'team', rqid: first.rqid }));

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
      const close = await start('bun', 'server.ts', ['--model', filename], 'Local coach listening');
      try {
        const report = await analyze(popup, p1);
        console.log(JSON.stringify({ phase, modelBasis: report.result.modelBasis, status: report.result.status,
          phaseReported: report.result.phase, cutoff: report.observation.cutoff, advice: Boolean(report.result.recommendation) }));
        if (check) await check(report);
        return report.result;
      } finally {
        await close();
      }
    }

    const previewAdvice = await coach('preview');
    assert.equal(previewAdvice.status, 'complete');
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
      await popup.locator('#from-client').evaluate(button => button.click());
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
  } finally {
    await browser?.close();
    for (const close of stop.reverse()) await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
