#!/usr/bin/env node
// ============================================
// MoPai 墨排 — Zero-dependency MCP Server (stdio JSON-RPC 2.0)
// Tools: list_themes, render_markdown, format_file, extract_outline, publish_wechat_draft
// ============================================
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractOutline, listThemes, renderMarkdown, stripFrontmatter } from '../lib/renderer.mjs';
import { publishWechatDraft } from '../lib/wechat-api.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgVersion = (() => {
  try { return JSON.parse(readFileSync(resolve(projectRoot, 'package.json'), 'utf8')).version || '3.2.0'; }
  catch { return '3.2.0'; }
})();

const MAX_DOC_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 8192;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const ALLOWED_INPUT_EXTS = new Set(['.md', '.markdown', '.txt']);
const ALLOWED_OUTPUT_EXTS = new Set(['.html', '.htm', '.md', '.markdown']);
const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const ALLOWED_FONTS = new Set(['sans', 'serif', 'mono']);
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26']);

function getAllowedRoots() {
  const raw = process.env.MOPAI_ALLOWED_ROOTS;
  const entries = raw ? raw.split(delimiter).map((s) => s.trim()).filter(Boolean) : [process.cwd()];
  const roots = [];
  for (const entry of entries) {
    try { roots.push(realpathSync(resolve(entry))); } catch {}
  }
  return roots;
}

function isWithinRoot(targetReal, roots) {
  return roots.some((root) => targetReal === root || targetReal.startsWith(root + sep));
}

function resolveAllowedReadPath(rawPath, { allowedExts = ALLOWED_INPUT_EXTS } = {}) {
  if (!rawPath || typeof rawPath !== 'string') throw new Error('inputPath is required');
  const roots = getAllowedRoots();
  if (!roots.length) throw new Error('No accessible allowed workspace roots');
  const fileReal = realpathSync(resolve(rawPath));
  if (!isWithinRoot(fileReal, roots)) {
    throw new Error('Access denied: path is outside allowed workspace roots (configure MOPAI_ALLOWED_ROOTS)');
  }
  const st = statSync(fileReal);
  if (!st.isFile()) throw new Error('inputPath must be a regular file');
  if (st.size > MAX_DOC_BYTES) throw new Error('File exceeds maximum allowed size (16 MB)');
  if (allowedExts && !allowedExts.has(extname(fileReal).toLowerCase())) {
    throw new Error(`Unsupported file extension: ${extname(fileReal) || '(none)'}`);
  }
  return fileReal;
}

function lstatIfPresent(p) {
  try { return lstatSync(p); } catch { return null; }
}

function assertNotSymlinkChain(absTarget, stopAtReal) {
  let cursor = absTarget;
  while (true) {
    const lst = lstatIfPresent(cursor);
    if (lst && lst.isSymbolicLink()) {
      throw new Error('Access denied: refusing to write through symlink');
    }
    if (cursor === stopAtReal) break;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function resolveAllowedWritePath(rawPath, { overwrite = false, allowedExts = ALLOWED_OUTPUT_EXTS } = {}) {
  if (!rawPath || typeof rawPath !== 'string') throw new Error('outputPath is required');
  const roots = getAllowedRoots();
  if (!roots.length) throw new Error('No accessible allowed workspace roots');
  const abs = resolve(rawPath);
  if (allowedExts && !allowedExts.has(extname(abs).toLowerCase())) {
    throw new Error(`Unsupported output file extension: ${extname(abs) || '(none)'}`);
  }
  // 先用 lstatSync 拦截目标自身（含悬空软链接，existsSync 会返回 false）
  const targetLstat = lstatIfPresent(abs);
  if (targetLstat) {
    if (targetLstat.isSymbolicLink()) {
      throw new Error('Access denied: refusing to write through symlink');
    }
    if (!overwrite) throw new Error('Refusing to overwrite existing file without overwrite: true');
  }
  // 向上查找首个已存在的祖先目录并做 realpathSync 校验，同时检查路径链上不能存在软链接
  let cursor = dirname(abs);
  while (!lstatIfPresent(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const ancestorLstat = lstatIfPresent(cursor);
  if (!ancestorLstat || ancestorLstat.isSymbolicLink()) {
    throw new Error('Access denied: outputPath parent directory is a symlink or inaccessible');
  }
  const ancestorReal = realpathSync(cursor);
  if (!isWithinRoot(ancestorReal, roots)) {
    throw new Error('Access denied: outputPath is outside allowed workspace roots');
  }
  assertNotSymlinkChain(abs, ancestorReal);
  if (existsSync(abs)) {
    const targetReal = realpathSync(abs);
    if (!isWithinRoot(targetReal, roots)) throw new Error('Access denied: outputPath symlink escapes workspace');
    if (!overwrite) throw new Error('Refusing to overwrite existing file without overwrite: true');
  }
  return abs;
}

function validateRenderOptions(args) {
  if (args.color !== undefined && (typeof args.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(args.color))) {
    throw new Error('color must be #RRGGBB');
  }
  if (args.fontFamily !== undefined && !ALLOWED_FONTS.has(args.fontFamily)) {
    throw new Error('fontFamily must be sans, serif, or mono');
  }
  if (args.fontSize !== undefined) {
    const n = Number(args.fontSize);
    if (!Number.isFinite(n) || n < 10 || n > 32) throw new Error('fontSize must be between 10 and 32');
  }
  if (args.theme !== undefined && typeof args.theme !== 'string') {
    throw new Error('theme must be a string');
  }
}

const TOOLS = [
  {
    name: 'list_themes',
    description: '列出 MoPai 墨排全部 13 种排版主题及其默认主色、背景色与适用场景。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'render_markdown',
    description: '将 Markdown 文本渲染为带内联样式的公众号/多平台富文本 HTML。',
    inputSchema: {
      type: 'object',
      properties: {
        markdown: { type: 'string', description: '待排版的 Markdown 文本' },
        theme: { type: 'string', description: '主题 key（如 default/tech/claude/sspai/dark_night）' },
        color: { type: 'string', description: '可选自定义主色（#RRGGBB）' },
        fontFamily: { type: 'string', enum: ['sans', 'serif', 'mono'] },
        fontSize: { type: 'number', enum: [14, 15, 16, 17, 18] },
        wechatFootnote: { type: 'boolean', description: '是否将外链转为微信文末脚注（默认 true）' },
        macCodeBlock: { type: 'boolean', description: '是否启用 Mac 风格代码块标题栏（默认 true）' },
        simple: { type: 'boolean', description: '是否输出多平台精简兼容 HTML（去除装饰性 CSS，默认 false）' },
        fullDocument: { type: 'boolean', description: '是否包裹为完整独立 HTML 文档（默认 false）' },
        stripFrontmatter: { type: 'boolean', description: '是否移除 YAML frontmatter（默认 true）' },
      },
      required: ['markdown'],
    },
  },
  {
    name: 'format_file',
    description: '读取本地 Markdown 文件，渲染并写出 HTML；可选同步副本到 article-assets/<slug>/article.md 供 MoPai 浏览器编辑器 ?load= 注入审稿。',
    inputSchema: {
      type: 'object',
      properties: {
        inputPath: { type: 'string', description: '源 Markdown 文件路径' },
        outputPath: { type: 'string', description: '可选输出 HTML 文件路径' },
        theme: { type: 'string', description: '主题 key（默认 default）' },
        color: { type: 'string', description: '可选自定义主色（#RRGGBB）' },
        fontFamily: { type: 'string', enum: ['sans', 'serif', 'mono'] },
        fontSize: { type: 'number', enum: [14, 15, 16, 17, 18] },
        wechatFootnote: { type: 'boolean', description: '是否将外链转为微信文末脚注（默认 true）' },
        macCodeBlock: { type: 'boolean', description: '是否启用 Mac 风格代码块标题栏（默认 true）' },
        simple: { type: 'boolean' },
        fullDocument: { type: 'boolean', description: '是否包裹为完整独立 HTML 文档（默认 true）' },
        overwrite: { type: 'boolean', description: '若 outputPath 已存在是否允许覆盖（默认 false）' },
        stageSlug: { type: 'string', description: '可选：若提供 slug，将去 frontmatter 正文写入 article-assets/<slug>/article.md 并返回 ?load= 路径' },
      },
      required: ['inputPath'],
    },
  },
  {
    name: 'extract_outline',
    description: '提取 Markdown 文章标题、字数、阅读时长、大纲目录（跳过代码块注释）及图片/外链清单。',
    inputSchema: {
      type: 'object',
      properties: {
        markdown: { type: 'string', description: 'Markdown 文本（与 inputPath 二选一）' },
        inputPath: { type: 'string', description: 'Markdown 文件路径（与 markdown 二选一）' },
      },
    },
  },
  {
    name: 'publish_wechat_draft',
    description: '将 Markdown 排版、自动转存本地/外链图片并直发至微信公众号草稿箱（读取服务端环境变量 WECHAT_APP_ID / WECHAT_APP_SECRET；支持 dryRun 预检，不直接群发）。',
    inputSchema: {
      type: 'object',
      properties: {
        markdown: { type: 'string', description: 'Markdown 文本（与 inputPath 二选一）' },
        inputPath: { type: 'string', description: '本地 Markdown 文件路径（与 markdown 二选一，相对图片路径按此目录解析）' },
        theme: { type: 'string', description: '主题 key（默认读取 frontmatter.theme 或 default）' },
        color: { type: 'string', description: '可选自定义主色（#RRGGBB）' },
        title: { type: 'string', description: '可选覆盖草稿标题（<=32字）' },
        fontFamily: { type: 'string', enum: ['sans', 'serif', 'mono'] },
        fontSize: { type: 'number', enum: [14, 15, 16, 17, 18] },
        author: { type: 'string', description: '可选作者名（<=16字）' },
        digest: { type: 'string', description: '可选摘要（<=120字）' },
        cover: { type: 'string', description: '可选封面图片路径或 URL（默认取 frontmatter.cover 或正文首图）' },
        contentSourceUrl: { type: 'string', description: '可选阅读原文链接' },
        autoCover: { type: 'boolean', description: '无图时是否自动生成主题色 900x383 兜底封面 PNG（默认 false）' },
        simple: { type: 'boolean', description: '是否输出精简兼容 HTML（默认 false）' },
        macCodeBlock: { type: 'boolean', description: '是否启用 Mac 代码块（默认 true）' },
        wechatFootnote: { type: 'boolean', description: '是否将外链转为微信脚注（默认 true）' },
        needOpenComment: { type: 'boolean', description: '是否开启留言（默认 false）' },
        onlyFansCanComment: { type: 'boolean', description: '是否仅粉丝可留言（默认 false）' },
        dryRun: { type: 'boolean', description: '仅做本地排版校验与图片清单预检，不真实调用微信 API（默认 false）' },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === 'list_themes') {
    return { content: [{ type: 'text', text: JSON.stringify(listThemes(), null, 2) }] };
  }

  if (name === 'render_markdown') {
    if (typeof args.markdown !== 'string') throw new Error('markdown must be a string');
    validateRenderOptions(args);
    const res = renderMarkdown(args.markdown, args);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          title: res.title,
          theme: res.theme,
          color: res.color,
          wordCount: res.outline.wordCount,
          html: res.html,
        }, null, 2),
      }],
    };
  }

  if (name === 'format_file') {
    validateRenderOptions(args);
    const absIn = resolveAllowedReadPath(args.inputPath);
    const md = readFileSync(absIn, 'utf8');
    const res = renderMarkdown(md, {
      theme: args.theme || 'default',
      color: args.color,
      fontFamily: args.fontFamily || 'sans',
      fontSize: args.fontSize || 16,
      wechatFootnote: args.wechatFootnote !== false,
      macCodeBlock: args.macCodeBlock !== false,
      simple: Boolean(args.simple),
      fullDocument: args.fullDocument !== false,
      stripFrontmatter: true,
    });
    const out = { title: res.title, theme: res.theme, color: res.color, wordCount: res.outline.wordCount };
    if (args.outputPath) {
      const absOut = resolveAllowedWritePath(args.outputPath, { overwrite: Boolean(args.overwrite) });
      mkdirSync(dirname(absOut), { recursive: true });
      writeFileSync(absOut, res.html, 'utf8');
      out.outputPath = absOut;
    } else {
      out.html = res.html;
    }
    if (args.stageSlug !== undefined) {
      const cleanSlug = String(args.stageSlug).trim().replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
      if (!cleanSlug || !/[a-zA-Z0-9]/.test(cleanSlug)) {
        throw new Error('stageSlug must contain at least one alphanumeric character');
      }
      const roots = getAllowedRoots();
      const assetsBase = resolve(projectRoot, 'article-assets');
      const projectReal = realpathSync(projectRoot);
      if (!isWithinRoot(projectReal, roots) && !roots.some((r) => assetsBase === r || assetsBase.startsWith(r + sep))) {
        throw new Error('Access denied: stageSlug target article-assets is outside MOPAI_ALLOWED_ROOTS');
      }
      const assetsLstat = lstatIfPresent(assetsBase);
      if (assetsLstat && assetsLstat.isSymbolicLink()) {
        throw new Error('Access denied: article-assets cannot be a symlink');
      }
      mkdirSync(assetsBase, { recursive: true });
      const assetsReal = realpathSync(assetsBase);
      const stageDir = resolve(assetsReal, cleanSlug);
      const stageDirLstat = lstatIfPresent(stageDir);
      if (stageDirLstat && stageDirLstat.isSymbolicLink()) {
        throw new Error('Access denied: stageSlug directory cannot be a symlink');
      }
      if (existsSync(stageDir) && !realpathSync(stageDir).startsWith(assetsReal + sep)) {
        throw new Error('Access denied: stageSlug resolves outside article-assets');
      }
      mkdirSync(stageDir, { recursive: true });
      const stagePath = resolve(stageDir, 'article.md');
      const stagePathLstat = lstatIfPresent(stagePath);
      if (stagePathLstat) {
        if (stagePathLstat.isSymbolicLink()) {
          throw new Error('Access denied: refusing to write staged file through symlink');
        }
        if (!args.overwrite) {
          throw new Error('Refusing to overwrite existing staged article.md without overwrite: true');
        }
      }
      if (existsSync(stagePath) && !realpathSync(stagePath).startsWith(assetsReal + sep)) {
        throw new Error('Access denied: staged file symlink escapes article-assets');
      }
      const { body } = stripFrontmatter(md);
      writeFileSync(stagePath, body, 'utf8');
      out.stagedPath = stagePath;
      out.loadQuery = `index.html?load=article-assets/${cleanSlug}/article.md`;
    }
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
  }

  if (name === 'extract_outline') {
    if (args.markdown !== undefined && typeof args.markdown !== 'string') {
      throw new Error('markdown must be a string');
    }
    const md = (typeof args.markdown === 'string' && args.markdown.length > 0)
      ? args.markdown
      : (args.inputPath ? readFileSync(resolveAllowedReadPath(args.inputPath), 'utf8') : '');
    if (!md) throw new Error('Provide either markdown or inputPath');
    return { content: [{ type: 'text', text: JSON.stringify(extractOutline(md), null, 2) }] };
  }

  if (name === 'publish_wechat_draft') {
    validateRenderOptions(args);
    if (args.markdown !== undefined && typeof args.markdown !== 'string') {
      throw new Error('markdown must be a string');
    }
    const safeInputPath = args.inputPath ? resolveAllowedReadPath(args.inputPath) : undefined;
    const baseDir = safeInputPath ? dirname(safeInputPath) : null;
    let safeCover = args.cover;
    let coverBaseDir = baseDir;
    if (typeof args.cover === 'string' && args.cover.trim()) {
      const trimmedCover = args.cover.trim();
      if (!/^https?:\/\//i.test(trimmedCover) && !trimmedCover.startsWith('data:image/')) {
        const candidateCover = safeInputPath ? resolve(dirname(safeInputPath), trimmedCover) : resolve(trimmedCover);
        safeCover = resolveAllowedReadPath(candidateCover, { allowedExts: ALLOWED_IMAGE_EXTS });
        coverBaseDir = dirname(safeCover);
      }
    }
    const result = await publishWechatDraft({
      markdown: args.markdown,
      inputPath: safeInputPath,
      baseDir,
      coverBaseDir,
      theme: args.theme,
      color: args.color,
      fontFamily: args.fontFamily,
      fontSize: args.fontSize,
      title: args.title,
      author: args.author,
      digest: args.digest,
      cover: safeCover,
      contentSourceUrl: args.contentSourceUrl,
      autoCover: Boolean(args.autoCover),
      simple: Boolean(args.simple),
      macCodeBlock: args.macCodeBlock !== false,
      wechatFootnote: args.wechatFootnote !== false,
      needOpenComment: Boolean(args.needOpenComment),
      onlyFansCanComment: Boolean(args.onlyFansCanComment),
      dryRun: Boolean(args.dryRun),
    });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }

  throw new Error(`Unknown tool: ${name}`);
}

let framingMode = 'ndjson';

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (framingMode === 'lsp') {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

const KNOWN_TOOLS = new Set(TOOLS.map((t) => t.name));

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  const { id, jsonrpc, method, params } = msg;
  if (jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
    if (id !== undefined) {
      sendMessage({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } });
    }
    return;
  }
  if (method === 'notifications/initialized' || id === undefined) return;

  try {
    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const negotiated = SUPPORTED_PROTOCOLS.has(requested) ? requested : '2024-11-05';
      sendMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: { tools: {} },
          serverInfo: { name: 'mopai-markdown', version: pkgVersion },
        },
      });
      return;
    }
    if (method === 'ping') {
      sendMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments === undefined ? {} : params.arguments;
      if (typeof toolName !== 'string' || !KNOWN_TOOLS.has(toolName)) {
        sendMessage({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(toolName)}` } });
        return;
      }
      if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
        sendMessage({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Tool arguments must be an object' } });
        return;
      }
      try {
        const result = await handleToolCall(toolName, toolArgs);
        sendMessage({ jsonrpc: '2.0', id, result });
      } catch (toolErr) {
        sendMessage({
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: String(toolErr?.message || toolErr) }] },
        });
      }
      return;
    }
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: String(err?.message || err) },
    });
  }
}

function dispatchParsed(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  Promise.resolve(handleMessage(parsed)).catch((err) => {
    sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32603, message: String(err?.message || err) } });
  });
}

let buffer = Buffer.alloc(0);
const LSP_PREFIXES = ['content-length:', 'content-type:'];
const HEADER_SEP_CRLF = Buffer.from('\r\n\r\n');
const HEADER_SEP_LF = Buffer.from('\n\n');

function looksLikeLspHeader(buf) {
  const head = buf.subarray(0, Math.min(buf.length, 20)).toString('ascii').toLowerCase();
  return LSP_PREFIXES.some((p) => head.startsWith(p.slice(0, Math.min(head.length, p.length))));
}

function findHeaderSep(buf) {
  const crlf = buf.indexOf(HEADER_SEP_CRLF);
  const lf = buf.indexOf(HEADER_SEP_LF);
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { idx: crlf, len: 4 };
  if (lf !== -1) return { idx: lf, len: 2 };
  return null;
}

function drainBuffer(isEof = false) {
  while (buffer.length > 0) {
    let leading = 0;
    while (leading < buffer.length && (buffer[leading] === 0x0d || buffer[leading] === 0x0a)) leading++;
    if (leading > 0) buffer = Buffer.from(buffer.subarray(leading));
    if (buffer.length === 0) return;

    if (looksLikeLspHeader(buffer)) {
      const sep = findHeaderSep(buffer);
      if (!sep) {
        if (buffer.length > MAX_HEADER_BYTES) {
          sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Header too large' } });
          buffer = Buffer.alloc(0);
          process.exit(1);
        }
        return;
      }
      if (sep.idx > MAX_HEADER_BYTES) {
        sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Header too large' } });
        buffer = Buffer.alloc(0);
        process.exit(1);
      }
      const headerLines = buffer.subarray(0, sep.idx).toString('ascii').split(/\r?\n/).filter(Boolean);
      const lengthMatches = headerLines.filter((l) => /^content-length\s*:/i.test(l));
      if (lengthMatches.length !== 1) {
        sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Content-Length header' } });
        buffer = Buffer.from(buffer.subarray(sep.idx + sep.len));
        continue;
      }
      const m = lengthMatches[0].match(/^content-length\s*:\s*(\d+)\s*$/i);
      const len = m ? Number(m[1]) : NaN;
      if (!Number.isSafeInteger(len) || len < 0 || len > MAX_BODY_BYTES) {
        sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Content-Length out of range' } });
        buffer = Buffer.alloc(0);
        process.exit(1);
      }
      const frameEnd = sep.idx + sep.len + len;
      if (buffer.length < frameEnd) return;
      framingMode = 'lsp';
      const body = buffer.subarray(sep.idx + sep.len, frameEnd).toString('utf8');
      buffer = Buffer.from(buffer.subarray(frameEnd));
      dispatchParsed(body);
    } else {
      const nl = buffer.indexOf(0x0a);
      if (nl === -1) {
        if (buffer.length > MAX_BODY_BYTES) {
          sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } });
          buffer = Buffer.alloc(0);
          process.exit(1);
        }
        if (isEof) {
          const tail = buffer.toString('utf8').trim();
          buffer = Buffer.alloc(0);
          if (tail) dispatchParsed(tail);
        }
        return;
      }
      if (nl > MAX_BODY_BYTES) {
        sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } });
        buffer = Buffer.from(buffer.subarray(nl + 1));
        continue;
      }
      const line = buffer.subarray(0, nl).toString('utf8').trim();
      buffer = Buffer.from(buffer.subarray(nl + 1));
      if (!line) continue;
      dispatchParsed(line);
    }
  }
}

process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
});

process.stdin.on('data', (chunk) => {
  if (buffer.length + chunk.length > MAX_BODY_BYTES + MAX_HEADER_BYTES + 16) {
    sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Input buffer exceeded limit' } });
    buffer = Buffer.alloc(0);
    process.exit(1);
  }
  buffer = Buffer.concat([buffer, chunk]);
  drainBuffer(false);
});

process.stdin.on('end', () => {
  drainBuffer(true);
});
