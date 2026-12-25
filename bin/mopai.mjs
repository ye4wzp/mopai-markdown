#!/usr/bin/env node
// ============================================
// MoPai 墨排 CLI
// Usage:
//   mopai themes [--json]
//   mopai render [input.md] [--theme default] [--color #07c160] [--font sans|serif|mono]
//                [--size 16] [--no-footnote] [--no-mac] [--simple] [--full] [-o out.html]
//   mopai outline <input.md> [--json]
//   mopai publish-wechat <input.md> [--dry-run] [--auto-cover] [--json]
//   mopai serve [--port 8080]
//   mopai mcp
//   mopai --version
// ============================================
import { readFileSync, writeFileSync, mkdirSync, createReadStream, statSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractOutline, listThemes, renderMarkdown } from '../lib/renderer.mjs';
import { publishWechatDraft } from '../lib/wechat-api.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgVersion = (() => {
  try { return JSON.parse(readFileSync(resolve(projectRoot, 'package.json'), 'utf8')).version || '3.2.0'; }
  catch { return '3.2.0'; }
})();
const args = process.argv.slice(2);
const cmd = args[0];

function usage() {
  console.log(`MoPai 墨排 CLI

Usage:
  node bin/mopai.mjs themes [--json]
  node bin/mopai.mjs render [input.md] [options]
  node bin/mopai.mjs outline <input.md> [--json]
  node bin/mopai.mjs publish-wechat <input.md> [options]
  node bin/mopai.mjs serve [--port 8080]
  node bin/mopai.mjs mcp

Render options:
  --theme <id>        Theme key (default: default)
  --color <#RRGGBB>   Override primary accent color
  --font <family>     sans | serif | mono (default: sans)
  --size <px>         14 | 15 | 16 | 17 | 18 (default: 16)
  --no-footnote       Keep hyperlinks instead of WeChat footnotes
  --no-mac            Disable Mac code block header
  --simple            Platform-safe simplified inline HTML
  --full              Wrap in complete standalone HTML document
  --keep-frontmatter  Do not strip YAML frontmatter
  -o, --out <file>    Write HTML to file instead of stdout

WeChat Draft options (reads WECHAT_APP_ID & WECHAT_APP_SECRET from env):
  --theme <id>        Theme key (default: frontmatter or default)
  --color <#RRGGBB>   Override primary accent color
  --font <family>     sans | serif | mono (default: sans)
  --size <px>         14 | 15 | 16 | 17 | 18 (default: 16)
  --title <text>      Override draft title
  --author <text>     Article author (<=16 chars)
  --digest <text>     Article digest/summary (<=120 chars)
  --cover <path|url>  Cover image path or URL (defaults to frontmatter cover or 1st image)
  --source-url <url>  Original article URL (阅读原文)
  --auto-cover        Auto-generate a themed PNG cover if no image exists
  --simple            Use simplified inline HTML for compatibility
  --no-footnote       Keep hyperlinks instead of WeChat footnotes
  --no-mac            Disable Mac code block header
  --comment           Enable comments (need_open_comment=1)
  --fans-only         Only followers can comment
  --dry-run           Validate & preview payload without calling WeChat API
  --json              Output structured JSON`);
}

const KNOWN_CLI_FLAGS = new Set([
  '--theme', '--color', '--font', '--size', '--no-footnote', '--no-mac',
  '--simple', '--full', '--keep-frontmatter', '-o', '--out', '--title',
  '--author', '--digest', '--cover', '--source-url', '--auto-cover',
  '--comment', '--fans-only', '--dry-run', '--json', '--port',
  '--app-id', '--app-secret', '-h', '--help', '-v', '--version',
]);

function getOpt(list, names, fallback = null) {
  for (let i = 0; i < list.length; i++) {
    const token = list[i];
    if (token === '--') break;
    if (names.includes(token)) {
      if (i + 1 >= list.length || KNOWN_CLI_FLAGS.has(list[i + 1])) {
        throw new Error(`Option ${token} requires a value`);
      }
      return list[i + 1];
    }
    for (const name of names) {
      if (name.startsWith('--') && token.startsWith(name + '=')) {
        return token.slice(name.length + 1);
      }
    }
  }
  return fallback;
}

function findPositional(list, valueFlags) {
  let afterDoubleDash = false;
  for (let i = 0; i < list.length; i++) {
    const token = list[i];
    if (!afterDoubleDash && token === '--') { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && valueFlags.has(token)) { i++; continue; }
    if (!afterDoubleDash && token.startsWith('-') && token.includes('=')) continue;
    if (afterDoubleDash || !token.startsWith('-')) return token;
  }
  return null;
}

function validateRenderFlags({ color, font, size }) {
  if (color !== null && !/^#[0-9a-fA-F]{6}$/.test(color)) {
    throw new Error(`Invalid --color value (expected #RRGGBB): ${color}`);
  }
  if (font && !['sans', 'serif', 'mono'].includes(font)) {
    throw new Error(`Invalid --font value (expected sans|serif|mono): ${font}`);
  }
  const n = Number(size);
  if (!Number.isFinite(n) || n < 10 || n > 32) {
    throw new Error(`Invalid --size value (expected 10–32): ${size}`);
  }
  return n;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

if (!cmd || cmd === '-h' || cmd === '--help') {
  usage();
  process.exit(0);
}
if (cmd === '-v' || cmd === '--version') {
  console.log(pkgVersion);
  process.exit(0);
}

try {
  if (cmd === 'mcp') {
    await import('./mopai-mcp.mjs');
  } else if (cmd === 'themes') {
    const items = listThemes();
    if (args.includes('--json')) {
      console.log(JSON.stringify(items, null, 2));
    } else {
      for (const t of items) {
        console.log(`${t.id.padEnd(12)} ${t.emoji} ${t.name.padEnd(8)} (${t.accent})  ${t.desc}`);
      }
    }
  } else if (cmd === 'outline') {
    const rest = args.slice(1);
    const file = findPositional(rest, new Set());
    if (!file) {
      console.error('Error: missing input Markdown file');
      process.exit(2);
    }
    const md = readFileSync(resolve(file), 'utf8');
    const outline = extractOutline(md);
    if (rest.includes('--json')) {
      console.log(JSON.stringify(outline, null, 2));
    } else {
      console.log(`标题: ${outline.title}`);
      console.log(`字数: ${outline.wordCount} 词 / ${outline.charCount} 字符（约 ${outline.readingTimeMinutes} 分钟）`);
      console.log(`图片: ${outline.images.length} 张 · 链接: ${outline.links.length} 个`);
      for (const h of outline.headings) {
        console.log(`${'  '.repeat(h.level - 1)}H${h.level} ${h.text} (L${h.line})`);
      }
    }
  } else if (cmd === 'render') {
    const rest = args.slice(1);
    const valueFlags = new Set(['--theme', '--color', '--font', '--size', '-o', '--out']);
    const inputFile = findPositional(rest, valueFlags);
    if (!inputFile && process.stdin.isTTY) {
      usage();
      console.error('\nError: missing input Markdown file (or pipe via stdin)');
      process.exit(2);
    }
    const absIn = inputFile ? resolve(inputFile) : null;
    const md = absIn ? readFileSync(absIn, 'utf8') : await readStdin();
    const color = getOpt(rest, ['--color']);
    const fontFamily = getOpt(rest, ['--font'], 'sans');
    const rawSize = validateRenderFlags({ color, font: fontFamily, size: getOpt(rest, ['--size'], '16') });
    const result = renderMarkdown(md, {
      theme: getOpt(rest, ['--theme'], 'default'),
      color,
      fontFamily,
      fontSize: rawSize,
      wechatFootnote: !rest.includes('--no-footnote'),
      macCodeBlock: !rest.includes('--no-mac'),
      simple: rest.includes('--simple'),
      fullDocument: rest.includes('--full'),
      stripFrontmatter: !rest.includes('--keep-frontmatter'),
    });
    const outPath = getOpt(rest, ['-o', '--out']);
    if (outPath) {
      const abs = resolve(outPath);
      if (absIn && abs === absIn) {
        throw new Error('Refusing to overwrite input Markdown file with rendered HTML');
      }
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, result.html, 'utf8');
      console.error(`Rendered "${result.title}" (${result.theme}, ${result.color}) -> ${abs}`);
    } else {
      process.stdout.write(result.html);
    }
  } else if (cmd === 'publish-wechat') {
    const rest = args.slice(1);
    const valueFlags = new Set([
      '--theme', '--color', '--font', '--size', '--title', '--author',
      '--digest', '--cover', '--source-url', '--app-id', '--app-secret',
    ]);
    const inputFile = findPositional(rest, valueFlags);
    if (!inputFile) {
      console.error('Error: missing input Markdown file');
      process.exit(2);
    }
    const color = getOpt(rest, ['--color']);
    const fontFamily = getOpt(rest, ['--font'], 'sans');
    const fontSize = validateRenderFlags({ color, font: fontFamily, size: getOpt(rest, ['--size'], '16') });
    const appSecret = getOpt(rest, ['--app-secret']);
    if (appSecret) {
      console.warn('Warning: passing --app-secret on the command line exposes it in process listings; prefer WECHAT_APP_SECRET env var.');
    }
    const res = await publishWechatDraft({
      inputPath: resolve(inputFile),
      theme: getOpt(rest, ['--theme']),
      color,
      fontFamily,
      fontSize,
      title: getOpt(rest, ['--title']),
      author: getOpt(rest, ['--author']),
      digest: getOpt(rest, ['--digest']),
      cover: getOpt(rest, ['--cover']),
      contentSourceUrl: getOpt(rest, ['--source-url']),
      appId: getOpt(rest, ['--app-id']),
      appSecret,
      wechatFootnote: !rest.includes('--no-footnote'),
      macCodeBlock: !rest.includes('--no-mac'),
      simple: rest.includes('--simple'),
      autoCover: rest.includes('--auto-cover'),
      needOpenComment: rest.includes('--comment'),
      onlyFansCanComment: rest.includes('--fans-only'),
      dryRun: rest.includes('--dry-run'),
    });
    if (rest.includes('--json')) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.dryRun) {
      console.log(`[DRY RUN] 标题: ${res.article.title}`);
      console.log(`主题: ${res.theme} (${res.color}) · HTML: ${(res.htmlBytes / 1024).toFixed(1)} KB (${res.htmlChars} 字符)`);
      console.log(`封面来源: ${res.coverSource || '(未设置)'}`);
      console.log(`待上传正文图片: ${res.imagesToUpload.length} 张 · 已在微信域名: ${res.alreadyWechatImages.length} 张`);
      for (const w of res.warnings) console.warn(`⚠️  ${w}`);
    } else {
      console.log(`✅ 微信公众号草稿已创建！media_id: ${res.mediaId}`);
      console.log(`标题: ${res.title} · 已转存正文图片: ${res.uploadedImagesCount} 张 · 封面 media_id: ${res.coverMediaId}`);
      for (const w of res.warnings) console.warn(`⚠️  ${w}`);
    }
  } else if (cmd === 'serve') {
    const rest = args.slice(1);
    const port = Number(getOpt(rest, ['--port', '-p'], '8080'));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port: ${getOpt(rest, ['--port', '-p'])}`);
    }
    const MIME = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
      '.txt': 'text/plain; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8',
    };
    const PUBLIC_FILES = new Set(['/index.html', '/manifest.json', '/service-worker.js']);
    const PUBLIC_PREFIXES = ['/css/', '/js/', '/icons/', '/article-assets/'];
    const rootReal = realpathSync(projectRoot);
    const isAllowedHost = (hostHeader) => {
      if (!hostHeader) return true;
      const h = String(hostHeader).trim().toLowerCase();
      return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(h);
    };
    const server = createServer((req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end('Method Not Allowed');
        return;
      }
      if (!isAllowedHost(req.headers?.host)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const rawUrl = String(req.url || '/');
      if (/%2f|%5c|%00|\0/i.test(rawUrl.split('?')[0])) {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }
      let pathname;
      try {
        pathname = decodeURIComponent(new URL(rawUrl, 'http://127.0.0.1').pathname);
      } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }
      const safePath = pathname === '/' ? '/index.html' : pathname;
      const segments = safePath.split('/').filter(Boolean);
      if (segments.some((seg) => seg.startsWith('.') || seg === '..' || seg.includes('\\'))) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!PUBLIC_FILES.has(safePath) && !PUBLIC_PREFIXES.some((p) => safePath.startsWith(p))) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const absPath = normalize(resolve(rootReal, '.' + safePath));
      if (absPath !== rootReal && !absPath.startsWith(rootReal + sep)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      try {
        const fileReal = realpathSync(absPath);
        if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        const st = statSync(fileReal);
        if (!st.isFile()) throw new Error('Not a file');
        const ext = extname(fileReal).toLowerCase();
        const headers = {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Content-Length': String(st.size),
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'X-Frame-Options': 'SAMEORIGIN',
        };
        if (ext === '.svg') headers['Content-Security-Policy'] = 'sandbox';
        res.writeHead(200, headers);
        if (req.method === 'HEAD') { res.end(); return; }
        const stream = createReadStream(fileReal);
        stream.on('error', () => {
          if (!res.headersSent) { res.writeHead(500); res.end('Internal Server Error'); }
          else res.destroy();
        });
        stream.pipe(res);
      } catch {
        res.writeHead(404);
        res.end('Not found');
      }
    });
    server.on('error', (err) => {
      console.error(`Server error: ${err.message || err}`);
      process.exit(1);
    });
    server.listen(port, '127.0.0.1', () => {
      console.log(`MoPai 墨排已启动: http://127.0.0.1:${port}`);
    });
  } else {
    console.error(`Unknown command: ${cmd}`);
    usage();
    process.exit(2);
  }
} catch (err) {
  console.error(`Error: ${err?.message || err}`);
  process.exit(1);
}
