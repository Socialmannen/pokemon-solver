const assert = require('node:assert/strict');

async function verifyHostedFixture(browser, snapshot, training) {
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
  const unconfirmed = await fetch('http://127.0.0.1:48731/training', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  assert.equal(unconfirmed.status, training ? 403 : 409);
  if (training) {
    const wrongRoom = structuredClone(input);
    wrongRoom.expected.room = wrongRoom.observation.source.room = wrongRoom.observation.own.source.room =
      'battle-gen9championsvgc2026regmd-456';
    const unmatched = await fetch('http://127.0.0.1:48731/training', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...wrongRoom, trainingConfirmed: true }),
    });
    assert.equal(unmatched.status, 409);
    assert.match((await unmatched.json()).error, /träningsmodellen/);
    const advice = popup.waitForResponse(response => response.url() === 'http://127.0.0.1:48731/training');
    await popup.locator('#official-training').evaluate(form => {
      form.querySelector('input').checked = true;
      form.requestSubmit();
    });
    const output = await (await advice).json();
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
    console.log(JSON.stringify({ officialTrainingFixture: true, recommendation: output.recommendation.protocol,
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
