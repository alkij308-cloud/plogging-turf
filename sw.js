/* 줍깅 땅따먹기 — sw.js
 *
 * 홈 화면 앱(PWA)으로 설치했을 때 앱 셸(HTML·CSS·JS·아이콘·폰트)만 가볍게 캐시한다.
 * 아래 요청은 fetch에서 아예 가로채지 않고 브라우저가 네트워크로 그대로 보내게 둔다.
 *   - Supabase REST·Realtime·Auth   (supabase.co)
 *   - Google 로그인                  (accounts.google.com 등)
 *   - 지도 타일                      (basemaps.cartocdn.com, tile.openstreetmap.org)
 *   - Leaflet·supabase-js CDN        (unpkg.com, cdn.jsdelivr.net)
 *   - 그 밖의 다른 출처 전부
 *
 * 전략: 같은 출처 GET은 네트워크 우선(항상 최신 코드) → 실패하면 캐시(오프라인).
 *       POST·PATCH 같은 쓰기는 손대지 않는다.
 */

const CACHE = 'jubgging-shell-v2'; // 다크 HUD·네온 맵 배포: 예전 셸 캐시를 버리고 새 CSS/JS를 받게 한다

/* 설치 시 미리 담아둘 앱 셸 */
const SHELL = [
  './',
  './index.html',
  './privacy.html',
  './styles.css',
  './app.js',
  './config.js',
  './manifest.webmanifest',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-maskable-512.png',
  './assets/fonts/PretendardVariable.woff2'
];

const OFFLINE_HTML =
  '<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>줍깅 땅따먹기 · 오프라인</title></head>' +
  '<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0E1F19;color:#D8F5EA;font-family:system-ui,sans-serif;text-align:center;padding:24px">' +
  '<div><p style="font-size:40px;margin:0 0 12px">🍃</p>' +
  '<h1 style="font-size:19px;margin:0 0 8px">지금은 연결이 없어요</h1>' +
  '<p style="font-size:14px;line-height:1.6;opacity:.75;margin:0">인터넷에 연결되면 지도와 땅이 다시 나타나요.</p>' +
  '</div></body></html>';

self.addEventListener('install', function (event) {
  event.waitUntil((async function () {
    const cache = await caches.open(CACHE);
    // 한 파일이 없어도 설치 자체는 실패하지 않게 하나씩 담는다
    await Promise.all(SHELL.map(function (url) {
      return cache.add(new Request(url, { cache: 'reload' })).catch(function () { /* 무시 */ });
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', function (event) {
  event.waitUntil((async function () {
    const keys = await caches.keys();
    await Promise.all(keys.map(function (key) {
      if (key !== CACHE && key.indexOf('jubgging-') === 0) return caches.delete(key);
      return null;
    }));
    await self.clients.claim();
  })());
});

self.addEventListener('message', function (event) {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

/* 캐시에 담아도 되는 응답인지: 같은 출처의 정상 응답만.
   OAuth 콜백(?code=…)처럼 쿼리가 붙은 주소는 캐시하지 않는다. */
function cacheable(req, res) {
  if (!res || !res.ok || res.type !== 'basic') return false;
  if (res.headers.get('cache-control') === 'no-store') return false;
  try { if (new URL(req.url).search) return false; } catch (e) { return false; }
  return true;
}

/* 네트워크 우선 → 실패하면 캐시. 캐시가 있으면 4초 뒤엔 캐시로 먼저 응답한다. */
async function networkFirst(req, fallbackUrl) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(req, { ignoreSearch: true });

  const network = fetch(req).then(function (res) {
    if (cacheable(req, res)) cache.put(req, res.clone()).catch(function () { /* 무시 */ });
    return res;
  }).catch(function () { return null; });

  if (!cached) {
    const res = await network;
    if (res) return res;
    if (fallbackUrl) {
      const shell = await cache.match(fallbackUrl);
      if (shell) return shell;
    }
    return new Response(OFFLINE_HTML, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' }
    });
  }

  const timeout = new Promise(function (resolve) { setTimeout(resolve, 4000); });
  const first = await Promise.race([network, timeout]);
  return first || cached;
}

self.addEventListener('fetch', function (event) {
  const req = event.request;

  // 쓰기·수정 요청은 그대로 네트워크로 (땅 점령, 인증 기록 등)
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (e) { return; }

  // 지도 타일은 항상 네트워크로 통과 (다크 Carto · 밝은 Carto/OSM 둘 다)
  if (/(^|\.)basemaps\.cartocdn\.com$|(^|\.)openstreetmap\.org$/.test(url.hostname)) return;

  // 다른 출처 — Supabase, Google OAuth, CDN 등은 가로채지 않는다
  if (url.origin !== self.location.origin) return;

  // 같은 출처라도 API 경로는 통과
  if (/^\/(rest|auth|realtime|storage)\//.test(url.pathname)) return;

  if (req.mode === 'navigate') {
    // 화면 이동은 항상 네트워크 우선. OAuth 콜백(?code=…)처럼 쿼리가 붙은 주소는 캐시하지 않는다.
    event.respondWith(networkFirst(req, './index.html'));
    return;
  }

  if (req.headers.has('range')) return; // 동영상 등 부분 요청 통과

  event.respondWith(networkFirst(req));
});
