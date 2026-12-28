const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium } = require('playwright');

const origin = 'https://dice.test';
const identity = 'https://identitytoolkit.googleapis.com';
const database = 'https://dice-rpg-6199f-default-rtdb.asia-southeast1.firebasedatabase.app';
const apiKey = 'demo-dice-public-web-key';
const email = 'admin@example.invalid';
const password = 'test-password';
const etag = '"two-rooms"';
const rooms = {
  'DICE-1001': { code: 'DICE-1001', rev: 7, players: [{ id: 'p1', name: '민수' }] },
  'DICE-1002': { code: 'DICE-1002', rev: 3, boss: { hp: 41 }, turn: 2 },
};
const confirmation = '방 2개 삭제';
let browser;

before(async () => {
  const executablePath = process.env.CHROMIUM ||
    (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, headless: true });
});

after(async () => { await browser?.close(); });

// Every request is fulfilled from disk or a fixture, or aborted. This suite
// must never send a login or a reset request to the configured database.
async function openPanel(t, { admin = true, data = rooms, tag = etag, stale = false,
  id = email, manualKey = true, publicKey = apiKey, loginDenied = false } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  const calls = [];
  const errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, [], 'Unexpected requests or uncaught browser errors');
  });
  await context.routeWebSocket('**/*', socket => {
    errors.push('Unexpected WebSocket');
    return socket.close();
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    if (method === 'GET' && url.origin === origin && ['/admin.html', '/admin.js'].includes(url.pathname)) {
      return route.fulfill({ path: path.join(__dirname, '..', url.pathname.slice(1)) });
    }
    const headers = {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
      'access-control-allow-headers': 'Content-Type, X-Firebase-ETag, If-Match',
      'access-control-expose-headers': 'ETag',
    };
    if (method === 'OPTIONS' && [identity, database].includes(url.origin)) {
      return route.fulfill({ status: 204, headers });
    }
    if (method === 'GET' && url.href === database + '/dicePublic/webApiKey.json') {
      calls.push('web config');
      return route.fulfill({ headers, contentType:'application/json', body:JSON.stringify(publicKey) });
    }
    if (method === 'POST' && url.origin === identity && url.pathname === '/v1/accounts:signInWithPassword'
        && url.searchParams.get('key') === apiKey) {
      const body = request.postDataJSON();
      const expectedEmail = id === email ? email : 'admin@dice-rpg-6199f.invalid';
      if (body.email !== expectedEmail || body.password !== password) errors.push('Incorrect sign-in payload');
      calls.push('login');
      if (loginDenied) return route.fulfill({ status:400, headers, json:{error:{message:'INVALID_LOGIN_CREDENTIALS'}} });
      return route.fulfill({ headers, json: { localId: 'test-admin', idToken: 'demo-token' } });
    }
    if (url.origin === database && url.searchParams.get('auth') === 'demo-token') {
      if (method === 'GET' && url.pathname === '/admins/test-admin.json') {
        calls.push('check admin');
        return route.fulfill({ headers, json: admin });
      }
      if (method === 'GET' && url.pathname === '/rooms.json') {
        calls.push('read rooms');
        if (request.headers()['x-firebase-etag'] !== 'true') errors.push('Missing ETag request');
        if (tag) headers.etag = tag;
        return route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify(data) });
      }
      if (method === 'PUT' && url.pathname === '/rooms.json') {
        calls.push({ method, match: request.headers()['if-match'], body: request.postData() });
        if (stale) {
          return route.fulfill({ status: 412, headers: { ...headers, etag: '"changed"' },
            json: { ...rooms, 'DICE-1003': { code: 'DICE-1003', rev: 1 } } });
        }
        return route.fulfill({ headers, contentType: 'application/json', body: 'null' });
      }
    }
    errors.push(`${method} ${url.origin}${url.pathname}`);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.stack));
  await page.goto(origin + '/admin.html');
  assert.deepEqual(calls, []);
  if (manualKey) {
    await page.locator('#settings summary').click();
    await page.locator('#apiKey').fill(apiKey);
  } else {
    assert.equal(await page.locator('#login input:visible').count(), 2);
  }
  await page.locator('#email').fill(id);
  await page.locator('#password').fill(password);
  await page.locator('#loginButton').click();
  return { page, calls };
}

const readCalls = ['login', 'check admin', 'read rooms'];
const writeCalls = [...readCalls, { method: 'PUT', match: etag, body: 'null' }];

async function unavailable(page, selector) {
  const button = page.locator(selector);
  assert.ok(await button.isHidden() || await button.isDisabled(), selector + ' must be unavailable');
}

async function downloadBackup(page) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#backup').click()]);
  assert.deepEqual(JSON.parse(await fs.promises.readFile(await file.path(), 'utf8')), rooms);
}

async function finished(page, phrase) {
  await page.waitForFunction(text =>
    document.querySelector('#status').textContent.includes(text) &&
    !document.querySelector('#loginButton').disabled, phrase);
  await unavailable(page, '#reset');
}

test('admin ID resolves through Firebase Auth and retains the UID authorization check', async t => {
  const {page,calls} = await openPanel(t, { id:'admin', manualKey:false });
  await page.locator('#backup:enabled').waitFor();
  assert.deepEqual(calls, ['web config', ...readCalls]);
  assert.equal(await page.inputValue('#password'), '');
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0,0]);
  await page.locator('#cancel').click();
  await finished(page, '취소');
});

test('the admin alias alone cannot grant a Firebase user permission', async t => {
  const {page,calls} = await openPanel(t, { id:'admin', manualKey:false, admin:false });
  await finished(page, '관리자 권한');
  assert.deepEqual(calls, ['web config','login','check admin']);
});

test('wrong credentials stop at sign-in without any DB access beyond public configuration', async t => {
  const {page,calls} = await openPanel(t, { id:'admin', manualKey:false, loginDenied:true });
  await finished(page, '로그인에 실패');
  assert.deepEqual(calls, ['web config','login']);
});

test('missing public configuration prompts for the web key and supports the manual fallback', async t => {
  const {page,calls} = await openPanel(t, { id:'admin', manualKey:false, publicKey:null });
  await finished(page, '웹 API 키 설정');
  assert.deepEqual(calls, ['web config']);
  assert.equal(await page.inputValue('#password'), '');
  await page.fill('#apiKey', apiKey);
  await page.fill('#password', password);
  await page.click('#loginButton');
  await page.locator('#backup:enabled').waitFor();
  assert.deepEqual(calls, ['web config', ...readCalls]);
});

test('reset requires the exact room count and a downloaded backup, then clears only that version', async t => {
  const { page, calls } = await openPanel(t);
  await page.locator('#backup:enabled').waitFor();
  const input = page.locator('#confirmation');
  if (await input.isVisible() && await input.isEnabled()) await input.fill(confirmation);
  await unavailable(page, '#reset');
  await downloadBackup(page);
  await input.fill('방 1개 삭제');
  await unavailable(page, '#reset');
  assert.deepEqual(calls, readCalls);
  await input.fill(confirmation);
  await page.locator('#reset').click();
  await finished(page, '초기화했습니다');
  assert.deepEqual(calls, writeCalls);
});

test('non-admin sign-in cannot read rooms or start a reset', async t => {
  const { page, calls } = await openPanel(t, { admin: false });
  await finished(page, '관리자 권한');
  await unavailable(page, '#backup');
  assert.deepEqual(calls, ['login', 'check admin']);
});

test('cancel after backup and confirmation sends no write', async t => {
  const { page, calls } = await openPanel(t);
  await downloadBackup(page);
  await page.locator('#confirmation').fill(confirmation);
  await page.locator('#reset:enabled').waitFor();
  await page.locator('#cancel').click();
  await finished(page, '취소');
  assert.deepEqual(calls, readCalls);
});

test('a changed snapshot returns 412 and cannot be retried with a newer ETag', async t => {
  const { page, calls } = await openPanel(t, { stale: true });
  await downloadBackup(page);
  await page.locator('#confirmation').fill(confirmation);
  await page.locator('#reset').click();
  await finished(page, '변경');
  assert.deepEqual(calls, writeCalls);
});

test('a missing ETag prevents an unconditional reset', async t => {
  const { page, calls } = await openPanel(t, { tag: null });
  await finished(page, '버전');
  assert.deepEqual(calls, readCalls);
});

test('a null rooms snapshot leaves nothing to delete', async t => {
  const { page, calls } = await openPanel(t, { data: null, tag: '"null_etag"' });
  await finished(page, '비어');
  assert.deepEqual(calls, readCalls);
});
