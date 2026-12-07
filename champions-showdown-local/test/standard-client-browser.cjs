const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { cp, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { chromium } = require(process.env.CHAMPIONS_PLAYWRIGHT_MODULE || 'playwright');
const { verifyHostedFixture } = require('./hosted-client-fixture.cjs');
const { Teams } = require('../../champions-coach/node_modules/pokemon-showdown/dist/sim/teams.js');

const root = resolve(__dirname, '..');
const checkout = resolve(process.env.CHAMPIONS_OFFICIAL_CLIENT || '');
const extension = join(root, 'extension');
const upstream = join(checkout, 'play.pokemonshowdown.com');
const origin = 'http://127.0.0.1:48733';
const room = 'battle-local-regmd-1';

async function start(kind, args, readyText) {
  const server = spawn('bun', ['run', kind, ...args], { cwd: root, windowsHide: true,
    env: { ...process.env, CHAMPIONS_COACH_CONFIG: join(tmpdir(), 'champions-browser-no-config-' + process.pid + '.json') },
    stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(server, 'exit');
  let timer;
  try {
    await Promise.race([new Promise((resolve, reject) => {
      server.stdout.on('data', chunk => { if (String(chunk).includes(readyText)) resolve(); });
      server.once('error', reject);
      server.once('exit', () => reject(new Error(kind + ' stopped before startup')));
    }), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(kind + ' did not start')), 10000); })]);
    return async () => { server.kill(); await exited; };
  } catch (e) {
    server.kill();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function send(path, data) {
  const response = await fetch(origin + path, { method: 'POST', body: JSON.stringify(data) });
  assert.equal(response.status, 204);
}

async function main() {
  const training = process.argv.includes('--hosted-training-fixture');
  if (training || process.argv.includes('--hosted-fixture')) {
    const coachPort = 48739;
    const coachOrigin = 'http://127.0.0.1:' + coachPort;
    const folder = await mkdtemp(join(process.env.CHAMPIONS_BROWSER_PROFILE_ROOT || tmpdir(), 'champions-hosted-'));
    let browser, closeCoach;
    try {
      const copied = join(folder, 'extension');
      await cp(extension, copied, { recursive: true });
      const manifestFile = join(copied, 'manifest.json');
      const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
      assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1/*']);
      // A temporary test grant simulates activeTab after opening the actual toolbar popup.
      manifest.host_permissions.push('https://play.pokemonshowdown.com/*');
      manifest.permissions.push('tabs');
      manifest.content_security_policy.extension_pages = manifest.content_security_policy.extension_pages.replace('48731', String(coachPort));
      await writeFile(manifestFile, JSON.stringify(manifest));
      const protocolFile = join(copied, 'protocol.mjs');
      await writeFile(protocolFile, (await readFile(protocolFile, 'utf8')).replace('48731', String(coachPort)));
      const sessionFile = join(copied, 'training-session.mjs');
      await writeFile(sessionFile, (await readFile(sessionFile, 'utf8')).replace('30_000', '8_000'));
      let serverArgs = ['--inspect-only'];
      let team;
      let opponentSheet;
      if (training) {
        const model = JSON.parse(await readFile(join(root, 'fixtures', 'move-model.json'), 'utf8'));
        const catalog = join(folder, 'opponents.json');
        team = Teams.pack(model.own);
        opponentSheet = '|showteam|p2|' + Teams.pack(model.hypotheses[0].opponent.map(set =>
          ({ ...set, name: '', evs: null, ivs: null })));
        await writeFile(catalog, JSON.stringify({ format: '[Gen 9 Champions] VGC 2026 Reg M-D',
          opponentSets: model.hypotheses[0].opponent.map(set => ({ ...set, weight: 1, completeness: 'complete' })) }));
        serverArgs = ['--official-training', '--opponents', catalog];
      }
      const startCoach = async () => {
        closeCoach = await start('server.ts', [...serverArgs, '--port', String(coachPort)], 'Local coach listening');
      };
      await startCoach();
      browser = await chromium.launchPersistentContext(join(folder, 'profile'), { channel: 'chromium',
        chromiumSandbox: true, headless: true, timeout: 20_000,
        args: ['--disable-extensions-except=' + copied, '--load-extension=' + copied] });
      const move = JSON.parse(await readFile(join(root, 'fixtures', 'move-capture.json'), 'utf8'));
      if (opponentSheet) move.lines.splice(move.lines.findIndex(line => line.startsWith('|turn|')), 0, opponentSheet);
      const preview = training && JSON.parse(await readFile(join(root, 'fixtures', 'preview-capture.json'), 'utf8'));
      await verifyHostedFixture(browser, move, preview, team, coachOrigin, {
        stop: async () => { await closeCoach(); closeCoach = undefined; },
        start: startCoach,
      });
    } finally {
      await browser?.close();
      await closeCoach?.();
      await rm(folder, { recursive: true, force: true, maxRetries: 5 });
    }
    return;
  }
  assert.ok(process.env.CHAMPIONS_OFFICIAL_CLIENT, 'Set CHAMPIONS_OFFICIAL_CLIENT to the built upstream checkout');
  const folder = await mkdtemp(join(process.env.CHAMPIONS_BROWSER_PROFILE_ROOT || tmpdir(), 'champions-standard-'));
  let browser, closeFixture;
  try {
    closeFixture = await start('test/official-client-fixture.ts', [checkout], 'Official client fixture listening');
    browser = await chromium.launchPersistentContext(join(folder, 'profile'), { channel: 'chromium',
      chromiumSandbox: true, headless: true, timeout: 20_000,
      args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension] });
    await browser.route(/^https?:/, async route => {
      const url = new URL(route.request().url());
      if (url.hostname === '127.0.0.1') return route.continue();
      if (url.hostname === 'play.pokemonshowdown.com' && url.pathname.startsWith('/data/')) {
        const path = join(upstream, ...url.pathname.split('/').filter(Boolean));
        try { return await route.fulfill({ path, contentType: 'text/javascript' }); } catch { /* optional graphics */ }
      }
      return route.abort('blockedbyclient');
    });
    const popup = browser.pages()[0];
    await popup.goto('chrome://extensions/');
    const item = popup.locator('extensions-item').filter({ hasText: 'Champions Coach Local' });
    await item.waitFor({ timeout: 7000 });
    await popup.goto('chrome-extension://' + await item.getAttribute('id') + '/popup.html');
    const client = await browser.newPage();
    client.on('pageerror', error => console.error('Official client:', error.message));
    for (const [index, phase] of ['preview', 'move', 'switch'].entries()) {
      const base = JSON.parse(await readFile(join(root, 'fixtures', phase + '-model.json'), 'utf8'));
      base.source = { room, tab: 'standard-client', capture: 'standard-client' };
      const model = join(folder, 'model.json');
      await writeFile(model, JSON.stringify(base));
      const closeCoach = await start('server.ts', ['--model', model], 'Local coach listening');
      try {
        await client.goto(origin + '/testclient-new.html?~~127.0.0.1:48733');
        await client.waitForFunction(() => globalThis.PS?.connection?.connected === true && globalThis.PS.roomTypes?.battle, null, { timeout: 20_000 });
        await client.evaluate(() => globalThis.PS.prefs.set('noanim', true));
        await send('/packet', { phase, room, rqid: 101 + index, join: true });
        await client.waitForFunction(id => globalThis.PS.rooms[id]?.battle, room, { timeout: 7000 });
        await send('/packet', { phase, room, rqid: 101 + index, join: false });
        try {
          await client.waitForFunction(id => globalThis.PS.rooms[id]?.request && globalThis.PS.rooms[id]?.battle, room, { timeout: 7000 });
        } catch (error) {
          console.error(await client.evaluate(id => {
            const room = globalThis.PS.rooms[id];
            return { connected: globalThis.PS.connection.connected, initialized: !globalThis.PS.user.initializing,
              currentRoom: globalThis.PS.room?.id, roomExists: Boolean(room), type: room?.type,
              hasRequest: Boolean(room?.request), hasBattle: Boolean(room?.battle) };
          }, room));
          throw error;
        }
        await client.evaluate(id => globalThis.PS.focusRoom(id), room);
        await client.waitForFunction(id => {
          const battle = globalThis.PS.rooms[id].battle;
          return battle.currentStep >= battle.stepQueue.length;
        }, room, { timeout: 7000 });
        await client.bringToFront();
        await popup.waitForFunction(() => document.querySelector('#context-action').textContent === 'Analysera lokalt matchläge');
        await popup.locator('#context-action').evaluate(button => button.click());
        await popup.waitForFunction(() => {
          const result = document.querySelector('#result').textContent;
          return result && !result.startsWith('Analyserar lokalt');
        }, null, { timeout: 18_000 });
        const advice = await popup.locator('#result').textContent();
        if (!advice.startsWith('Rekommendation')) {
          console.error(await client.evaluate(id => {
            const room = globalThis.PS.rooms[id];
            return { selected: globalThis.PS.room?.id, connected: room.connected, side: room.side?.id,
              requestSide: room.request?.side?.id, requestId: room.request?.rqid, latestStep: room.battle.currentStep,
              steps: room.battle.stepQueue.length, choices: room.choices?.choices.length, started: room.battle.started };
          }, room));
        }
        assert.match(advice, /^Rekommendation/);
        assert.match(advice, phase === 'preview' ? /team / : phase === 'switch' ? /switch|→|Tur/ : /Tur 1/);
        if (phase === 'preview') {
          await send('/packet', { phase, room: 'battle-local-regmd-2', rqid: 200, join: true });
          await client.waitForFunction(() => globalThis.PS.rooms['battle-local-regmd-2']?.battle);
          await client.evaluate(() => globalThis.PS.focusRoom('battle-local-regmd-2'));
        } else if (phase === 'move') {
          await send('/packet', { phase, room, rqid: 300, join: false });
        } else {
          await send('/disconnect', {});
        }
        await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'), null, { timeout: 7000 });
        if (phase === 'move') {
          const sent = popup.waitForRequest(request => request.url() === 'http://127.0.0.1:48731/recommend' &&
            request.method() === 'POST', { timeout: 7000 });
          const late = popup.waitForResponse(response => response.url() === 'http://127.0.0.1:48731/recommend', { timeout: 18_000 });
          await popup.locator('#context-action').evaluate(button => button.click());
          await sent;
          await send('/packet', { phase, room, rqid: 301, join: false });
          await late;
          await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'), null, { timeout: 7000 });
          assert.doesNotMatch(await popup.locator('#result').textContent(), /^Rekommendation/);
        }
        console.log(JSON.stringify({ officialClient: true, phase, advice: true, staleHidden: true, lateChecked: phase === 'move' }));
      } finally {
        await closeCoach();
      }
    }
  } finally {
    await browser?.close();
    await closeFixture?.();
    await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
