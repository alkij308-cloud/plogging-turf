/* 줍깅 땅따먹기 — app.js
   정적 웹앱(빌드 없음). Supabase 키가 있으면 실시간 공유, 없으면 로컬 미리보기. */
(function () {
  'use strict';

  /* ─────────── 설정 ─────────── */
  const CFG = Object.assign({
    SUPABASE_URL: '',
    SUPABASE_ANON_KEY: '',
    GRID_DEG: 0.001,              // 약 111m × 88m (한국 위도 기준)
    DEFAULT_CENTER: [37.2657, 127.0001], // GPS 거부 시 기본 위치(수원역)
    DEFAULT_ZOOM: 17,
    POLL_MS: 8000,
    MAX_CLAIM_DIST_M: 150,        // 내 GPS 반경: 이 거리 안의 칸만 점령·뺏기·방어 가능
    DEFEND_COOLDOWN_MS: 1800000,  // 내 땅을 다시 방어 인증하는 최소 간격(30분)
    STEAL_COOLDOWN_MS: 300000,    // 방금 점령된 남의 땅을 뺏을 수 있는 최소 대기(5분)
    USER_COOLDOWN_MS: 60000,      // 개인 연속 인증 도배 방지(60초)
    SERVER_REPORTS: false         // Supabase reports 테이블에 신고도 남기기(supabase_reports.sql 적용 후 켠다)
  }, window.PLOGGING_CONFIG || {});

  const LIVE = Boolean(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY);
  // Supabase가 연결된 라이브 모드에서는 Google 로그인을 켠다. (로컬 미리보기 모드는 닉네임만)
  const AUTH = LIVE && !/^(0|false|no)$/i.test(String(CFG.AUTH || 'on'));
  const GRID = Number(CFG.GRID_DEG) || 0.001;
  const MAX_DIST = Math.max(1, Number(CFG.MAX_CLAIM_DIST_M) || 150);
  const DEFEND_MS = Math.max(0, Number(CFG.DEFEND_COOLDOWN_MS) || 0);
  const STEAL_MS = Math.max(0, Number(CFG.STEAL_COOLDOWN_MS) || 0);
  const USER_MS = Math.max(0, Number(CFG.USER_COOLDOWN_MS) || 0);
  const SERVER_REPORTS = Boolean(CFG.SERVER_REPORTS);
  // 위치를 이만큼 오래 들고 있었으면 새로 받아온다(걸어서 이동한 경우 대비)
  const LOC_MAX_AGE_MS = 60000;
  const GEO_BLOCK_MSG = '현재 위치를 확인해야 땅을 차지할 수 있어요 (GPS 권한을 허용해 주세요)';
  const NICK_KEY = 'jubgging.turf.nick.v1';
  const DATA_KEY = 'jubgging.turf.data.v1';
  const MAP_KEY = 'jubgging.turf.basemap.v1'; // 지도 밝기 선택 저장
  const LAST_CLAIM_KEY = 'jubgging.turf.lastclaim.v1'; // 개인 연속 인증 쿨타임 기준 시각
  const REPORT_KEY = 'jubgging.turf.reports.v1';       // 내가 신고한 인증 목록(이 기기)
  const MY_COLOR = '#1FE8A6';                // 내 땅: 네온 민트
  const OTHER_COLORS = ['#FF7A54', '#FFC24B', '#AD8BFF', '#FF6FAA', '#FF9A5C', '#5C93FF', '#FF6FB5', '#B79BFF'];
  // 지도 타일: 키 없이 쓸 수 있는 OpenStreetMap 하나만 받고,
  // 다크 네온 모드는 styles.css가 타일 팬레에 CSS 필터(invert/hue-rotate)를 걸어 어둡게 만든다.
  // (Carto 다크 타일은 2026-11 기준 API 키 없이는 워터마크가 찍히고,
  //  Esri 다크 캔버스는 16줌 위에 자료가 없어 기본 줌 17에서 쓸 수 없다.)
  const TILE = {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  };
  const SAMPLE_PHOTO = 'assets/sample-photo.jpg';
  const NICK_POOL = ['쓰레기수거왕', '줍줍마스터', '초록수집가', '봉투들고출동', '담배꽁초헌터', '골목대장', '플로깅여왕', '쓰담쓰담'];

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  const state = {
    nick: LIVE ? '' : (localStorage.getItem(NICK_KEY) || ''),
    user: null,
    session: null,
    authReady: false,
    turfs: new Map(),
    claims: [],
    selectedKey: null,
    pendingKey: null,
    pendingPhoto: '',
    myLoc: null,
    myLocAt: 0,
    tab: 'map',
    mapMode: 'dark', // 'dark' | 'light'
    revealedReports: new Set(), // '보기'를 눌러 이번 화면에서만 풀어본 신고 항목
    armedReport: { id: '', until: 0 } // '한 번 더 누르면 신고' 확인 대기(피드가 다시 그려져도 유지)
  };

  let map, baseLayer, gridLayer, turfLayer, selectLayer, rangeLayer, rangeCircle, meMarker, pollTimer, sb = null;
  let geoPending = null;
  let claimBusy = false;
  let claimSaving = false; // 저장 요청 중에는 버튼·안내 문구를 건드리지 않는다
  let renameBusy = false; // 닉네임 변경으로 서버 기록을 옮기는 중

  /* ─────────── 격자 유틸 ─────────── */
  function keyOf(lat, lng) {
    return Math.floor(lat / GRID) + ':' + Math.floor(lng / GRID);
  }
  function cellFromKey(key) {
    const p = key.split(':');
    const i = Number(p[0]);
    const j = Number(p[1]);
    const south = Math.round(i * GRID * 1e6) / 1e6;
    const west = Math.round(j * GRID * 1e6) / 1e6;
    const north = Math.round((i + 1) * GRID * 1e6) / 1e6;
    const east = Math.round((j + 1) * GRID * 1e6) / 1e6;
    return {
      key: key,
      lat: Math.round((south + GRID / 2) * 1e6) / 1e6,
      lng: Math.round((west + GRID / 2) * 1e6) / 1e6,
      // 사각형 고리 (2점만 주면 선으로 그려져 채워지지 않음)
      ring: [[south, west], [north, west], [north, east], [south, east]],
      corners: [[south, west], [north, east]]
    };
  }
  function offsetKey(key, di, dj) {
    const p = key.split(':');
    return (Number(p[0]) + di) + ':' + (Number(p[1]) + dj);
  }
  function coordText(cell) {
    return cell.lat.toFixed(4) + '°N  ' + cell.lng.toFixed(4) + '°E';
  }

  /* 두 위경도 좌표 사이 거리(m) — Haversine */
  function distanceM(lat1, lng1, lat2, lng2) {
    const R = 6371000; // 지구 반지름(m)
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLng = (lng2 - lng1) * toRad;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function metersText(m) {
    const v = Math.round(m);
    return v >= 1000 ? (v / 1000).toFixed(1).replace(/\.0$/, '') + 'km' : v + 'm';
  }

  function cellDistance(key) {
    if (!state.myLoc) return null;
    const cell = cellFromKey(key);
    return distanceM(state.myLoc.lat, state.myLoc.lng, cell.lat, cell.lng);
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function colorFor(owner) {
    if (owner === state.nick) return MY_COLOR;
    let h = 0;
    for (let i = 0; i < owner.length; i++) h = (h * 31 + owner.charCodeAt(i)) % 9973;
    return OTHER_COLORS[h % OTHER_COLORS.length];
  }
  function timeAgo(iso) {
    const t = new Date(iso).getTime();
    if (!t) return '';
    const diff = Math.max(0, Date.now() - t);
    const m = Math.floor(diff / 60000);
    if (m < 1) return '방금 전';
    if (m < 60) return m + '분 전';
    const h = Math.floor(m / 60);
    if (h < 24) return h + '시간 전';
    const d = Math.floor(h / 24);
    if (d < 7) return d + '일 전';
    return new Date(t).toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' });
  }
  function isMine(t) { return t && t.owner === state.nick; }

  /* ─────────── 쿨타임 (연속 인증 도배 막기) ─────────── */
  function msOf(iso) {
    const t = new Date(iso).getTime();
    return isNaN(t) ? 0 : t;
  }

  // 남은 시간을 '30분' / '4분 20초' / '45초' 로
  function cdText(ms) {
    const sec = Math.max(0, Math.ceil(ms / 1000));
    if (sec >= 60) {
      const m = Math.floor(sec / 60);
      const r = sec % 60;
      return r ? m + '분 ' + r + '초' : m + '분';
    }
    return sec + '초';
  }

  /* 이 칸에 지금 인증하면 어떤 행동(방어/뺏기/점령)이 되는지와 남은 대기 시간.
     · 내 땅  → 방어. 내가 마지막으로 인증한 시각(claimedAt)에서 30분
     · 남의 땅 → 뺏기. 상대가 방금(5분 안) 점령한 땅은 그동안 보호된다 */
  function cellCooldown(key, nowMs) {
    const now = nowMs || Date.now();
    const t = state.turfs.get(key);
    if (!t) return { action: 'claim', remainMs: 0, limitMs: 0 };
    const mine = isMine(t);
    const limitMs = mine ? DEFEND_MS : STEAL_MS;
    const at = msOf(t.claimedAt);
    const remainMs = at ? Math.max(0, limitMs - (now - at)) : 0;
    return { action: mine ? 'defend' : 'steal', remainMs: remainMs, limitMs: limitMs, claimedAt: at };
  }

  function cellCooldownLabel(cd) {
    if (!cd || cd.remainMs <= 0) return '';
    return cdText(cd.remainMs) + ' 뒤 다시 ' + (cd.action === 'defend' ? '방어' : '뺏기') + ' 가능';
  }

  function lastClaimKey() {
    return state.user ? LAST_CLAIM_KEY + '.' + state.user.id : LAST_CLAIM_KEY;
  }

  // 내가 마지막으로 인증한 시각 (이 기기 기록 + 지금 불러온 내 기록 중 더 최근)
  function lastClaimMs() {
    let at = 0;
    try { at = msOf(localStorage.getItem(lastClaimKey())); } catch (e) { at = 0; }
    for (let i = 0; i < state.claims.length; i++) {
      const c = state.claims[i];
      if (c && c.nick === state.nick) { at = Math.max(at, msOf(c.createdAt)); break; }
    }
    return at;
  }

  // 개인 연속 인증 쿨타임 남은 시간(0이면 바로 인증 가능)
  function userCooldown(nowMs) {
    const now = nowMs || Date.now();
    const at = lastClaimMs();
    if (!at) return 0;
    return Math.max(0, USER_MS - (now - at));
  }

  function markClaimTime(iso) {
    try { localStorage.setItem(lastClaimKey(), iso || new Date().toISOString()); } catch (e) { /* 무시 */ }
  }

  /* ─────────── 신고 (허위 인증 가리기) ─────────── */
  // claims.action CHECK('claim','steal','defend')와 RLS(insert는 로그인 사용자)를 건드리지 않도록
  // 신고는 이 기기(localStorage)에 먼저 남기고, reports 테이블을 만든 뒤 CFG.SERVER_REPORTS를 켜면 서버에도 남긴다.
  function reportStore() {
    try {
      const raw = localStorage.getItem(REPORT_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function reportStoreWrite(list) {
    try { localStorage.setItem(REPORT_KEY, JSON.stringify(list.slice(0, 200))); } catch (e) { /* 무시 */ }
  }

  // 인증 한 건의 신고 식별자 (서버 id가 있으면 그것, 없으면 칸+닉+시각)
  function reportIdFor(item) {
    if (!item) return '';
    if (item.id) return 'c:' + item.id;
    return 'k:' + (item.turfKey || '') + '|' + (item.nick || '') + '|' + (item.createdAt || '');
  }

  function isReported(item) {
    if (!item) return false;
    const id = reportIdFor(item);
    const tKey = item.turfKey || '';
    const at = item.createdAt || '';
    return reportStore().some(function (r) {
      if (r.id === id) return true;
      return Boolean(tKey && at && r.turfKey === tKey && r.nick === item.nick && r.createdAt === at);
    });
  }

  function reportCount() { return reportStore().length; }

  async function submitReport(item) {
    if (!item) return false;
    if (item.nick && item.nick === state.nick) {
      toast('내 인증은 신고할 수 없어요');
      return false;
    }
    const id = reportIdFor(item);
    const list = reportStore();
    const dup = list.some(function (r) {
      if (r.id === id) return true;
      // 피드(서버 id)와 땅 상세(칸+닉+시각)는 식별자가 달라도 같은 인증이면 중복으로 본다
      return Boolean(item.turfKey && item.createdAt &&
        r.turfKey === item.turfKey && r.nick === item.nick && r.createdAt === item.createdAt);
    });
    if (dup) {
      toast('이미 신고한 인증이에요');
      return false;
    }
    list.unshift({
      id: id,
      turfKey: item.turfKey || '',
      nick: item.nick || '',
      createdAt: item.createdAt || '',
      action: item.action || '',
      at: new Date().toISOString(),
      reporter: state.nick || ''
    });
    reportStoreWrite(list);

    // DB 확장(reports 테이블) 적용 후 CFG.SERVER_REPORTS를 켜면 서버에도 기록이 남는다.
    // 실패해도 내 화면의 가림은 그대로 유지한다(400·404로 인증 자체를 막지 않는다).
    if (SERVER_REPORTS && LIVE) {
      try {
        await fetch(SB.base() + '/rest/v1/reports', {
          method: 'POST',
          headers: SB.headers({ Prefer: 'return=minimal' }),
          body: JSON.stringify([{
            turf_key: item.turfKey || '',
            nick: item.nick || '',
            claim_created_at: item.createdAt || null,
            reporter: state.nick || ''
          }])
        });
      } catch (e) { /* 서버 기록 실패는 조용히 넘어간다 */ }
    }

    state.revealedReports.delete(id);
    toast('신고 접수 · 내 화면에서는 바로 가려요');
    renderPanel();
    if (state.selectedKey) openCell(state.selectedKey);
    return true;
  }

  // 두 번 눌러 확인(실수 신고 방지). 피드가 8초마다 다시 그려져도 확인 대기가 풀리지 않도록
  // 대기 상태를 DOM이 아니라 state에 들고 있는다.
  function reportArmId(item) { return 'r:' + reportIdFor(item); }

  function isArmed(id) {
    return Boolean(id) && state.armedReport.id === id && Date.now() < state.armedReport.until;
  }

  function armOrRun(item, run, rerender) {
    const id = reportArmId(item);
    if (isArmed(id)) {
      state.armedReport = { id: '', until: 0 };
      run();
      return;
    }
    state.armedReport = { id: id, until: Date.now() + 15000 };
    if (rerender) rerender();
  }

  // '#1FE8A6' → 'rgba(31, 232, 166, .6)' : SVG 발광 필터 색에 쓴다
  function hexRgba(hex, a) {
    const h = String(hex).replace('#', '');
    const full = h.length === 3 ? h.replace(/(.)/g, '$1$1') : h;
    const n = parseInt(full, 16) || 0;
    return 'rgba(' + ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ', ' + a + ')';
  }

  // 점령 칸 테두리를 밝게 띄운다 — 다크 맵 위에서 네온처럼 보이게 흰색을 섞는다
  function brighten(hex, amount) {
    const h = String(hex).replace('#', '');
    const full = h.length === 3 ? h.replace(/(.)/g, '$1$1') : h;
    const n = parseInt(full, 16) || 0;
    const mix = function (c) { return Math.round(c + (255 - c) * amount); };
    return '#' + [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
      .map(function (c) { return (c < 16 ? '0' : '') + c.toString(16); }).join('').toUpperCase();
  }

  /* ─────────── 저장소: 로컬 / Supabase ─────────── */
  const Local = {
    read: function () {
      try {
        const raw = localStorage.getItem(DATA_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch (e) { return null; }
    },
    write: function () {
      try {
        localStorage.setItem(DATA_KEY, JSON.stringify({
          turfs: Array.from(state.turfs.values()),
          claims: state.claims.slice(0, 80)
        }));
      } catch (e) { /* 저장 공간 부족 등은 조용히 무시 */ }
    }
  };

  const SB = {
    base: function () { return String(CFG.SUPABASE_URL).replace(/\/+$/, ''); },
    // 쓰기(INSERT/UPDATE)는 RLS상 로그인 사용자만 허용되므로,
    // 로그인 세션이 있으면 그 액세스 토큰으로 요청한다. 없으면 anon(읽기 전용).
    headers: function (extra) {
      const token = (state.session && state.session.access_token) || CFG.SUPABASE_ANON_KEY;
      return Object.assign({
        apikey: CFG.SUPABASE_ANON_KEY,
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json'
      }, extra || {});
    },
    async getJSON(path) {
      const res = await fetch(this.base() + path, { headers: this.headers() });
      if (!res.ok) throw new Error('Supabase ' + res.status + ' ' + path);
      return res.json();
    },
    async fetchTurfs() { return this.getJSON('/rest/v1/turfs?select=*'); },
    async fetchClaims() { return this.getJSON('/rest/v1/claims?select=*&order=created_at.desc&limit=60'); },
    async upsertTurf(t) {
      const res = await fetch(this.base() + '/rest/v1/turfs?on_conflict=key', {
        method: 'POST',
        headers: this.headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify([{
          key: t.key, lat: t.lat, lng: t.lng, owner: t.owner,
          claimed_at: t.claimedAt, photo: t.photo, memo: t.memo,
          claim_count: t.count, prev_owner: t.prevOwner
        }])
      });
      if (!res.ok) throw new Error('turfs upsert ' + res.status);
    },
    async insertClaim(c) {
      const res = await fetch(this.base() + '/rest/v1/claims', {
        method: 'POST',
        headers: this.headers({ Prefer: 'return=minimal' }),
        body: JSON.stringify([{
          turf_key: c.turfKey, nick: c.nick, prev_owner: c.prevOwner,
          action: c.action, memo: c.memo, photo: c.photo, created_at: c.createdAt
        }])
      });
      if (!res.ok) throw new Error('claims insert ' + res.status);
    }
  };

  function rowToTurf(r) {
    return {
      key: r.key,
      lat: Number(r.lat),
      lng: Number(r.lng),
      owner: r.owner,
      claimedAt: r.claimed_at,
      photo: r.photo || '',
      memo: r.memo || '',
      count: r.claim_count || 1,
      prevOwner: r.prev_owner || null
    };
  }
  function rowToClaim(r) {
    return {
      id: r.id,
      turfKey: r.turf_key,
      nick: r.nick,
      prevOwner: r.prev_owner,
      action: r.action,
      memo: r.memo || '',
      photo: r.photo || '',
      createdAt: r.created_at
    };
  }

  /* ─────────── 데모 데이터 (로컬 미리보기) ─────────── */
  function seedDemo() {
    const centerKey = keyOf(CFG.DEFAULT_CENTER[0], CFG.DEFAULT_CENTER[1]);
    const now = Date.now();
    const turfs = [];
    const claims = [];

    const rivals = [
      {
        nick: '쓰레기수거왕', cells: [[1, -1], [1, 0], [1, 1], [0, 1], [-1, 1]],
        memo: '수원천 산책로 벤치 밑 담배꽁초 싹쓸이', photo: true, mins: 6
      },
      {
        nick: '플로깅여왕', cells: [[-1, -1], [-1, -2], [-2, -1], [0, -2]],
        memo: '공원 화단 비닐봉지 3장 주움', photo: true, mins: 23
      },
      {
        nick: '봉투들고출동', cells: [[-2, 0], [-2, 1]],
        memo: '편의점 앞 캔 12개', photo: false, mins: 41
      },
      {
        nick: '몽이', cells: [[1, -2], [-2, -2]],
        memo: '버스정류장 휴지 모음', photo: true, mins: 58
      }
    ];

    rivals.forEach(function (r, ri) {
      r.cells.forEach(function (off, ci) {
        const key = offsetKey(centerKey, off[0], off[1]);
        const cell = cellFromKey(key);
        const at = new Date(now - (r.mins + ci * 3) * 60000).toISOString();
        turfs.push({
          key: key, lat: cell.lat, lng: cell.lng, owner: r.nick,
          claimedAt: at, photo: r.photo && ci === 0 ? SAMPLE_PHOTO : '',
          memo: ci === 0 ? r.memo : '', count: 1 + (ci % 2), prevOwner: null
        });
        if (ci === 0) {
          claims.push({
            id: 'seed-' + ri, turfKey: key, nick: r.nick, prevOwner: null,
            action: 'claim', memo: r.memo, photo: r.photo ? SAMPLE_PHOTO : '',
            createdAt: at
          });
        }
      });
    });

    // 내 땅 2칸 (데모)
    [[-1, 0], [0, -1]].forEach(function (off, i) {
      const key = offsetKey(centerKey, off[0], off[1]);
      const cell = cellFromKey(key);
      const at = new Date(now - (95 + i * 12) * 60000).toISOString();
      turfs.push({
        key: key, lat: cell.lat, lng: cell.lng, owner: state.nick,
        claimedAt: at, photo: i === 0 ? SAMPLE_PHOTO : '',
        memo: i === 0 ? '퇴근길에 한 바퀴, 담배꽁초 30개' : '', count: 2, prevOwner: '몽이'
      });
      claims.push({
        id: 'seed-me-' + i, turfKey: key, nick: state.nick, prevOwner: i === 0 ? '몽이' : null,
        action: i === 0 ? 'steal' : 'claim',
        memo: i === 0 ? '퇴근길에 한 바퀴, 담배꽁초 30개' : '',
        photo: i === 0 ? SAMPLE_PHOTO : '',
        createdAt: at
      });
    });

    // 뺏기 기록 몇 개 더 (피드용)
    claims.push({
      id: 'seed-feed-1', turfKey: offsetKey(centerKey, 1, 1), nick: '쓰레기수거왕',
      prevOwner: '플로깅여왕', action: 'steal', memo: '여기 물병 4개 쌓여 있었음',
      photo: SAMPLE_PHOTO, createdAt: new Date(now - 12 * 60000).toISOString()
    });
    claims.push({
      id: 'seed-feed-2', turfKey: offsetKey(centerKey, -2, 0), nick: '봉투들고출동',
      prevOwner: '쓰레기수거왕', action: 'steal', memo: '편의점 앞 캔 12개',
      photo: '', createdAt: new Date(now - 34 * 60000).toISOString()
    });

    state.turfs = new Map(turfs.map(function (t) { return [t.key, t]; }));
    state.claims = claims.sort(function (a, b) {
      return new Date(b.createdAt) - new Date(a.createdAt);
    });
    Local.write();
  }

  /* ─────────── 데이터 불러오기 ─────────── */
  async function loadData() {
    if (LIVE) {
      const rows = await Promise.all([SB.fetchTurfs(), SB.fetchClaims()]);
      state.turfs = new Map(rows[0].map(rowToTurf).map(function (t) { return [t.key, t]; }));
      state.claims = rows[1].map(rowToClaim);
      return;
    }
    const data = Local.read();
    if (data && Array.isArray(data.turfs)) {
      state.turfs = new Map(data.turfs.map(function (t) { return [t.key, t]; }));
      state.claims = data.claims || [];
      return;
    }
    // 닉네임이 아직 없으면 시드는 saveNick에서 (내 땅 주인을 정확히 넣기 위해)
    if (state.nick) seedDemo();
  }

  async function refreshFromRemote() {
    if (!LIVE) return;
    if (renameBusy) return; // 닉네임 변경 PATCH 중에 예전 이름이 덮어쓰지 않게 한다
    try {
      const rows = await Promise.all([SB.fetchTurfs(), SB.fetchClaims()]);
      state.turfs = new Map(rows[0].map(rowToTurf).map(function (t) { return [t.key, t]; }));
      state.claims = rows[1].map(rowToClaim);
      renderTurfs();
      renderStats();
      renderPanel();
    } catch (e) { /* 조용히 다음 폴링에서 재시도 */ }
  }

  /* ─────────── 지도 ─────────── */
  function savedMapMode() {
    try {
      return localStorage.getItem(MAP_KEY) === 'light' ? 'light' : 'dark';
    } catch (e) { return 'dark'; }
  }

  function isDarkMap() { return state.mapMode !== 'light'; }

  // 지도 타일 레이어(한 번만 붙이고, 밝기 전환은 body 클래스로 CSS 필터를 켜고 끈다)
  function createBaseLayer() {
    return L.tileLayer(TILE.url, {
      maxZoom: TILE.maxZoom,
      attribution: TILE.attribution,
      crossOrigin: true
    });
  }

  // 지도 밝기 버튼의 아이콘·문구를 현재 모드에 맞춘다.
  function updateMapThemeBtn() {
    const btn = $('#themeMapBtn');
    if (!btn) return;
    const light = !isDarkMap();
    btn.setAttribute('aria-pressed', light ? 'true' : 'false');
    btn.setAttribute('aria-label', light ? '지도를 어둡게 보기' : '지도를 밝게 보기');
    const sun = $('#themeMapSun');
    const moon = $('#themeMapMoon');
    const label = $('#themeMapLabel');
    if (sun) sun.hidden = light;
    if (moon) moon.hidden = !light;
    if (label) label.textContent = light ? '어둡게' : '밝게';
  }

  function applyMapMode(mode, announce) {
    const next = mode === 'light' ? 'light' : 'dark';
    state.mapMode = next;
    try { localStorage.setItem(MAP_KEY, next); } catch (e) { /* 무시 */ }
    document.body.classList.toggle('map-light', next === 'light');
    updateMapThemeBtn();

    if (map) {
      if (!baseLayer) baseLayer = createBaseLayer().addTo(map);
      if (rangeCircle) {
        const dark = next !== 'light';
        rangeCircle.setStyle({
          color: dark ? '#38F2D0' : '#0E9C76',
          fillColor: dark ? '#1FE8A6' : '#0E9C76'
        });
      }
      renderTurfs(); // 다크/라이트에 따라 땅 테두리·격자 색이 달라진다
      renderSelection();
    }
    if (announce) {
      toast(next === 'light' ? '밝은 지도로 바꿨어요' : '다크 네온 지도로 바꿨어요');
    }
  }

  function initMap() {
    map = L.map('map', {
      center: CFG.DEFAULT_CENTER,
      zoom: CFG.DEFAULT_ZOOM,
      zoomControl: false,
      attributionControl: true,
      tap: true
    });

    state.mapMode = savedMapMode();
    baseLayer = createBaseLayer().addTo(map);
    document.body.classList.toggle('map-light', !isDarkMap());
    updateMapThemeBtn();

    gridLayer = L.layerGroup().addTo(map);
    turfLayer = L.layerGroup().addTo(map);
    rangeLayer = L.layerGroup().addTo(map); // 내 점령 가능 반경(150m 점선 원)
    selectLayer = L.layerGroup().addTo(map);

    // 하단 독에 가리지 않도록 지도 내용을 살짝 위로
    map.panBy([0, 92], { animate: false });

    map.on('click', function (e) {
      if (document.body.classList.contains('dock-open')) closePanel();
      selectCell(keyOf(e.latlng.lat, e.latlng.lng));
    });

    let zoomTimer;
    map.on('zoomend', function () {
      clearTimeout(zoomTimer);
      zoomTimer = setTimeout(function () { renderTurfs(); renderGrid(); }, 120);
    });
    let moveTimer;
    map.on('moveend', function () {
      clearTimeout(moveTimer);
      moveTimer = setTimeout(renderGrid, 160);
    });
  }

  function setMe(lat, lng) {
    state.myLoc = { lat: lat, lng: lng };
    state.myLocAt = Date.now();
    if (meMarker) map.removeLayer(meMarker);
    const icon = L.divIcon({
      className: 'me-marker',
      html: '<i></i><b></b>',
      iconSize: [16, 16],
      iconAnchor: [8, 8]
    });
    meMarker = L.marker([lat, lng], { icon: icon, interactive: false }).addTo(map);
    drawRange(lat, lng);
    updateRangeChip();
  }

  /* 내 GPS 반경 = 점령 가능 범위. 점선 원으로 그려 한눈에 보이게 한다. */
  function drawRange(lat, lng) {
    if (!map || !rangeLayer) return;
    if (!rangeCircle) {
      const dark = isDarkMap();
      rangeCircle = L.circle([lat, lng], {
        radius: MAX_DIST,
        color: dark ? '#38F2D0' : '#0E9C76',
        weight: 2,
        opacity: 0.9,
        dashArray: '6 9',
        lineCap: 'round',
        fillColor: dark ? '#1FE8A6' : '#0E9C76',
        fillOpacity: dark ? 0.07 : 0.06,
        interactive: false,
        className: 'range-circle'
      }).addTo(rangeLayer);
      return;
    }
    rangeCircle.setLatLng([lat, lng]);
  }

  function renderTurfs() {
    if (!map) return;
    turfLayer.clearLayers();
    const zoom = map.getZoom();
    const dark = isDarkMap();
    // 발광 필터는 SVG path마다 붙는 비용이 있어, 낭은 수일 때만 은은하게 준다
    const glowOn = dark && state.turfs.size <= 90;
    state.turfs.forEach(function (t) {
      const mine = isMine(t);
      const fill = colorFor(t.owner);
      const poly = L.polygon(cellFromKey(t.key).ring, {
        color: dark ? brighten(mine ? '#1FE8A6' : fill, mine ? 0.55 : 0.42) : 'rgba(255,255,255,.94)',
        weight: dark ? 2 : 1.3,
        opacity: 1,
        fillColor: fill,
        fillOpacity: dark ? (mine ? 0.62 : 0.54) : (mine ? 0.78 : 0.68),
        className: 'turf-poly' + (dark ? (mine ? ' is-mine' : ' is-other') : '')
      });
      poly.on('click', function (ev) {
        L.DomEvent.stopPropagation(ev);
        if (document.body.classList.contains('dock-open')) closePanel();
        selectCell(t.key);
      });
      if (zoom >= 16) {
        poly.bindTooltip(mine ? '내 땅' : esc(t.owner), {
          permanent: true, direction: 'center', className: 'turf-tip', opacity: 1
        });
      }
      poly.addTo(turfLayer);
      if (glowOn) {
        const el = poly.getElement();
        if (el) {
          const glow = hexRgba(mine ? '#1FE8A6' : fill, mine ? 0.9 : 0.8);
          el.style.filter = 'drop-shadow(0 0 2px ' + glow + ') drop-shadow(0 0 9px ' + hexRgba(mine ? '#1FE8A6' : fill, 0.5) + ')';
        }
      }
    });
    renderSelection();
    renderGrid();
  }

  // 빈 땅은 옅은 점선 격자로 보여준다 (점령 가능한 칸 안내)
  function renderGrid() {
    if (!map || !gridLayer) return;
    gridLayer.clearLayers();
    if (map.getZoom() < 16) return;
    const b = map.getBounds();
    const iMin = Math.floor(b.getSouth() / GRID);
    const iMax = Math.floor(b.getNorth() / GRID);
    const jMin = Math.floor(b.getWest() / GRID);
    const jMax = Math.floor(b.getEast() / GRID);
    const dark = isDarkMap();
    let drawn = 0;
    for (let i = iMin; i <= iMax && drawn < 120; i++) {
      for (let j = jMin; j <= jMax && drawn < 120; j++) {
        const key = i + ':' + j;
        if (state.turfs.has(key)) continue;
        const c = cellFromKey(key);
        L.rectangle(c.corners, {
          color: dark ? 'rgba(64, 242, 208, .22)' : 'rgba(14, 52, 39, .30)',
          weight: dark ? 1 : 1.2,
          dashArray: dark ? '3 7' : '4 5',
          fill: false,
          interactive: false
        }).addTo(gridLayer);
        drawn++;
      }
    }
  }

  function renderSelection() {
    if (!selectLayer) return;
    selectLayer.clearLayers();
    if (!state.selectedKey) return;
    const dark = isDarkMap();
    L.rectangle(cellFromKey(state.selectedKey).corners, {
      color: dark ? '#8BFFDC' : '#0B3A2C',
      weight: 2.4,
      dashArray: '7 6',
      fillColor: dark ? '#1FE8A6' : '#0B3A2C',
      fillOpacity: dark ? 0.12 : 0.05,
      interactive: false
    }).addTo(selectLayer);
  }

  function flashCell(key) {
    const color = colorFor(state.nick);
    const glow = L.rectangle(cellFromKey(key).corners, {
      color: color, weight: 6, opacity: 0.85, fillColor: color, fillOpacity: 0.25, interactive: false
    }).addTo(map);
    let n = 0;
    const timer = setInterval(function () {
      n++;
      glow.setStyle({ opacity: n % 2 ? 0.15 : 0.85, weight: n % 2 ? 2 : 8 });
      if (n > 5) { clearInterval(timer); map.removeLayer(glow); }
    }, 260);
  }

  /* ─────────── 집계 ─────────── */
  function leaderboard() {
    const counts = new Map();
    const last = new Map();
    state.turfs.forEach(function (t) {
      counts.set(t.owner, (counts.get(t.owner) || 0) + 1);
      const prev = last.get(t.owner);
      if (!prev || new Date(t.claimedAt) > new Date(prev)) last.set(t.owner, t.claimedAt);
    });
    if (state.nick && !counts.has(state.nick)) counts.set(state.nick, 0);
    return Array.from(counts.entries())
      .map(function (e) { return { nick: e[0], tiles: e[1], last: last.get(e[0]) || null }; })
      .sort(function (a, b) { return b.tiles - a.tiles || String(a.nick).localeCompare(String(b.nick)); });
  }

  function myStats() {
    const rows = leaderboard();
    const mine = state.turfs.size ? Array.from(state.turfs.values()).filter(isMine).length : 0;
    let rank = '–';
    const idx = rows.findIndex(function (r) { return r.nick === state.nick; });
    if (idx >= 0 && state.turfs.size) rank = idx + 1;
    return { tiles: mine, rank: rank, rows: rows, total: rows.length };
  }

  function renderStats() {
    const s = myStats();
    $('#myCount').textContent = s.tiles > 0 ? s.tiles : '0';
    $('#myCountTop').textContent = s.tiles;
    $('#myRank').textContent = s.rank;
    updateAuthUI();
  }

  /* ─────────── 내 땅 목록 (하단 '내 땅' 탭) ─────────── */
  // 내 땅을 최근 인증(점령·방어) 순으로 모은다. 같은 시각이면 칸 키 순으로 고정한다.
  function myTurfsNow() {
    if (!state.nick) return [];
    const rows = [];
    state.turfs.forEach(function (t) { if (isMine(t)) rows.push(t); });
    rows.sort(function (a, b) {
      const d = msOf(b.claimedAt) - msOf(a.claimedAt);
      return d || String(a.key).localeCompare(String(b.key));
    });
    return rows;
  }

  // 내 땅 재방어 쿨타임 — 바텀시트의 cellCooldown과 같은 30분 규칙을 쓴다
  function myDefendCd(t, nowMs) {
    const now = nowMs || Date.now();
    const at = msOf(t && t.claimedAt);
    const remainMs = at ? Math.max(0, DEFEND_MS - (now - at)) : 0;
    return { remainMs: remainMs, ready: remainMs <= 0, limitMs: DEFEND_MS, claimedAt: at };
  }

  function myDefendCdText(t, nowMs) {
    const cd = myDefendCd(t, nowMs);
    return cd.ready ? '🛡️ 지금 방어 가능' : '⏳ ' + cdText(cd.remainMs) + ' 뒤 방어 가능';
  }

  // 목록 카드는 시간이 흐르면 문구가 저절로 바뀌어야 해서, 시간 값은 data 속성에
  // 두고 글자는 updateMyTurfPanelTexts()가 채운다(패널을 통째로 다시 그리지 않는다).
  function myTurfCardHtml(t) {
    const cell = cellFromKey(t.key);
    const defends = Math.max(0, (t.count || 1) - 1);
    return '<li class="turf-card" data-key="' + esc(t.key) + '" role="button" tabindex="0"' +
      ' aria-label="' + esc((t.memo || coordText(cell)) + ' · 지도에서 보기') + '">' +
      (t.photo
        ? '<img class="turf-thumb" src="' + esc(t.photo) + '" alt="" loading="lazy">'
        : '<span class="turf-thumb is-empty" aria-hidden="true">📍</span>') +
      '<div class="turf-main">' +
        (t.memo
          ? '<p class="turf-line">“' + esc(t.memo) + '”</p>'
          : '<p class="turf-line is-dim">' + coordText(cell) + '</p>') +
        '<p class="turf-sub"><span class="turf-ago" data-ago="' + esc(t.claimedAt) + '"></span>' +
          (defends ? '<span class="turf-def">방어 ' + defends + '회</span>' : '') + '</p>' +
        '<span class="turf-cd" data-cd-at="' + esc(t.claimedAt) + '"></span>' +
      '</div>' +
      '<button class="turf-go" type="button" data-key="' + esc(t.key) + '">지도에서 보기</button>' +
      '</li>';
  }

  function myTurfPanelHtml() {
    const head = function (count) {
      return '<div class="panel-head"><h2>내 땅</h2><span>총 ' + count + '칸</span></div>';
    };

    // 아직 닉네임이 없으면(로그인 전·로컬 모드) 이름부터 만들게 안내한다
    if (!state.nick) {
      return head(0) +
        '<div class="empty-state"><span>🏷️</span>아직 이름이 없어요.<br>' +
        (AUTH ? 'Google로 로그인하면 내 땅이 여기에 모여요.' : '닉네임을 정하면 내 땅이 여기에 모여요.') +
        '</div>' +
        '<div class="empty-actions"><button class="btn-primary btn-compact" id="myTurfsLogin" type="button">' +
        (AUTH ? 'Google로 로그인' : '닉네임 정하기') + '</button></div>';
    }

    const rows = myTurfsNow();
    if (!rows.length) {
      return head(0) +
        '<div class="empty-state"><span>🍃</span>아직 내 땅이 없어요.<br>' + MAX_DIST +
        'm 안의 빈 땅을 눌러 첫 줍깅을 인증해 보세요!</div>' +
        '<div class="empty-actions"><button class="btn-link empty-locate" id="myTurfsLocate" type="button">' +
        '내 위치로 가기</button></div>';
    }

    return head(rows.length) +
      '<p class="panel-sum" id="myTurfSum"></p>' +
      '<ul class="turf-list">' + rows.map(myTurfCardHtml).join('') + '</ul>';
  }

  // 카드의 경과 시간·방어 쿨타임·요약 줄만 1초마다 고쳐 쓴다(스크롤·탭 상태 유지)
  function updateMyTurfPanelTexts() {
    const panel = $('#dockPanel');
    if (!panel || !panel.querySelectorAll) return;
    const now = Date.now();
    let ready = 0;
    let waiting = 0;
    $$('[data-cd-at]', panel).forEach(function (el) {
      const at = msOf(el.getAttribute('data-cd-at'));
      const remainMs = at ? Math.max(0, DEFEND_MS - (now - at)) : 0;
      const cdReady = remainMs <= 0;
      if (cdReady) ready++; else waiting++;
      const text = cdReady ? '🛡️ 지금 방어 가능' : '⏳ ' + cdText(remainMs) + ' 뒤 방어 가능';
      if (el.textContent !== text) el.textContent = text;
      if (el.classList && el.classList.toggle) el.classList.toggle('is-ready', cdReady);
    });
    $$('[data-ago]', panel).forEach(function (el) {
      const text = timeAgo(el.getAttribute('data-ago')) + ' 점령';
      if (el.textContent !== text) el.textContent = text;
    });
    const sum = $('#myTurfSum');
    if (sum) {
      const text = (ready ? '🛡️ 지금 방어 가능 ' + ready + '칸' : '') +
        (ready && waiting ? ' · ' : '') +
        (waiting ? '⏳ 방어 대기 ' + waiting + '칸' : '');
      if (sum.textContent !== text) sum.textContent = text;
    }
  }

  // 목록 → 지도: 패널을 닫고 그 칸으로 날아간 뒤 상세 시트를 바로 연다
  function openTurfOnMap(key) {
    if (!key) return;
    const cell = cellFromKey(key);
    closePanel();
    state.selectedKey = key;
    renderSelection();
    if (map) map.flyTo([cell.lat, cell.lng], Math.max(map.getZoom(), 17), { duration: .55 });
    openCell(key, { keepView: true });
  }

  /* ─────────── 랭킹 / 피드 패널 ─────────── */
  function medal(i) {
    return ['🥇', '🥈', '🥉'][i] || (i + 1);
  }

  // 패널 HTML만 만든다(그리기는 renderPanel이 한 번에)
  function panelHtml() {
    if (state.tab === 'mine') return myTurfPanelHtml();

    if (state.tab === 'rank') {
      const s = myStats();
      const max = Math.max(1, s.rows.length ? s.rows[0].tiles : 1);
      return '<div class="panel-head"><h2>땅 순위</h2><span>' + s.rows.length + '명 참여</span></div>' +
        '<ul class="rank-list">' + s.rows.map(function (r, i) {
          return '<li class="rank-row' + (r.nick === state.nick ? ' me' : '') + '" data-nick="' + esc(r.nick) + '">' +
            '<span class="rank-no">' + medal(i) + '</span>' +
            '<span class="owner-dot" style="background:' + colorFor(r.nick) + '"></span>' +
            '<span class="rank-name">' + esc(r.nick) + (r.nick === state.nick ? '<em>나</em>' : '') + '</span>' +
            '<span class="rank-bar"><i style="width:' + Math.round(r.tiles / max * 100) + '%"></i></span>' +
            '<span class="rank-count">' + r.tiles + '<small>칸</small></span>' +
            '</li>';
        }).join('') + '</ul>';
    }

    if (state.tab === 'feed') {
      const list = state.claims.slice(0, 30);
      const reports = reportCount();
      return '<div class="panel-head"><h2>최근 뺏고 뺏김</h2><span>' +
        (list.length ? list.length + '건' + (reports ? ' · 신고 ' + reports + '건 가림' : '') : '') +
        '</span></div>' +
        (list.length ? '<ul class="feed-list">' + list.map(function (c, i) {
          const emoji = c.action === 'steal' ? '🔥' : c.action === 'defend' ? '🛡️' : '🌱';
          let text;
          if (c.action === 'steal') {
            text = '<b>' + esc(c.nick) + '</b> 님이 <b>' + esc(c.prevOwner || '누군가') + '</b> 님의 땅을 뺏었어요';
          } else if (c.action === 'defend') {
            text = '<b>' + esc(c.nick) + '</b> 님이 자기 땅을 다시 다졌어요';
          } else {
            text = '<b>' + esc(c.nick) + '</b> 님이 새 땅을 차지했어요';
          }
          const mine = c.nick === state.nick;
          const rid = reportIdFor(c);
          const reported = isReported(c);
          const revealed = reported && state.revealedReports.has(rid);
          const armed = isArmed(reportArmId(c));
          return '<li class="feed-row' + (reported && !revealed ? ' is-reported' : '') + '">' +
            '<div class="feed-main' + (reported && !revealed ? ' is-blurred' : '') + '">' +
              '<span class="feed-emoji">' + emoji + '</span>' +
              '<div class="feed-body"><p class="feed-text">' + text + '</p>' +
              (c.memo ? '<p class="feed-memo">“' + esc(c.memo) + '”</p>' : '') +
              '<span class="feed-time">' + timeAgo(c.createdAt) + '</span></div>' +
              (c.photo ? '<img class="feed-thumb" src="' + esc(c.photo) + '" alt="" loading="lazy">' : '') +
            '</div>' +
            (reported
              ? '<p class="feed-veil"><span>🚩 신고로 가려진 인증</span>' +
                '<button class="veil-toggle" type="button" data-reveal="' + esc(rid) + '">' +
                (revealed ? '가리기' : '보기') + '</button></p>'
              : (mine ? '' : '<button class="report-btn' + (armed ? ' is-armed' : '') + '" type="button" data-idx="' + i + '">' +
                (armed ? '한 번 더 누르면 신고' : '🚩 신고') + '</button>')) +
            '</li>';
        }).join('') + '</ul>'
          : '<div class="empty-state"><span>🍃</span>아직 기록이 없어요.<br>첫 땅을 차지해보세요.</div>');
    }

    return '';
  }

  function renderPanel() {
    const panel = $('#dockPanel');
    const html = panelHtml();
    // 같은 내용이면 다시 그리지 않는다 — 8초 폴링이 탭·스크롤·'신고' 확인 대기를 끊지 않게
    if (panel.__jubggingHtml === html) return;
    panel.__jubggingHtml = html;
    panel.innerHTML = html;

    if (state.tab === 'mine') {
      updateMyTurfPanelTexts();
      // 카드 전체와 '지도에서 보기' 버튼 모두 같은 곳으로 간다
      $$('.turf-card', panel).forEach(function (card) {
        const key = card.getAttribute('data-key');
        card.addEventListener('click', function () { openTurfOnMap(key); });
        card.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') {
            if (e.preventDefault) e.preventDefault();
            openTurfOnMap(key);
          }
        });
      });
      $$('.turf-go', panel).forEach(function (btn) {
        btn.addEventListener('click', function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          openTurfOnMap(btn.getAttribute('data-key'));
        });
      });
      const locateBtn = $('#myTurfsLocate', panel);
      if (locateBtn) {
        locateBtn.addEventListener('click', function () {
          closePanel();
          locate(true);
        });
      }
      const loginBtn = $('#myTurfsLogin', panel);
      if (loginBtn) {
        loginBtn.addEventListener('click', function () {
          if (AUTH && !state.user) requireLogin('내 땅 목록을 보려면 Google 로그인이 필요해요.');
          else openNick();
        });
      }
      return;
    }

    if (state.tab === 'rank') {
      $$('.rank-row', panel).forEach(function (row) {
        row.addEventListener('click', function () {
          const nick = row.getAttribute('data-nick');
          const owned = Array.from(state.turfs.values()).filter(function (t) { return t.owner === nick; });
          if (!owned.length) return;
          const lat = owned.reduce(function (a, t) { return a + t.lat; }, 0) / owned.length;
          const lng = owned.reduce(function (a, t) { return a + t.lng; }, 0) / owned.length;
          closePanel();
          map.flyTo([lat, lng], Math.max(map.getZoom(), 17), { duration: .7 });
          setTimeout(function () { toast(nick + ' 님의 땅 ' + owned.length + '칸으로 이동했어요'); }, 620);
        });
      });
      return;
    }

    if (state.tab === 'feed') {
      // 신고 · 보기 토글은 다시 그릴 때마다 붙는다
      $$('.report-btn', panel).forEach(function (btn) {
        btn.addEventListener('click', function () {
          const idx = Number(btn.getAttribute('data-idx'));
          const c = state.claims[idx];
          if (!c) return;
          const item = { id: c.id, turfKey: c.turfKey, nick: c.nick, createdAt: c.createdAt, action: c.action };
          armOrRun(item, function () { submitReport(item); }, function () { renderPanel(); });
        });
      });
      $$('.veil-toggle', panel).forEach(function (btn) {
        btn.addEventListener('click', function () {
          const rid = btn.getAttribute('data-reveal');
          if (!rid) return;
          if (state.revealedReports.has(rid)) state.revealedReports.delete(rid);
          else state.revealedReports.add(rid);
          renderPanel();
        });
      });
    }
  }

  function setTab(tab) {
    state.tab = tab;
    $$('.tab').forEach(function (b) {
      const on = b.getAttribute('data-tab') === tab;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const open = tab === 'rank' || tab === 'feed' || tab === 'mine';
    document.body.classList.toggle('dock-open', open);
    $('#dockPanel').hidden = !open;
    renderPanel();
    if (!open) closeSheet();
  }

  function closePanel() {
    setTab('map');
  }

  /* ─────────── 땅 상세 시트 ─────────── */
  function selectCell(key) {
    state.selectedKey = key;
    renderSelection();
    openCell(key);
  }

  function openCell(key, opts) {
    const keepView = Boolean(opts && opts.keepView);
    const cell = cellFromKey(key);
    const t = state.turfs.get(key);
    const box = $('#cellSheetBody');
    const cd = cellCooldown(key);
    const cdLabel = cellCooldownLabel(cd);
    let html = '';

    if (!t) {
      html =
        '<p class="sheet-kicker"><span class="dot"></span>빈 땅</p>' +
        '<h2 class="sheet-title">아직 주인 없는 땅</h2>' +
        '<p class="sheet-sub">여기서 쓰레기를 한 줌 주우면<br>바로 내 땅이 돼요.</p>' +
        '<div class="sheet-meta"><span class="meta-chip">약 100m × 100m</span><span class="meta-chip">점령 가능</span>' + rangeChipHtml(key) + '</div>' +
        '<div class="coord">' + coordText(cell) + '</div>' +
        '<button class="btn-primary" id="sheetClaimBtn" type="button" data-act="claim">이 땅 점령하기</button>';
    } else if (isMine(t)) {
      html =
        '<p class="sheet-kicker"><span class="dot" style="background:' + MY_COLOR + '"></span>내 땅</p>' +
        '<h2 class="sheet-title">내가 지키는 땅</h2>' +
        '<p class="sheet-sub">' + timeAgo(t.claimedAt) + ' 점령 · ' + (t.count || 1) + '번 인증</p>' +
        '<div class="sheet-meta">' + rangeChipHtml(key) +
        (cdLabel ? '<span class="meta-chip cool">🛡️ ' + cdLabel + '</span>' : '') + '</div>' +
        (t.photo ? claimPhotoHtml(t) : '') +
        (t.memo ? '<blockquote class="claim-memo">“' + esc(t.memo) + '”</blockquote>' : '') +
        '<div class="sheet-actions"><button class="btn-primary" id="sheetClaimBtn" type="button" data-act="claim"' +
        (cdLabel ? ' disabled' : '') + '>' + (cdLabel || '한 번 더 인증하기') + '</button></div>' +
        '<p class="cd-line" id="sheetCdLine"' + (cdLabel ? '' : ' hidden') + '>' + esc(cdLineText(cd)) + '</p>' +
        '<p class="fineprint">다시 인증하면 점령 시간이 새로워져요.</p>';
    } else {
      const repItem = { id: '', turfKey: t.key, nick: t.owner, createdAt: t.claimedAt };
      const repArmed = isArmed(reportArmId(repItem));
      html =
        '<p class="sheet-kicker"><span class="dot" style="background:' + colorFor(t.owner) + '"></span>남의 땅</p>' +
        '<h2 class="sheet-title">' + esc(t.owner) + ' 님의 땅</h2>' +
        '<p class="sheet-sub">' + timeAgo(t.claimedAt) + ' 점령 · ' + (t.count || 1) + '번 인증</p>' +
        '<div class="sheet-meta">' +
        (t.prevOwner ? '<span class="meta-chip hot">' + esc(t.prevOwner) + ' 님에게서 뺏음</span>' : '') +
        '<span class="meta-chip">여기서 인증하면 내 땅</span>' + rangeChipHtml(key) +
        (cdLabel ? '<span class="meta-chip cool">🛡️ ' + cdLabel + '</span>' : '') + '</div>' +
        (t.photo ? claimPhotoHtml(t) : '') +
        (t.memo ? '<blockquote class="claim-memo">“' + esc(t.memo) + '”</blockquote>' : '') +
        '<div class="coord">' + coordText(cell) + '</div>' +
        '<div class="sheet-actions"><button class="btn-primary btn-coral" id="sheetClaimBtn" type="button" data-act="claim"' +
        (cdLabel ? ' disabled' : '') + '>' + (cdLabel || esc(t.owner) + ' 님의 땅 뺏기') + '</button></div>' +
        '<p class="cd-line" id="sheetCdLine"' + (cdLabel ? '' : ' hidden') + '>' + esc(cdLineText(cd)) + '</p>' +
        '<p class="fineprint">이 자리에서 줍깅 인증을 하면 땅이 내 것으로 넘어와요.</p>' +
        '<button class="report-btn sheet-report' + (repArmed ? ' is-armed' : '') + '" type="button" data-report-turf="1">' +
        (repArmed ? '한 번 더 누르면 신고' : '🚩 이 인증 신고') + '</button>';
    }

    box.innerHTML = html;
    const claimBtn = box.querySelector('[data-act="claim"]');
    if (claimBtn) claimBtn.addEventListener('click', function () { openClaim(key); });

    // 신고로 가려진 사진 '보기/가리기'
    $$('.veil-toggle', box).forEach(function (btn) {
      btn.addEventListener('click', function () {
        const rid = btn.getAttribute('data-reveal');
        if (!rid) return;
        if (state.revealedReports.has(rid)) state.revealedReports.delete(rid);
        else state.revealedReports.add(rid);
        openCell(key);
      });
    });

    const repBtn = box.querySelector('[data-report-turf]');
    if (repBtn) {
      repBtn.addEventListener('click', function () {
        const item = { id: '', turfKey: t.key, nick: t.owner, createdAt: t.claimedAt, action: 'turf' };
        armOrRun(item, function () { submitReport(item); }, function () { openCell(key); });
      });
    }

    showSheet();
    if (!keepView && !map.getBounds().contains([cell.lat, cell.lng])) {
      map.panTo([cell.lat, cell.lng], { animate: true, duration: .4 });
    }
  }

  // 인증 사진: 신고한 항목은 흐리게 가리고 토글로만 볼 수 있다
  function claimPhotoHtml(t) {
    const item = { id: '', turfKey: t.key, nick: t.owner, createdAt: t.claimedAt };
    const rid = reportIdFor(item);
    const reported = isReported(item);
    const revealed = reported && state.revealedReports.has(rid);
    const hidden = reported && !revealed;
    return '<figure class="claim-photo' + (hidden ? ' is-hidden' : '') + '">' +
      '<img src="' + esc(t.photo) + '" alt="' + esc(t.owner) + ' 님의 인증 사진">' +
      '<figcaption>' + timeAgo(t.claimedAt) + ' 인증</figcaption>' +
      (hidden ? '<span class="claim-veil">🚩 신고로 가려진 인증</span>' : '') +
      (reported
        ? '<button class="veil-toggle claim-veil-btn" type="button" data-reveal="' + esc(rid) + '">' +
          (revealed ? '가리기' : '보기') + '</button>'
        : '') +
      '</figure>';
  }

  // 쿨타임 안내 문장(시트·모달 공통)
  function cdLineText(cd) {
    const label = cellCooldownLabel(cd);
    if (!label) return '';
    return (cd.action === 'defend' ? '🛡️ ' : '⏳ ') + label +
      (cd.action === 'defend' ? ' · 같은 칸 연속 인증을 막고 있어요' : ' · 방금 점령된 땅은 잠깐 보호돼요');
  }

  // 시트의 쿨타임 배지·버튼 문구를 1초마다 갱신(시트 전체를 다시 그리지 않는다)
  function updateCooldownUI() {
    const key = state.selectedKey;
    if (!key) return;
    const t = state.turfs.get(key);
    const cd = cellCooldown(key);
    const label = cellCooldownLabel(cd);
    const line = $('#sheetCdLine');
    const btn = $('#sheetClaimBtn');
    if (line) {
      if (label) { line.hidden = false; line.textContent = cdLineText(cd); }
      else line.hidden = true;
    }
    if (btn) {
      if (label) { btn.disabled = true; btn.textContent = label; }
      else if (t) {
        btn.disabled = false;
        btn.textContent = isMine(t) ? '한 번 더 인증하기' : t.owner + ' 님의 땅 뺏기';
      }
    }
  }

  let cdTimer;
  function startCooldownTicker() {
    clearInterval(cdTimer);
    cdTimer = setInterval(function () {
      if (document.hidden) return;
      if (state.armedReport.id && Date.now() >= state.armedReport.until) {
        state.armedReport = { id: '', until: 0 };
        renderPanel(); // 신고 확인 대기가 지나면 문구를 원래대로
      }
      if (!$('#cellSheet').hidden) updateCooldownUI();
      if (state.tab === 'mine') updateMyTurfPanelTexts();
      if (!$('#claimModal').hidden && !claimSaving) updateSubmitState();
    }, 1000);
  }

  function showSheet() {
    const sheet = $('#cellSheet');
    // 목록→지도처럼 닫기 직후 바로 다시 여는 경우, 남아 있던 숨김 예약을 취소한다
    if (sheetHideTimer) { clearTimeout(sheetHideTimer); sheetHideTimer = null; }
    $('#sheetScrim').hidden = false;
    sheet.hidden = false;
    requestAnimationFrame(function () { sheet.classList.add('in'); });
  }

  let sheetHideTimer = null;

  function closeSheet() {
    const sheet = $('#cellSheet');
    if (!sheet || sheet.hidden) return;
    sheet.classList.remove('in');
    $('#sheetScrim').hidden = true;
    if (sheetHideTimer) clearTimeout(sheetHideTimer);
    sheetHideTimer = setTimeout(function () { sheetHideTimer = null; sheet.hidden = true; }, 280);
  }

  /* ─────────── 위치 · 점령 가능 반경 ─────────── */
  // 내 위치에서 이 칸까지 거리 안내 문구 (바텀시트·모달용)
  function rangeChipState(key) {
    const d = cellDistance(key);
    if (d == null) return { cls: '', text: '📍 내 위치를 확인하면 거리 안내' };
    if (d <= MAX_DIST) return { cls: 'near', text: '📍 내 위치에서 ' + metersText(d) + ' · 점령 가능' };
    return { cls: 'far', text: '📍 내 위치에서 ' + metersText(d) + ' · ' + MAX_DIST + 'm 밖' };
  }

  function rangeChipHtml(key) {
    const s = rangeChipState(key);
    return '<span class="meta-chip ' + s.cls + '" id="rangeChip">' + s.text + '</span>';
  }

  // 위치를 새로 받거나 바뀔 때 열려 있는 바텀시트의 거리 칩만 고쳐준다
  function updateRangeChip() {
    const el = $('#rangeChip');
    if (!el || !state.selectedKey) return;
    const s = rangeChipState(state.selectedKey);
    el.className = 'meta-chip ' + s.cls;
    el.textContent = s.text;
  }

  function requestPosition(timeout) {
    return new Promise(function (resolve, reject) {
      if (!navigator.geolocation) { reject(new Error('unsupported')); return; }
      navigator.geolocation.getCurrentPosition(function (pos) {
        setMe(pos.coords.latitude, pos.coords.longitude);
        resolve(state.myLoc);
      }, reject, { enableHighAccuracy: true, timeout: timeout || 8000, maximumAge: 30000 });
    });
  }

  // 내 GPS 위치를 확보한다. 최근(LOC_MAX_AGE_MS) 위치가 있으면 그걸 쓰고,
  // 없으면 GPS를 요청한다. 권한 거부·실패면 토스트로 막고 null을 돌려준다.
  async function ensureLocation() {
    if (state.myLoc && Date.now() - state.myLocAt < LOC_MAX_AGE_MS) return state.myLoc;
    if (!navigator.geolocation) { toast(GEO_BLOCK_MSG); return null; }
    if (!geoPending) {
      geoPending = requestPosition()
        .catch(function () { return null; })
        .then(function (loc) { geoPending = null; return loc; });
    }
    const loc = await geoPending;
    if (loc) return loc;
    if (state.myLoc) return state.myLoc; // 예전에라도 받아둔 위치가 있으면 그걸로 판단
    toast(GEO_BLOCK_MSG);
    return null;
  }

  // 점령·뺏기·방어 직전 공통 관문: GPS 확인 → 내 반경(MAX_DIST) 안인지 확인
  async function gateClaim(key) {
    const cell = cellFromKey(key);
    const btn = $('#cellSheetBody [data-act="claim"]');
    const label = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '위치 확인 중…'; }

    const loc = await ensureLocation();
    let dist = null;
    if (loc) dist = distanceM(loc.lat, loc.lng, cell.lat, cell.lng);

    if (btn) { btn.disabled = false; btn.textContent = label; }
    if (!loc) return null;
    if (dist > MAX_DIST) {
      toast(MAX_DIST + 'm 안에 있어야 차지할 수 있어요 (현재 약 ' + Math.round(dist) + 'm 거리)');
      return null;
    }
    return { dist: dist };
  }

  /* ─────────── 인증 모달 ─────────── */
  async function openClaim(key) {
    if (claimBusy) return;

    // 0) 쿨타임 먼저: 카메라를 켜기 전에 같은 칸 도배·연속 인증을 막는다
    const cd = cellCooldown(key);
    if (cd.remainMs > 0) {
      toast(cdLineText(cd));
      return;
    }
    const wait = userCooldown();
    if (wait > 0) {
      toast('⏳ 연속 인증 방지 · ' + cdText(wait) + ' 뒤 다시 인증할 수 있어요');
      return;
    }

    claimBusy = true;
    // 1) 물리적 제한: 내 GPS 반경 안인지
    const gate = await gateClaim(key);
    claimBusy = false;
    if (!gate) return; // 위치 거부·실패 또는 반경 밖 → 토스트로 이미 안내됨
    // 2) 그다음 계정: 땅에 이름을 남기려면 Google 로그인
    if (requireLogin('이 자리를 내 땅으로 만들려면 Google 로그인이 필요해요.')) return;
    const t = state.turfs.get(key);
    state.pendingKey = key;
    state.pendingPhoto = '';
    const cell = cellFromKey(key);

    $('#claimKicker').textContent = !t ? '빈 땅 점령' : isMine(t) ? '내 땅 방어' : '땅 뺏기';
    $('#claimTitle').textContent = !t ? '이 땅, 내 걸로 만들기' : isMine(t) ? '한 번 더 인증하기' : t.owner + ' 님의 땅 뺏기';
    $('#claimSub').textContent = !t
      ? '지금 카메라로 주운 쓰레기를 찍으면 인증 끝.'
      : isMine(t) ? '지금 카메라로 다시 찍으면 점령 시간이 갱신돼요.'
        : '이 자리에서 지금 찍은 사진이면 땅이 내 것으로 넘어와요.';
    $('#claimTarget').textContent = coordText(cell) + ' · 약 100m 칸' +
      (gate.dist != null ? ' · 지금 ' + metersText(gate.dist) + ' 거리' : '');
    $('#memoInput').value = '';
    $('#memoCount').textContent = '0';
    resetPhotoUI();
    $('#claimModal').hidden = false;
    document.body.style.overflow = 'hidden';
    closeSheet();
    startCamera(); // 앨범 선택 없이 바로 실시간 카메라
  }

  /* ─────────── 실시간 카메라 (getUserMedia) ─────────── */
  // 앨범·파일 선택 경로는 두지 않는다: 인증은 "지금 이 순간 찍은 한 장"만.
  const CAM_MAX_SIDE = 720;
  const CAM = { stream: null, state: 'idle' }; // idle | starting | live | captured | blocked

  function camSupported() {
    return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  function stopCamera() {
    if (CAM.stream) {
      try { CAM.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* 무시 */ }
      CAM.stream = null;
    }
    const v = $('#camVideo');
    if (v) {
      try { v.pause(); } catch (e) { /* 무시 */ }
      try { v.srcObject = null; } catch (e) { /* 무시 */ }
    }
    if (CAM.state === 'live' || CAM.state === 'starting') CAM.state = 'idle';
  }

  function showCamBlocked(title, desc) {
    stopCamera();
    CAM.state = 'blocked';
    $('#camStage').hidden = true;
    $('#camLoading').hidden = true;
    $('#camTip').hidden = true;
    $('#camBlocked').hidden = false;
    $('#camBlockedTitle').textContent = title;
    $('#camBlockedDesc').textContent = desc;
    const shoot = $('#camShoot');
    if (shoot) { shoot.hidden = false; shoot.disabled = true; }
    const retake = $('#photoRetake');
    if (retake) retake.hidden = true;
    setCamSlot('blocked');
  }

  // 촬영 버튼 영역: 촬영 가능 / 카메라 오류 / 촬영 완료
  function setCamSlot(kind) {
    const shoot = $('#camShoot');
    const retake = $('#photoRetake');
    if (shoot) {
      shoot.hidden = kind === 'captured';
      shoot.disabled = kind !== 'live';
    }
    if (retake) retake.hidden = kind !== 'captured';
  }

  async function startCamera() {
    if (!camSupported()) {
      showCamBlocked(
        '이 브라우저는 카메라를 못 열어요',
        '크롬·사파리 최신 버전에서 https 주소로 열면 바로 찍을 수 있어요. 앨범 사진으로는 인증할 수 없어요.'
      );
      return;
    }
    stopCamera();
    CAM.state = 'starting';
    $('#camBlocked').hidden = true;
    $('#camTip').hidden = true;
    $('#camStage').hidden = false;
    $('#camLoading').hidden = false;
    const preview = $('#photoPreview');
    if (preview) { preview.hidden = true; preview.removeAttribute('src'); }
    const stamp = $('#camStamp');
    if (stamp) stamp.hidden = true;
    setCamSlot('starting');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } },
        audio: false
      });
      CAM.stream = stream;
      const v = $('#camVideo');
      v.srcObject = stream;
      v.muted = true;
      v.setAttribute('playsinline', '');
      v.setAttribute('autoplay', '');
      try { await v.play(); } catch (e) { /* 자동재생이 막혀도 프레임은 잡힌다 */ }
      CAM.state = 'live';
      $('#camLoading').hidden = true;
      setCamSlot('live');
    } catch (err) {
      const name = (err && err.name) || '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        showCamBlocked(
          '카메라 권한이 꺼져 있어요',
          '주소창의 자물쇠(ⓘ) → 카메라 → 허용으로 바꾸고 아래 버튼을 눌러 주세요. 앨범 사진으로는 인증할 수 없어요.'
        );
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        showCamBlocked(
          '카메라를 찾지 못했어요',
          '기기 카메라가 없거나 다른 앱이 쓰고 있어요. 카메라 앱을 닫고 아래 버튼으로 다시 열어 주세요.'
        );
      } else if (name === 'NotReadableError') {
        showCamBlocked(
          '카메라가 다른 앱에서 쓰이고 있어요',
          '카메라·영상통화 앱을 닫고 아래 버튼으로 다시 열어 주세요.'
        );
      } else {
        showCamBlocked(
          '카메라를 열 수 없어요',
          'https 주소인지 확인하고 잠시 뒤 아래 버튼으로 다시 열어 주세요. 앨범 사진 인증은 지원하지 않아요.'
        );
      }
    }
  }

  // 촬영 시각·좌표를 사진 위에 작게 박아 재사용을 어렵게 한다
  function camStampText() {
    const d = new Date();
    const pad = function (n) { return (n < 10 ? '0' : '') + n; };
    const day = d.getFullYear() + '.' + pad(d.getMonth() + 1) + '.' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    if (!state.myLoc) return day;
    return day + ' · ' + state.myLoc.lat.toFixed(4) + ', ' + state.myLoc.lng.toFixed(4);
  }

  // 현재 카메라 프레임을 720px JPEG으로 담는다(촬영 후 카메라는 바로 해제)
  function captureFrame() {
    const v = $('#camVideo');
    if (!v || !v.videoWidth) {
      toast('카메라 화면이 아직 준비되지 않았어요. 잠시 뒤 다시 눌러 주세요');
      return false;
    }
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const scale = Math.min(1, CAM_MAX_SIDE / Math.max(vw, vh));
    const canvas = $('#camCanvas') || document.createElement('canvas');
    canvas.width = Math.round(vw * scale);
    canvas.height = Math.round(vh * scale);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.72);

    state.pendingPhoto = dataUrl;
    CAM.state = 'captured';
    stopCamera(); // 촬영 완료 → 카메라 해제

    const preview = $('#photoPreview');
    preview.src = dataUrl;
    preview.hidden = false;
    $('#camLoading').hidden = true;
    const stamp = $('#camStamp');
    if (stamp) { stamp.textContent = camStampText(); stamp.hidden = false; }
    setCamSlot('captured');
    updateSubmitState();
    return true;
  }

  // 다시 찍기 → 스트림을 새로 열어 재촬영
  function retakePhoto() {
    state.pendingPhoto = '';
    const preview = $('#photoPreview');
    if (preview) { preview.hidden = true; preview.removeAttribute('src'); }
    const stamp = $('#camStamp');
    if (stamp) stamp.hidden = true;
    updateSubmitState();
    startCamera();
  }

  function resetPhotoUI() {
    state.pendingPhoto = '';
    CAM.state = 'idle';
    const preview = $('#photoPreview');
    if (preview) { preview.hidden = true; preview.removeAttribute('src'); }
    $('#camBlocked').hidden = true;
    $('#camStage').hidden = false;
    $('#camLoading').hidden = true;
    $('#camTip').hidden = false;
    const stamp = $('#camStamp');
    if (stamp) stamp.hidden = true;
    setCamSlot('starting');
    updateSubmitState();
  }

  function updateSubmitState() {
    const btn = $('#claimSubmit');
    const note = $('#claimCd');
    const wait = userCooldown();
    if (note) {
      if (wait > 0) {
        note.hidden = false;
        note.textContent = '⏳ 연속 인증 방지 · ' + cdText(wait) + ' 뒤에 다시 인증할 수 있어요';
      } else {
        note.hidden = true;
      }
    }
    if (state.pendingPhoto && wait <= 0) {
      btn.disabled = false;
      const t = state.turfs.get(state.pendingKey);
      btn.textContent = !t ? '인증하고 땅 차지하기' : isMine(t) ? '인증하고 다시 다지기' : '인증하고 뺏어오기';
    } else if (state.pendingPhoto) {
      btn.disabled = true;
      btn.textContent = '⏳ ' + cdText(wait) + ' 뒤 다시 인증';
    } else {
      btn.disabled = true;
      btn.textContent = '촬영하면 인증할 수 있어요';
    }
  }

  function closeClaim() {
    stopCamera(); // 모달을 닫으면 카메라를 반드시 끈다
    CAM.state = 'idle';
    $('#claimModal').hidden = true;
    document.body.style.overflow = '';
    state.pendingKey = null;
    state.pendingPhoto = '';
    const preview = $('#photoPreview');
    if (preview) { preview.hidden = true; preview.removeAttribute('src'); }
  }

  /* ─────────── 인증 저장 ─────────── */
  async function commitClaim(cell, photo, memo) {
    const existing = state.turfs.get(cell.key);
    const mine = existing && existing.owner === state.nick;
    const action = !existing ? 'claim' : mine ? 'defend' : 'steal';
    const nowIso = new Date().toISOString();

    const turf = {
      key: cell.key,
      lat: cell.lat,
      lng: cell.lng,
      owner: state.nick,
      claimedAt: nowIso,
      photo: photo,
      memo: memo || '',
      count: (existing ? (existing.count || 1) : 0) + 1,
      prevOwner: action === 'steal' ? existing.owner : (existing ? existing.prevOwner : null)
    };
    const claim = {
      id: 'c-' + Date.now(),
      turfKey: cell.key,
      nick: state.nick,
      prevOwner: action === 'steal' ? existing.owner : null,
      action: action,
      memo: memo || '',
      photo: photo,
      createdAt: nowIso
    };

    if (LIVE) {
      // 토큰이 만료됐을 수 있으니 쓰기 직전에 세션을 한 번 확인한다
      if (sb) {
        try {
          const res = await sb.auth.getSession();
          if (res && res.data) applySession(res.data.session);
        } catch (e) { /* 세션 확인 실패는 아래 쓰기에서 처리 */ }
      }
      await Promise.all([SB.upsertTurf(turf), SB.insertClaim(claim)]);
    }

    state.turfs.set(cell.key, turf);
    state.claims.unshift(claim);
    state.claims = state.claims.slice(0, 80);
    markClaimTime(nowIso); // 개인 연속 인증 쿨타임 기준
    if (!LIVE) Local.write();

    renderTurfs();
    renderStats();
    renderPanel();
    state.selectedKey = null;
    renderSelection();
    return { action: action, prevOwner: existing ? existing.owner : null };
  }

  async function submitClaim() {
    if (!state.pendingPhoto || !state.pendingKey || !state.nick) return;
    if (AUTH && !state.user) {
      state.pendingPhoto = '';
      closeClaim();
      requireLogin('인증을 올리려면 Google 로그인이 필요해요.');
      return;
    }
    const btn = $('#claimSubmit');
    const key = state.pendingKey;
    const cell = cellFromKey(key);
    const label = btn.textContent;

    // 저장 직전 쿨타임을 한 번 더 본다(모달을 열어둔 사이 시간이 흐를 수 있다)
    const cdNow = cellCooldown(key);
    if (cdNow.remainMs > 0) {
      toast(cdLineText(cdNow));
      return;
    }
    const waitNow = userCooldown();
    if (waitNow > 0) {
      updateSubmitState();
      toast('⏳ 연속 인증 방지 · ' + cdText(waitNow) + ' 뒤 다시 인증할 수 있어요');
      return;
    }

    btn.disabled = true;
    btn.textContent = '위치 확인 중…';

    // 저장 직전 한 번 더: 그새 이동했거나 위치가 없을 수 있다
    const gate = await gateClaim(key);
    if (!gate || state.pendingKey !== key) {
      if (state.pendingKey === key) {
        btn.disabled = false;
        btn.textContent = label;
      }
      return;
    }
    btn.disabled = true;
    btn.textContent = '인증하는 중…';
    claimSaving = true;

    try {
      const result = await commitClaim(cell, state.pendingPhoto, $('#memoInput').value.trim());
      claimSaving = false;
      closeClaim();
      map.flyTo([cell.lat, cell.lng], Math.max(map.getZoom(), 17), { duration: .5 });
      flashCell(key);
      if (result.action === 'steal') {
        showBurst('🔥', result.prevOwner + ' 님의 땅을 뺏었습니다!', '이제 내 땅 ' + myStats().tiles + '칸');
      } else if (result.action === 'defend') {
        showBurst('🛡️', '내 땅을 다시 다졌어요', '점령 시간이 새로워졌습니다');
      } else {
        showBurst('🌱', '새 땅을 차지했어요!', '이제 내 땅 ' + myStats().tiles + '칸');
      }
    } catch (err) {
      toast('저장에 실패했어요. 연결을 확인하고 다시 시도해 주세요.');
      claimSaving = false;
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  /* ─────────── 연출 ─────────── */
  let toastTimer;
  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3200);
  }

  let burstTimer;
  function showBurst(emoji, title, sub) {
    const el = $('#burst');
    $('#burstEmoji').textContent = emoji;
    $('#burstTitle').textContent = title;
    $('#burstSub').textContent = sub || '';
    el.hidden = false;
    el.classList.remove('out');
    clearTimeout(burstTimer);
    burstTimer = setTimeout(function () {
      el.classList.add('out');
      setTimeout(function () { el.hidden = true; }, 300);
    }, 2400);
  }

  /* ─────────── 위치 ─────────── */
  function locate(showFallback) {
    const btn = $('#locateBtn');
    if (!navigator.geolocation) {
      if (showFallback) toast('이 브라우저에서는 위치를 못 써요. 수원역으로 이동했어요.');
      map.flyTo(CFG.DEFAULT_CENTER, CFG.DEFAULT_ZOOM, { duration: .7 });
      return;
    }
    btn.classList.add('is-busy');
    requestPosition().then(function (loc) {
      btn.classList.remove('is-busy');
      map.flyTo([loc.lat, loc.lng], 17, { duration: .8 });
      toast('현재 위치로 왔어요 · 점선 원(' + MAX_DIST + 'm) 안에서만 땅을 차지할 수 있어요');
    }).catch(function () {
      btn.classList.remove('is-busy');
      map.flyTo(CFG.DEFAULT_CENTER, CFG.DEFAULT_ZOOM, { duration: .7 });
      if (showFallback) toast('위치 권한이 없어 기본 위치(수원역)로 왔어요. 위치를 허용해야 땅을 차지할 수 있어요.');
    });
  }

  /* ─────────── Google 로그인 (Supabase Auth) ─────────── */
  const SB_ESM = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

  function nickKeyFor(user) { return user ? NICK_KEY + '.' + user.id : NICK_KEY; }

  function googleName(user) {
    const m = (user && user.user_metadata) || {};
    const raw = m.full_name || m.name || (user && user.email ? String(user.email).split('@')[0] : '');
    return String(raw || '').trim();
  }

  function cleanNick(value) {
    return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 12);
  }

  function createClient() {
    return import(SB_ESM).then(function (mod) {
      return mod.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          flowType: 'pkce'
        }
      });
    });
  }

  async function initAuth() {
    if (!AUTH) { state.authReady = true; updateAuthUI(); return; }

    // Google 로그인을 취소하거나 실패했을 때 돌아오는 주소 정리
    const q = new URLSearchParams(location.search);
    if (q.get('error') || q.get('error_description')) {
      toast('로그인이 취소됐어요. 다시 시도해 주세요');
      try { history.replaceState(null, '', location.origin + location.pathname); } catch (e) { /* 무시 */ }
    }

    try {
      sb = await createClient();
      const res = await sb.auth.getSession();
      applySession(res && res.data ? res.data.session : null);
      sb.auth.onAuthStateChange(function (event, session) {
        if (event === 'INITIAL_SESSION') return;
        applySession(session);
      });
      state.authReady = true;
    } catch (e) {
      // 라이브러리를 못 불러오면 닉네임만으로 계속 쓸 수 있게 둔다
      state.authReady = true;
      state.authError = true;
    }
    updateAuthUI();
  }

  function applySession(session) {
    const user = session ? session.user : null;
    const wasUser = state.user;
    state.user = user || null;
    state.session = session || null; // REST 쓰기 요청에 쓸 액세스 토큰

    if (user) {
      const saved = localStorage.getItem(nickKeyFor(user));
      const name = cleanNick(saved || googleName(user)) || '줍깅이';
      state.nick = name;
      try { localStorage.setItem(nickKeyFor(user), name); } catch (e) { /* 무시 */ }
    } else {
      state.nick = LIVE ? '' : (localStorage.getItem(NICK_KEY) || '');
    }

    updateAuthUI();
    renderStats();
    renderPanel();

    if (user && !wasUser) {
      $('#loginModal').hidden = true;
      document.body.style.overflow = '';
      if (LIVE) refreshFromRemote();
      toast(googleName(user) ? state.nick + ' 님, 로그인 완료' : '로그인 완료 · 땅을 눌러보세요');
    }
    if (!user && wasUser) {
      document.body.style.overflow = '';
    }
  }

  function updateAuthUI() {
    const loginBtn = $('#loginBtn');
    const chip = $('#nickBtn');
    if (!loginBtn || !chip) return;
    const signedIn = Boolean(state.user);

    if (AUTH) {
      loginBtn.hidden = signedIn;
      loginBtn.disabled = Boolean(state.authError);
      const txt = loginBtn.querySelector('.login-txt');
      if (txt) txt.textContent = state.authError ? '로그인 준비 중' : 'Google로 로그인';
      chip.hidden = !signedIn;
    } else {
      loginBtn.hidden = true;
      chip.hidden = false;
    }

    const label = $('#nickLabel');
    if (label) label.textContent = state.user ? state.nick : (AUTH ? '게스트' : (state.nick || '닉네임'));
  }

  // 로그인이 필요한 동작 앞에서 호출. 로그인 모달을 띄우고 true를 돌려준다.
  function requireLogin(message) {
    if (!AUTH || state.user) return false;
    const sub = $('#loginSub');
    if (sub) {
      sub.innerHTML = message || '주운 자리를 내 땅으로 남기려면 이름이 필요해요.<br>Google 계정으로 시작하면 끝.';
    }
    $('#nickModal').hidden = true;
    $('#claimModal').hidden = true;
    document.body.style.overflow = '';
    $('#loginModal').hidden = false;
    document.body.style.overflow = 'hidden';
    return true;
  }

  function closeLogin() {
    $('#loginModal').hidden = true;
    document.body.style.overflow = '';
  }

  // 로그인 버튼의 기본 모습. OAuth로 떠나는 동안만 'Google 여는 중…'으로 바꿔둔다.
  const LOGIN_MODAL_HTML = '<span class="g-mark" aria-hidden="true">G</span> Google로 로그인';
  let signInTimer = null;

  /* OAuth로 떠나기 전 잠가둔 로그인 버튼을 원래 모습으로 되돌린다.
     Google 화면에서 뒤로가기(bfcache 복원)하거나 팝업이 막혀 이동하지 않았을 때
     버튼이 disabled·'Google 여는 중…'으로 굳어 있던 문제를 여기서 푼다. */
  function resetLoginButtons() {
    if (signInTimer) { clearTimeout(signInTimer); signInTimer = null; }
    const modalBtn = $('#loginModalBtn');
    if (modalBtn) {
      modalBtn.disabled = false;
      modalBtn.innerHTML = LOGIN_MODAL_HTML;
    }
    updateAuthUI(); // 상단 로그인 버튼의 표시·활성 상태를 현재 세션 기준으로 다시 계산
  }

  async function signIn() {
    if (!AUTH) { openNick(); return; }
    if (!sb) { toast('로그인 준비 중이에요. 잠시 후 다시 눌러주세요'); return; }
    const btn = $('#loginModalBtn');
    try {
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Google 여는 중…';
      }
      // 화면이 넘어가지 않고 그대로 남으면(팝업 차단·네트워크 지연) 버튼이 굳지 않게 되돌린다
      if (signInTimer) clearTimeout(signInTimer);
      signInTimer = setTimeout(function () {
        signInTimer = null;
        if (!document.hidden) resetLoginButtons();
      }, 12000);
      const res = await sb.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: location.origin + location.pathname,
          queryParams: { prompt: 'select_account' }
        }
      });
      if (res && res.error) throw res.error;
    } catch (e) {
      resetLoginButtons();
      toast('로그인 화면을 열지 못했어요. 잠시 후 다시 시도해 주세요');
    }
  }

  async function signOut() {
    try { if (sb) await sb.auth.signOut(); } catch (e) { /* 무시 */ }
    applySession(null);
    closeLogin();
    closeNick();
    toast('로그아웃했어요. 구경은 계속 할 수 있어요');
  }

  /* ─────────── OAuth에서 돌아왔을 때 복구 ─────────── */
  let resyncBusy = false;

  // 세션을 서버·저장소에서 다시 읽어 화면을 사실대로 맞춘다.
  async function resyncSession() {
    if (!AUTH) return;
    if (!sb) {
      // 라이브러리를 못 불러온 채로 돌아온 경우 한 번 다시 시도
      if (!state.authError) return;
      state.authError = false;
      try {
        sb = await createClient();
        const res = await sb.auth.getSession();
        applySession(res && res.data ? res.data.session : null);
      } catch (e) {
        state.authError = true;
        updateAuthUI();
      }
      return;
    }
    if (resyncBusy) return;
    resyncBusy = true;
    try {
      const res = await sb.auth.getSession();
      applySession(res && res.data ? res.data.session : null);
    } catch (e) { /* 다음 조작·폴링에서 다시 확인 */ }
    resyncBusy = false;
  }

  /* 뒤로가기·앞으로가기(bfcache 복원)로 페이지가 얼어 있던 채 돌아왔을 때
     잠깐 잠갔던 버튼·진행 상태를 모두 풀고 로그인 상태를 다시 확인한다. */
  function recoverAfterReturn(fromCache) {
    resetLoginButtons();
    claimBusy = false;
    const locBtn = $('#locateBtn');
    if (locBtn) locBtn.classList.remove('is-busy');
    if (!$('#claimModal').hidden) updateSubmitState();
    if (state.selectedKey && !$('#cellSheet').hidden) openCell(state.selectedKey);
    document.body.style.overflow =
      ($('#claimModal').hidden && $('#loginModal').hidden && $('#nickModal').hidden) ? '' : 'hidden';
    if (fromCache) resyncSession();
  }

  /* ─────────── 닉네임 ─────────── */
  function openNick() {
    if (requireLogin('프로필을 만들려면 Google 로그인이 필요해요.')) return;

    const line = $('#accountLine');
    if (state.user) {
      line.hidden = false;
      line.innerHTML = '<b>' + esc(state.nick) + '</b> · ' + esc(state.user.email || 'Google 계정');
    } else {
      line.hidden = true;
      line.textContent = '';
    }
    $('#nickKicker').textContent = state.user ? '내 프로필' : '시작하기 전에';
    $('#nickSub').textContent = state.user
      ? '지도에 이 이름이 뜬다. 뺏고 뺏기니 멋있게 지어보자.'
      : '지도에 이 이름이 뜬다. 뺏고 뺏기니 멋있게 지어보자.';
    $('#nickSave').textContent = state.nick ? '이 이름으로 저장' : '이 이름으로 시작하기';
    $('#logoutBtn').hidden = !state.user;
    $('#nickFine').textContent = state.user
      ? 'Google 계정 이름을 기본으로 썼어요. 바꿔도 내 땅 기록은 그대로 남아요.'
      : '닉네임은 이 기기에만 저장되고, 언제든 바꿀 수 있어요.';

    $('#nickInput').value = state.nick || (state.user ? googleName(state.user) : '') || '';
    $('#nickModal').hidden = false;
    document.body.style.overflow = 'hidden';
    setTimeout(function () { $('#nickInput').focus(); }, 120);
  }

  function closeNick() {
    if (!state.nick && !state.user && !AUTH) {
      toast('닉네임을 정해야 시작할 수 있어요');
      return;
    }
    $('#nickModal').hidden = true;
    document.body.style.overflow = '';
  }

  /* ─────────── 닉네임 변경 = 내 땅 이름 옮기기 ─────────── */
  // DB에는 사용자 id 컬럼이 없고 turfs.owner(닉네임 문자열)가 주인을 알아보는 유일한 표시다.
  // 그래서 닉네임을 바꾸면 예전 이름으로 남은 내 땅·기록의 이름도 같이 옮겨 적는다.
  // (스키마는 건드리지 않고, 프론트 상태 + 기존 REST PATCH 범위에서 처리한다.)

  // 화면 상태에서 예전 이름으로 된 내 땅·기록을 새 이름으로 갈아입힌다.
  // 옮긴 땅 key 목록을 돌려준다(서버 PATCH를 그 칸들로만 좁히는 데 쓴다).
  function renameOwn(oldNick, newNick) {
    if (!oldNick || oldNick === newNick) return [];
    const keys = [];
    state.turfs.forEach(function (t) {
      if (t.owner === oldNick) {
        t.owner = newNick;
        keys.push(t.key);
      }
    });
    state.claims.forEach(function (c) {
      if (c.nick === oldNick) c.nick = newNick;
    });
    if (!LIVE) Local.write();
    return keys;
  }

  // 서버 기록의 이름을 PATCH로 바꾸고, 실제로 바뀐 행 수를 돌려준다.
  // keys를 주면 그 칸들로만 좁힌다(같은 닉네임을 쓰는 다른 사람의 칸까지 건드리지 않게).
  async function pushNickRename(table, oldNick, newNick, keys, column) {
    if (!LIVE || !state.session) return 0;
    const parts = [column + '=eq.' + encodeURIComponent(oldNick)];
    if (keys && keys.length && keys.length <= 120) {
      parts.push('key=in.(' + keys.map(function (k) {
        return '%22' + encodeURIComponent(k) + '%22';
      }).join(',') + ')');
    }
    const query = 'select=' + (table === 'turfs' ? 'key' : 'id') + '&' + parts.join('&');
    const res = await fetch(SB.base() + '/rest/v1/' + table + '?' + query, {
      method: 'PATCH',
      headers: SB.headers({ Prefer: 'return=representation' }),
      body: JSON.stringify(column === 'owner' ? { owner: newNick } : { nick: newNick })
    });
    if (!res.ok) throw new Error(table + ' PATCH ' + res.status);
    const rows = await res.json().catch(function () { return []; });
    return Array.isArray(rows) ? rows.length : 0;
  }

  async function saveNick() {
    if (renameBusy) return;
    if (requireLogin('이름을 저장하려면 Google 로그인이 필요해요.')) return;
    const value = cleanNick($('#nickInput').value);
    if (value.length < 2) {
      toast('닉네임은 두 글자 이상으로 정해주세요');
      return;
    }
    const oldNick = state.nick;
    const isFirst = !oldNick;
    const changed = Boolean(oldNick) && oldNick !== value;

    // ① 화면 속 내 땅부터 새 이름으로: 지도 색·내 땅 칸수·순위·랭킹·피드가 그대로 유지된다
    const localKeys = changed ? renameOwn(oldNick, value) : [];

    state.nick = value;
    try { localStorage.setItem(nickKeyFor(state.user), state.nick); } catch (e) { /* 무시 */ }
    closeNick();
    renderStats();

    if (isFirst && !state.turfs.size) {
      if (!LIVE) seedDemo();
    }
    if (!LIVE && !state.turfs.size) {
      seedDemo();
    }
    renderTurfs();
    renderStats();
    renderPanel();

    if (isFirst) {
      showBurst('🌿', state.nick + ' 님, 출동 준비 완료', '지도를 눌러 첫 땅을 차지해보세요');
      return;
    }
    if (!changed) {
      toast('닉네임을 ' + state.nick + '(으)로 바꿨어요');
      return;
    }

    // ② 서버에 남은 기록도 새 이름으로: 새로고침·다시 접속·다른 기기에서도 내 땅으로 보인다
    if (!LIVE || !state.session) {
      toast('닉네임을 ' + state.nick + '(으)로 바꿨어요 · 내 땅 ' + localKeys.length + '칸도 새 이름으로 옮겼어요');
      return;
    }
    renameBusy = true;
    toast('닉네임을 ' + state.nick + '(으)로 바꾸는 중…');
    try {
      const turfsMoved = await pushNickRename('turfs', oldNick, value, localKeys, 'owner');
      // 인증 기록은 권한이 막혀 있으면 0건으로 넘어간다(화면 기록은 위에서 이미 바뀜)
      let claimsMoved = 0;
      try {
        claimsMoved = await pushNickRename('claims', oldNick, value, null, 'nick');
      } catch (e) { /* 기록 갱신은 건너뛰기 */ }
      toast('닉네임을 ' + state.nick + '(으)로 바꿨어요 · 내 땅 ' + Math.max(turfsMoved, localKeys.length) + '칸' +
        (claimsMoved ? ' · 기록 ' + claimsMoved + '건' : '') + ' 옮김');
    } catch (e) {
      toast('이름은 바꿨지만 서버 기록은 옮기지 못했어요. 새로고침하면 내 땅이 남의 땅처럼 보일 수 있어요');
    } finally {
      renameBusy = false;
      if (LIVE) refreshFromRemote();
    }
  }


  /* ─────────── 이벤트 연결 ─────────── */
  function bindEvents() {
    $('#locateBtn').addEventListener('click', function () { locate(true); });
    const themeBtn = $('#themeMapBtn');
    if (themeBtn) {
      themeBtn.addEventListener('click', function () {
        applyMapMode(isDarkMap() ? 'light' : 'dark', true);
      });
    }

    $$('.tab').forEach(function (btn) {
      btn.addEventListener('click', function () { setTab(btn.getAttribute('data-tab')); });
    });

    // 하단 '내 땅 N칸'을 눌러도 내 땅 목록 탭이 열린다
    $('#myTurfsOpen').addEventListener('click', function () {
      setTab(state.tab === 'mine' ? 'map' : 'mine');
    });

    $('#quickClaim').addEventListener('click', async function () {
      if (requireLogin('인증을 올리려면 Google 로그인이 필요해요.')) return;
      if (!state.nick) { openNick(); return; }
      const wait = userCooldown();
      if (wait > 0) {
        toast('⏳ 연속 인증 방지 · ' + cdText(wait) + ' 뒤 다시 인증할 수 있어요');
        return;
      }
      // 내 GPS 위치의 칸을 바로 집는다 — 위치가 없으면 먼저 받아온다
      const loc = await ensureLocation();
      if (!loc) return;
      openClaim(keyOf(loc.lat, loc.lng));
    });

    $('#sheetScrim').addEventListener('click', closeSheet);
    $('#sheetGrip').addEventListener('click', closeSheet);

    // 실시간 카메라: 촬영 · 다시 찍기 · 권한 거부 후 재시도
    $('#camShoot').addEventListener('click', function () {
      if (CAM.state !== 'live') return;
      captureFrame();
    });
    $('#photoRetake').addEventListener('click', retakePhoto);
    $('#camReopen').addEventListener('click', function () { startCamera(); });

    $('#memoInput').addEventListener('input', function (e) {
      $('#memoCount').textContent = e.target.value.length;
    });

    $('#claimSubmit').addEventListener('click', submitClaim);
    $$('[data-close="claim"]').forEach(function (el) {
      el.addEventListener('click', closeClaim);
    });

    $('#nickBtn').addEventListener('click', openNick);
    $('#loginBtn').addEventListener('click', signIn);
    $('#loginModalBtn').addEventListener('click', signIn);
    $('#logoutBtn').addEventListener('click', signOut);
    $$('[data-close="login"]').forEach(function (el) {
      el.addEventListener('click', closeLogin);
    });
    $('#nickSave').addEventListener('click', saveNick);
    $('#nickInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') saveNick();
    });
    $('#diceBtn').addEventListener('click', function () {
      const pick = NICK_POOL[Math.floor(Math.random() * NICK_POOL.length)];
      $('#nickInput').value = pick;
      $('#nickInput').focus();
    });
    $$('[data-close="nick"]').forEach(function (el) {
      el.addEventListener('click', closeNick);
    });

    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (!$('#loginModal').hidden) closeLogin();
      else if (!$('#claimModal').hidden) closeClaim();
      else if (!$('#nickModal').hidden && (state.nick || state.user)) closeNick();
      else if (!$('#cellSheet').hidden) closeSheet();
      else if (state.tab !== 'map') closePanel();
    });

    window.addEventListener('resize', function () {
      if (map) map.invalidateSize();
    });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && LIVE) refreshFromRemote();
      // 화면을 벗어나면 카메라를 끄고, 촬영 전 상태로 돌아오면 다시 연다
      if (document.hidden) {
        if (!$('#claimModal').hidden) stopCamera();
      } else if (!$('#claimModal').hidden && !state.pendingPhoto && CAM.state !== 'blocked') {
        startCamera();
      }
    });

    // Google 로그인 화면에서 뒤로가기로 돌아오면 페이지가 떠나기 전 상태 그대로 얼어 있다.
    // 떠날 때/돌아올 때 버튼을 원래대로 돌려 '로그인 버튼이 잠긴' 화면이 남지 않게 한다.
    window.addEventListener('pageshow', function (e) {
      recoverAfterReturn(Boolean(e.persisted));
    });
    window.addEventListener('pagehide', function () {
      resetLoginButtons();
    });
  }

  /* ─────────── 실시간 ─────────── */
  function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      if (!document.hidden) refreshFromRemote();
    }, CFG.POLL_MS);
  }

  async function startRealtime() {
    startPolling();
    try {
      if (!sb) sb = await createClient();
      sb.channel('turf-war')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'turfs' }, refreshFromRemote)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'claims' }, refreshFromRemote)
        .subscribe();
      $('#modeText').textContent = '실시간 연결됨 · 같이 뺏고 뺏기';
    } catch (e) {
      $('#modeText').textContent = '실시간 공유 중 · ' + Math.round(CFG.POLL_MS / 1000) + '초마다 새로고침';
    }
  }

  /* ─────────── 홈 화면 앱(PWA) ─────────── */
  // 앱 셸만 캐시하는 서비스 워커를 붙인다. 등록이 실패해도 앱은 평소대로 동작한다.
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost') return;

    const kick = function () {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(function () {
        /* 등록 실패(미리보기 파일·구형 브라우저 등)는 앱 동작에 영향 없음 */
      });
    };

    // load를 기다렸다가 붙이되, 이미 load가 지났거나 이벤트를 놓쳤을 때도
    // 등록이 빠지지 않게 바로 한 번 더 확인한다.
    if (document.readyState === 'complete') kick();
    else window.addEventListener('load', kick, { once: true });

    setTimeout(function () {
      navigator.serviceWorker.getRegistration().then(function (reg) {
        if (!reg) kick();
      }).catch(function () { /* 무시 */ });
    }, 2500);
  }

  /* ─────────── 시작 ─────────── */
  async function init() {
    initMap();
    bindEvents();
    startCooldownTicker();
    registerServiceWorker();

    if (LIVE) {
      document.body.classList.add('is-live');
      $('#modeText').textContent = '실시간 공유 중 · ' + Math.round(CFG.POLL_MS / 1000) + '초마다 새로고침';
    } else {
      $('#modeText').textContent = '로컬 미리보기 모드 · DB 연결 전';
    }

    await initAuth();
    try {
      await loadData();
    } catch (e) {
      toast('DB에 연결하지 못해 미리보기 데이터로 시작할게요');
      seedDemo();
    }

    renderTurfs();
    renderStats();
    renderPanel();

    if (LIVE) startRealtime();

    if (AUTH) {
      // 로그인 전에는 구경만. 로그인하면 닉네임이 없을 때만 이름을 물어본다.
      if (state.user && !state.nick) openNick();
    } else if (!state.nick) {
      openNick();
    } else if (!state.turfs.size) {
      if (!LIVE) seedDemo();
      renderTurfs();
      renderStats();
    }

    // 첫 방문 안내
    setTimeout(function () {
      const hint = $('#hint');
      if (AUTH && !state.user) {
        hint.textContent = '지도는 그냥 구경해도 돼요 · 땅을 누르면 로그인';
        hint.hidden = false;
        setTimeout(function () { hint.hidden = true; }, 4600);
        return;
      }
      if (!state.nick) return;
      hint.hidden = false;
      setTimeout(function () { hint.hidden = true; }, 4200);
    }, 900);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
