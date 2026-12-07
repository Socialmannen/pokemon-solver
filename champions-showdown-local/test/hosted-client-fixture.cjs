const assert = require('node:assert/strict');

async function verifyHostedFixture(browser, snapshot, preview, team, coachOrigin) {
  const id = 'gen9championsvgc2026regmd-123';
  const room = 'battle-' + id;
  const official = 'https://play.pokemonshowdown.com/' + room;
  const replay = 'https://replay.pokemonshowdown.com/' + id;
  const previewRoom = 'battle-gen9championsvgc2026regmd-456';
  const opening = 'https://play.pokemonshowdown.com/' + previewRoom;
  const teambuilder = 'https://play.pokemonshowdown.com/teambuilder';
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
    if (new URL(url).origin === coachOrigin) return route.continue();
    if (team && url === teambuilder) {
      const list = [{ name: 'Syntetiskt lag', format: 'gen9championsvgc2026regmd', packedTeam: team },
        { name: 'Annat format', format: 'gen9ou', packedTeam: team }];
      return route.fulfill({ contentType: 'text/html', body: '<script>globalThis.PS = ' +
        JSON.stringify({ room: { id: 'teambuilder' }, teams: { list } }).replace(/</g, '\\u003c') + ';</script>' });
    }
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
  const contextAction = async label => {
    await popup.waitForFunction(label => document.querySelector('#context-action').textContent === label, label);
    await popup.locator('#context-action').evaluate(button => button.click());
  };
  if (team) {
    await page.goto(teambuilder);
    await page.bringToFront();
    await contextAction('Spara Teambuilder-lag');
    await popup.waitForFunction(() => document.querySelector('#result').textContent.startsWith('1 lag har sparats'));
  }
  await page.goto(official);
  await page.bringToFront();
  const inspected = popup.waitForRequest(request => request.url() === coachOrigin + '/inspect');
  await contextAction('Läs matchläge');
  const input = (await inspected).postDataJSON();
  assert.equal(input.observation.source.room, room);
  assert.ok(!JSON.stringify(input).includes('PRIVATE_SET'));
  await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('Dragval'));
  if (team) assert.match(await popup.locator('#result').textContent(), /Motståndarens öppna lagblad/);
  assert.ok(!(await popup.locator('#result').textContent()).includes('Rekommendation'));
  await page.evaluate(() => { globalThis.PS.room.request.rqid++; });
  await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'));
  const unconfirmed = await fetch(coachOrigin + '/training', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  assert.equal(unconfirmed.status, preview ? 403 : 409);
  if (preview) {
    const advice = async () => {
      const response = popup.waitForResponse(response => response.url() === coachOrigin + '/training');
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
    assert.equal(refused.status, 'preliminary');
    assert.match(refused.fallbackReason, /katalogen.*Vaporeon/);
    assert.match(refused.recommendation.protocol, /^team [1-6]{4}$/);
    await page.goto(official);
    const output = await advice();
    assert.equal(output.status, 'complete', output.reason ?? output.error);
    assert.equal(output.phase, 'move');
    assert.equal(output.modelBasis, 'observed-opening');
    assert.equal(output.hypothesisSource, 'open-team-sheet');
    const actions = output.recommendation.protocol.split(', ');
    assert.equal(actions.length, 2);
    assert.ok(actions.some(action => action.startsWith('move ')));
    for (const [slot, action] of actions.entries()) {
      const [, mode, index, target] = /^(move|switch) (\d+)(?: (-?\d+))?(?: mega)?$/.exec(action) ?? [];
      if (mode === 'move') assert.equal(input.observation.own.request.active[slot].moves[Number(index) - 1]?.disabled, false);
      else {
        assert.equal(mode, 'switch');
        const reserve = input.observation.own.request.side.pokemon[Number(index) - 1];
        assert.equal(reserve?.active, false);
        assert.ok(!reserve.condition.startsWith('0'));
      }
      if (target) {
        const label = (Number(target) > 0 ? 'motståndarplats ' : 'egen plats ') + Math.abs(Number(target));
        assert.ok(output.recommendation.label.includes(label));
      }
    }
    await popup.waitForFunction(() => document.querySelector('#result').textContent.startsWith('Rekommendation'));
    assert.ok((await popup.locator('#result').textContent()).includes(output.recommendation.label));
    assert.equal(await popup.locator('#training-consent').isChecked(), false);
    await page.evaluate(() => { globalThis.PS.room.request.rqid++; });
    await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'));
    await page.evaluate(() => {
      const { battle } = globalThis.PS.room;
      battle.stepQueue = battle.stepQueue.filter(line => !line.startsWith('|showteam|')).map(line =>
        line.replace(/^\|poke\|p2\|Tyranitar,/, '|poke|p2|Vaporeon,'));
      battle.currentStep = battle.stepQueue.length;
    });
    const preliminary = await advice();
    assert.equal(preliminary.status, 'preliminary', preliminary.reason ?? preliminary.error);
    await popup.waitForFunction(() => document.querySelector('#result').textContent.startsWith('Preliminärt råd'));
    await page.evaluate(() => { globalThis.PS.room.request.rqid++; });
    await popup.waitForFunction(() => document.querySelector('#result').textContent.includes('inaktuell'));
    console.log(JSON.stringify({ officialTrainingFixture: true, preview: first.recommendation.protocol,
      missingCatalogEntryBlocked: true, recommendation: output.recommendation.protocol,
      consentReset: true, staleRecommendationCleared: true, stalePreliminaryCleared: true }));
  }

  await page.goto(replay);
  await page.bringToFront();
  await contextAction('Granska replay');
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
