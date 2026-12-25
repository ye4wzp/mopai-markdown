// ============================================
// MoPai 墨排 — 零依赖微信公众号草稿箱直发引擎
// 接口链路：stable_token -> media/uploadimg -> material/add_material -> draft/add
// 支持环境变量 WECHAT_APP_ID / WECHAT_APP_SECRET 与 dryRun 本地预检
// ============================================
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { basename, dirname, extname, resolve, sep } from 'node:path';
import { deflateSync } from 'node:zlib';
import { renderMarkdown, stripFrontmatter } from './renderer.mjs';

const WECHAT_API_BASE = 'https://api.weixin.qq.com';
const DEFAULT_FETCH_TIMEOUT_MS = 20000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 3;
const ALLOWED_RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp']);
const ALLOWED_LOCAL_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

const WECHAT_ERROR_HINTS = {
  40001: 'AppSecret 错误或 access_token 无效，请核对 WECHAT_APP_ID 与 WECHAT_APP_SECRET',
  40007: '无效的媒体文件 ID (thumb_media_id)，封面必须通过永久素材接口上传',
  40013: '无效的 AppID，请检查 WECHAT_APP_ID 是否拼写正确',
  40125: 'AppSecret 无效，请在公众号后台重新核对开发者密码',
  40164: '当前出口 IP 未加入公众号 IP 白名单，请在「微信公众平台 -> 设置与开发 -> 安全中心 -> IP白名单」添加本机公网 IP',
  42001: 'access_token 已过期，请重试以自动刷新',
  45001: '多媒体文件大小超过限制（正文图 <= 1MB，封面图 <= 10MB）',
  45002: '文章内容超过微信字数/大小限制（正文需小于 1MB 且少于 2 万字符）',
  45003: '标题字段超过微信长度限制（不超过 32 字）',
  45004: '摘要字段超过微信长度限制（不超过 120 字）',
  45009: '接口调用超过当日频次限制，请明日再试',
  45166: '正文内容不合法（可能包含无效字符或超长 HTML），建议使用 --simple 精简样式',
  48001: '当前公众号账号暂无该 API 权限，请检查公众号类型与接口权限设置',
  88000: '当前公众号无留言权限，请移除 --comment / needOpenComment 选项后重试',
};

function redactSecretText(str) {
  return String(str || '').replace(/access_token=[^&\s]+/gi, 'access_token=REDACTED');
}

function scrubUrlForLog(raw) {
  try {
    const u = new URL(String(raw || ''));
    u.username = '';
    u.password = '';
    u.search = '';
    return u.toString();
  } catch {
    return String(raw || '').split('?')[0];
  }
}

function sliceCodePoints(str, max) {
  const chars = Array.from(String(str || ''));
  return {
    text: chars.length > max ? chars.slice(0, max).join('') : String(str || ''),
    length: chars.length,
    truncated: chars.length > max,
  };
}

function isWechatHostedImage(src) {
  if (!/^https?:\/\//i.test(String(src || ''))) return false;
  try {
    const host = new URL(src).hostname.toLowerCase();
    return host === 'mmbiz.qpic.cn' || host.endsWith('.mmbiz.qpic.cn') || host === 'mmbiz.qlogo.cn' || host.endsWith('.mmbiz.qlogo.cn');
  } catch {
    return false;
  }
}

function isPrivateOrReservedIpv4Octets(p) {
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT 100.64.0.0/10
  if (p[0] === 169 && p[1] === 254) return true; // link-local / cloud metadata
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true; // RFC 1918
  if (p[0] === 192 && p[1] === 0 && p[2] === 0) return true; // 192.0.0.0/24 IETF
  if (p[0] === 192 && p[1] === 0 && p[2] === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (p[0] === 192 && p[1] === 88 && p[2] === 99) return true; // 192.88.99.0/24 6to4 relay
  if (p[0] === 192 && p[1] === 168) return true; // RFC 1918
  if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true; // 198.18.0.0/15 benchmarking / FakeIP
  if (p[0] === 198 && p[1] === 51 && p[2] === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (p[0] === 203 && p[1] === 0 && p[2] === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (p[0] >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function parseIpv6Groups(raw) {
  let addr = raw;
  const lastColon = addr.lastIndexOf(':');
  let tailGroups = [];
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4Part = addr.slice(lastColon + 1);
    if (isIP(v4Part) !== 4) return null;
    const o = v4Part.split('.').map(Number);
    tailGroups = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    addr = addr.slice(0, lastColon);
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part) => (part ? part.split(':').map((h) => parseInt(h, 16)) : []);
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if ([...left, ...right].some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length + tailGroups.length);
    if (missing < 0) return null;
    return [...left, ...Array(missing).fill(0), ...right, ...tailGroups];
  }
  const all = [...left, ...tailGroups];
  return all.length === 8 ? all : null;
}

export function isPrivateOrReservedIp(ip) {
  let addr = String(ip || '').trim().toLowerCase();
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  if (!addr || addr.includes('%')) return true; // reject empty or IPv6 zone ID
  const kind = isIP(addr);
  if (kind === 4) {
    return isPrivateOrReservedIpv4Octets(addr.split('.').map(Number));
  }
  if (kind === 6) {
    const g = parseIpv6Groups(addr);
    if (!g) return true;
    if (g.every((x) => x === 0)) return true; // :: unspecified
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1 loopback
    const first5Zero = g.slice(0, 5).every((x) => x === 0);
    // IPv4-mapped ::ffff:0:0/96（点分十进制与 RFC 5952 十六进制）及 IPv4-translated ::ffff:0:0:0/96
    if ((first5Zero && g[5] === 0xffff) || (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0)) {
      return isPrivateOrReservedIpv4Octets([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
    }
    // Deprecated IPv4-compatible ::/96
    if (first5Zero && g[5] === 0) {
      return isPrivateOrReservedIpv4Octets([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
    }
    // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && (g[2] === 1 || (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0))) {
      return true;
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // Discard 100::/64
    if (g[0] === 0x2001 && (g[1] === 0 || (g[1] === 2 && g[2] === 0) || g[1] === 0x0db8 || (g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020)) return true;
    if (g[0] === 0x2002) {
      return isPrivateOrReservedIpv4Octets([g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff]); // 6to4
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((g[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
    return false;
  }
  return true;
}

function detectRasterImageMime(buffer) {
  if (!buffer || buffer.length < 4) return null;
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
      buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 6 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38 &&
      (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61) return 'image/gif';
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp';
  if (buffer.length >= 12 && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
      buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return 'image/webp';
  return null;
}

async function assertPublicRemoteUrl(rawUrl, { checkDns = true } = {}) {
  let u;
  try { u = new URL(rawUrl); } catch { throw new Error('远程图片 URL 格式无效'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`不允许的远程图片协议: ${u.protocol}`);
  }
  const rawHost = u.hostname.toLowerCase();
  const bareHost = (rawHost.startsWith('[') && rawHost.endsWith(']')) ? rawHost.slice(1, -1) : rawHost;
  const trimmedHost = bareHost.replace(/\.+$/, '');
  if (!trimmedHost || trimmedHost === 'localhost' || trimmedHost.endsWith('.localhost') || trimmedHost.includes('%')) {
    throw new Error(`拒绝访问本地地址: ${rawHost}`);
  }
  const ipKind = isIP(bareHost);
  if (ipKind) {
    if (isPrivateOrReservedIp(bareHost)) throw new Error(`拒绝访问内网/保留 IP: ${bareHost}`);
    return { url: u, pinnedRecords: [{ address: bareHost, family: ipKind }] };
  }
  if (checkDns) {
    const records = await lookup(trimmedHost, { all: true });
    if (!records.length) throw new Error(`无法解析图片域名: ${trimmedHost}`);
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new Error(`拒绝访问解析到内网/保留 IP 的域名: ${trimmedHost}`);
      }
    }
    return { url: u, pinnedRecords: records.map((r) => ({ address: r.address, family: r.family })) };
  }
  return { url: u, pinnedRecords: null };
}

function fetchPinnedRemoteImage(urlObj, pinnedRecords, timeoutMs) {
  return new Promise((resolveReq, rejectReq) => {
    const mod = urlObj.protocol === 'https:' ? https : http;
    const rawHost = urlObj.hostname;
    const bareHost = (rawHost.startsWith('[') && rawHost.endsWith(']')) ? rawHost.slice(1, -1) : rawHost;
    const req = mod.request({
      protocol: urlObj.protocol,
      hostname: bareHost,
      port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
      path: urlObj.pathname + urlObj.search,
      method: 'GET',
      headers: { Host: urlObj.host, Accept: 'image/png,image/jpeg,image/gif,image/webp,image/bmp,*/*;q=0.1' },
      servername: isIP(bareHost) ? undefined : bareHost,
      lookup: pinnedRecords
        ? (_host, opts, cb) => {
            const callback = typeof opts === 'function' ? opts : cb;
            if (opts && typeof opts === 'object' && opts.all) {
              callback(null, pinnedRecords);
            } else {
              const chosen = (opts && typeof opts === 'object' && opts.family)
                ? (pinnedRecords.find((r) => r.family === opts.family) || pinnedRecords[0])
                : pinnedRecords[0];
              callback(null, chosen.address, chosen.family);
            }
          }
        : undefined,
    }, (res) => {
      const status = res.statusCode || 0;
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(', '));
        else if (v !== undefined) headers.set(k, String(v));
      }
      if (status >= 300 && status < 400) {
        res.resume();
        resolveReq({ status, ok: false, headers, buffer: Buffer.alloc(0) });
        return;
      }
      const contentLen = Number(headers.get('content-length') || 0);
      if (contentLen > MAX_IMAGE_BYTES) {
        res.destroy();
        rejectReq(new Error(`远程图片体积超过 10 MB 上限: ${scrubUrlForLog(urlObj.toString())}`));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_IMAGE_BYTES) {
          res.destroy();
          rejectReq(new Error(`远程图片体积超过 10 MB 上限: ${scrubUrlForLog(urlObj.toString())}`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolveReq({ status, ok: status >= 200 && status < 300, headers, buffer: Buffer.concat(chunks) });
      });
      res.on('error', (err) => rejectReq(new Error(`网络请求失败: ${redactSecretText(err?.message || err)}`)));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
    });
    req.on('error', (err) => rejectReq(new Error(`网络请求失败: ${redactSecretText(err?.message || err)}`)));
    req.end();
  });
}

async function readBoundedResponseBuffer(resp, urlForLog) {
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += buf.length;
        if (total > MAX_IMAGE_BYTES) {
          try { await reader.cancel(); } catch {}
          throw new Error(`远程图片体积超过 10 MB 上限: ${urlForLog}`);
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks);
  }
  const arrayBuf = await resp.arrayBuffer();
  if (arrayBuf.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(`远程图片体积超过 10 MB 上限: ${urlForLog}`);
  }
  return Buffer.from(arrayBuf);
}

async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  const signal = init.signal || (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined);
  try {
    return await fetchImpl(url, { ...init, ...(signal ? { signal } : {}) });
  } catch (err) {
    const msg = redactSecretText(err?.message || err);
    throw new Error(`网络请求失败: ${msg}`);
  }
}

async function readJsonResponse(resp, fallbackMsg) {
  let data;
  try {
    if (typeof resp.text === 'function') {
      const raw = await resp.text();
      data = raw ? JSON.parse(raw) : null;
    } else {
      data = await resp.json();
    }
  } catch {
    throw new Error(`${fallbackMsg}（HTTP ${resp.status}，上游返回非 JSON 响应）`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${fallbackMsg}（HTTP ${resp.status}，响应格式异常）`);
  }
  return data;
}

export function formatWechatError(errcode, errmsg = '') {
  const hint = WECHAT_ERROR_HINTS[errcode];
  const base = `微信 API 错误 [${errcode}]${errmsg ? `: ${errmsg}` : ''}`;
  return hint ? `${base}\n排查建议：${hint}` : base;
}

// ─── 纯 Node 零依赖 PNG 生成器（2.35:1 900x383 公众号封面兜底） ───
const PNG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function pngCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = PNG_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function generateFallbackCoverPng(hexColor = '#4f6ef7', width = 900, height = 383) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 4096 || height > 4096) {
    throw new RangeError('封面尺寸 width/height 须为 1–4096 的整数');
  }
  const clean = String(hexColor || '#4f6ef7').replace(/^#/, '');
  const full = /^[0-9a-fA-F]{6}$/.test(clean) ? clean : '4f6ef7';
  const r0 = parseInt(full.slice(0, 2), 16);
  const g0 = parseInt(full.slice(2, 4), 16);
  const b0 = parseInt(full.slice(4, 6), 16);

  // 生成柔和渐变横幅 PNG（900×383 约 10 KB）
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter: None
    const ty = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const tx = x / Math.max(1, width - 1);
      const mix = 0.72 + 0.28 * (tx * 0.65 + ty * 0.35);
      const px = rowOff + 1 + x * 3;
      raw[px] = Math.min(255, Math.round(r0 * mix + 20 * (1 - mix)));
      raw[px + 1] = Math.min(255, Math.round(g0 * mix + 28 * (1 - mix)));
      raw[px + 2] = Math.min(255, Math.round(b0 * mix + 46 * (1 - mix)));
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw, { level: 6 })),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ─── Token 缓存（按 AppID + AppSecret 哈希复用，带并发去重） ───
const tokenCache = new Map();
const tokenInFlight = new Map();

function tokenCacheKey(appId, appSecret) {
  const secretHash = createHash('sha256').update(String(appSecret)).digest('hex').slice(0, 16);
  return `${appId}:${secretHash}`;
}

export function clearTokenCache() {
  tokenCache.clear();
  tokenInFlight.clear();
}

export async function getStableAccessToken({ appId, appSecret, forceRefresh = false, fetchImpl = fetch, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS }) {
  if (!appId || !appSecret) {
    throw new Error('缺少微信公众号凭证：请设置环境变量 WECHAT_APP_ID 和 WECHAT_APP_SECRET（或通过参数传入）');
  }

  const key = tokenCacheKey(appId, appSecret);
  if (forceRefresh) {
    tokenCache.delete(key);
  } else {
    const cached = tokenCache.get(key);
    if (cached && Date.now() < cached.expiresAt) return cached.token;
    const inflight = tokenInFlight.get(key);
    if (inflight) return inflight;
  }

  const task = (async () => {
    const resp = await fetchWithTimeout(fetchImpl, `${WECHAT_API_BASE}/cgi-bin/stable_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credential',
        appid: appId,
        secret: appSecret,
        force_refresh: Boolean(forceRefresh),
      }),
    }, timeoutMs);
    const data = await readJsonResponse(resp, '获取 stable_token 失败');
    if (!data.access_token) {
      throw new Error(formatWechatError(data.errcode || resp.status, data.errmsg || '获取 stable_token 失败'));
    }

    const parsedTtl = Number(data.expires_in);
    const rawTtl = Number.isFinite(parsedTtl) ? parsedTtl : 7200;
    const ttlSec = rawTtl > 300 ? rawTtl - 300 : Math.max(0, rawTtl - 10);
    if (ttlSec > 0) {
      tokenCache.set(key, { token: data.access_token, expiresAt: Date.now() + ttlSec * 1000 });
    }
    return data.access_token;
  })().finally(() => {
    if (tokenInFlight.get(key) === task) tokenInFlight.delete(key);
  });

  tokenInFlight.set(key, task);
  return task;
}

function guessMimeFromExt(filePath) {
  const ext = extname(String(filePath || '').split('?')[0]).toLowerCase();
  return {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.webp': 'image/webp',
  }[ext] || 'image/png';
}

function extFromMime(mime) {
  return {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/bmp': '.bmp',
    'image/webp': '.webp',
  }[mime] || '.png';
}

export async function loadImageSource(src, { baseDir = process.cwd(), fetchImpl = fetch, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {}) {
  const raw = String(src || '').trim();
  if (!raw || raw === '#') throw new Error('图片地址为空');

  // 1. Base64 Data URL（仅允许位图格式、限 10 MB 且校验真实魔数）
  if (raw.startsWith('data:image/')) {
    const match = raw.match(/^data:(image\/(?:png|jpe?g|gif|webp|bmp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) throw new Error('不支持的 Data URL 图片格式（仅支持 png/jpeg/gif/webp/bmp base64）');
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length > MAX_IMAGE_BYTES) throw new Error('Data URL 图片体积超过 10 MB 上限');
    const detectedMime = detectRasterImageMime(buffer);
    if (!detectedMime) throw new Error('Data URL 内容不是有效的位图图片（PNG/JPEG/GIF/WebP/BMP）');
    return { buffer, mimeType: detectedMime, filename: `embedded${extFromMime(detectedMime)}`, sourceType: 'data-url' };
  }

  // 2. 远程 HTTP(S) 图片（含完整 IPv6/IPv4 SSRF、固定解析 IP 防 DNS Rebinding、重定向逐跳复检、流式体积上限与位图 MIME/魔数校验）
  if (/^https?:\/\//i.test(raw)) {
    const usePinnedHttp = fetchImpl === fetch;
    let currentUrl = raw;
    let resp;
    let buffer;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const { url: validatedUrl, pinnedRecords } = await assertPublicRemoteUrl(currentUrl, { checkDns: usePinnedHttp });
      if (usePinnedHttp) {
        resp = await fetchPinnedRemoteImage(validatedUrl, pinnedRecords, timeoutMs);
        buffer = resp.buffer;
      } else {
        resp = await fetchWithTimeout(fetchImpl, currentUrl, { redirect: 'manual' }, timeoutMs);
        buffer = null;
      }
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers?.get?.('location');
        if (!loc || hop === MAX_REDIRECT_HOPS) {
          throw new Error(`下载图片重定向过多或缺少 Location: ${scrubUrlForLog(currentUrl)}`);
        }
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      break;
    }
    if (!resp.ok) throw new Error(`下载图片失败 (${resp.status}): ${scrubUrlForLog(currentUrl)}`);
    const contentLen = Number(resp.headers?.get?.('content-length') || 0);
    if (contentLen > MAX_IMAGE_BYTES) throw new Error(`远程图片体积超过 10 MB 上限: ${scrubUrlForLog(currentUrl)}`);
    const headerMime = (resp.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!headerMime || !ALLOWED_RASTER_MIMES.has(headerMime)) {
      throw new Error(`远程资源不是允许的位图图片类型 (${headerMime || 'missing Content-Type'}): ${scrubUrlForLog(currentUrl)}`);
    }
    if (!buffer) {
      buffer = await readBoundedResponseBuffer(resp, scrubUrlForLog(currentUrl));
    }
    const detectedMime = detectRasterImageMime(buffer);
    if (!detectedMime) {
      throw new Error(`远程响应内容不是有效的位图图片（PNG/JPEG/GIF/WebP/BMP）: ${scrubUrlForLog(currentUrl)}`);
    }
    const urlName = basename(new URL(currentUrl).pathname) || `remote${extFromMime(detectedMime)}`;
    const filename = extname(urlName) ? urlName : `${urlName}${extFromMime(detectedMime)}`;
    return { buffer, mimeType: detectedMime, filename, sourceType: 'remote' };
  }

  // 3. 本地文件路径（严格限制在 baseDir 目录内，校验扩展名与真实图片魔数，防 ../、软链接与读取非图片敏感文件）
  if (baseDir === null) {
    throw new Error(`拒绝读取本地图片（当前模式仅允许 HTTPS/Data URL 图片，或请指定合法 inputPath）: ${raw}`);
  }
  const cleanRel = raw.split('?')[0].split('#')[0];
  const rootReal = realpathSync(resolve(baseDir));
  const candidate = resolve(rootReal, cleanRel);
  const fileReal = realpathSync(candidate);
  if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) {
    throw new Error(`拒绝读取目录外的本地图片: ${raw}`);
  }
  const ext = extname(fileReal).toLowerCase();
  if (!ALLOWED_LOCAL_IMAGE_EXTS.has(ext)) {
    throw new Error(`不允许读取非位图图片文件 (${ext || '无扩展名'}): ${raw}`);
  }
  const st = statSync(fileReal);
  if (!st.isFile()) throw new Error(`图片路径不是普通文件: ${raw}`);
  if (st.size > MAX_IMAGE_BYTES) throw new Error(`本地图片体积超过 10 MB 上限: ${raw}`);
  const buffer = readFileSync(fileReal);
  const detectedMime = detectRasterImageMime(buffer);
  if (!detectedMime) {
    throw new Error(`本地文件内容不是有效的位图图片（PNG/JPEG/GIF/WebP/BMP）: ${raw}`);
  }
  return { buffer, mimeType: detectedMime, filename: basename(fileReal), sourceType: 'local', absPath: fileReal };
}

export async function uploadInlineImage({ accessToken, buffer, filename, mimeType, fetchImpl = fetch, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS }) {
  const form = new FormData();
  form.append('media', new Blob([buffer], { type: mimeType }), filename);
  const resp = await fetchWithTimeout(
    fetchImpl,
    `${WECHAT_API_BASE}/cgi-bin/media/uploadimg?access_token=${encodeURIComponent(accessToken)}`,
    { method: 'POST', body: form },
    timeoutMs
  );
  const data = await readJsonResponse(resp, `正文图片上传失败 (${filename})`);
  if (!data.url) {
    const err = new Error(formatWechatError(data.errcode || resp.status, data.errmsg || `正文图片上传失败 (${filename})`));
    err.errcode = data.errcode;
    throw err;
  }
  return data.url;
}

export async function uploadCoverMaterial({ accessToken, buffer, filename, mimeType, fetchImpl = fetch, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS }) {
  const form = new FormData();
  form.append('media', new Blob([buffer], { type: mimeType }), filename);
  const resp = await fetchWithTimeout(
    fetchImpl,
    `${WECHAT_API_BASE}/cgi-bin/material/add_material?access_token=${encodeURIComponent(accessToken)}&type=image`,
    { method: 'POST', body: form },
    timeoutMs
  );
  const data = await readJsonResponse(resp, `封面素材上传失败 (${filename})`);
  if (!data.media_id) {
    const err = new Error(formatWechatError(data.errcode || resp.status, data.errmsg || `封面素材上传失败 (${filename})`));
    err.errcode = data.errcode;
    throw err;
  }
  return { mediaId: data.media_id, url: data.url || '' };
}

function unescapeAttr(val) {
  return String(val || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function escapeAttr(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function extractDigestFromBody(body, maxLen = 110) {
  const plain = String(body || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/^:::\w*.*$/gm, ' ')
    .replace(/^#{1,6}\s+.*$/gm, ' ')
    .replace(/!\[[^[\]]*\]\([^()]*\)/g, ' ')
    .replace(/\[([^[\]]+)\]\([^()]*\)/g, '$1')
    .replace(/[*_`~>|#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceCodePoints(plain, maxLen).text;
}

// ─── 端到端微信公众号草稿箱发布流水线 ───
export async function publishWechatDraft(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_FETCH_TIMEOUT_MS;
  const baseDir = options.baseDir !== undefined
    ? options.baseDir
    : (options.inputPath ? dirname(resolve(options.inputPath)) : process.cwd());
  const coverBaseDir = options.coverBaseDir !== undefined ? options.coverBaseDir : baseDir;
  const rawMarkdown = options.markdown !== undefined
    ? String(options.markdown)
    : (options.inputPath ? readFileSync(resolve(options.inputPath), 'utf8') : '');

  if (!rawMarkdown.trim()) {
    throw new Error('缺少 Markdown 内容：请提供 markdown 文本或有效的 inputPath 文件路径');
  }

  const { body, frontmatter } = stripFrontmatter(rawMarkdown);
  const warnings = [];

  const rendered = renderMarkdown(rawMarkdown, {
    theme: options.theme || frontmatter.theme || 'default',
    color: options.color || frontmatter.color,
    fontFamily: options.fontFamily || 'sans',
    fontSize: Number(options.fontSize || 16),
    wechatFootnote: options.wechatFootnote !== false,
    macCodeBlock: options.macCodeBlock !== false,
    simple: Boolean(options.simple),
    fullDocument: false,
    stripFrontmatter: true,
  });

  let htmlContent = rendered.html;
  const candidateTitle = String(options.title ?? '').trim()
    || String(frontmatter.title ?? '').trim()
    || String(rendered.title ?? '').trim()
    || 'MoPai 文章';
  const titleSliced = sliceCodePoints(candidateTitle, 32);
  const title = titleSliced.text;
  if (titleSliced.truncated) {
    warnings.push(`标题长度 (${titleSliced.length} 字) 超过微信 32 字上限，已按完整字符截断`);
  }

  const authorSliced = sliceCodePoints(String(options.author || frontmatter.author || '').trim(), 16);
  const author = authorSliced.text;
  if (authorSliced.truncated) {
    warnings.push(`作者名 (${authorSliced.length} 字) 超过 16 字限制，已截断`);
  }

  const digestSliced = sliceCodePoints(String(options.digest || frontmatter.digest || frontmatter.summary || frontmatter.desc || extractDigestFromBody(body)).trim(), 120);
  const digest = digestSliced.text;
  if (digestSliced.truncated) {
    warnings.push(`摘要长度 (${digestSliced.length} 字) 超过 120 字限制，已截断`);
  }

  let contentSourceUrl = String(options.contentSourceUrl || frontmatter.source_url || frontmatter.url || '').trim();
  if (contentSourceUrl && (!/^https?:\/\//i.test(contentSourceUrl) || Buffer.byteLength(contentSourceUrl, 'utf8') > 1024)) {
    warnings.push('阅读原文链接需为 http(s):// 且不超过 1024 字节，已忽略');
    contentSourceUrl = '';
  }

  // 扫描渲染后 HTML 中的全部 <img>（跳过被安全策略替换为 # 的占位符）
  const imgRegex = /<img\b([^>]*?)\bsrc="([^"]+)"([^>]*?)>/gi;
  const foundImages = [];
  const uniqueSrcs = new Set();
  for (const m of htmlContent.matchAll(imgRegex)) {
    const src = unescapeAttr(m[2]);
    if (!src || src === '#') continue;
    if (!uniqueSrcs.has(src)) {
      uniqueSrcs.add(src);
      foundImages.push(src);
    }
  }

  // 决定封面来源：显式 cover > frontmatter.cover/thumb > 正文首图 > autoCover 兜底
  const coverRef = String(options.cover || frontmatter.cover || frontmatter.thumb || foundImages[0] || '').trim();
  const useAutoCover = !coverRef && Boolean(options.autoCover);

  if (!coverRef && !useAutoCover && !options.dryRun) {
    throw new Error('微信草稿箱必须设置封面图：请传入 --cover <本地路径或URL>、在 Frontmatter 声明 cover:、正文插入图片，或添加 --auto-cover 自动生成主题色封面');
  }
  if (!coverRef && !useAutoCover && options.dryRun) {
    warnings.push('未检测到封面图：真实发布时需提供 --cover、Frontmatter cover、正文首图，或启用 --auto-cover');
  }

  const htmlBytes = Buffer.byteLength(htmlContent, 'utf8');
  if (htmlBytes > 1024 * 1024) {
    warnings.push(`渲染 HTML 大小 (${(htmlBytes / 1024).toFixed(1)} KB) 超过微信 1MB 限制`);
  }
  if (htmlContent.length > 20000) {
    warnings.push(`渲染 HTML 字符数 (${htmlContent.length}) 超过 20,000 字符，微信接口可能拒绝，建议使用 --simple 精简样式`);
  }

  // Dry-run 本地预检模式（不消耗额度、无需 AppID）
  if (options.dryRun) {
    return {
      dryRun: true,
      theme: rendered.theme,
      color: rendered.color,
      article: {
        title,
        author,
        digest,
        content_source_url: contentSourceUrl,
        need_open_comment: options.needOpenComment ? 1 : 0,
        only_fans_can_comment: options.onlyFansCanComment ? 1 : 0,
      },
      coverSource: coverRef || (useAutoCover ? '(auto-generated fallback PNG)' : null),
      imagesToUpload: foundImages.filter((u) => !isWechatHostedImage(u)),
      alreadyWechatImages: foundImages.filter((u) => isWechatHostedImage(u)),
      htmlBytes,
      htmlChars: htmlContent.length,
      warnings,
    };
  }

  const appId = (options.appId || process.env.WECHAT_APP_ID || '').trim();
  const appSecret = (options.appSecret || process.env.WECHAT_APP_SECRET || '').trim();
  let accessToken = await getStableAccessToken({ appId, appSecret, fetchImpl, timeoutMs });

  const callWithTokenRetry = async (fn) => {
    try {
      return await fn(accessToken);
    } catch (err) {
      if (err && (err.errcode === 40001 || err.errcode === 42001)) {
        accessToken = await getStableAccessToken({ appId, appSecret, forceRefresh: true, fetchImpl, timeoutMs });
        return await fn(accessToken);
      }
      throw err;
    }
  };

  // 缓存已加载图片 Buffer，避免封面与正文首图或 ./a.png 与 a.png 重复读取/下载
  const loadedImageCache = new Map();
  const loadCached = async (src, overrideBaseDir = baseDir) => {
    const isRemoteOrData = /^https?:\/\//i.test(src) || src.startsWith('data:');
    const normKey = isRemoteOrData
      ? src
      : `${overrideBaseDir === null ? '<disabled>' : resolve(overrideBaseDir)}::${src.split('?')[0].split('#')[0]}`;
    if (loadedImageCache.has(normKey)) return loadedImageCache.get(normKey);
    const data = await loadImageSource(src, { baseDir: overrideBaseDir, fetchImpl, timeoutMs });
    loadedImageCache.set(normKey, data);
    return data;
  };

  // 1. 逐张去重上传正文非微信域图片，并回写替换 HTML src
  const uploadedMap = new Map();
  const uploadedByNorm = new Map();
  for (const src of foundImages) {
    if (isWechatHostedImage(src)) continue;
    const normKey = (/^https?:\/\//i.test(src) || src.startsWith('data:'))
      ? src
      : `${baseDir === null ? '<disabled>' : resolve(baseDir)}::${src.split('?')[0].split('#')[0]}`;
    if (uploadedByNorm.has(normKey)) {
      uploadedMap.set(src, uploadedByNorm.get(normKey));
      continue;
    }
    const imgData = await loadCached(src);
    if (imgData.buffer.length > 1024 * 1024) {
      warnings.push(`正文图片 "${imgData.filename}" 体积 (${(imgData.buffer.length / 1024).toFixed(0)} KB) 超过微信 uploadimg 1MB 限制，可能上传失败`);
    }
    const wxUrl = await callWithTokenRetry((tok) => uploadInlineImage({
      accessToken: tok,
      buffer: imgData.buffer,
      filename: imgData.filename,
      mimeType: imgData.mimeType,
      fetchImpl,
      timeoutMs,
    }));
    uploadedMap.set(src, wxUrl);
    uploadedByNorm.set(normKey, wxUrl);
  }

  if (uploadedMap.size > 0) {
    htmlContent = htmlContent.replace(imgRegex, (full, before, encodedSrc, after) => {
      const orig = unescapeAttr(encodedSrc);
      const replaced = uploadedMap.get(orig);
      if (!replaced) return full;
      return `<img${before}src="${escapeAttr(replaced)}"${after}>`;
    });
    const postBytes = Buffer.byteLength(htmlContent, 'utf8');
    if (postBytes > 1024 * 1024 && htmlBytes <= 1024 * 1024) {
      warnings.push(`替换微信图片外链后 HTML 大小 (${(postBytes / 1024).toFixed(1)} KB) 超过 1MB 限制`);
    }
    if (htmlContent.length > 20000 && rendered.html.length <= 20000) {
      warnings.push(`替换微信图片外链后 HTML 字符数 (${htmlContent.length}) 超过 20,000 字符`);
    }
  }

  // 2. 上传封面永久素材获取 thumb_media_id
  let coverPayload;
  if (coverRef) {
    const isExplicitCover = Boolean(options.cover && coverRef === String(options.cover).trim());
    coverPayload = await loadCached(coverRef, isExplicitCover ? coverBaseDir : baseDir);
  } else {
    coverPayload = {
      buffer: generateFallbackCoverPng(rendered.color),
      mimeType: 'image/png',
      filename: 'mopai-cover.png',
    };
  }
  const coverResult = await callWithTokenRetry((tok) => uploadCoverMaterial({
    accessToken: tok,
    buffer: coverPayload.buffer,
    filename: coverPayload.filename,
    mimeType: coverPayload.mimeType,
    fetchImpl,
    timeoutMs,
  }));

  // 3. 调用 draft/add 创建微信公众号草稿箱文章
  const articlePayload = {
    title,
    author,
    digest,
    content: htmlContent,
    content_source_url: contentSourceUrl,
    thumb_media_id: coverResult.mediaId,
    need_open_comment: options.needOpenComment ? 1 : 0,
    only_fans_can_comment: options.onlyFansCanComment ? 1 : 0,
  };

  const draftData = await callWithTokenRetry(async (tok) => {
    const draftResp = await fetchWithTimeout(
      fetchImpl,
      `${WECHAT_API_BASE}/cgi-bin/draft/add?access_token=${encodeURIComponent(tok)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ articles: [articlePayload] }),
      },
      timeoutMs
    );
    const data = await readJsonResponse(draftResp, '创建微信公众号草稿失败');
    if (!data.media_id) {
      const err = new Error(formatWechatError(data.errcode || draftResp.status, data.errmsg || '创建微信公众号草稿失败'));
      err.errcode = data.errcode;
      throw err;
    }
    return data;
  });

  return {
    dryRun: false,
    mediaId: draftData.media_id,
    title,
    author,
    digest,
    theme: rendered.theme,
    color: rendered.color,
    coverMediaId: coverResult.mediaId,
    uploadedImagesCount: uploadedMap.size,
    uploadedImages: Object.fromEntries(uploadedMap),
    warnings,
  };
}
