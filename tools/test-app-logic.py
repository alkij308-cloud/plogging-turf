#!/usr/bin/env python3
"""app.js 로직 검증 (node·브라우저가 없는 환경용)

QuickJS로 app.js를 그대로 실행하되 DOM만 가짜로 세워 두고,
  1) 닉네임 변경 시 내 땅·기록이 새 이름으로 옮겨지는지
  2) 라이브 모드에서 turfs/claims PATCH가 올바른 필터로 나가는지
  3) 세션이 없거나 같은 이름이면 서버 요청 없이 화면만 바뀌는지
  4) 로그인 버튼 잠금 해제(resetLoginButtons)가 되는지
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
  check('내 땅은 내 색', T.tone('0:0') === '#12B886', T.tone('0:0'));
  check('남의 땅은 다른 색', T.tone('0:2') !== '#12B886', T.tone('0:2'));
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

  globalThis.__done = true;
})();
"""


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
    print(lines)
    failed = [l for l in str(lines).splitlines() if l.startswith("FAIL")]
    print("")
    print("요약: %d개 중 %d개 실패 (테스트 완료=%s)" % (len(str(lines).splitlines()), len(failed), done))
    return 1 if failed or not done else 0


if __name__ == "__main__":
    sys.exit(main())
