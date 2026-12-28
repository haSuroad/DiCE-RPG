const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { before, beforeEach, test } = require('node:test');

// Fixed loopback origin and a fresh demo namespace. Never load a deployment URL.
const base = 'http://127.0.0.1:9017';
const ns = `demo-rules-${Date.now()}-${process.pid}`;
const owner = Symbol('emulator fixture setup');
const admin = 'test-admin';
const player = 'test-player';
const denied = [401, 403];
const makeRoom = code => ({ code, roomId: randomUUID(), rev: 1, boss: { hp: 85, maxHp: 100 } });
const a = makeRoom('DICE-2301');
const b = makeRoom('DICE-2302');
const roomPath = '/rooms/' + a.code;
const seed = {
  admins: { [admin]: true, [player]: false, 'string-flag': 'true' },
  rooms: { [a.code]: a, [b.code]: b },
  settings: { keep: true },
};

async function request(resource, { as, body, etag, match, expect = [200] } = {}) {
  const url = new URL(base + resource + '.json');
  url.searchParams.set('ns', ns);
  const headers = {};
  // The emulator evaluates rules under this simulated identity. Only the
  // fixture owner bypasses rules. Omitting "as" sends an anonymous request.
  if (as !== undefined) {
    headers.Authorization = 'Bearer owner';
    if (as !== owner) {
      url.searchParams.set('auth_variable_override', JSON.stringify({ uid: as, token: {} }));
    }
  }
  if (etag) headers['X-Firebase-ETag'] = 'true';
  if (match) headers['If-Match'] = match;
  const method = body === undefined ? 'GET' : 'PUT';
  if (method === 'PUT') headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method, headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  const data = await response.json();
  assert.ok(expect.includes(response.status),
    `${String(as ?? 'anonymous')} ${method} ${resource} expected ${expect}, got ${response.status}: ${JSON.stringify(data)}`);
  const tag = response.headers.get('ETag');
  if (etag && response.ok) assert.ok(tag, 'Missing ETag on ' + resource);
  return { data, tag };
}

before(async () => {
  const rules = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'database.rules.json'), 'utf8'));
  await request('/.settings/rules', { as: owner, body: rules });
});

beforeEach(async () => {
  await request('/', { as: owner, body: seed });
});

test('only the Firebase web app identifier is public and clients cannot change it', async () => {
  const key = '/dicePublic/webApiKey';
  const fixture = { webApiKey: 'demo-web-key', sibling: 'private' };
  await request('/dicePublic', { as: owner, body: fixture });
  for (const as of [undefined, player, admin]) {
    assert.equal((await request(key, { as })).data, fixture.webApiKey);
    await request(key, { as, body: 'replacement', expect: denied });
    await request(key, { as, body: null, expect: denied });
    await request('/dicePublic', { as, expect: denied });
    await request('/dicePublic/sibling', { as, expect: denied });
  }
});

test('users can read only their own admin flag and cannot grant privileges', async () => {
  for (const uid of [player, admin]) {
    assert.equal((await request('/admins/' + uid, { as: uid })).data, seed.admins[uid]);
    await request('/admins', { as: uid, expect: denied });
    await request('/admins/' + (uid === admin ? player : admin), { as: uid, expect: denied });
    await request('/admins/' + player, { as: uid, body: true, expect: denied });
  }
  await request('/admins/' + admin, { expect: denied });
});

test('only a boolean admin grant allows collection reads and clearing, never replacement', async () => {
  const { data, tag } = await request('/rooms', { as: admin, etag: true });
  assert.deepEqual(data, seed.rooms);
  for (const as of [undefined, player, 'string-flag']) {
    await request('/rooms', { as, etag: true, expect: denied });
    await request('/rooms', { as, body: null, match: tag, expect: denied });
  }
  const updated = { [a.code]: { ...a, rev: 2 }, [b.code]: { ...b, rev: 2 } };
  await request('/rooms', { as: admin, body: updated, match: tag, expect: denied });
  assert.deepEqual((await request('/rooms', { as: admin })).data, seed.rooms);
});

test('revoking a grant after preview blocks deletion even with a valid rooms ETag', async () => {
  const { tag } = await request('/rooms', { as: admin, etag: true });
  await request('/admins/' + admin, { as: owner, body: false });
  await request('/rooms', { as: admin, expect: denied });
  await request('/rooms', { as: admin, body: null, match: tag, expect: denied });
  assert.deepEqual((await request('/rooms', { as: owner })).data, seed.rooms);
});

test('a child update invalidates the clear request, and a fresh clear preserves siblings', async () => {
  const old = await request('/rooms', { as: admin, etag: true });
  const child = await request(roomPath, { etag: true });
  const changed = { ...child.data, rev: a.rev + 1, boss: { ...a.boss, hp: 56 } };
  await request(roomPath, { body: changed, match: child.tag });
  await request('/rooms', { as: admin, body: null, match: old.tag, expect: [412] });
  const next = await request('/rooms', { as: admin, etag: true });
  assert.notEqual(next.tag, old.tag);
  assert.deepEqual(next.data, { ...seed.rooms, [a.code]: changed });
  await request('/rooms', { as: admin, body: null, match: next.tag });
  assert.equal((await request('/rooms', { as: admin })).data, null);
  assert.deepEqual((await request('/', { as: owner })).data, { admins: seed.admins, settings: seed.settings });
});

test('ordinary clients create and update a room but cannot delete or replace its identity', async () => {
  const room = makeRoom('DICE-2303');
  const roomUrl = '/rooms/' + room.code;
  const empty = await request(roomUrl, { etag: true });
  assert.equal(empty.data, null);
  await request(roomUrl, { body: { ...room, roomId: null }, expect: denied });
  await request(roomUrl, { body: room, match: empty.tag });
  const updated = { ...room, rev: room.rev + 1 };
  for (const body of [
    null, room, { ...updated, rev: 3 }, { ...updated, code: a.code },
    { ...updated, roomId: a.roomId }, { ...updated, roomId: null },
    { ...updated, boss: null }, { ...updated, boss: 'invalid' },
  ]) {
    await request(roomUrl, { body, expect: denied });
  }
  await request(roomUrl, { as: player, body: updated });
  assert.deepEqual((await request(roomUrl)).data, updated);
});

test('a pre-existing room without roomId can advance one revision without an ID', async () => {
  const legacy = { code: 'DICE-2304', boss: a.boss, rev: 7 };
  const resource = '/rooms/' + legacy.code;
  await request(resource, { as: owner, body: legacy });
  const { data, tag } = await request(resource, { etag: true });
  const updated = { ...data, rev: 8 };
  await request(resource, { body: updated, match: tag });
  assert.deepEqual((await request(resource)).data, updated);
});
