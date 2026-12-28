// Run separately from the game. Never forward credentials to a user-configured DB.
(() => {
  'use strict';
  const database = 'https://dice-rpg-6199f-default-rtdb.asia-southeast1.firebasedatabase.app';
  const signIn = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword';
  // Only a sign-in alias. The authenticated UID must still be granted access by RTDB.
  const adminEmail = 'admin@dice-rpg-6199f.invalid';
  const el = id => document.getElementById(id);
  const status = (message, error=false) => {
    el('status').textContent = message;
    el('status').dataset.error = String(error);
  };
  if (self !== top || !window.isSecureContext) {
    status('신뢰할 수 있는 HTTPS 주소에서 관리자 화면을 직접 열어 주세요.', true);
    return;
  }

  let snapshot, expiry, session;
  const request = (url, options={}) => fetch(url, {
    ...options, redirect:'error', cache:'no-store', credentials:'omit',
    signal:AbortSignal.any([session.signal, AbortSignal.timeout(20000)])
  });

  async function webApiKey() {
    const manual = el('apiKey').value.trim();
    if (manual) return manual;
    // Only the public client key is requested here. Neither credentials nor a token
    // are sent to the config path, and it cannot change the destination of login.
    const response = await request(database + '/dicePublic/webApiKey.json');
    if (!response.ok) return null;
    const key = await response.json();
    return typeof key === 'string' && /^[A-Za-z0-9_-]{20,128}$/.test(key) ? key : null;
  }

  function finish(message, error=false) {
    clearTimeout(expiry);
    session?.abort();
    session = snapshot = null;
    el('password').value = el('confirmation').value = '';
    el('review').hidden = true;
    el('login').hidden = false;
    el('loginButton').disabled = false;
    el('reset').disabled = el('confirmation').disabled = true;
    status(message, error);
  }

  el('loginButton').disabled = false;
  el('login').onsubmit = async event => {
    event.preventDefault();
    if (session) return;
    const id = el('email').value.trim();
    const email = id.toLowerCase() === 'admin' ? adminEmail : id;
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
      return finish('아이디 admin 또는 등록된 관리자 이메일을 입력하세요.', true);
    }
    const current = session = new AbortController();
    el('loginButton').disabled = true;
    status('관리자 권한을 확인하고 있습니다…');
    const body = JSON.stringify({email, password:el('password').value, returnSecureToken:true});
    el('password').value = '';
    try {
      const key = await webApiKey();
      if (session !== current) return;
      if (!key) {
        el('settings').open = true;
        return finish('웹 API 키 설정이 필요합니다. 프로젝트 소유자에게 요청하거나 아래에서 직접 입력해 주세요.', true);
      }
      const login = await request(signIn + '?key=' + encodeURIComponent(key), {
        method:'POST', headers:{'Content-Type':'application/json'}, body
      });
      if (!login.ok) return finish('로그인에 실패했습니다. 프로젝트 웹 API 키와 관리용 계정을 확인하세요.', true);
      const {idToken, localId} = await login.json();
      if (!idToken || !localId || /[.#$\[\]/]/.test(localId)) return finish('로그인 정보를 확인할 수 없습니다.', true);
      const auth = '?auth=' + encodeURIComponent(idToken);
      const grant = await request(database + '/admins/' + encodeURIComponent(localId) + '.json' + auth);
      if (!grant.ok || await grant.json() !== true) return finish('관리자 권한이 없습니다. UID 등록과 DB 규칙을 확인하세요.', true);
      const url = database + '/rooms.json' + auth;
      const response = await request(url, {headers:{'X-Firebase-ETag':'true'}});
      if (!response.ok) return finish('방 목록 조회에 실패했습니다. 관리자 권한과 보안 규칙을 확인하세요.', true);
      const rooms = await response.json();
      const etag = response.headers.get('ETag');
      if (rooms === null) return finish('이미 비어 있습니다. 삭제할 방이 없습니다.');
      if (!etag || etag === '*' || typeof rooms !== 'object') return finish('데이터 또는 버전 정보를 확인하지 못해 중단했습니다.', true);
      const entries = Object.values(rooms).filter(room => room !== null);
      if (!entries.length) return finish('삭제할 방이 없습니다.');
      const count = entries.length;
      const characters = entries.reduce((sum, room) => sum + Object.values(room.players || {}).filter(Boolean).length, 0);
      snapshot = {url, etag, rooms, count, phrase:'방 ' + count + '개 삭제'};
      el('summary').textContent = '방 ' + count + '개 · 등록 캐릭터 ' + characters + '명';
      el('phrase').textContent = snapshot.phrase;
      el('login').hidden = true;
      el('review').hidden = false;
      el('backup').disabled = el('cancel').disabled = false;
      status('등록된 캐릭터 수는 실제 접속 인원과 다를 수 있습니다. 5분 후 자동 로그아웃됩니다.');
      expiry = setTimeout(() => finish('확인 시간이 만료되었습니다. 다시 로그인하세요.'), 300000);
    } catch {
      if (session === current) finish('연결 또는 응답 오류로 조회를 중단했습니다. 삭제 요청은 보내지 않았습니다.', true);
    }
  };

  el('backup').onclick = () => {
    if (!snapshot) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(snapshot.rooms)], {type:'application/json'}));
    a.download = 'dice-rpg-6199f-rooms-' + Date.now() + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    el('confirmation').disabled = false;
    el('confirmation').focus();
  };
  el('confirmation').oninput = () => {
    el('reset').disabled = !snapshot || el('confirmation').value !== snapshot.phrase;
  };
  el('cancel').onclick = () => finish('초기화를 취소했습니다.');
  el('reset').onclick = async () => {
    if (!snapshot || el('confirmation').disabled || el('confirmation').value !== snapshot.phrase) return;
    const {url, etag, count} = snapshot;
    snapshot = null;
    clearTimeout(expiry);
    for (const id of ['reset','confirmation','backup','cancel']) el(id).disabled = true;
    status('백업 시점과 일치하는 경우에만 삭제합니다…');
    try {
      const response = await request(url, {
        method:'PUT', headers:{'Content-Type':'application/json', 'If-Match':etag}, body:'null'
      });
      if (response.status === 412) return finish('백업 후 방이 변경되어 삭제하지 않았습니다. 다시 조회하고 백업하세요.', true);
      if ([401,403].includes(response.status)) return finish('관리자 권한을 확인할 수 없어 삭제가 거부되었습니다.', true);
      if (!response.ok || await response.json() !== null) throw new Error();
      finish('방 ' + count + '개를 초기화했습니다. 관리자와 다른 경로는 유지됩니다.');
    } catch {
      finish('삭제 결과를 확인할 수 없습니다. 재시도 전에 다시 로그인하여 방 목록을 확인하세요.', true);
    }
  };
  window.addEventListener('pagehide', () => finish(''));
})();
