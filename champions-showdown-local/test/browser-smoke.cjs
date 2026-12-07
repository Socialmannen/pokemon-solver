const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { cp, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { chromium } = require(process.env.CHAMPIONS_PLAYWRIGHT_MODULE || 'playwright');

const root = resolve(__dirname, '..');
const extension = join(root, 'extension');
const coachPort = 48738;
const origin = 'http://127.0.0.1:' + coachPort;
const phases = ['preview', 'move', 'switch'];

async function ready(server) {
  await Promise.race([
    new Promise((resolve, reject) => {
      server.stdout.on('data', chunk => { if (String(chunk).includes('Local coach listening')) resolve(); });
      server.once('error', reject);
      server.once('exit', code => reject(new Error('Local coach stopped during startup: ' + code)));
    }),
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Local server did not start')), 10000);
      timer.unref();
    }),
  ]);
}

async function checkSidePanel(browser, popup, tab, extensionId, expected) {
  const inspector = await browser.newCDPSession(popup);
  const targetUrl = 'chrome-extension://' + extensionId + '/popup.html';
  const find = async () => (await inspector.send('Target.getTargets')).targetInfos.filter(target => target.url === targetUrl);
  const existing = new Set((await find()).map(target => target.targetId));
  const opened = await inspector.send('Runtime.evaluate', {
    expression: 'chrome.windows.getCurrent().then(window => chrome.sidePanel.open({ windowId: window.id }))',
    userGesture: true, awaitPromise: true,
  });
  assert.ok(!opened.exceptionDetails, opened.exceptionDetails?.exception?.description);
  let target;
  for (let attempt = 0; attempt < 30 && !target; attempt++) {
    target = (await find()).find(candidate => !existing.has(candidate.targetId));
    if (!target) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(target, 'Chromium did not expose a separate side panel target');
  try {
    const { sessionId } = await inspector.send('Target.attachToTarget', { targetId: target.targetId, flatten: false });
    let serial = 0;
    const evaluate = async expression => {
      const id = ++serial;
      let onMessage;
      let timer;
      try {
        const reply = new Promise((resolve, reject) => {
          onMessage = packet => {
            if (packet.sessionId !== sessionId) return;
            const payload = JSON.parse(packet.message);
            if (payload.id !== id) return;
            if (payload.error || payload.result?.exceptionDetails) reject(new Error(packet.message));
            else resolve(payload.result.result.value);
          };
          inspector.on('Target.receivedMessageFromTarget', onMessage);
          timer = setTimeout(() => reject(new Error('Side panel target did not answer')), 5000);
        });
        await inspector.send('Target.sendMessageToTarget', { sessionId,
          message: JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, userGesture: true } }) });
        return await reply;
      } finally {
        clearTimeout(timer);
        inspector.off('Target.receivedMessageFromTarget', onMessage);
      }
    };
    for (let attempt = 0; attempt < 40; attempt++) {
      if (await evaluate("document.querySelector('#context-action')?.textContent === 'Analysera lokalt rum'")) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await evaluate("document.querySelector('#context-action').click()");
    let text;
    for (let attempt = 0; attempt < 100; attempt++) {
      text = await evaluate("document.querySelector('#result').textContent");
      if (text === expected || (text && !text.startsWith('Analyserar lokalt'))) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.equal(text, expected);
    await tab.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'test-page-interaction';
      button.textContent = 'Fortsätt';
      document.body.append(button);
    });
    await tab.locator('#test-page-interaction').click();
    assert.ok((await find()).some(candidate => candidate.targetId === target.targetId), 'Side panel closed when the page was clicked');
    assert.equal(await evaluate("document.querySelector('#result').textContent"), expected);
  } finally {
    await inspector.send('Target.closeTarget', { targetId: target.targetId });
    await inspector.detach();
  }
}

async function main() {
  const parent = process.env.CHAMPIONS_BROWSER_PROFILE_ROOT || tmpdir();
  const profile = await mkdtemp(join(parent, 'champions-browser-'));
  let browser;
  try {
    const testExtension = join(profile, 'extension');
    await cp(extension, testExtension, { recursive: true });
    for (const name of ['manifest.json', 'protocol.mjs', 'capture.js']) {
      const path = join(testExtension, name);
      await writeFile(path, (await readFile(path, 'utf8')).replace('48731', String(coachPort)));
    }
    browser = await chromium.launchPersistentContext(join(profile, 'profile'), { channel: 'chromium', chromiumSandbox: true,
      headless: true, timeout: 20_000, args: ['--disable-extensions-except=' + testExtension, '--load-extension=' + testExtension] });
    const popup = browser.pages()[0];
    await popup.goto('chrome://extensions/');
    const item = popup.locator('extensions-item').filter({ hasText: 'Champions Coach Local' });
    await item.waitFor({ timeout: 7000 });
    const extensionId = await item.getAttribute('id');
    await popup.goto('chrome-extension://' + extensionId + '/popup.html');
    const tab = await browser.newPage();
    for (const phase of phases) {
      const capture = join(root, 'fixtures', phase + '-capture.json');
      const model = join(root, 'fixtures', phase + '-model.json');
      const { source } = JSON.parse(await readFile(capture, 'utf8'));
      const server = spawn('bun', ['run', 'server.ts', '--model', model, '--capture', capture, '--local-room', '--port', String(coachPort)],
        { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
      const exit = once(server, 'exit');
      try {
        await ready(server);
        await tab.goto(origin + '/capture?tab=' + encodeURIComponent(source.tab));
        await tab.bringToFront();
        await popup.locator('#capture-file').setInputFiles(capture);
        await popup.locator('#from-file button').click();
        await popup.waitForFunction(() => document.querySelector('#result').textContent.startsWith('Rekommendation'), null, { timeout: 25_000 });
        const saved = await popup.locator('#result').textContent();
        const query = new URLSearchParams({ tab: source.tab, room: source.room });
        await tab.goto(origin + '/battle-coach?' + query);
        await tab.bringToFront();
        await popup.waitForFunction(() => document.querySelector('#context-action').textContent === 'Analysera lokalt rum');
        await popup.locator('#context-action').evaluate(button => button.click());
        await popup.waitForFunction(() => document.querySelector('#result').textContent.startsWith('Rekommendation'), null, { timeout: 25_000 });
        assert.equal(await popup.locator('#result').textContent(), saved);
        if (process.argv.includes('--native-panel')) await checkSidePanel(browser, popup, tab, extensionId, saved);
        await tab.bringToFront();
        await popup.locator('#context-action').evaluate(button => button.click());
        await popup.waitForFunction(() => document.querySelector('#result').textContent.startsWith('Rekommendation'), null, { timeout: 25_000 });
        if (phase === 'preview') {
          await tab.evaluate(() => history.replaceState(null, '', '?tab=capture-a&room=battle-invented-other'));
        } else if (phase === 'move') {
          await tab.goto(origin + '/capture?tab=' + source.tab);
          await tab.bringToFront();
          await popup.waitForFunction(() => document.querySelector('#context-action').textContent === 'Analysera sparat läge');
          await popup.locator('#context-action').evaluate(button => button.click());
          await popup.waitForFunction(() => document.querySelector('#result').textContent.startsWith('Rekommendation'), null, { timeout: 25_000 });
          await tab.evaluate(() => {
            const element = document.querySelector('#showdown-observation');
            const value = JSON.parse(element.textContent);
            value.cutoff.turn++;
            element.textContent = JSON.stringify(value);
          });
        } else {
          await tab.close();
        }
        await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'), null, { timeout: 5000 });
        console.log(JSON.stringify({ phase, savedRecord: true, localRoom: true,
          nativeSidePanel: process.argv.includes('--native-panel'), staleAdviceHidden: true }));
      } finally {
        server.kill();
        await exit;
      }
    }
  } finally {
    await browser?.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
