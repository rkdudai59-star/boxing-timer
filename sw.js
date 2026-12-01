// 재배포할 때마다 VERSION을 올린다 (app.js의 APP_VERSION과 같게).
// sw.js 내용이 바뀌면 브라우저가 새 서비스 워커를 설치하고, 이전 버전 캐시는 activate에서 지운다.
const VERSION = '1.2.1';
const CACHE = `boxing-timer-${VERSION}`;
const ASSETS = [
  './', './index.html', './style.css', './app.js', './manifest.webmanifest',
  './icon.svg', './icon-180.png', './icon-192.png', './icon-512.png',
  // 오프라인에서도 종소리와 영어 음성이 나오도록 미리 받아 둔다 (약 720KB)
  './sounds/bell.m4a', './sounds/voice/next_round.mp3', './sounds/voice/final_round.mp3',
  ...Array.from({ length: 12 }, (_, i) => `./sounds/voice/round${i + 1}.mp3`),
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('boxing-timer-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 네트워크 우선(HTTP 캐시도 재검증), 실패하면 캐시: 온라인이면 항상 최신, 오프라인에서도 열린다
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(req, { cache: 'no-cache' });
      if (res.ok) {
        const copy = res.clone();
        e.waitUntil(caches.open(CACHE).then(c => c.put(req, copy)));
      }
      return res;
    } catch {
      return (await caches.match(req, { ignoreSearch: true }))
        || (req.mode === 'navigate' ? caches.match('./index.html') : Response.error());
    }
  })());
});
