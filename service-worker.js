// ============================================
// MoPai 墨排 — Service Worker (PWA 离线支持)
// ============================================

const CACHE_NAME = 'mopai-v28';
const ASSET_VER = '20261225a';
const STATIC_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  `./css/styles.css?v=${ASSET_VER}`,
  `./js/themes.js?v=${ASSET_VER}`,
  `./js/ai-client.js?v=${ASSET_VER}`,
  `./js/humanizer.js?v=${ASSET_VER}`,
  `./js/docs-store.js?v=${ASSET_VER}`,
  `./js/templates.js?v=${ASSET_VER}`,
  `./js/media-store.js?v=${ASSET_VER}`,
  `./js/xhs-cards.js?v=${ASSET_VER}`,
  `./js/publish-utils.js?v=${ASSET_VER}`,
  `./js/app.js?v=${ASSET_VER}`,
  `./js/sw-register.js?v=${ASSET_VER}`,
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

// 请求拦截（所有 event.waitUntil 均在同步回调阶段注册，避免响应结算后触发 InvalidStateError）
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
    let finishBg;
    const bgWork = new Promise((resolve) => { finishBg = resolve; });
    event.waitUntil(bgWork);
    event.respondWith(
      fetch(req).then((response) => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME)
            .then((cache) => cache.put('./index.html', clone))
            .catch(() => {})
            .finally(finishBg);
        } else {
          finishBg();
        }
        return response;
      }).catch(() => {
        finishBg();
        return caches.match('./index.html').then((cached) => cached || offlineResponse());
      })
    );
    return;
  }

  // CDN 资源（严格按 origin 匹配，SWR 后台更新在同步阶段注册 waitUntil）
  if (CDN_ORIGINS.has(url.origin)) {
    const revalidate = caches.open(CACHE_NAME).then((cache) =>
      fetch(req).then((response) => {
        if (response.ok) {
          return cache.put(req, response.clone()).then(() => response).catch(() => response);
        }
        return response;
      }).catch(() => null)
    );
    event.waitUntil(revalidate);
    event.respondWith(
      caches.open(CACHE_NAME)
        .then((cache) => cache.match(req))
        .then((cached) => cached || revalidate.then((net) => net || offlineResponse()))
    );
    return;
  }

  // 其他跨源请求不拦截、不缓存（避免缓存第三方图片/API 与无限膨胀）
  if (!isSameOrigin) return;

  // 仅对同源静态资源启用缓存
  if (url.pathname !== '/' && !STATIC_EXT_RE.test(url.pathname)) return;

  const revalidate = caches.open(CACHE_NAME).then((cache) =>
    fetch(req).then((response) => {
      if (response.ok) {
        return cache.put(req, response.clone()).then(() => response).catch(() => response);
      }
      return response;
    }).catch(() => null)
  );
  event.waitUntil(revalidate);
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const exactCached = await cache.match(req);
      if (exactCached) return exactCached;
      const net = await revalidate;
      if (net) return net;
      const fallback = await cache.match(req, { ignoreSearch: true });
      return fallback || offlineResponse();
    })
  );
});
