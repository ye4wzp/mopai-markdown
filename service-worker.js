// ============================================
// MoPai 墨排 — Service Worker (PWA 离线支持)
// ============================================

const CACHE_NAME = 'mopai-v27';
const STATIC_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './css/styles.css',
  './js/themes.js',
  './js/ai-client.js',
  './js/humanizer.js',
  './js/docs-store.js',
  './js/templates.js',
  './js/media-store.js',
  './js/xhs-cards.js',
  './js/publish-utils.js',
  './js/app.js',
  './js/sw-register.js',
];

const STATIC_EXT_RE = /\.(?:html|css|js|mjs|json|png|jpg|jpeg|gif|webp|svg|ico|woff|woff2|webmanifest)$/i;
const CDN_ORIGINS = new Set(['https://cdn.jsdelivr.net']);

const offlineResponse = () => new Response('Offline', { status: 503, statusText: 'Service Unavailable' });

// 安装：缓存静态资源
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

// 激活：清除旧缓存并接管页面
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

function safeCachePut(event, cache, key, response) {
  event.waitUntil(cache.put(key, response).catch(() => {}));
}

// 请求拦截
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch { return; }
  const isSameOrigin = url.origin === self.location.origin;

  // 动态内容直连网络：外部注入的草稿（?load=，no-store）与同源素材目录
  if (req.cache === 'no-store' || req.cache === 'reload' || (isSameOrigin && url.pathname.includes('/article-assets/'))) {
    event.respondWith(fetch(req).catch(offlineResponse));
    return;
  }

  // HTML 导航：network-first；统一以 ./index.html 为缓存键，避免把 ?load= 查询参数持久化进 Cache Storage
  if (req.mode === 'navigate' && isSameOrigin) {
    event.respondWith(
      fetch(req).then((response) => {
        if (response.ok) {
          const clone = response.clone();
          event.waitUntil(
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', clone)).catch(() => {})
          );
        }
        return response;
      }).catch(() =>
        caches.match('./index.html').then((cached) => cached || offlineResponse())
      )
    );
    return;
  }

  // CDN 资源（严格按 origin 匹配，防止 cdn.jsdelivr.net.evil.com 前缀绕过）
  if (CDN_ORIGINS.has(url.origin)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req);
        const fetched = fetch(req).then((response) => {
          if (response.ok) safeCachePut(event, cache, req, response.clone());
          return response;
        }).catch(() => null);
        return cached || (await fetched) || offlineResponse();
      })
    );
    return;
  }

  // 其他跨源请求不拦截、不缓存（避免缓存第三方图片/API 与无限膨胀）
  if (!isSameOrigin) return;

  // 仅对同源静态资源启用缓存
  if (url.pathname !== '/' && !STATIC_EXT_RE.test(url.pathname)) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const exactCached = await cache.match(req);
      const fetched = fetch(req).then((response) => {
        if (response.ok) safeCachePut(event, cache, req, response.clone());
        return response;
      }).catch(() => null);
      if (exactCached) return exactCached;
      const net = await fetched;
      if (net) return net;
      const fallback = await cache.match(req, { ignoreSearch: true });
      return fallback || offlineResponse();
    })
  );
});
