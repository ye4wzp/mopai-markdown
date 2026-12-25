// ============================================
// MoPai 墨排 — 无依赖 Node 渲染核心（复用 js/themes.js）
// 供 CLI (bin/mopai.mjs) 与 MCP Server (bin/mopai-mcp.mjs) 共享
// ============================================
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadThemesFromSource() {
  const src = readFileSync(resolve(rootDir, 'js/themes.js'), 'utf8');
  const sandbox = { globalThis: {} };
  vm.runInNewContext(src, sandbox, { filename: 'js/themes.js' });
  const exported = sandbox.globalThis.MoPaiThemes;
  if (!exported || !exported.themes) {
    throw new Error('Failed to load themes from js/themes.js');
  }
  return exported;
}

const { themes, colorPresets } = loadThemesFromSource();

const FONT_MAP = {
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Noto Sans SC", sans-serif',
  serif: '"Georgia", "Noto Serif SC", "Source Han Serif SC", serif',
  mono: '"SFMono-Regular", Consolas, "Liberation Mono", Menlo, "PingFang SC", monospace',
};

const INFO_CARD_COLORS = {
  info: { bg: '#eef6ff', border: '#3b82f6', icon: 'ℹ️', color: '#1e40af' },
  warning: { bg: '#fff8e6', border: '#f59e0b', icon: '⚠️', color: '#92400e' },
  tip: { bg: '#ecfdf5', border: '#10b981', icon: '💡', color: '#065f46' },
  danger: { bg: '#fef2f2', border: '#ef4444', icon: '🚫', color: '#991b1b' },
};

const SIMPLE_STYLE_ALLOWLIST = new Set([
  'background', 'background-color', 'border', 'border-left', 'border-right',
  'border-top', 'border-bottom', 'border-collapse', 'color', 'display', 'font-family',
  'font-size', 'font-style', 'font-weight', 'height', 'letter-spacing',
  'line-height', 'list-style-type', 'margin', 'margin-bottom', 'margin-left', 'margin-right',
  'margin-top', 'max-width', 'padding', 'padding-bottom', 'padding-left',
  'padding-right', 'padding-top', 'text-align', 'text-decoration',
  'vertical-align', 'width',
]);

const FORBIDDEN_FM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

export function stripFrontmatter(markdown) {
  const text = String(markdown || '').replace(/^\uFEFF/, '');
  const m = text.match(/^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/);
  if (!m) return { body: text, frontmatter: {}, lineOffset: 0 };
  const fm = {};
  if (m[1]) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv || FORBIDDEN_FM_KEYS.has(kv[1])) continue;
      let val = kv[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      fm[kv[1]] = val;
    }
  }
  const lineOffset = (m[0].match(/\r?\n/g) || []).length;
  return { body: text.slice(m[0].length), frontmatter: fm, lineOffset };
}

export function extractOutline(markdown) {
  const { body, frontmatter, lineOffset } = stripFrontmatter(markdown);
  const lines = body.split(/\r?\n/);
  const headings = [];
  const images = [];
  const links = [];
  let fence = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) fence = { ch: marker[0], len: marker.length };
      else if (marker[0] === fence.ch && trimmed.length >= fence.len && trimmed === marker[0].repeat(trimmed.length)) fence = null;
      continue;
    }
    if (fence) continue;

    const lineNo = lineOffset + i + 1;
    const h = line.match(/^(#{1,6})\s+(.+)/);
    if (h) {
      headings.push({
        level: h[1].length,
        text: h[2].replace(/\s+#+\s*$/, '').replace(/[*`~]/g, '').trim(),
        line: lineNo,
      });
    }
    const noInlineCode = line.replace(/`[^`]*`/g, ' ');
    for (const im of noInlineCode.matchAll(/!\[[^[\]]*\]\(([^)\s]+)\)/g)) {
      const altMatch = im[0].match(/^!\[([^[\]]*)\]/);
      images.push({ alt: altMatch ? altMatch[1] : '', url: im[1], line: lineNo });
    }
    for (const lk of noInlineCode.matchAll(/(?<!!)\[([^[\]]+)\]\(([^)\s]+)\)/g)) {
      links.push({ text: lk[1], url: lk[2], line: lineNo });
    }
  }

  const trimmedBody = body.replace(/img:[A-Za-z0-9_-]+/g, ' ').trim();
  const chinese = (trimmedBody.match(/[\u4e00-\u9fa5]/g) || []).length;
  const english = (trimmedBody.replace(/[\u4e00-\u9fa5]/g, ' ').match(/[a-zA-Z0-9]+/g) || []).length;
  const wordCount = chinese + english;
  const h1 = headings.find((h) => h.level === 1);
  const title = frontmatter.title || h1?.text || 'MoPai 文章';

  return {
    title,
    frontmatter,
    charCount: body.length,
    wordCount,
    readingTimeMinutes: wordCount ? Math.ceil(wordCount / 300) : 0,
    headings,
    images,
    links,
  };
}

function filterSimpleStyle(styleText) {
  const rules = String(styleText || '')
    .split(';')
    .map((r) => r.trim())
    .filter(Boolean);
  const hadTextClip = rules.some((r) => {
    const c = r.indexOf(':');
    if (c === -1) return false;
    const p = r.slice(0, c).trim().toLowerCase();
    const v = r.slice(c + 1).trim().toLowerCase();
    return (p === 'background-clip' || p === '-webkit-background-clip') && v.includes('text');
  });
  return rules
    .filter((r) => {
      const c = r.indexOf(':');
      if (c === -1) return false;
      const p = r.slice(0, c).trim().toLowerCase();
      const v = r.slice(c + 1).trim();
      if (!SIMPLE_STYLE_ALLOWLIST.has(p)) return false;
      if (hadTextClip && (p === 'background' || p === 'background-image')) return false;
      if (/url\s*\(|expression\s*\(|@import/i.test(v)) return false;
      if (p === 'display' && !/^(block|inline-block|inline)$/i.test(v)) return false;
      return true;
    })
    .join('; ');
}

function resolveStyle(raw, primary, primaryBg, simple) {
  const s = String(raw || '')
    .replace(/\{\{PRIMARY\}\}/g, primary)
    .replace(/\{\{PRIMARY_BG\}\}/g, primaryBg)
    .replace(/"/g, "'");
  return simple ? filterSimpleStyle(s) : s;
}

function safeHref(url) {
  const u = String(url || '').replace(/\u0000/g, '').trim();
  if (!u) return '#';
  if (u.startsWith('#')) return u;
  const normalized = u.replace(/[\u0000-\u0020]+/g, '');
  if (/^\/\//.test(normalized)) return '#';
  if (/^(https?|mailto|tel):/i.test(normalized)) return u;
  // 相对路径：在首个 / ? # 之前不含冒号
  const colonIdx = normalized.indexOf(':');
  const slashIdx = normalized.search(/[/?#]/);
  if (colonIdx === -1 || (slashIdx !== -1 && slashIdx < colonIdx)) return u;
  return '#';
}

const SAFE_RASTER_DATA_IMG_RE = /^data:image\/(png|jpe?g|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/i;
function safeImgSrc(url) {
  const u = String(url || '').replace(/\u0000/g, '').trim();
  if (!u) return '#';
  if (SAFE_RASTER_DATA_IMG_RE.test(u)) return u;
  const normalized = u.replace(/[\u0000-\u0020]+/g, '');
  if (/^\/\//.test(normalized)) return '#';
  if (/^https?:/i.test(normalized)) return u;
  // 仅允许相对路径（首个 / ? # 之前不含冒号），拒绝 mailto:/tel:/javascript:/data: 等协议
  const colonIdx = normalized.indexOf(':');
  const slashIdx = normalized.search(/[/?#]/);
  if (colonIdx === -1 || (slashIdx !== -1 && slashIdx < colonIdx)) return u;
  return '#';
}

export function listThemes() {
  return Object.entries(themes).map(([id, t]) => ({
    id,
    name: t.name,
    emoji: t.emoji,
    desc: t.desc,
    category: t.category,
    accent: t.accent || '#4f6ef7',
    bg: t.bg || '#ffffff',
    isDark: Boolean(t.isDark),
  }));
}

export function renderMarkdown(markdown, options = {}) {
  const themeId = typeof options.theme === 'string' && options.theme ? options.theme : 'default';
  const themeObj = Object.prototype.hasOwnProperty.call(themes, themeId) ? themes[themeId] : null;
  if (!themeObj) {
    throw new Error(`Unknown theme "${themeId}". Available: ${Object.keys(themes).join(', ')}`);
  }

  const fontFamily = Object.prototype.hasOwnProperty.call(FONT_MAP, options.fontFamily) ? options.fontFamily : 'sans';
  const rawFontSize = (options.fontSize === undefined || options.fontSize === null) ? 16 : Number(options.fontSize);
  const fontSize = (Number.isFinite(rawFontSize) && rawFontSize >= 10 && rawFontSize <= 32) ? Math.round(rawFontSize) : 16;
  const wechatFootnote = options.wechatFootnote !== false;
  const macCodeBlock = options.macCodeBlock !== false && !options.simple;
  const simple = Boolean(options.simple);
  const doStripFm = options.stripFrontmatter !== false;

  const primary = options.color && /^#[0-9a-fA-F]{6}$/.test(options.color)
    ? options.color
    : (themeObj.accent || '#4f6ef7');
  const primaryBg = primary + '14';
  const styles = themeObj.styles;

  const st = (key) => resolveStyle(styles[key], primary, primaryBg, simple);
  const { body: sourceText, frontmatter } = doStripFm
    ? stripFrontmatter(markdown)
    : { body: String(markdown || ''), frontmatter: {} };

  const footnotes = [];
  const renderFormatting = (raw) => {
    let s = escapeHtml(raw);
    s = s.replace(/\*\*([^*]+)\*\*/g, (_, t) => `<strong style="${st('strong')}">${t}</strong>`);
    s = s.replace(/(?<![A-Za-z0-9_])__([^_]+)__(?![A-Za-z0-9_])/g, (_, t) => `<strong style="${st('strong')}">${t}</strong>`);
    s = s.replace(/~~([^~]+)~~/g, (_, t) => `<del>${t}</del>`);
    s = s.replace(/(?<!\*)\*([^*\s](?:[^*]*[^*\s])?)\*(?!\*)/g, (_, t) => `<em style="${st('em')}">${t}</em>`);
    return s;
  };

  const decodeEntitiesOnce = (str) => String(str || '').replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => ({
    amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'",
  }[name]));

  const renderInline = (raw) => {
    // 剔除 NUL 字节并生成与输入绝不碰撞的随机哨兵（用连字符结尾避免污染 __ 词边界）
    const cleaned = String(raw || '').replace(/\u0000/g, '');
    let nonce = randomBytes(8).toString('hex');
    while (cleaned.includes(nonce)) nonce = randomBytes(8).toString('hex');
    const prefix = `MOPAISP-${nonce}-`;
    const slotRe = new RegExp(`${prefix}(\\d+)-`, 'g');
    const slots = [];
    const putSlot = (html, plain) => {
      const idx = slots.length;
      slots.push({ html, plain: plain !== undefined ? plain : '' });
      return `${prefix}${idx}-`;
    };
    const restorePlain = (str) => String(str).replace(slotRe, (m, i) => {
      const n = Number(i);
      return n >= 0 && n < slots.length ? slots[n].plain : m;
    });
    const restoreHtml = (str) => String(str).replace(slotRe, (m, i) => {
      const n = Number(i);
      return n >= 0 && n < slots.length ? slots[n].html : m;
    });

    // 1 & 2. 单趟扫描行内代码与代码外的反斜杠转义（\`not code\` 正确转义，代码内 \ 保持原样）
    const ESCAPABLE = new Set('\\`*_{}[]()#+-.!~|');
    let s = '';
    for (let i = 0; i < cleaned.length; ) {
      const ch = cleaned[i];
      if (ch === '\\' && i + 1 < cleaned.length && ESCAPABLE.has(cleaned[i + 1])) {
        const nextCh = cleaned[i + 1];
        s += putSlot(escapeHtml(nextCh), nextCh);
        i += 2;
        continue;
      }
      if (ch === '`') {
        const end = cleaned.indexOf('`', i + 1);
        if (end !== -1 && end > i + 1) {
          const code = cleaned.slice(i + 1, end);
          s += putSlot(`<code style="${st('code_inline')}">${escapeHtml(code)}</code>`, code);
          i = end + 1;
          continue;
        }
      }
      s += ch;
      i++;
    }

    // 3. Extract images: alt 与 url 中一律还原回纯文本再转义，绝不向属性内展开 HTML 槽位
    s = s.replace(/!\[([^[\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => {
      const plainAlt = restorePlain(alt);
      const plainUrl = restorePlain(url);
      const imgStyle = simple
        ? `${st('img')}${st('img') ? '; ' : ''}max-width: 100%; height: auto;`
        : st('img');
      return putSlot(
        `<img src="${escapeHtml(safeImgSrc(plainUrl))}" alt="${escapeHtml(plainAlt)}" style="${imgStyle}">`,
        plainAlt
      );
    });

    // 4. Extract links: href 与 footnote 中还原为纯文本；label 仅单趟展开一次
    s = s.replace(/\[([^[\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
      const plainUrl = restorePlain(url);
      const href = safeHref(plainUrl);
      const renderedLabel = restoreHtml(renderFormatting(label));
      if (wechatFootnote && href && !href.startsWith('#')) {
        const num = footnotes.length + 1;
        const plainLabel = decodeEntitiesOnce(renderedLabel.replace(/<[^>]+>/g, ''));
        footnotes.push({ index: num, text: plainLabel, href });
        return putSlot(
          `<span style="${st('a')}">${renderedLabel}<sup style="color: inherit; font-size: 80%; vertical-align: super; cursor: default;">[${num}]</sup></span>`,
          plainLabel
        );
      }
      return putSlot(`<a href="${escapeHtml(href)}" style="${st('a')}">${renderedLabel}</a>`, restorePlain(label));
    });

    // 5. Escape remaining plain text and apply inline emphasis
    s = renderFormatting(s);

    // 6. Single-pass non-recursive restore (bounded & cannot loop)
    return restoreHtml(s);
  };

  const renderCodeBlock = (codeText, lang) => {
    const codeBlockStyle = styles.code_block || 'background: #282c34; color: #abb2bf;';
    const bgMatch = codeBlockStyle.match(/background:\s*([^;]+)/);
    const bgColor = bgMatch ? bgMatch[1].trim() : '#282c34';
    const colorMatch = codeBlockStyle.match(/(?:^|;\s*)color:\s*([^;]+)/);
    const textColor = colorMatch ? colorMatch[1].trim() : '#abb2bf';
    const escaped = escapeHtml(codeText);

    if (macCodeBlock) {
      const langLabel = escapeHtml(lang || 'code');
      return `<div class="mac-code-block" style="border-radius: 10px; overflow: hidden; margin: 14px 0; box-shadow: 0 4px 12px rgba(0,0,0,0.15);">`
        + `<div class="mac-code-header" style="background: ${bgColor}; padding: 10px 16px; display: flex; align-items: center; gap: 6px; border-bottom: 1px solid rgba(255,255,255,0.05);">`
        + `<span style="width: 12px; height: 12px; border-radius: 50%; background: #ff5f57; display: inline-block;"></span>`
        + `<span style="width: 12px; height: 12px; border-radius: 50%; background: #febc2e; display: inline-block;"></span>`
        + `<span style="width: 12px; height: 12px; border-radius: 50%; background: #28c840; display: inline-block;"></span>`
        + `<span style="margin-left: auto; font-size: 12px; color: ${textColor}; opacity: 0.5; font-family: -apple-system, sans-serif;">${langLabel}</span>`
        + `</div>`
        + `<pre style="background: ${bgColor}; color: ${textColor}; padding: 16px; margin: 0; font-size: 13px; line-height: 1.7; overflow-x: auto; font-family: 'SFMono-Regular', Consolas, monospace;"><code style="font-family: inherit; font-size: inherit; color: inherit; background: transparent;">${escaped}</code></pre>`
        + `</div>`;
    }

    const preStyle = simple
      ? `margin: 14px 0; padding: 14px 16px; background: ${bgColor}; color: ${textColor}; line-height: 1.7; font-family: SFMono-Regular, Consolas, monospace; font-size: 13px;`
      : st('code_block');
    return `<pre style="${preStyle}"><code style="font-family: inherit; font-size: inherit; color: inherit; background: transparent;">${escaped}</code></pre>`;
  };

  const renderBlocks = (text, inCard = false) => {
    const lines = String(text || '').split(/\r?\n/);
    const out = [];
    let i = 0;

    const isBlockStart = (line) => {
      const t = line.trim();
      if (!t) return true;
      if (/^(`{3,}|~{3,})/.test(t)) return true;
      if (/^:::(info|warning|tip|danger)\b/.test(t)) return true;
      if (/^#{1,6}\s+/.test(line)) return true;
      if (/^(?:\*\s*){3,}$|^(?:-\s*){3,}$|^(?:_\s*){3,}$/.test(t)) return true;
      if (/^>\s?/.test(t)) return true;
      if (/^\s*[-*+]\s+/.test(line)) return true;
      if (/^\s*\d+\.\s+/.test(line)) return true;
      return false;
    };

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) { i++; continue; }

      // Fenced code block
      const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const lang = fenceMatch[2].trim();
        const codeLines = [];
        i++;
        while (i < lines.length) {
          const t = lines[i].trim();
          if (t.startsWith(marker[0].repeat(marker.length)) && t === marker[0].repeat(t.length)) {
            i++;
            break;
          }
          codeLines.push(lines[i]);
          i++;
        }
        out.push(renderCodeBlock(codeLines.join('\n'), lang));
        continue;
      }

      // Info card :::info|warning|tip|danger (fence-aware)
      const cardOpen = trimmed.match(/^:::(info|warning|tip|danger)(?:\s+(.*))?$/);
      if (cardOpen) {
        let j = i + 1;
        let closed = false;
        let cardFence = null;
        while (j < lines.length) {
          const lt = lines[j].trim();
          const fm = lt.match(/^(`{3,}|~{3,})/);
          if (fm) {
            if (!cardFence) cardFence = { ch: fm[1][0], len: fm[1].length };
            else if (fm[1][0] === cardFence.ch && lt.length >= cardFence.len && lt === cardFence.ch.repeat(lt.length)) cardFence = null;
          } else if (!cardFence && lt === ':::') {
            closed = true;
            break;
          }
          j++;
        }
        if (closed) {
          const type = cardOpen[1];
          const rawTitle = (cardOpen[2] || '').trim();
          const c = INFO_CARD_COLORS[type] || INFO_CARD_COLORS.info;
          const bodyHtml = renderBlocks(lines.slice(i + 1, j).join('\n').trim(), true);
          const titleHtml = rawTitle ? renderInline(rawTitle) : `${c.icon} ${type.toUpperCase()}`;
          const cardStyle = simple
            ? `border-left: 4px solid ${c.border}; background: ${c.bg}; padding: 14px 18px; margin: 14px 0;`
            : `border-left: 4px solid ${c.border}; background: ${c.bg}; padding: 14px 18px; margin: 14px 0; border-radius: 0 8px 8px 0;`;
          out.push(
            `<div style="${cardStyle}">`
            + `<div style="font-weight: 600; color: ${c.color}; margin-bottom: 6px; font-size: 15px;">${titleHtml}</div>`
            + `<div style="color: ${c.color}; font-size: 14px; line-height: 1.7;">${bodyHtml}</div>`
            + `</div>`
          );
          i = j + 1;
          continue;
        }
      }

      // Heading
      const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const tag = `h${level}`;
        const styleKey = level <= 3 ? tag : 'h3';
        out.push(`<${tag} style="${st(styleKey)}">${renderInline(headingMatch[2].trim())}</${tag}>`);
        i++;
        continue;
      }

      // Horizontal rule
      if (/^(?:\*\s*){3,}$|^(?:-\s*){3,}$|^(?:_\s*){3,}$/.test(trimmed)) {
        out.push(`<hr style="${st('hr')}">`);
        i++;
        continue;
      }

      // GFM Table (with column alignment support)
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const splitRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
        const headers = splitRow(line);
        const aligns = splitRow(lines[i + 1]).map((cell) => {
          const left = cell.startsWith(':');
          const right = cell.endsWith(':');
          if (left && right) return 'center';
          if (right) return 'right';
          if (left) return 'left';
          return '';
        });
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitRow(lines[i]));
          i++;
        }
        const cellStyle = (baseKey, colIdx) => {
          const base = st(baseKey);
          const al = aligns[colIdx];
          if (!al) return base;
          return `${base}${base && !base.trim().endsWith(';') ? '; ' : ''}text-align: ${al};`;
        };
        const thead = `<thead><tr>${headers.map((h, ci) => `<th style="${cellStyle('th', ci)}">${renderInline(h)}</th>`).join('')}</tr></thead>`;
        const tbody = `<tbody>${rows.map((r) => `<tr>${r.map((c, ci) => `<td style="${cellStyle('td', ci)}">${renderInline(c)}</td>`).join('')}</tr>`).join('')}</tbody>`;
        out.push(`<table style="${st('table')}">${thead}${tbody}</table>`);
        continue;
      }

      // Blockquote
      if (/^>\s?/.test(trimmed)) {
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ''));
          i++;
        }
        out.push(`<blockquote style="${st('blockquote')}">${renderBlocks(qLines.join('\n'), inCard)}</blockquote>`);
        continue;
      }

      // Unordered / Ordered list (supports GFM task lists & nested sub-lists)
      const listMatch = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
      if (listMatch) {
        const renderList = (baseIndent, ordered) => {
          const tag = ordered ? 'ol' : 'ul';
          const items = [];
          while (i < lines.length) {
            const m = lines[i].match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
            if (!m) break;
            const indent = m[1].replace(/\t/g, '  ').length;
            const isOrd = /\d+\./.test(m[2]);
            if (indent < baseIndent) break;
            if (indent === baseIndent && isOrd !== ordered) break;
            if (indent > baseIndent) {
              if (items.length) {
                items[items.length - 1].children.push(renderList(indent, isOrd));
                continue;
              }
              break;
            }
            items.push({ text: m[3], children: [] });
            i++;
          }
          const renderedItems = items.map((it) => {
            const task = !ordered ? it.text.match(/^\[([ xX])\]\s+(.*)$/) : null;
            let liStyle = st('li');
            let content;
            if (task) {
              const checked = task[1].toLowerCase() === 'x';
              const badge = checked
                ? '<span data-task="done" style="display:inline-block;margin-right:6px;color:#10b981;font-weight:700;">☑</span>'
                : '<span data-task="todo" style="display:inline-block;margin-right:6px;color:#9ca3af;font-weight:700;">☐</span>';
              liStyle = `${liStyle}${liStyle && !liStyle.trim().endsWith(';') ? '; ' : ''}list-style-type: none; margin-left: -18px;`;
              content = badge + renderInline(task[2]);
            } else {
              content = renderInline(it.text);
            }
            return `<li style="${liStyle}">${content}${it.children.join('')}</li>`;
          }).join('');
          return `<${tag} style="${st(tag)}">${renderedItems}</${tag}>`;
        };
        const baseIndent = listMatch[1].replace(/\t/g, '  ').length;
        out.push(renderList(baseIndent, /\d+\./.test(listMatch[2])));
        continue;
      }

      // Paragraph
      const pLines = [line];
      i++;
      while (i < lines.length && !isBlockStart(lines[i])) {
        if (lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) break;
        pLines.push(lines[i]);
        i++;
      }
      const pStyle = inCard ? 'margin: 6px 0; line-height: 1.7;' : st('p');
      out.push(`<p style="${pStyle}">${pLines.map((l) => renderInline(l)).join('<br>')}</p>`);
    }

    return out.join('\n');
  };

  let innerHtml = renderBlocks(sourceText);

  if (wechatFootnote && footnotes.length) {
    const isDark = Boolean(themeObj.isDark);
    const borderColor = isDark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.08)';
    const titleColor = isDark ? '#e0e0e0' : '#666';
    const textColor = isDark ? '#a9b1d6' : '#999';
    const items = footnotes.map(({ index, text, href }) => {
      const line = text && text !== href ? `[${index}] ${text}: ${href}` : `[${index}] ${href}`;
      return `<p style="margin: 0 0 4px; word-break: break-all;">${escapeHtml(line)}</p>`;
    }).join('\n');
    innerHtml += `\n<section style="margin-top: 28px; padding-top: 14px; border-top: 1px solid ${borderColor}; font-size: 13px; line-height: 1.8; color: ${textColor};">`
      + `<p style="margin: 0 0 8px; font-weight: 600; color: ${titleColor};">参考资料</p>${items}</section>`;
  }

  let wrapperStyle = styles.wrapper || '';
  if (FONT_MAP[fontFamily]) {
    wrapperStyle = wrapperStyle.replace(/font-family:[^;]+;/, `font-family: ${FONT_MAP[fontFamily]};`);
  }
  if (fontSize) {
    wrapperStyle = wrapperStyle.replace(/font-size:\s*\d+px;/, `font-size: ${fontSize}px;`);
  }
  wrapperStyle = resolveStyle(wrapperStyle, primary, primaryBg, simple);

  const fragment = `<div style="${wrapperStyle}">\n${innerHtml}\n</div>`;
  const outline = extractOutline(markdown);

  if (!options.fullDocument) {
    return { html: fragment, title: frontmatter.title || outline.title, theme: themeId, color: primary, outline };
  }

  const bg = themeObj.bg || '#ffffff';
  const docTitle = escapeHtml(frontmatter.title || outline.title);
  const fullHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https: http: data:; font-src data:;">
  <title>${docTitle}</title>
  <style>body { margin: 0; background: ${bg}; } .preview-body { max-width: 680px; margin: 0 auto; padding: 20px; }</style>
</head>
<body>
<article class="preview-body">
${fragment}
</article>
</body>
</html>`;

  return { html: fullHtml, title: frontmatter.title || outline.title, theme: themeId, color: primary, outline };
}

export { themes, colorPresets };
