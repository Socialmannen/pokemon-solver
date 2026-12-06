const assert = require('node:assert/strict');

async function verifyHostedFixture(browser, snapshot) {
  const id = 'gen9championsvgc2026regmd-123';
  const room = 'battle-' + id;
  const official = 'https://play.pokemonshowdown.com/' + room;
  const replay = 'https://replay.pokemonshowdown.com/' + id;
  const fixture = { id: room, connected: true, side: { id: snapshot.side }, choices: { choices: [] },
    request: { ...snapshot.own.request, rqid: 19, opponent: 'PRIVATE_SET' },
    battle: { stepQueue: snapshot.lines, currentStep: snapshot.lines.length, ended: false } };
  const script = 'globalThis.PS = {connection: {connected: true}, room: ' + JSON.stringify(fixture).replace(/</g, '\\u003c') + '};';
  let requestedReplay = 0;
  await browser.route(/^https?:/, async route => {
    const url = route.request().url();
    if (new URL(url).origin === 'http://127.0.0.1:48731') return route.continue();
    if (url === official) return route.fulfill({ contentType: 'text/html', body: '<script>' + script + '</script>' });
    if (url === replay) return route.fulfill({ contentType: 'text/html', body: '<h1>Replay fixture</h1>' });
    if (url === replay + '.log') {
      requestedReplay++;
      assert.equal(route.request().method(), 'GET');
      assert.equal((await route.request().allHeaders()).cookie, undefined);
      return route.fulfill({ contentType: 'text/plain', headers: { 'Access-Control-Allow-Origin': '*' },
        body: [...snapshot.lines, '|c|MY_ACCOUNT|MY_CHAT', '|win|MY_ACCOUNT'].join('\n') });
    }
    return route.abort('blockedbyclient');
  });
  const popup = browser.pages()[0];
  await popup.goto('chrome://extensions/');
  const item = popup.locator('extensions-item').filter({ hasText: 'Champions Coach Local' });
  await item.waitFor();
  await popup.goto('chrome-extension://' + await item.getAttribute('id') + '/popup.html');
  const page = await browser.newPage();
  await page.goto(official);
  await page.bringToFront();
  const inspected = popup.waitForRequest(request => request.url() === 'http://127.0.0.1:48731/inspect');
  await popup.locator('#from-official').evaluate(button => button.click());
  const input = (await inspected).postDataJSON();
  assert.equal(input.observation.source.room, room);
  assert.ok(!JSON.stringify(input).includes('PRIVATE_SET'));
  await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('Dragval'));
  assert.ok(!(await popup.locator('#result').textContent()).includes('Rekommendation'));
  await page.evaluate(() => { globalThis.PS.room.request.rqid++; });
  await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'));
  await popup.locator('#from-client').evaluate(button => button.click());
  await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('lokalt körda'));

  await page.goto(replay);
  await page.bringToFront();
  await popup.locator('#from-replay').evaluate(button => button.click());
  await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('Avslutad Reg M-D-dubbel'));
  assert.equal(requestedReplay, 1);
  const text = await popup.locator('#result').textContent();
  assert.doesNotMatch(text, /MY_ACCOUNT|MY_CHAT|Rekommendation/);
  await page.goto(official);
  await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'));
  console.log(JSON.stringify({ hostedFixture: true, inspectionReachedMotor: true, adviceBlocked: true,
    staleDecisionCleared: true, replayLoaded: true, staleReplayCleared: true }));
}

module.exports = { verifyHostedFixture };
