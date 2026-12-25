// ============================================
// MoPai 墨排 — 多图床聚合 + IndexedDB 本地图库
// 零依赖原生实现：IndexedDB 大容量持久化 + Canvas 智能压缩 + 多图床统一路由
// ============================================
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MoPaiMedia = factory();
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const DB_NAME = 'mopai-media-db';
  const DB_VERSION = 1;
  const STORE_NAME = 'images';
  const CONFIG_KEY = 'md-converter-media-config';
  const LEGACY_STORE_KEY = 'md-converter-image-store';

  const PROVIDERS = {
    local: {
      id: 'local',
      name: '本地图库 (IndexedDB)',
      desc: '百 MB 级本地大容量存储，离线可用、零外传，适合快速写作与本地存档',
    },
    github: {
      id: 'github',
      name: 'GitHub + CDN',
      desc: '直传个人 GitHub 仓库，自动生成 jsDelivr / 自定义加速域名永久外链',
    },
    smms: {
      id: 'smms',
      name: 'SM.MS 图床',
      desc: '老牌公共图床，使用个人 API Token 认证上传',
    },
    custom: {
      id: 'custom',
      name: '自定义上传接口',
      desc: '兼容 PicGo / Lsky Pro / EasyImage / 自建 Cloudflare Worker 等 HTTP 上传 API',
    },
  };

  function getDefaultConfig() {
    return {
      provider: 'local',
      compress: true,
      maxWidth: 1600,
      quality: 0.85,
      github: {
        owner: '',
        repo: '',
        branch: 'main',
        path: 'images',
        token: '',
        cdnType: 'jsdelivr', // 'jsdelivr' | 'raw' | 'custom'
        customDomain: '',
      },
      smms: {
        token: '',
      },
      custom: {
        endpoint: '',
        fieldName: 'file',
        headersText: '',
        responsePath: 'data.url',
        urlPrefix: '',
      },
    };
  }

  function isLoopbackHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  }

  function scrubUrlSecrets(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      u.username = '';
      u.password = '';
      u.search = '';
      return u.toString().replace(/\/+$/, s.endsWith('/') ? '/' : '');
    } catch {
      return '';
    }
  }

  function assertSafeHttpUrl(raw, { allowLoopbackHttp = true, label = 'URL' } = {}) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch {
      throw new Error(`${label} 格式无效，请填写完整的 https:// 地址`);
    }
    if (u.protocol === 'https:') return u;
    if (u.protocol === 'http:' && allowLoopbackHttp && isLoopbackHost(u.hostname)) return u;
    throw new Error(`${label} 仅允许使用 https:// 协议（本机调试除外）`);
  }

  function mergeConfig(raw) {
    const def = getDefaultConfig();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return def;
    const prov = typeof raw.provider === 'string' && Object.prototype.hasOwnProperty.call(PROVIDERS, raw.provider)
      ? raw.provider
      : def.provider;
    return {
      provider: prov,
      compress: raw.compress !== false,
      maxWidth: Number(raw.maxWidth) >= 400 ? Number(raw.maxWidth) : def.maxWidth,
      quality: Number(raw.quality) > 0.2 && Number(raw.quality) <= 1 ? Number(raw.quality) : def.quality,
      github: { ...def.github, ...(raw.github && typeof raw.github === 'object' && !Array.isArray(raw.github) ? raw.github : {}) },
      smms: { ...def.smms, ...(raw.smms && typeof raw.smms === 'object' && !Array.isArray(raw.smms) ? raw.smms : {}) },
      custom: { ...def.custom, ...(raw.custom && typeof raw.custom === 'object' && !Array.isArray(raw.custom) ? raw.custom : {}) },
    };
  }

  function stripConfigSecrets(cfg) {
    const clean = mergeConfig(cfg);
    return {
      ...clean,
      github: { ...clean.github, token: '', customDomain: scrubUrlSecrets(clean.github.customDomain) },
      smms: { ...clean.smms, token: '' },
      custom: {
        ...clean.custom,
        endpoint: scrubUrlSecrets(clean.custom.endpoint),
        urlPrefix: scrubUrlSecrets(clean.custom.urlPrefix),
        headersText: '',
      },
    };
  }

  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  // 按点路径从 JSON 中读取值（如 "data.url" 或 "data.links.0.url"）
  function extractByPath(obj, pathStr) {
    if (!obj || !pathStr) return '';
    const parts = String(pathStr).trim().split('.').filter(Boolean);
    let cur = obj;
    for (const part of parts) {
      if (FORBIDDEN_KEYS.has(part)) return '';
      if (cur == null || typeof cur !== 'object') return '';
      if (!Object.prototype.hasOwnProperty.call(cur, part)) return '';
      cur = cur[part];
    }
    return typeof cur === 'string' ? cur.trim() : '';
  }

  // 解析多行 "Key: Value" 自定义请求头
  function parseHeadersText(text) {
    const headers = {};
    for (const rawLine of String(text || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      const lower = k.toLowerCase();
      if (!k || !v || FORBIDDEN_KEYS.has(k) || lower === 'content-type') continue;
      headers[k] = v;
    }
    return headers;
  }

  const ALLOWED_RASTER_MIMES = new Set([
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'image/bmp',
  ]);

  function sanitizeFilename(name, mime) {
    const safeMime = ALLOWED_RASTER_MIMES.has(mime) ? mime : 'image/png';
    const ext = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/gif': 'gif',
      'image/webp': 'webp',
      'image/bmp': 'bmp',
    }[safeMime] || 'png';
    const base = String(name || 'image').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'image';
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
    const rand = Math.random().toString(36).slice(2, 6);
    return `${stamp}-${base}-${rand}.${ext}`;
  }

  function validateGithubSegment(val, label) {
    const s = String(val || '').trim();
    if (!s || s === '.' || s === '..' || !/^[A-Za-z0-9._-]+$/.test(s)) {
      throw new Error(`GitHub ${label} 格式非法`);
    }
    return s;
  }

  function sanitizeGithubDir(rawPath) {
    const parts = String(rawPath || '').trim().split('/').filter(Boolean);
    for (const seg of parts) {
      if (seg === '.' || seg === '..' || seg === '.git' || seg === '.github') {
        throw new Error(`GitHub 存储目录包含不允许的路径段：${seg}`);
      }
      if (!/^[A-Za-z0-9._-]+$/.test(seg)) {
        throw new Error(`GitHub 存储目录包含非法字符：${seg}`);
      }
    }
    return parts.join('/');
  }

  function buildGithubUrl(gh, filePath) {
    const cleanPath = String(filePath || '').replace(/^\/+/, '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
    const branch = ((gh.branch || 'main').trim() || 'main').split('/').map(encodeURIComponent).join('/');
    const owner = encodeURIComponent(String(gh.owner || '').trim());
    const repo = encodeURIComponent(String(gh.repo || '').trim());
    if (gh.cdnType === 'custom' && gh.customDomain) {
      const domain = String(gh.customDomain).trim().replace(/\/+$/, '');
      assertSafeHttpUrl(domain, { allowLoopbackHttp: true, label: '自定义 CDN 域名' });
      return `${domain}/${cleanPath}`;
    }
    if (gh.cdnType === 'raw') {
      return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${cleanPath}`;
    }
    return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${cleanPath}`;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function estimateDataUrlBytes(dataUrl) {
    const idx = String(dataUrl || '').indexOf(',');
    if (idx === -1) return 0;
    const b64 = dataUrl.slice(idx + 1);
    return Math.floor((b64.length * 3) / 4);
  }

  // ─── IndexedDB 封装（带无 IDB 环境内存兜底） ───
  let dbPromise = null;
  const memoryFallback = new Map();

  function hasIndexedDB() {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  }

  function openDb() {
    if (!hasIndexedDB()) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
            store.createIndex('createdAt', 'createdAt', { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onclose = () => { dbPromise = null; };
          db.onversionchange = () => {
            try { db.close(); } catch {}
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => { dbPromise = null; resolve(null); };
        req.onblocked = () => { dbPromise = null; resolve(null); };
      } catch {
        dbPromise = null;
        resolve(null);
      }
    });
    return dbPromise;
  }

  async function putLocalImage(record) {
    const item = {
      id: record.id,
      name: record.name || '图片',
      mime: record.mime || 'image/png',
      dataUrl: record.dataUrl,
      size: record.size || estimateDataUrlBytes(record.dataUrl),
      createdAt: record.createdAt || Date.now(),
    };
    if (!hasIndexedDB()) {
      memoryFallback.set(item.id, item);
      return item;
    }
    const db = await openDb();
    if (!db) throw new Error('无法打开本地图库 (IndexedDB)');
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(item);
        tx.oncomplete = () => {
          memoryFallback.set(item.id, item);
          resolve(item);
        };
        tx.onerror = () => reject(tx.error || new Error('IndexedDB 写入失败'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB 写入事务中止'));
      } catch (err) {
        if (err && err.name === 'InvalidStateError') dbPromise = null;
        reject(err);
      }
    });
  }

  const IMAGE_PLACEHOLDER_RE = /img:([A-Za-z0-9_-]+)/g;
  const IMAGE_ID_RE = /^[A-Za-z0-9_-]+$/;
  const RASTER_DATA_URL_RE = /^data:image\/(png|jpe?g|gif|webp|bmp);base64,[A-Za-z0-9+/=\r\n]+$/i;

  function extractImageIds(text) {
    const ids = new Set();
    if (!text) return ids;
    for (const m of String(text).matchAll(IMAGE_PLACEHOLDER_RE)) {
      if (m[1]) ids.add(m[1]);
    }
    return ids;
  }

  function collectUsedImageIds({ texts = [], docs = [], history = [] } = {}) {
    const used = new Set();
    const addFrom = (text) => {
      if (!text) return;
      for (const m of String(text).matchAll(IMAGE_PLACEHOLDER_RE)) {
        if (m[1]) used.add(m[1]);
      }
    };
    if (Array.isArray(texts)) texts.forEach(addFrom);
    if (Array.isArray(docs)) docs.forEach((doc) => addFrom(doc && doc.content));
    if (Array.isArray(history)) history.forEach((item) => addFrom(item && item.content));
    return used;
  }

  function normalizeLocalImageRecord(record, fallbackNow = Date.now()) {
    if (!record || typeof record !== 'object') return null;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const dataUrl = typeof record.dataUrl === 'string' ? record.dataUrl.trim() : '';
    if (!IMAGE_ID_RE.test(id) || !RASTER_DATA_URL_RE.test(dataUrl)) {
      return null;
    }
    const mimeMatch = dataUrl.match(/^data:(image\/[a-z]+);base64,/i);
    const inferredMime = mimeMatch ? mimeMatch[1].toLowerCase().replace('image/jpg', 'image/jpeg') : 'image/png';
    const rawMime = typeof record.mime === 'string' ? record.mime.trim().toLowerCase() : '';
    const mime = ALLOWED_RASTER_MIMES.has(rawMime) ? rawMime : inferredMime;
    const size = Number.isFinite(Number(record.size)) && Number(record.size) > 0
      ? Number(record.size)
      : estimateDataUrlBytes(dataUrl);
    const createdAt = Number.isFinite(Number(record.createdAt)) && Number(record.createdAt) > 0
      ? Number(record.createdAt)
      : fallbackNow;
    return {
      id,
      name: (typeof record.name === 'string' && record.name.trim()) ? record.name.trim() : '图片',
      mime,
      dataUrl,
      size,
      createdAt,
    };
  }

  async function listLocalImages(options = {}) {
    const strict = Boolean(options && options.strict);
    if (!hasIndexedDB()) {
      return [...memoryFallback.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    }
    const db = await openDb();
    if (!db) {
      if (strict) throw new Error('无法打开本地图库 (IndexedDB)');
      return [...memoryFallback.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    }
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => {
          const rows = (req.result || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
          memoryFallback.clear();
          rows.forEach((r) => memoryFallback.set(r.id, r));
          resolve(rows);
        };
        req.onerror = () => {
          if (strict) reject(req.error || new Error('读取本地图库失败'));
          else resolve([...memoryFallback.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)));
        };
        tx.onabort = () => {
          if (strict) reject(tx.error || new Error('读取本地图库事务中止'));
          else resolve([...memoryFallback.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)));
        };
      } catch (err) {
        if (err && err.name === 'InvalidStateError') dbPromise = null;
        if (strict) reject(err);
        else resolve([...memoryFallback.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)));
      }
    });
  }

  async function replaceAllLocalImages(records) {
    if (!Array.isArray(records)) {
      throw new TypeError('records 必须是数组');
    }
    const now = Date.now();
    const byId = new Map();
    for (const raw of records) {
      const item = normalizeLocalImageRecord(raw, now);
      if (!item) continue;
      byId.set(item.id, item);
    }
    const normalized = [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (!hasIndexedDB()) {
      memoryFallback.clear();
      normalized.forEach((item) => memoryFallback.set(item.id, item));
      return normalized;
    }
    const db = await openDb();
    if (!db) {
      throw new Error('无法打开本地图库 (IndexedDB)');
    }
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.clear();
        for (const item of normalized) {
          store.put(item);
        }
        tx.oncomplete = () => {
          memoryFallback.clear();
          normalized.forEach((item) => memoryFallback.set(item.id, item));
          resolve(normalized);
        };
        tx.onerror = () => reject(tx.error || new Error('写入本地图库失败'));
        tx.onabort = () => reject(tx.error || new Error('写入本地图库事务中止'));
      } catch (err) {
        if (err && err.name === 'InvalidStateError') dbPromise = null;
        reject(err);
      }
    });
  }

  async function deleteLocalImage(id) {
    if (!hasIndexedDB()) {
      memoryFallback.delete(id);
      return;
    }
    const db = await openDb();
    if (!db) throw new Error('无法打开本地图库 (IndexedDB)');
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => {
          memoryFallback.delete(id);
          resolve();
        };
        tx.onerror = () => reject(tx.error || new Error('删除本地图片失败'));
        tx.onabort = () => reject(tx.error || new Error('删除本地图片事务中止'));
      } catch (err) {
        if (err && err.name === 'InvalidStateError') dbPromise = null;
        reject(err);
      }
    });
  }

  async function pruneUnusedLocalImages(usedIds) {
    if (!usedIds || typeof usedIds.has !== 'function') {
      throw new TypeError('usedIds 必须是 Set');
    }
    const rows = await listLocalImages({ strict: true });
    const toDelete = rows.filter((row) => !usedIds.has(row.id));
    if (toDelete.length === 0) return { removed: 0, freedBytes: 0 };
    const freedBytes = toDelete.reduce((sum, r) => sum + (r.size || 0), 0);
    if (!hasIndexedDB()) {
      toDelete.forEach((r) => memoryFallback.delete(r.id));
      return { removed: toDelete.length, freedBytes };
    }
    const db = await openDb();
    if (!db) throw new Error('无法打开本地图库 (IndexedDB)');
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        for (const row of toDelete) store.delete(row.id);
        tx.oncomplete = () => {
          toDelete.forEach((r) => memoryFallback.delete(r.id));
          resolve({ removed: toDelete.length, freedBytes });
        };
        tx.onerror = () => reject(tx.error || new Error('清理本地图库失败'));
        tx.onabort = () => reject(tx.error || new Error('清理本地图库事务中止'));
      } catch (err) {
        if (err && err.name === 'InvalidStateError') dbPromise = null;
        reject(err);
      }
    });
  }

  // 自动将旧版 localStorage 中的 Base64 图片迁移进 IndexedDB 并释放 localStorage 配额
  async function migrateFromLegacyLocalStorage() {
    if (typeof localStorage === 'undefined') return [];
    let legacyEntries = [];
    try {
      const raw = localStorage.getItem(LEGACY_STORE_KEY);
      if (!raw) return await listLocalImages();
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) legacyEntries = parsed;
    } catch {
      return await listLocalImages();
    }

    const db = await openDb();
    let migratedCount = 0;
    let hadWriteError = false;
    for (const entry of legacyEntries) {
      if (!Array.isArray(entry) || !entry[0] || !entry[1]) continue;
      const [id, dataUrl] = entry;
      const normalized = normalizeLocalImageRecord({
        id: String(id),
        name: `${String(id)}.png`,
        dataUrl: String(dataUrl),
      });
      if (!normalized) continue;
      try {
        await putLocalImage(normalized);
        migratedCount++;
      } catch (err) {
        hadWriteError = true;
        console.warn('旧图片迁移失败:', id, err);
      }
    }
    // 仅当 IndexedDB 可用且全部有效条目写入成功时才清空旧 localStorage 键，保证不丢图
    if (db && !hadWriteError && (migratedCount > 0 || legacyEntries.length > 0)) {
      try { localStorage.removeItem(LEGACY_STORE_KEY); } catch {}
    }
    return await listLocalImages();
  }

  // ─── 智能图片压缩（保留 GIF 动图与 SVG 矢量图原样） ───
  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => resolve(e.target.result);
      reader.onerror = () => reject(new Error('文件读取失败'));
      reader.readAsDataURL(file);
    });
  }

  function dataUrlToBlob(dataUrl) {
    const [head, body] = String(dataUrl).split(',');
    const mime = head.match(/:([^;]+);/)?.[1] || 'image/png';
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  async function compressImageFile(file, opts = {}) {
    const origDataUrl = await readFileAsDataUrl(file);
    const mime = file.type || 'image/png';
    const origSize = file.size || estimateDataUrlBytes(origDataUrl);
    const enable = opts.compress !== false;
    const maxWidth = Number(opts.maxWidth) || 1600;
    const quality = Number(opts.quality) || 0.85;

    // 跳过 GIF 动图、SVG 以及本就很小的图片（< 150KB）
    if (!enable || mime === 'image/gif' || mime === 'image/svg+xml' || origSize < 150 * 1024 || typeof document === 'undefined') {
      return { blob: file, dataUrl: origDataUrl, mime, size: origSize, compressed: false };
    }

    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (!w || !h) {
            resolve({ blob: file, dataUrl: origDataUrl, mime, size: origSize, compressed: false });
            return;
          }
          if (w > maxWidth) {
            h = Math.round((h * maxWidth) / w);
            w = maxWidth;
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          // JPEG 目标格式需铺白底，防止透明通道变黑
          const targetMime = (mime === 'image/jpeg' || origSize > 1.2 * 1024 * 1024) ? 'image/jpeg' : mime;
          if (targetMime === 'image/jpeg') {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
          }
          ctx.drawImage(img, 0, 0, w, h);
          const outDataUrl = canvas.toDataURL(targetMime, quality);
          const outSize = estimateDataUrlBytes(outDataUrl);
          if (outSize > 0 && outSize < origSize * 0.95) {
            resolve({
              blob: dataUrlToBlob(outDataUrl),
              dataUrl: outDataUrl,
              mime: targetMime,
              size: outSize,
              compressed: true,
            });
          } else {
            resolve({ blob: file, dataUrl: origDataUrl, mime, size: origSize, compressed: false });
          }
        } catch {
          resolve({ blob: file, dataUrl: origDataUrl, mime, size: origSize, compressed: false });
        }
      };
      img.onerror = () => resolve({ blob: file, dataUrl: origDataUrl, mime, size: origSize, compressed: false });
      img.src = origDataUrl;
    });
  }

  // ─── 云图床上传适配器 ───
  async function uploadToGithub(prepared, fileName, gh, fetchImpl = fetch) {
    const token = (gh.token || '').trim();
    const rawOwner = (gh.owner || '').trim();
    const rawRepo = (gh.repo || '').trim();
    if (!rawOwner || !rawRepo || !token) {
      throw new Error('请先完善 GitHub 用户名、仓库名和 Personal Access Token');
    }
    const owner = validateGithubSegment(rawOwner, '用户名');
    const repo = validateGithubSegment(rawRepo, '仓库名');
    const branch = (gh.branch || 'main').trim() || 'main';
    if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..') || branch.startsWith('/') || branch.endsWith('/')) {
      throw new Error('GitHub 分支名格式非法');
    }
    const dir = sanitizeGithubDir(gh.path || 'images');

    const safeName = sanitizeFilename(fileName, prepared.mime);
    const filePath = dir ? `${dir}/${safeName}` : safeName;
    const base64Body = prepared.dataUrl.slice(prepared.dataUrl.indexOf(',') + 1);
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`;

    const resp = await fetchImpl(apiUrl, {
      method: 'PUT',
      credentials: 'omit',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: `chore(mopai): upload ${safeName}`,
        content: base64Body,
        branch,
      }),
    });

    if (!resp.ok) {
      let detail = '';
      try { detail = (await resp.json()).message || ''; } catch {}
      throw new Error(`GitHub 上传失败 (${resp.status})${detail ? '：' + detail : ''}`);
    }

    return buildGithubUrl({ ...gh, owner, repo, branch }, filePath);
  }

  async function uploadToSmms(prepared, fileName, smms, fetchImpl = fetch) {
    const token = (smms.token || '').trim();
    if (!token) throw new Error('SM.MS v2 图床需要先配置 API Token');
    const formData = new FormData();
    formData.append('smfile', prepared.blob, sanitizeFilename(fileName, prepared.mime));
    const resp = await fetchImpl('https://sm.ms/api/v2/upload', {
      method: 'POST',
      credentials: 'omit',
      headers: { Authorization: token },
      body: formData,
    });
    const data = await resp.json();
    const outUrl = (data.success && data.data?.url) ? data.data.url : ((data.code === 'image_repeated' && data.images) ? data.images : '');
    if (outUrl) {
      if (!/^https?:\/\//i.test(outUrl)) throw new Error('SM.MS 返回了非法的图片 URL');
      return outUrl;
    }
    throw new Error(data.message || 'SM.MS 上传失败');
  }

  async function uploadToCustom(prepared, fileName, custom, fetchImpl = fetch) {
    const endpoint = (custom.endpoint || '').trim();
    if (!endpoint) throw new Error('请先填写自定义图床上传地址 (Endpoint)');
    assertSafeHttpUrl(endpoint, { allowLoopbackHttp: true, label: '自定义图床上传地址' });
    const fieldName = (custom.fieldName || 'file').trim() || 'file';
    const headers = parseHeadersText(custom.headersText);
    const formData = new FormData();
    formData.append(fieldName, prepared.blob, sanitizeFilename(fileName, prepared.mime));

    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      credentials: 'omit',
      headers,
      body: formData,
    });
    if (!resp.ok) {
      throw new Error(`自定义图床返回 HTTP ${resp.status}`);
    }
    const contentType = resp.headers?.get?.('content-type') || '';
    let url = '';
    if (contentType.includes('application/json')) {
      const json = await resp.json();
      url = extractByPath(json, custom.responsePath || 'data.url')
        || extractByPath(json, 'url')
        || extractByPath(json, 'data.links.url');
    } else {
      const text = (await resp.text()).trim();
      try {
        const json = JSON.parse(text);
        url = extractByPath(json, custom.responsePath || 'data.url') || extractByPath(json, 'url');
      } catch {
        if (/^https?:\/\//i.test(text)) url = text;
      }
    }
    if (!url) {
      throw new Error(`无法按路径 "${custom.responsePath || 'data.url'}" 从响应中提取图片 URL`);
    }
    if (custom.urlPrefix && !/^https?:\/\//i.test(url)) {
      const prefix = custom.urlPrefix.trim().replace(/\/+$/, '');
      assertSafeHttpUrl(prefix, { allowLoopbackHttp: true, label: '自定义图床 URL 前缀' });
      url = `${prefix}/${url.replace(/^\/+/, '')}`;
    }
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('自定义图床返回的图片 URL 协议非法');
    }
    return url;
  }

  async function uploadImage(file, config, opts = {}) {
    const cfg = mergeConfig(config);
    const prepared = await compressImageFile(file, cfg);
    const fileName = file.name || 'image.png';
    const fetchImpl = opts.fetchImpl || fetch;

    if (cfg.provider === 'local') {
      return { mode: 'local', prepared };
    }
    if (cfg.provider === 'github') {
      const url = await uploadToGithub(prepared, fileName, cfg.github, fetchImpl);
      return { mode: 'remote', provider: 'github', url, prepared };
    }
    if (cfg.provider === 'smms') {
      const url = await uploadToSmms(prepared, fileName, cfg.smms, fetchImpl);
      return { mode: 'remote', provider: 'smms', url, prepared };
    }
    if (cfg.provider === 'custom') {
      const url = await uploadToCustom(prepared, fileName, cfg.custom, fetchImpl);
      return { mode: 'remote', provider: 'custom', url, prepared };
    }
    return { mode: 'local', prepared };
  }

  return {
    CONFIG_KEY,
    PROVIDERS,
    ALLOWED_RASTER_MIMES,
    IMAGE_PLACEHOLDER_RE,
    getDefaultConfig,
    mergeConfig,
    stripConfigSecrets,
    scrubUrlSecrets,
    extractByPath,
    parseHeadersText,
    buildGithubUrl,
    formatBytes,
    estimateDataUrlBytes,
    extractImageIds,
    collectUsedImageIds,
    normalizeLocalImageRecord,
    putLocalImage,
    listLocalImages,
    replaceAllLocalImages,
    deleteLocalImage,
    pruneUnusedLocalImages,
    migrateFromLegacyLocalStorage,
    compressImageFile,
    uploadImage,
  };
});
