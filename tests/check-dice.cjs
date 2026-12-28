const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium } = require('playwright');

const base = 'http://127.0.0.1:9017';
const ns = `demo-dice-${Date.now()}-${process.pid}`;
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
let browser;

before(async () => {
  const executablePath = process.env.CHROMIUM ||
    (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, headless: true });
  console.log(`Chromium ${browser.version()}, RTDB ${base}, namespace ${ns}`);
});

after(async () => { await browser?.close(); });

async function readRoom(code) {
  const response = await fetch(`${base}/rooms/${code}.json?ns=${ns}`, { redirect: 'error' });
  assert.equal(response.status, 200, 'Check the local RTDB emulator on port 9017');
  return response.json();
}

// Model a wipe for one test's key only, in this run's local demo namespace.
async function removeEmulatorRoom(code) {
  assert.match(code, /^DICE-\d{4}$/);
  const response = await fetch(`${base}/rooms/${code}.json?ns=${ns}`, { method: 'DELETE', redirect: 'error' });
  assert.equal(response.status, 200);
}

async function assertInLobby(client) {
  assert.deepEqual(await client.page.evaluate(() => [
    viewMode, state, confirmedRoom, myPlayerId, pendingWrites.length,
    sessionStorage.getItem('dice_rpg_tab_pid'), sessionStorage.getItem('dice_rpg_tab_code')
  ]), ['lobby', null, null, null, 0, null, null]);
}

// A separate browser context prevents localStorage and BroadcastChannel from
// masking cross-device problems. The emulator handles the actual ETag checks.
async function device(t, code, touch=false) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    hasTouch: touch,
    ...(touch ? { viewport:{width:390,height:844}, isMobile:true } : {})
  });
  const page = await context.newPage();
  const errors = [];
  const client = { page, writes: [], code };
  page.on('pageerror', error => errors.push(error.stack));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, [], `Uncaught errors in ${code}`);
  });

  await context.routeWebSocket('**/*', socket => socket.close());
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/index.html') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname !== `/rooms/${code}.json`) return route.abort();
    const method = req.method();
    if (method === 'GET' && client.failNextRead) {
      client.failNextRead = false;
      return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    }
    if (method !== 'GET') {
      client.writes.push(method);
      if (client.rejectWrites) return route.fulfill({ status: 403, json: { error: 'Permission denied' } });
      if (client.waitForPeer) await client.waitForPeer();
    }
    url.searchParams.set('ns', ns);
    const response = await route.fetch({ url: url.href, maxRedirects: 0 });
    return route.fulfill({ response });
  });

  await page.addInitScript(({ base, code, touch }) => {
    localStorage.setItem('dice_rpg_fb_cfg', JSON.stringify({ databaseURL: base }));
    localStorage.setItem('dice_rpg_last_code', code);
    for (const role of ['gm', 'phone', 'tv']) localStorage.setItem('dice_rpg_tut_' + role + '_v1', '1');
    // Poll explicitly so each client can act on the same revision.
    if (!touch) window.setInterval = () => 0;
  }, { base, code, touch });
  await page.goto(base + '/index.html', { waitUntil: 'networkidle' });
  await page.evaluate(() => { audioMuted = true; });
  return client;
}

async function enter(client, role, nick = '', classId = null) {
  const result = await client.page.evaluate(async ({ role, nick, classId }) => {
    document.getElementById('lobbyNick').value = nick;
    lobbySelectedClassId = classId;
    await enterRole(role);
    await flushRoomWrites();
    return { mode: viewMode, error: lobbyJoinErr };
  }, { role, nick, classId });
  assert.equal(result.mode, role, result.error || `Unable to enter as ${role}`);
  return client;
}

async function host(t, code) {
  return enter(await device(t, code), 'gm');
}

async function poll(client) {
  return client.page.evaluate(async () => {
    await flushRoomWrites();
    await pollActiveRoomOnce();
    return state.rev;
  });
}

async function act(client, fn, arg) {
  await client.page.evaluate(fn, arg);
  await client.page.evaluate(() => flushRoomWrites());
}

// Release both first writes from inside the route handlers, before either
// enterRole() returns. Subsequent conflict retries proceed immediately.
async function race(left, right, perform) {
  const gate = Promise.withResolvers();
  const timeout = setTimeout(() => gate.resolve(false), 5000);
  let arrived = 0;
  for (const client of [left, right]) {
    client.waitForPeer = () => {
      delete client.waitForPeer;
      if (++arrived === 2) gate.resolve(true);
      return gate.promise;
    };
  }
  try {
    await Promise.all([perform(left, 0), perform(right, 1)]);
    assert.equal(arrived, 2, 'Both devices must attempt a write');
    assert.ok(await gate.promise, 'Timed out waiting for simultaneous writes');
  } finally {
    clearTimeout(timeout);
    gate.resolve();
  }
}

test('simultaneous joins and dice updates retain both players', async t => {
  const code = 'DICE-1100';
  const gm = await host(t, code);
  const [a, b] = await Promise.all([device(t, code), device(t, code)]);
  const players = [['A', 'sniper'], ['B', 'tank']];
  await race(a, b, (client, i) => enter(client, 'phone', ...players[i]));
  const joined = await readRoom(code);
  assert.deepEqual(joined.players.map(p => p.name).sort(), ['A', 'B']);
  await Promise.all([poll(a), poll(b)]);
  await race(a, b, (client, i) => act(client, value => addManualDie(value), i + 2));
  const room = await readRoom(code);
  assert.deepEqual(Object.fromEntries(room.players.map(p => [p.name, p.dice])), { A: [2], B: [3] });
  assert.ok(room.rev >= joined.rev + 2);
  for (const client of [gm, a, b]) assert.equal(await poll(client), room.rev);
});

test('five phones, rejoin, GM settlement and a read-only TV survive RTDB round trips', async t => {
  const code = 'DICE-2200';
  const gm = await host(t, code);
  const tv = await enter(await device(t, code), 'tv');
  const classes = ['sniper', 'doctor', 'tank', 'cleric', 'deserter'];
  const phones = await Promise.all(classes.map(() => device(t, code)));
  for (const [i, phone] of phones.entries()) await enter(phone, 'phone', 'P' + i, classes[i]);

  const rejoined = await enter(await device(t, code), 'phone', 'P0');
  assert.equal(rejoined.writes.length, 0);
  await Promise.all([gm, tv, ...phones].map(poll));
  for (const client of [gm, tv, rejoined, ...phones]) {
    const count = await client.page.evaluate(() => {
      render();
      return state.players.filter(p =>
        [p.dice, p.usedDice, p.inv, p.pendingActions].every(Array.isArray)).length;
    });
    assert.equal(count, 5);
  }

  await act(gm, () => rollAllPlayers());
  const rolled = await readRoom(code);
  const sum = rolled.players.flatMap(p => p.dice).reduce((a, b) => a + b, 0);
  for (const phone of phones) {
    await poll(phone);
    await act(phone, () => finishMyTurn());
  }
  const ready = await readRoom(code);
  assert.equal(ready.players.filter(p => p.ready).length, 5);
  assert.equal(ready.exodProg, sum);
  await poll(gm);
  await act(gm, () => resolvePartyTurn());
  await act(gm, () => requestRunBossTurn());
  const next = await readRoom(code);
  assert.equal(next.turn, rolled.turn + 1);
  for (const client of [tv, rejoined, ...phones]) assert.equal(await poll(client), next.rev);
  assert.deepEqual(tv.writes, []);
});

test('failed GET on GM entry cannot initialize or overwrite a room', async t => {
  const code = 'DICE-3300';
  const gm = await host(t, code);
  await act(gm, () => addSamplePlayers(5));
  const before = await readRoom(code);
  const other = await device(t, code);
  other.failNextRead = true;
  await act(other, () => enterRole('gm'));
  assert.equal(other.failNextRead, false);
  assert.deepEqual(other.writes, []);
  assert.deepEqual(await readRoom(code), before);
});

test('rejected write rolls back and the next GET cannot report a successful sync', async t => {
  const gm = await host(t, 'DICE-4400');
  const before = await readRoom(gm.code);
  gm.writes.length = 0;
  gm.rejectWrites = true;
  await act(gm, () => gmAdjustCoins(30));
  assert.ok(gm.writes.length > 0);
  const snapshot = () => gm.page.evaluate(() => [state.rev, state.coins, fbSyncStatus.state]);
  const expected = [before.rev, before.coins, 'err'];
  assert.deepEqual(await snapshot(), expected);
  await poll(gm);
  assert.deepEqual(await snapshot(), expected);
  assert.deepEqual(await readRoom(gm.code), before);
});

test('undo restores coins with a strictly increasing revision', async t => {
  const gm = await host(t, 'DICE-5500');
  const initial = await readRoom(gm.code);
  let rev = initial.rev;
  for (const [i, delta] of [30, 60, 30, 0].entries()) {
    await act(gm, i < 2 ? () => gmAdjustCoins(30) : () => undoLastAction());
    const room = await readRoom(gm.code);
    assert.ok(room.rev > rev, `revision ${room.rev} after ${rev}`);
    assert.equal(room.coins, initial.coins + delta);
    rev = room.rev;
  }
});

test('a late join preserves boss damage or remaining HP ratio', async t => {
  const gm = await host(t, 'DICE-6600');
  await act(gm, () => addSamplePlayers(5));
  await act(gm, () => gmAdjustBossHp(-10));
  const old = (await readRoom(gm.code)).boss;
  assert.ok(old.hp > 0 && old.hp < old.maxHp);
  await enter(await device(t, gm.code), 'phone', 'Late', 'cyborg');
  const room = await readRoom(gm.code);
  assert.equal(room.players.length, 6);
  const boss = room.boss;
  const sameDamage = boss.maxHp - boss.hp === old.maxHp - old.hp;
  const sameRatio = Math.abs(boss.hp - boss.maxHp * old.hp / old.maxHp) <= 1;
  assert.ok(sameDamage || sameRatio, `${old.hp}/${old.maxHp} became ${boss.hp}/${boss.maxHp}`);
});

test('batch simulation never writes to the live room', async t => {
  const gm = await host(t, 'DICE-7700');
  await act(gm, () => addSamplePlayers(5));
  const before = await readRoom(gm.code);
  gm.writes.length = 0;
  await act(gm, () => {
    let seed = 42;
    Math.random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    return runBatchSim(10);
  });
  assert.deepEqual(gm.writes, []);
  assert.deepEqual(await readRoom(gm.code), before);
});

test('finish turn credits unused dice and tank shield only once', async t => {
  const gm = await host(t, 'DICE-8800');
  const phone = await enter(await device(t, gm.code), 'phone', 'Tank', 'tank');
  for (const value of [2, 3, 5]) await act(phone, v => addManualDie(v), value);
  for (let i = 0; i < 2; i++) {
    await act(phone, () => finishMyTurn());
    const room = await readRoom(gm.code);
    assert.deepEqual([room.exodProg, room.shield, room.players[0].ready], [10, 9, true]);
  }
});

test('a defeated boss awards coins and a card only once', async t => {
  const gm = await host(t, 'DICE-9900');
  await enter(await device(t, gm.code), 'phone', 'A', 'sniper');
  await poll(gm);
  await act(gm, () => {
    state.boss.hp = 1;
    state.players[0].ready = true;
    state.players[0].pendingActions = [{ vals: [2], dmg: 6 }];
    commitState();
  });
  const before = await readRoom(gm.code);
  for (const command of [() => requestResolvePartyTurn(), () => requestRunBossTurn()]) {
    await act(gm, command);
    const room = await readRoom(gm.code);
    assert.equal(room.boss.hp, 0);
    assert.equal(room.coins, before.coins + 40);
    assert.equal(room.bag.length, before.bag.length + 1);
  }
});

test('simultaneous attempts to reserve the same class create only one player', async t => {
  const gm = await host(t, 'DICE-1200');
  const [a,b] = await Promise.all([device(t,gm.code),device(t,gm.code)]);
  await race(a,b,(client,index)=>act(client, async name=>{
    document.getElementById('lobbyNick').value = name;
    lobbySelectedClassId = 'sniper';
    await enterRole('phone');
  }, 'P'+index));
  const modes = await Promise.all([a,b].map(client=>client.page.evaluate(()=>viewMode)));
  assert.deepEqual(modes.sort(), ['lobby','phone']);
  const room = await readRoom(gm.code);
  assert.equal(room.players.length,1);
  assert.equal(room.players[0].classId,'sniper');
});

test('ten phones queue individual dice and finish simultaneously without losing contributions', async t => {
  const gm = await host(t,'DICE-1300');
  const classes = await gm.page.evaluate(()=>CLASSES.slice(0,10).map(c=>c.id));
  const phones = await Promise.all(classes.map(()=>device(t,gm.code)));
  await Promise.all(phones.map((client,i)=>enter(client,'phone','P'+i,classes[i])));
  const joined = await readRoom(gm.code);
  assert.equal(joined.players.length,10);
  await Promise.all(phones.map(poll));
  await Promise.all(phones.map(client=>act(client,()=>{
    addManualDie(2);
    addManualDie(3);
    finishMyTurn();
  })));
  const room = await readRoom(gm.code);
  assert.equal(room.players.filter(p=>p.ready).length,10);
  assert.equal(room.exodProg,50);
  assert.equal(room.shield,6);
  for (const p of room.players) assert.deepEqual(p.dice,[2,3]);
  assert.equal(await poll(gm),room.rev);
});

test('a premature boss turn cannot erase queued card damage', async t => {
  const gm = await host(t,'DICE-1400');
  const a = await enter(await device(t,gm.code),'phone','A','sniper');
  await act(a,()=>{
    addManualDie(3);
    selectedDieIdx=0;
    tryUseCard(getMe().classCards[0].uid,true);
    finishMyTurn();
  });
  await poll(gm);
  const before = await readRoom(gm.code);
  assert.equal(before.players[0].pendingActions[0].dmg,9);
  await act(gm,()=>requestRunBossTurn());
  assert.deepEqual(await readRoom(gm.code),before);
  await act(gm,()=>requestResolvePartyTurn());
  const settled = await readRoom(gm.code);
  assert.equal(settled.boss.hp,before.boss.hp-9);
  await act(gm,()=>requestResolvePartyTurn());
  assert.deepEqual(await readRoom(gm.code),settled);
});

test('failed resets preserve the current room and cannot publish a blank snapshot', async t => {
  const gm = await host(t,'DICE-1500');
  await act(gm,()=>addSamplePlayers(5));
  const before = await readRoom(gm.code);
  gm.writes.length=0;
  gm.failNextRead=true;
  await act(gm,()=>performFullRoomReset());
  assert.deepEqual(gm.writes,[]);
  gm.rejectWrites=true;
  await act(gm,()=>performFullRoomReset());
  assert.equal(gm.writes.length,1);
  assert.equal(await gm.page.evaluate(()=>state.players.length),5);
  assert.deepEqual(await readRoom(gm.code),before);
});

test('a failed poll preserves play but confirmed deletion ends every session and keeps offline saves', async t => {
  const code = 'DICE-1700';
  const gm = await host(t, code);
  const phone = await enter(await device(t, code), 'phone', 'A', 'sniper');
  const tv = await enter(await device(t, code), 'tv');
  const clients = [gm, phone, tv];
  const offline = await phone.page.evaluate(() => {
    const saved = JSON.stringify({...state, coins: 4321});
    localStorage.setItem('dice_rpg_room_' + state.code, saved);
    return saved;
  });
  const before = await readRoom(code);
  for (const client of clients) client.writes.length = 0;
  await removeEmulatorRoom(code);
  phone.failNextRead = true;
  assert.equal(await poll(phone), before.rev);
  assert.deepEqual(await phone.page.evaluate(() => [viewMode, fbSyncStatus.state]), ['phone', 'err']);
  await Promise.all(clients.map(async client => {
    await act(client, () => pollActiveRoomOnce());
    await assertInLobby(client);
    assert.deepEqual(client.writes, []);
  }));
  assert.equal(await phone.page.evaluate(c => localStorage.getItem('dice_rpg_room_' + c), code), offline);
  assert.equal(await phone.page.evaluate(c => getLobbyPreviewRoom(c), code), null);
  assert.equal(await readRoom(code), null);
});

test('queued GM edits cannot recreate a deleted room before the next poll', async t => {
  const gm = await host(t, 'DICE-1800');
  gm.writes.length = 0;
  await removeEmulatorRoom(gm.code);
  await act(gm, () => { gmAdjustCoins(30); gmAdjustCoins(30); });
  await assertInLobby(gm);
  assert.deepEqual(gm.writes, []);
  assert.equal(await readRoom(gm.code), null);
});

test('deletion between a join GET and PUT cannot turn a conflict retry into room creation', async t => {
  const code = 'DICE-1900';
  await host(t, code);
  const phone = await device(t, code);
  phone.waitForPeer = async () => {
    delete phone.waitForPeer;
    await removeEmulatorRoom(code);
  };
  await act(phone, () => {
    document.getElementById('lobbyNick').value = 'A';
    lobbySelectedClassId = 'sniper';
    return enterRole('phone');
  });
  assert.deepEqual(phone.writes, ['PUT']);
  await assertInLobby(phone);
  assert.equal(await readRoom(code), null);
});

test('TV can wait for an uncreated room and follow its first real snapshot without writing', async t => {
  const code = 'DICE-2000';
  const tv = await enter(await device(t, code), 'tv');
  await act(tv, () => pollActiveRoomOnce());
  assert.equal(await tv.page.evaluate(() => viewMode), 'tv');
  assert.equal(await readRoom(code), null);
  await host(t, code);
  const created = await readRoom(code);
  assert.ok(created.roomId);
  assert.equal(await poll(tv), created.rev);
  assert.deepEqual(await tv.page.evaluate(() => [viewMode, state.roomId]), ['tv', created.roomId]);
  assert.deepEqual(tv.writes, []);
});

test('a replacement room with the same code and lower revision expires old roles and refreshes lobby previews', async t => {
  const code = 'DICE-2100';
  const gm = await host(t, code);
  await act(gm, () => gmAdjustCoins(30));
  const old = await readRoom(code);
  const lobby = await device(t, code);
  assert.equal(await lobby.page.evaluate(() => lobbyPreviewRemote.roomId), old.roomId);
  await removeEmulatorRoom(code);
  await host(t, code);
  const fresh = await readRoom(code);
  assert.ok(fresh.roomId && old.roomId && fresh.roomId !== old.roomId);
  assert.ok(fresh.rev < old.rev);
  await act(gm, () => pollActiveRoomOnce());
  await assertInLobby(gm);
  await act(lobby, () => pollLobbyPreviewOnce());
  assert.equal(await lobby.page.evaluate(() => lobbyPreviewRemote.roomId), fresh.roomId);
  assert.deepEqual(await readRoom(code), fresh);
});

test('touch input and automatic polling carry a real card play to GM and TV', async t => {
  const code = 'DICE-1600';
  const [gm,tv,a,b] = await Promise.all(Array.from({length:4},()=>device(t,code,true)));
  async function enterSpecial(client, code, role) {
    const page = client.page;
    await page.getByRole('button',{name:'특수 코드 입력'}).tap();
    await page.locator('#lobbySecretCode').fill(code);
    await page.locator('[onclick="unlockRoleByCode()"]').tap();
    await page.waitForFunction(expected=>viewMode===expected,role,{timeout:8000});
  }
  async function enterByTouch(client,nick,id) {
    const page=client.page;
    await page.locator('#lobbyNick').fill(nick);
    await page.locator(`[onclick="selectLobbyClass('${id}')"]`).tap();
    assert.equal(await page.evaluate(()=>lobbySelectedClassId),id,'First tap after typing must select the class');
    await page.locator(`[onclick="enterRole('phone')"]`).tap();
    await page.waitForFunction(()=>viewMode==='phone',null,{timeout:8000});
  }
  await enterSpecial(gm,'GM-7777','gm');
  await enterSpecial(tv,'TV-7777','tv');
  await enterByTouch(a,'민수','sniper');
  await enterByTouch(b,'서아','tank');
  await a.page.waitForFunction(()=>state.players.length===2,null,{timeout:7000});
  await a.page.locator('[onclick="addManualDie(3)"]').tap();
  await a.page.locator('.die-chip').tap();
  await b.page.locator('[onclick="addManualDie(2)"]').tap();
  await a.page.waitForFunction(()=>state.players.some(p=>p.name==='서아'&&p.dice[0]===2),null,{timeout:7000});
  assert.equal(await a.page.locator('.die-chip.selected').count(),1);
  await a.page.locator('button[onclick^="tryUseCard"]').filter({hasText:'스나이퍼 샷'}).tap();
  await Promise.all([a,b].map(client=>client.page.locator('[onclick="finishMyTurn()"]').tap()));
  await Promise.all([gm,tv].map(client=>client.page.waitForFunction(()=>state.players.length===2&&state.players.every(p=>p.ready),null,{timeout:9000})));
  const before=await readRoom(code);
  assert.equal(before.players.find(p=>p.name==='민수').pendingActions[0].dmg,9);
  assert.equal(before.exodProg,2);
  await gm.page.locator('[onclick="requestResolvePartyTurn()"]').tap();
  await gm.page.locator('[onclick="runConfirmedAction()"]').tap();
  await tv.page.waitForFunction(()=>state.turnPhase==='boss',null,{timeout:7000});
  assert.equal(await tv.page.evaluate(()=>state.boss.hp),before.boss.hp-9);
  await gm.page.locator('[onclick="requestRunBossTurn()"]').tap();
  await Promise.all([a,b,tv].map(client=>client.page.waitForFunction(()=>state.turn===2,null,{timeout:7000})));
  assert.deepEqual(tv.writes,[]);
});

test('four legacy characters can rejoin by literal nickname without new registrations or writes', async t => {
  const code = 'DICE-2200';
  const gm = await host(t, code);
  const names = ['가람', '달빛 기사', '<b>구름</b>', '"별" & <푸른별>'];
  const room = await gm.page.evaluate(names => {
    const jobs = ['doctor','deserter','cleric','explorer'];
    state.players = names.map((name, i) => createInitialPlayer(name, CLASSES.findIndex(c => c.id === jobs[i])));
    state.log = names.slice();
    delete state.roomId;
    delete state.rev;
    delete state.turnPhase;
    return state;
  }, names);
  const seeded = await fetch(base + '/rooms/' + code + '.json?ns=' + ns, {
    method:'PUT', redirect:'error', body:JSON.stringify(room)
  });
  assert.equal(seeded.status, 200);
  const saved = await readRoom(code);
  const phone = await device(t, code, true);
  const page = phone.page;
  for (const [index, name] of names.entries()) {
    await page.locator('#lobbyNick').fill('');
    await page.waitForFunction(() => lobbyPreviewRemote?.players.length === 4);
    const roster = page.locator('#lobbyChoices details');
    await roster.locator('summary').tap();
    assert.ok((await roster.textContent()).includes(name));
    assert.equal(await roster.locator('b').count(), 0);
    await page.locator('#lobbyNick').fill(name);
    await page.locator('#rejoinPlayer').tap();
    await page.waitForFunction(() => viewMode === 'phone');
    assert.deepEqual(await page.evaluate(() => [myPlayerId, getMe().name, state.players.length]),
      [room.players[index].id, name, 4]);
    assert.ok((await page.locator('#app').textContent()).includes(name));
    await page.evaluate(() => leaveToLobby());
  }
  assert.deepEqual(phone.writes, []);
  assert.deepEqual(await readRoom(code), saved);
});
