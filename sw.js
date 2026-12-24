// 把 App 畫面存在手機裡，打開很快、沒網路也能開。
// 每一版整套存好才換上，新舊檔案不會混在一起；換版要改 CACHE（跟 app.js 的 VER 一樣）。
const CACHE = 'jizhang-v1.14.1';
const SHELL = ['./', 'index.html', 'app.js', 'style.css', 'vendor/anthropic.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', 'fonts/num-400.woff2', 'fonts/num-600.woff2'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.all(SHELL.map(async f => {
      const r = await fetch(`${f}?v=${CACHE}`, { cache: 'reload' }); // 一定跟網站拿，不用瀏覽器暫存的舊檔
      if (!r.ok) throw new Error(f + ' ' + r.status);
      await c.put(f, r);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const old = (await caches.keys()).filter(k => k.startsWith('jizhang-') && k !== CACHE);
    await Promise.all(old.map(k => caches.delete(k)));
    await self.clients.claim();
    // 1.7.1 以前的畫面不會自己換新，幫它重開一次（只在首頁、看帳）
    if (old.some(k => /^jizhang-v1\.([0-6]\.|7\.[01]$)/.test(k))) {
      for (const w of await self.clients.matchAll({ type: 'window' })) {
        if (['', '#home', '#books'].includes(new URL(w.url).hash)) w.navigate(w.url).catch(() => {});
      }
    }
  })());
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // Claude、Google 不經過這裡
  e.respondWith(caches.open(CACHE).then(async c => (await c.match(e.request, { ignoreSearch: true })) || fetch(e.request)));
});
