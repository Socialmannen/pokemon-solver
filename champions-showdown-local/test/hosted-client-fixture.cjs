const assert = require('node:assert/strict');

async function verifyHostedFixture(browser, snapshot, preview) {
  const id = 'gen9championsvgc2026regmd-123';
  const room = 'battle-' + id;
  const official = 'https://play.pokemonshowdown.com/' + room;
  const replay = 'https://replay.pokemonshowdown.com/' + id;
  const previewRoom = 'battle-gen9championsvgc2026regmd-456';
  const opening = 'https://play.pokemonshowdown.com/' + previewRoom;
  const mock = (id, capture) => {
    const fixture = { id, connected: true, side: { id: capture.side }, choices: { choices: [] },
      request: { ...capture.own.request, rqid: 19, opponent: 'PRIVATE_SET' },
      battle: { stepQueue: capture.lines, currentStep: capture.lines.length, ended: false } };
    return '<script>globalThis.PS = {connection: {connected: true}, room: ' +
      JSON.stringify(fixture).replace(/</g, '\\u003c') + '};</script>';
  };
  let requestedReplay = 0;
  await browser.route(/^https?:/, async route => {
    const url = route.request().url();
    if (new URL(url).origin === 'http://127.0.0.1:48731') return route.continue();
    if (url === official || (preview && url === opening)) return route.fulfill({
      contentType: 'text/html', body: url === official ? mock(room, snapshot) : mock(previewRoom, preview),
    });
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
  const unconfirmed = await fetch('http://127.0.0.1:48731/training', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  assert.equal(unconfirmed.status, preview ? 403 : 409);
  if (preview) {
    const advice = async () => {
      const response = popup.waitForResponse(response => response.url() === 'http://127.0.0.1:48731/training');
      await popup.locator('#official-training').evaluate(form => {
        form.querySelector('input').checked = true;
        form.requestSubmit();
      });
      return (await response).json();
    };
    await page.goto(opening);
    await page.bringToFront();
    const first = await advice();
    assert.equal(first.status, 'complete', first.reason ?? first.error);
    assert.equal(first.phase, 'teampreview');
    assert.match(first.recommendation.protocol, /^team [1-6]{4}$/);
    await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('Rekommendation'));
    await page.evaluate(() => {
      const log = globalThis.PS.room.battle.stepQueue;
      const index = log.findIndex(line => line.startsWith('|poke|p2|Tyranitar,'));
      log[index] = log[index].replace('Tyranitar', 'Vaporeon');
    });
    await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'));
    const refused = await advice();
    assert.match(refused.error, /katalogen.*Vaporeon/);
    await page.goto(official);
    const output = await advice();
    assert.equal(output.status, 'complete', output.reason ?? output.error);
    assert.equal(output.phase, 'move');
    assert.equal(output.modelBasis, 'observed-opening');
    const actions = output.recommendation.protocol.split(', ');
    assert.equal(actions.length, 2);
    assert.ok(actions.some(action => action.startsWith('move ')));
    for (const [slot, action] of actions.entries()) {
      const [, mode, index] = /^(move|switch) (\d+)(?: -?\d+)?(?: mega)?$/.exec(action) ?? [];
      if (mode === 'move') assert.equal(input.observation.own.request.active[slot].moves[Number(index) - 1]?.disabled, false);
      else {
        assert.equal(mode, 'switch');
        const reserve = input.observation.own.request.side.pokemon[Number(index) - 1];
        assert.equal(reserve?.active, false);
        assert.ok(!reserve.condition.startsWith('0'));
      }
    }
    await popup.waitForFunction(() => document.querySelector('#result').textContent.startsWith('Rekommendation'));
    assert.equal(await popup.locator('#training-consent').isChecked(), false);
    await page.evaluate(() => { globalThis.PS.room.request.rqid++; });
    await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'));
    console.log(JSON.stringify({ officialTrainingFixture: true, preview: first.recommendation.protocol,
      missingCatalogEntryBlocked: true, recommendation: output.recommendation.protocol,
      consentReset: true, staleRecommendationCleared: true }));
  }

  await page.goto(replay);
  await page.bringToFront();
  await popup.locator('#from-replay').evaluate(button => button.click());
  await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('Avslutad Reg M-D-dubbel'));
  assert.equal(requestedReplay, 1);
  const text = await popup.locator('#result').textContent();
  assert.doesNotMatch(text, /MY_ACCOUNT|MY_CHAT|Rekommendation/);
  await page.goto(official);
  await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'));
  console.log(JSON.stringify({ hostedFixture: true, inspectionReachedMotor: true, unconfirmedAdviceBlocked: true,
    staleDecisionCleared: true, replayLoaded: true, staleReplayCleared: true }));
}

module.exports = { verifyHostedFixture };
