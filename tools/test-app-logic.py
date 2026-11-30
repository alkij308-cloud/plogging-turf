#!/usr/bin/env python3
"""app.js 로직 검증 (node·브라우저가 없는 환경용)

QuickJS로 app.js를 그대로 실행하되 DOM만 가짜로 세워 두고,
  1) 닉네임 변경 시 내 땅·기록이 새 이름으로 옮겨지는지
  2) 라이브 모드에서 turfs/claims PATCH가 올바른 필터로 나가는지
  3) 세션이 없거나 같은 이름이면 서버 요청 없이 화면만 바뀌는지
  4) 로그인 버튼 잠금 해제(resetLoginButtons)가 되는지
  5) 연속 인증 쿨타임(방어 30분·뻏기 5분·개인 60초)과 남은 시간 문구가 맞는지
  6) 허위 인증 신고가 저장·중복 차단되고 피드에서 흐려지는지
를 확인한다. 저장소 파일은 건드리지 않고 메모리에서만 __T 훅을 덧붙인다.

    python3 tools/test-app-logic.py
"""
import pathlib
import sys

import quickjs

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = (ROOT / "app.js").read_text(encoding="utf-8")

HOOK = """
  window.__T = {
    state: state,
    saveNick: saveNick,
    renameOwn: renameOwn,
    pushNickRename: pushNickRename,
    resetLoginButtons: resetLoginButtons,
    recoverAfterReturn: recoverAfterReturn,
    isMine: isMine,
    myStats: myStats,
    updateAuthUI: updateAuthUI,
    cellCooldown: cellCooldown,
    cellCooldownLabel: cellCooldownLabel,
    cdText: cdText,
    userCooldown: userCooldown,
    markClaimTime: markClaimTime,
    reportStore: reportStore,
    reportIdFor: reportIdFor,
    isReported: isReported,
    submitReport: submitReport,
    armOrRun: armOrRun,
    isArmed: isArmed,
    reportArmId: reportArmId,
    renderPanel: renderPanel,
    setTab: setTab,
    myTurfsNow: myTurfsNow,
    myDefendCd: myDefendCd,
    myDefendCdText: myDefendCdText,
    myTurfCardHtml: myTurfCardHtml,
    myTurfPanelHtml: myTurfPanelHtml,
    updateMyTurfPanelTexts: updateMyTurfPanelTexts,
    openTurfOnMap: openTurfOnMap,
    openClaim: openClaim,
    captureFrame: captureFrame,
    retakePhoto: retakePhoto,
    closeClaim: closeClaim,
    camState: function () { return CAM.state; },
    tone: function (key) { return colorFor(state.turfs.get(key).owner); }
  };
"""
assert SRC.rstrip().endswith("})();"), "app.js 끝이 예상과 다름"
SRC_HOOKED = SRC.rstrip()[: -len("})();")] + HOOK + "\n})();\n"

STUBS = r"""
var __els = {};
globalThis.__els = __els;
function el(sel) {
  if (!__els[sel]) {
    __els[sel] = {
      hidden: true, disabled: false, textContent: '', innerHTML: '', value: '',
      className: '', style: {}, files: [],
      classList: { add: function () {}, remove: function () {}, toggle: function () {}, contains: function () { return false; } },
      querySelector: function () { return null; },
      querySelectorAll: function () { return []; },
      addEventListener: function () {}, removeEventListener: function () {},
      setAttribute: function () {}, getAttribute: function () { return null; },
      removeAttribute: function () {}, appendChild: function () {},
      focus: function () {}, closest: function () { return null; }
    };
  }
  return __els[sel];
}
globalThis.__el = el;
globalThis.document = {
  querySelector: el,
  querySelectorAll: function () { return []; },
  addEventListener: function () {},
  createElement: function () { return el('#created'); },
  body: el('body'),
  hidden: false
};
globalThis.window = globalThis;
globalThis.localStorage = {
  _d: {},
  getItem: function (k) { return Object.prototype.hasOwnProperty.call(this._d, k) ? this._d[k] : null; },
  setItem: function (k, v) { this._d[k] = String(v); },
  removeItem: function (k) { delete this._d[k]; }
};
globalThis.navigator = { geolocation: null, serviceWorker: undefined };
globalThis.location = {
  protocol: 'https:', hostname: 'alkij308-cloud.github.io', pathname: '/plogging-turf/',
  origin: 'https://alkij308-cloud.github.io', search: ''
};
globalThis.history = { replaceState: function () {} };
globalThis.setTimeout = function () { return 0; };
globalThis.clearTimeout = function () {};
globalThis.setInterval = function () { return 0; };
globalThis.clearInterval = function () {};
globalThis.requestAnimationFrame = function () {};
globalThis.PLOGGING_CONFIG = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  GRID_DEG: 0.001,
  DEFAULT_CENTER: [37.2657, 127.0001],
  DEFAULT_ZOOM: 17,
  POLL_MS: 8000,
  MAX_CLAIM_DIST_M: 150
};
var __fetchLog = [];
globalThis.__fetchLog = __fetchLog;
globalThis.fetch = function (url, opts) {
  var entry = {
    url: String(url),
    method: (opts && opts.method) || 'GET',
    body: (opts && opts.body) || null,
    headers: (opts && opts.headers) || null
  };
  __fetchLog.push(entry);
  var rows = entry.method === 'PATCH' ? [{ key: '0:0' }, { key: '0:1' }] : [];
  return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(rows); } });
};
globalThis.__results = [];
globalThis.__done = false;
"""

TEST = r"""
globalThis.__testPromise = (async function () {
  var T = window.__T;
  var out = globalThis.__results;
  function check(name, cond, detail) {
    out.push((cond ? 'PASS ' : 'FAIL ') + name + (detail !== undefined && detail !== '' ? ' — ' + detail : ''));
  }

  /* 준비: 내 땅 2칸 + 남의 땅 1칸, 내 기록 2건 + 남의 기록 1건 */
  T.state.nick = '옛이름';
  T.state.user = { id: 'user-1', email: 'a@b.c', user_metadata: { full_name: '옛이름' } };
  T.state.session = { access_token: 'token-1' };
  T.state.turfs = new Map([
    ['0:0', { key: '0:0', owner: '옛이름', claimedAt: '2026-11-20T00:00:00Z', count: 1 }],
    ['0:1', { key: '0:1', owner: '옛이름', claimedAt: '2026-11-20T00:05:00Z', count: 2 }],
    ['0:2', { key: '0:2', owner: '남이름', claimedAt: '2026-11-20T00:10:00Z', count: 1 }]
  ]);
  T.state.claims = [
    { id: 'c1', turfKey: '0:0', nick: '옛이름', action: 'claim', createdAt: '2026-11-20T00:00:00Z' },
    { id: 'c2', turfKey: '0:1', nick: '남이름', action: 'steal', createdAt: '2026-11-20T00:06:00Z' },
    { id: 'c3', turfKey: '0:1', nick: '옛이름', action: 'defend', createdAt: '2026-11-20T00:07:00Z' }
  ];

  var before = T.myStats();
  check('바꾸기 전 내 땅 2칸', before.tiles === 2, 'tiles=' + before.tiles);

  /* 닉네임 변경 */
  el('#nickInput').value = '새이름';
  await T.saveNick();

  check('state.nick 갱신', T.state.nick === '새이름', T.state.nick);
  check('내 땅 2칸이 새 이름으로',
    T.state.turfs.get('0:0').owner === '새이름' && T.state.turfs.get('0:1').owner === '새이름',
    T.state.turfs.get('0:0').owner + ' / ' + T.state.turfs.get('0:1').owner);
  check('남의 땅은 그대로', T.state.turfs.get('0:2').owner === '남이름', T.state.turfs.get('0:2').owner);
  check('내 땅으로 인식(isMine)', T.isMine(T.state.turfs.get('0:0')) && T.isMine(T.state.turfs.get('0:1')));
  check('내 땅은 내 색', T.tone('0:0') === '#1FE8A6', T.tone('0:0'));
  check('남의 땅은 다른 색', T.tone('0:2') !== '#1FE8A6', T.tone('0:2'));
  var after = T.myStats();
  check('바꾼 뒤에도 내 땅 2칸', after.tiles === 2, 'tiles=' + after.tiles);
  check('내 기록도 새 이름으로', T.state.claims[0].nick === '새이름' && T.state.claims[2].nick === '새이름');
  check('남의 기록은 그대로', T.state.claims[1].nick === '남이름');
  check('localStorage에 새 이름 저장',
    localStorage.getItem('jubgging.turf.nick.v1.user-1') === '새이름',
    localStorage.getItem('jubgging.turf.nick.v1.user-1'));

  /* 서버 PATCH 요청 */
  var patches = __fetchLog.filter(function (e) { return e.method === 'PATCH'; });
  check('PATCH 2건(turfs·claims)', patches.length === 2, patches.length + '건');
  if (patches[0]) {
    var u = patches[0].url;
    check('turfs PATCH 경로', u.indexOf('/rest/v1/turfs?') > 0, u);
    check('옛 이름만 필터(owner=eq.)', u.indexOf('owner=eq.' + encodeURIComponent('옛이름')) > 0, u);
    check('내 칸으로 좁힘(key=in.)', u.indexOf('key=in.(%220%3A0%22,%220%3A1%22)') > 0, u);
    check('바뀐 행만 받기', patches[0].headers.Prefer === 'return=representation', patches[0].headers.Prefer);
    check('본문은 새 이름', patches[0].body === JSON.stringify({ owner: '새이름' }), patches[0].body);
    check('로그인 토큰 사용', patches[0].headers.Authorization === 'Bearer token-1', patches[0].headers.Authorization);
  }
  if (patches[1]) {
    check('claims PATCH 경로', patches[1].url.indexOf('/rest/v1/claims?') > 0, patches[1].url);
    check('claims 본문', patches[1].body === JSON.stringify({ nick: '새이름' }), patches[1].body);
  }

  /* 세션이 없으면 서버 요청 없이 화면만 */
  __fetchLog.length = 0;
  T.state.session = null;
  el('#nickInput').value = '또다른이름';
  await T.saveNick();
  check('세션 없으면 PATCH 안 함', __fetchLog.filter(function (e) { return e.method === 'PATCH'; }).length === 0);
  check('그래도 화면은 새 이름', T.state.turfs.get('0:0').owner === '또다른이름', T.state.turfs.get('0:0').owner);

  /* 같은 이름으로 저장하면 아무것도 안 함 */
  __fetchLog.length = 0;
  el('#nickInput').value = '또다른이름';
  await T.saveNick();
  check('같은 이름이면 PATCH 없음', __fetchLog.filter(function (e) { return e.method === 'PATCH'; }).length === 0);

  /* 로그인 버튼 잠금 해제 (뒤로가기·bfcache 복구) */
  var modalBtn = el('#loginModalBtn');
  modalBtn.disabled = true;
  modalBtn.innerHTML = 'Google 여는 중…';
  var topBtn = el('#loginBtn');
  topBtn.disabled = true;
  topBtn.hidden = true;
  T.state.user = null;
  T.state.session = null;
  T.resetLoginButtons();
  check('모달 로그인 버튼 활성화', modalBtn.disabled === false);
  check('모달 로그인 버튼 문구 복구',
    modalBtn.innerHTML.indexOf('Google로 로그인') > 0 && modalBtn.innerHTML.indexOf('g-mark') > 0,
    modalBtn.innerHTML);
  check('상단 로그인 버튼 활성화', topBtn.disabled === false);
  check('상단 로그인 버튼 다시 보임', topBtn.hidden === false);

  T.recoverAfterReturn(false);
  check('복구 함수가 예외 없이 동작', true);

  /* ───── 연속 인증 쿨타임 ───── */
  var now = Date.now();
  function ago(ms) { return new Date(now - ms).toISOString(); }
  // 앞선 닉네임 변경이 예약한 refreshFromRemote가 나중에 state를 덮어쓰지 않게 먼저 비운다
  for (var settle = 0; settle < 20; settle++) await Promise.resolve();
  T.state.nick = '나';
  T.state.user = { id: 'u1' };
  T.state.claims = [];
  T.state.turfs = new Map([
    ['1:1', { key: '1:1', lat: 0, lng: 0, owner: '나', claimedAt: ago(6 * 60000), count: 1 }],
    ['1:2', { key: '1:2', lat: 0, lng: 0, owner: '나', claimedAt: ago(40 * 60000), count: 2 }],
    ['1:3', { key: '1:3', lat: 0, lng: 0, owner: '남', claimedAt: ago(2 * 60000), count: 1 }],
    ['1:4', { key: '1:4', lat: 0, lng: 0, owner: '남', claimedAt: ago(9 * 60000), count: 1 }]
  ]);

  var cdMine = T.cellCooldown('1:1');
  check('내 땅 6분 전 → 방어 쿨타임 남음',
    cdMine.action === 'defend' && cdMine.remainMs > 23 * 60000 && cdMine.remainMs <= 24 * 60000,
    JSON.stringify(cdMine));
  check('방어 쿨타임 문구',
    T.cellCooldownLabel(cdMine).indexOf('뒤 다시 방어 가능') > 0, T.cellCooldownLabel(cdMine));
  check('내 땅 40분 전 → 바로 방어 가능', T.cellCooldown('1:2').remainMs === 0,
    JSON.stringify(T.cellCooldown('1:2')));

  var cdOther = T.cellCooldown('1:3');
  check('남의 땅 2분 전 → 뺏기 5분 보호',
    cdOther.action === 'steal' && Math.abs(cdOther.remainMs - 3 * 60000) <= 2000,
    JSON.stringify(cdOther));
  check('뺏기 쿨타임 문구',
    T.cellCooldownLabel(cdOther).indexOf('뒤 다시 뺏기 가능') > 0, T.cellCooldownLabel(cdOther));
  check('남의 땅 9분 전 → 바로 뺏기 가능', T.cellCooldown('1:4').remainMs === 0,
    JSON.stringify(T.cellCooldown('1:4')));
  check('빈 땅은 쿨타임 없음', T.cellCooldown('9:9').remainMs === 0 && T.cellCooldown('9:9').action === 'claim');

  check('cdText 24분', T.cdText(24 * 60000) === '24분', T.cdText(24 * 60000));
  check('cdText 4분 30초', T.cdText(4 * 60000 + 30000) === '4분 30초', T.cdText(4 * 60000 + 30000));
  check('cdText 45초', T.cdText(45000) === '45초', T.cdText(45000));

  /* 개인 연속 인증 쿨타임(60초) */
  localStorage.setItem('jubgging.turf.lastclaim.v1.u1', ago(20000));
  var wait = T.userCooldown();
  check('인증 20초 뒤 → 약 40초 남음', wait > 38000 && wait <= 40000, String(wait));
  localStorage.setItem('jubgging.turf.lastclaim.v1.u1', ago(70000));
  check('인증 70초 뒤 → 통과', T.userCooldown() === 0, String(T.userCooldown()));
  T.markClaimTime(ago(5000));
  check('인증 시각 기록', T.userCooldown() > 54000, String(T.userCooldown()));
  localStorage.setItem('jubgging.turf.lastclaim.v1.u1', ago(70000));

  /* ───── 허위 인증 신고 ───── */
  T.state.claims = [
    { id: 'c1', turfKey: '1:3', nick: '남', action: 'steal', memo: '', photo: '', createdAt: ago(120000) },
    { id: 'c2', turfKey: '1:4', nick: '나', action: 'claim', memo: '', photo: '', createdAt: ago(600000) },
    { id: 'c3', turfKey: '1:4', nick: '다른이', action: 'defend', memo: '', photo: '', createdAt: ago(300000) }
  ];
  var ok1 = await T.submitReport({ id: 'c1', turfKey: '1:3', nick: '남', createdAt: T.state.claims[0].createdAt, action: 'steal' });
  check('신고 저장', ok1 === true);
  check('신고 목록 1건', T.reportStore().length === 1, T.reportStore().length + '건');
  check('신고된 인증 인식', T.isReported({ id: 'c1' }) === true);
  check('신고 안 한 인증은 그대로', T.isReported({ id: 'c9' }) === false);
  var ok2 = await T.submitReport({ id: 'c1', turfKey: '1:3', nick: '남', createdAt: T.state.claims[0].createdAt, action: 'steal' });
  check('같은 인증 중복 신고 막음', ok2 === false && T.reportStore().length === 1, T.reportStore().length + '건');
  var ok3 = await T.submitReport({ id: 'c2', turfKey: '1:4', nick: '나', createdAt: T.state.claims[1].createdAt, action: 'claim' });
  check('내 인증은 신고 불가', ok3 === false && T.reportStore().length === 1);
  check('신고 식별자에 서버 id 사용', T.reportIdFor({ id: 'c1' }) === 'c:c1', T.reportIdFor({ id: 'c1' }));

  /* 두 번 눌러 확인: 대기 상태가 피드 재렌더에도 유지되는지 */
  var armItem = { id: '', turfKey: '1:3', nick: '남', createdAt: T.state.claims[0].createdAt };
  var ran = 0;
  T.armOrRun(armItem, function () { ran++; }, function () {});
  check('첫 클릭은 확인 대기', ran === 0 && T.isArmed(T.reportArmId(armItem)) === true);
  T.armOrRun(armItem, function () { ran++; }, function () {});
  check('두 번째 클릭은 실행', ran === 1 && T.isArmed(T.reportArmId(armItem)) === false);

  /* 피드 렌더: 신고 버튼 · 흐림 · 보기 토글 */
  T.state.tab = 'feed';
  T.renderPanel();
  var html = el('#dockPanel').innerHTML;
  check('피드에 신고 버튼', html.indexOf('report-btn') > 0);
  check('신고된 인증은 흐리게', html.indexOf('feed-main is-blurred') > 0);
  check('가려진 안내 문구', html.indexOf('신고로 가려진 인증') > 0);
  check('보기 토글 버튼', html.indexOf('veil-toggle') > 0);
  check('신고 안 된 남의 인증에만 신고 버튼', (html.match(/data-idx=/g) || []).length === 1,
    String((html.match(/data-idx=/g) || []).length));
  check('신고 건수 표시', html.indexOf('신고 1건 가림') > 0);

  T.state.revealedReports.add('c:c1');
  T.renderPanel();
  var html2 = el('#dockPanel').innerHTML;
  check('보기를 누르면 흐림 해제', html2.indexOf('is-blurred') < 0, html2.indexOf('is-blurred'));
  check('가리기 버튼으로 바뀜', html2.indexOf('가리기') > 0);
  T.state.revealedReports.clear();

  /* ───── 실시간 카메라(가짜 카메라·가짜 위치로 흐름만 검증) ───── */
  var cam = { stopped: 0, fail: false, asked: 0 };
  navigator.mediaDevices = {
    getUserMedia: function () {
      cam.asked++;
      if (cam.fail) {
        var err = new Error('denied');
        err.name = 'NotAllowedError';
        return Promise.reject(err);
      }
      return Promise.resolve({
        getTracks: function () { return [{ stop: function () { cam.stopped++; } }]; }
      });
    }
  };
  var vEl = el('#camVideo');
  vEl.videoWidth = 1280;
  vEl.videoHeight = 960;
  vEl.play = function () { return Promise.resolve(); };
  vEl.pause = function () {};
  var cvs = el('#camCanvas');
  cvs.getContext = function () { return { drawImage: function () {} }; };
  cvs.toDataURL = function () { return 'data:image/jpeg;base64,CAM'; };

  T.state.user = { id: 'u1' };
  T.state.nick = '나';
  T.state.myLoc = { lat: 0.0015, lng: 0.0025 }; // '1:2' 칸 중심 바로 위(반경 안)
  T.state.myLocAt = Date.now();
  T.state.pendingKey = null;
  el('#claimModal').hidden = true;

  /* 내 땅(40분 전) → 쿨타임 통과 → 카메라 열림 */
  await T.openClaim('1:2');
  for (var camTick = 0; camTick < 8; camTick++) await Promise.resolve();
  check('카메라 요청함', cam.asked === 1, String(cam.asked));
  check('모달 열림', el('#claimModal').hidden === false);
  check('카메라 상태 live', T.camState() === 'live', T.camState());
  check('촬영 버튼 활성화', el('#camShoot').disabled === false);

  /* 촬영 → 720px JPEG 저장, 카메라 해제 */
  var shot = T.captureFrame();
  check('촬영 성공', shot === true);
  check('사진 저장', T.state.pendingPhoto === 'data:image/jpeg;base64,CAM', T.state.pendingPhoto);
  check('촬영 후 카메라 해제', cam.stopped === 1 && T.camState() === 'captured',
    'stopped=' + cam.stopped + ' state=' + T.camState());
  check('촬영 후 다시 찍기 보임', el('#photoRetake').hidden === false);
  check('촬영 후 인증 버튼 활성화', el('#claimSubmit').disabled === false, el('#claimSubmit').textContent);
  check('촬영 시각·좌표 스탬프', String(el('#camStamp').textContent).indexOf('0.0015') > 0, String(el('#camStamp').textContent));

  /* 다시 찍기 → 스트림 재개 */
  T.retakePhoto();
  for (var rTick = 0; rTick < 8; rTick++) await Promise.resolve();
  check('다시 찍기 → 카메라 재개', cam.asked === 2 && T.camState() === 'live', cam.asked + '/' + T.camState());
  check('다시 찍기 → 사진 비움', T.state.pendingPhoto === '');

  /* 모달을 닫으면 카메라 해제 */
  T.closeClaim();
  check('닫을 때 카메라 해제', cam.stopped === 2 && T.camState() === 'idle',
    'stopped=' + cam.stopped + ' state=' + T.camState());

  /* 권한 거부 → 갤러리 우회 없이 안내 + 다시 열기 버튼 */
  cam.fail = true;
  T.state.myLoc = { lat: 0.0015, lng: 0.0045 }; // '1:4' 칸 안
  T.state.myLocAt = Date.now();
  await T.openClaim('1:4');
  for (var bTick = 0; bTick < 8; bTick++) await Promise.resolve();
  check('권한 거부 상태', T.camState() === 'blocked', T.camState());
  check('권한 안내 표시', el('#camBlocked').hidden === false);
  check('권한 안내 문구', String(el('#camBlockedTitle').textContent).indexOf('권한') > 0,
    String(el('#camBlockedTitle').textContent));
  check('카메라 다시 열기 버튼 존재', true); // 마크업 자체는 아래 HTML 검사에서 확인
  check('권한 거부 시 촬영 불가', el('#camShoot').disabled === true);
  T.closeClaim();
  cam.fail = false;

  /* 쿨타임 중인 칸은 카메라를 아예 열지 않는다 */
  var askedBefore = cam.asked;
  el('#claimModal').hidden = true;
  await T.openClaim('1:1');
  for (var cTick = 0; cTick < 8; cTick++) await Promise.resolve();
  check('쿨타임 칸은 카메라 안 열림', cam.asked === askedBefore && el('#claimModal').hidden === true,
    'asked=' + cam.asked + ' modalHidden=' + el('#claimModal').hidden);

  /* ───── 내 땅 목록 탭 ───── */
  T.state.nick = '나';
  T.state.user = { id: 'u1' };
  T.state.tab = 'map';
  var nowMs = Date.now();
  function ago2(ms) { return new Date(nowMs - ms).toISOString(); }
  T.state.turfs = new Map([
    ['2:1', { key: '2:1', lat: 0.0025, lng: 0.0015, owner: '나', claimedAt: ago2(5 * 60000),
      photo: 'data:image/jpeg;base64,X', memo: '공원 입구 담배꽁초 20개', count: 3 }],
    ['2:2', { key: '2:2', lat: 0.0025, lng: 0.0025, owner: '나', claimedAt: ago2(3 * 24 * 60 * 60000),
      photo: '', memo: '', count: 1 }],
    ['2:3', { key: '2:3', lat: 0.0025, lng: 0.0035, owner: '나', claimedAt: ago2(40 * 60000),
      photo: '', memo: '골목 캔 5개', count: 2 }],
    ['2:4', { key: '2:4', lat: 0.0025, lng: 0.0045, owner: '남', claimedAt: ago2(60000),
      photo: '', memo: '', count: 1 }]
  ]);

  var mineRows = T.myTurfsNow();
  check('내 땅만 추출(남의 땅 제외)', mineRows.length === 3, mineRows.length + '칸');
  check('최근 인증 순 정렬', mineRows.map(function (t) { return t.key; }).join(',') === '2:1,2:3,2:2',
    mineRows.map(function (t) { return t.key; }).join(','));
  var savedNick = T.state.nick;
  T.state.nick = '';
  var noneRows = T.myTurfsNow().length;
  T.state.nick = savedNick;
  check('닉네임이 없으면 내 땅 0칸', noneRows === 0, noneRows + '칸');

  var cdFresh = T.myDefendCd(T.state.turfs.get('2:1'));
  check('내 땅 5분 전 → 방어 대기 약 25분',
    cdFresh.ready === false && Math.abs(cdFresh.remainMs - 25 * 60000) <= 2000, JSON.stringify(cdFresh));
  var cdOld = T.myDefendCd(T.state.turfs.get('2:3'));
  check('내 땅 40분 전 → 지금 방어 가능', cdOld.ready === true && cdOld.remainMs === 0, JSON.stringify(cdOld));
  check('방어 가능 문구', T.myDefendCdText(T.state.turfs.get('2:3')) === '🛡️ 지금 방어 가능',
    T.myDefendCdText(T.state.turfs.get('2:3')));
  check('방어 대기 문구', T.myDefendCdText(T.state.turfs.get('2:1')).indexOf('⏳ ') === 0 &&
    T.myDefendCdText(T.state.turfs.get('2:1')).indexOf('뒤 방어 가능') > 0,
    T.myDefendCdText(T.state.turfs.get('2:1')));

  var card1 = T.myTurfCardHtml(T.state.turfs.get('2:1'));
  check('카드에 인증 사진 썸네일', card1.indexOf('turf-thumb" src="data:image/jpeg') > 0, card1.slice(0, 60));
  check('카드에 한줄 메모', card1.indexOf('공원 입구 담배꽁초 20개') > 0);
  check('카드에 방어 2회 배지', card1.indexOf('방어 2회') > 0, card1);
  check('카드에 지도에서 보기', card1.indexOf('지도에서 보기') > 0);
  check('카드에 칸 키', card1.indexOf('data-key="2:1"') > 0);
  check('카드 시간 값은 data 속성', card1.indexOf('data-ago=') > 0 && card1.indexOf('data-cd-at=') > 0);
  var card2 = T.myTurfCardHtml(T.state.turfs.get('2:2'));
  check('메모 없으면 좌표 표시', card2.indexOf('0.0025') > 0 && card2.indexOf('turf-line is-dim') > 0, card2);
  check('사진 없으면 빈 썸네일', card2.indexOf('turf-thumb is-empty') > 0);
  check('방어 기록 없으면 배지 없음', card2.indexOf('turf-def') < 0, card2);

  var pHtml = T.myTurfPanelHtml();
  check('헤더에 총 칸수', pHtml.indexOf('총 3칸') > 0, pHtml.slice(0, 80));
  check('카드 3장', (pHtml.match(/class="turf-card"/g) || []).length === 3,
    String((pHtml.match(/class="turf-card"/g) || []).length));
  check('요약 줄 자리', pHtml.indexOf('id="myTurfSum"') > 0);
  check('패널 HTML은 시간이 흘러도 그대로',
    pHtml.indexOf('뒤 방어 가능') < 0 && pHtml.indexOf('분 전') < 0, pHtml.slice(0, 60));

  T.setTab('mine');
  check('내 땅 탭 열림', T.state.tab === 'mine', T.state.tab);
  check('내 땅 탭이 패널을 연다', el('#dockPanel').hidden === false);
  var panelHtmlNow = el('#dockPanel').innerHTML;
  check('renderPanel이 카드 그리기', panelHtmlNow.indexOf('turf-card') > 0);
  check('renderPanel 요약 줄', panelHtmlNow.indexOf('myTurfSum') > 0);

  /* 카드 → 지도 이동 + 상세 시트 */
  T.openTurfOnMap('2:1');
  check('카드를 누르면 패널이 닫힌다', T.state.tab === 'map', T.state.tab);
  check('카드 칸이 선택됨', T.state.selectedKey === '2:1', String(T.state.selectedKey));
  check('카드를 누르면 상세 시트가 열린다', el('#cellSheet').hidden === false);
  check('상세 시트에 내 땅 내용',
    String(el('#cellSheetBody').innerHTML).indexOf('내가 지키는 땅') > 0,
    String(el('#cellSheetBody').innerHTML).slice(0, 80));

  /* 빈 상태 · 닉네임 없는 상태 */
  T.state.turfs = new Map([
    ['2:4', { key: '2:4', lat: 0.0025, lng: 0.0045, owner: '남', claimedAt: ago2(60000), count: 1 }]
  ]);
  var emptyHtml = T.myTurfPanelHtml();
  check('내 땅 0칸 안내', emptyHtml.indexOf('아직 내 땅이 없어요') > 0, emptyHtml);
  check('빈 상태에 반경 안내', emptyHtml.indexOf('150m') > 0, emptyHtml);
  check('빈 상태에 내 위치로 가기',
    emptyHtml.indexOf('id="myTurfsLocate"') > 0 && emptyHtml.indexOf('내 위치로 가기') > 0);

  T.state.nick = '';
  var guestHtml = T.myTurfPanelHtml();
  check('닉네임 없으면 설정 안내', guestHtml.indexOf('아직 이름이 없어요') > 0, guestHtml);
  check('닉네임 없으면 로그인 유도',
    guestHtml.indexOf('id="myTurfsLogin"') > 0 && guestHtml.indexOf('Google로 로그인') > 0, guestHtml);
  T.state.nick = '나';

  globalThis.__done = true;
})();
"""


def check_html():
    """index.html 마크업 검사: 앨범 업로드 경로가 없고 카메라 UI 요소가 있는지"""
    html = (ROOT / "index.html").read_text(encoding="utf-8")
    out = []

    def check(name, cond, detail=""):
        out.append(("PASS " if cond else "FAIL ") + name + ((" — " + detail) if detail else ""))

    check("앨범·파일 선택 입력 없음(type=file)", 'type="file"' not in html)
    check("라이브 카메라 video 태그", 'id="camVideo"' in html)
    video_ok = 'playsinline' in html and 'autoplay' in html and 'muted' in html
    check("video 속성(playsinline·autoplay·muted)", video_ok)
    check("촬영 버튼(촬영하기)", 'id="camShoot"' in html and "촬영하기" in html)
    check("다시 찍기 버튼", 'id="photoRetake"' in html and "다시 찍기" in html)
    reopen = 'id="camReopen"' in html and "카메라 다시 열기" in html
    check("권한 거부 시 카메라 다시 열기 버튼", reopen)
    check("쿨타임 안내 요소", 'id="claimCd"' in html)
    check("내 땅 탭 존재", 'data-tab="mine"' in html and '>내 땅</button>' in html)
    check("4개 탭(지도·내 땅·랭킹·피드)",
          html.count('role="tab"') == 4 and 'data-tab="map"' in html
          and 'data-tab="rank"' in html and 'data-tab="feed"' in html,
          str(html.count('role="tab"')))
    check("하단 내 땅 스탯이 목록 버튼",
          'id="myTurfsOpen"' in html and 'class="dock-stat dock-stat-mine"' in html)
    return out


def main():
    ctx = quickjs.Context()
    ctx.eval(STUBS)
    ctx.eval(SRC_HOOKED)
    ctx.eval(TEST)
    for _ in range(20000):
        if not ctx.execute_pending_job():
            break
    lines = ctx.eval("__results.join('\\n')")
    done = ctx.eval("__done")
    html_lines = check_html()
    text = str(lines) + ("\n" + "\n".join(html_lines) if html_lines else "")
    print(text)
    all_lines = text.splitlines()
    failed = [l for l in all_lines if l.startswith("FAIL")]
    print("")
    print("요약: %d개 중 %d개 실패 (테스트 완료=%s)" % (len(all_lines), len(failed), done))
    return 1 if failed or not done else 0


if __name__ == "__main__":
    sys.exit(main())
