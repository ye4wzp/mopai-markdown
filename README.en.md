<div align="center">

<img src="docs/media/hero-cover.png" alt="MoPai — Markdown Typesetting" width="820">

# MoPai ✒️

**More than a formatter — tell an AI how you want it typeset, then distribute to 14+ platforms in one click.**

A local, install-free Markdown typesetting tool built for creators on WeChat Official Accounts, Zhihu, CSDN and other Chinese content platforms.

[![▶ Live Demo](https://img.shields.io/badge/▶_Live-Demo-4f6ef7?style=for-the-badge)](https://mopai-markdown.vercel.app)

[![test](https://github.com/ye4wzp/mopai-markdown/actions/workflows/test.yml/badge.svg)](https://github.com/ye4wzp/mopai-markdown/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)
![Vue 3](https://img.shields.io/badge/Vue-3-4FC08D?style=flat-square&logo=vuedotjs)
![PWA](https://img.shields.io/badge/PWA-installable-5a0fc8?style=flat-square)

**English** · [中文](README.md)

<img src="screenshots/main.png" alt="MoPai main interface" width="820">

👉 **No install needed — try it now: <https://mopai-markdown.vercel.app>**

</div>

## 🔥 Why MoPai

There are plenty of "Markdown → WeChat" formatters. MoPai aims at the **full write-to-publish loop**. Here's what sets it apart from a plain formatter:

- 🤖 **AI typesetter & 10-dimension humanizer** — "switch to the tech theme and make the accent WeChat green" just works across all 13 themes. Includes an offline 10-dimension AI-flavor linter, 3 rewrite intensities, fact-anchor preservation, line-level diff confirmation, and a one-click Zhuque AI-detector shortcut.
- 📚 **Multi-doc drafts & local media library (IndexedDB)** — manage multiple drafts with search/duplicate/switch, plus an IndexedDB media library (with GitHub CDN / SM.MS / custom HTTP upload routing) and v4 JSON full backup/restore (secrets stripped by default, rollback on failure, v3-compatible).
- 🔌 **CLI + MCP + WeChat draft publishing** — zero-dependency CLI (`bin/mopai.mjs`), stdio MCP Server (`bin/mopai-mcp.mjs`), and `?load=` draft injection let scripts and coding agents render themed HTML, open drafts directly in the editor, or push drafts straight to WeChat Official Accounts (`publish-wechat` / `publish_wechat_draft`).
- 🚀 **One-click multi-platform distribution** — copies content in each platform's best format for 14 platforms; pairs with the [WechatSync](https://github.com/wechatsync/Wechatsync) extension to push drafts to 29+ platforms.
- 🖼️ **Rich exports & Xiaohongshu cards** — Markdown / HTML / PDF / long-image PNG / Word (`.docx`) / JSON backup, plus auto-paginated 3:4 & 1:1 Xiaohongshu knowledge cards (single PNG & zero-dep ZIP export).
- 📱 **Works offline & mobile-ready** — installable PWA with PNG icons; responsive mobile UI (`100dvh`, bottom action bar, `16px` inputs) and fail-closed DOMPurify sanitization.
- 🎨 **13 themes + deep customization** — dark mode, custom accent color, fonts, and custom CSS.

## ✨ Features

- **Editor** — live preview, undo/redo (50 steps), 300ms debounced render, formatting toolbar, Tab indent, find & replace, focus mode, line numbers, keyboard shortcuts.
- **Themes & styling** — 13 themes, dark mode, 12 preset accent colors + picker, 3 font families × 5 sizes, custom CSS, macOS-style code blocks.
- **Publish & distribute** — 14-platform one-click copy with per-platform format (rich text / Markdown / excerpt); WechatSync integration; ⌘⇧C to copy rich text straight into the WeChat editor.
- **Preview & export** — mobile preview, responsive mobile UI, export Markdown / HTML / PDF / long image / Word / Xiaohongshu cards (3:4 & 1:1) / v4 JSON backup, synced scrolling.
- **Images** — paste (⌘V) / drag-drop, IndexedDB local library with `img:<id>` placeholders and safe orphan cleanup, multi-host routing (GitHub CDN, SM.MS, custom HTTP endpoint).
- **More** — floating TOC, WeChat link-to-footnote, Mermaid diagrams, 10 writing templates, autosaved multi-doc drafts, word count / reading time, word-count goal, PWA install.

## 🚀 Quick start

It's a pure front-end project — no build step, no dependencies.

```bash
git clone https://github.com/ye4wzp/mopai-markdown.git
cd mopai-markdown
npm start   # or: node bin/mopai.mjs serve --port 8080 (Node 22+, zero deps)
open http://127.0.0.1:8080
```

Or just use the hosted demo: <https://mopai-markdown.vercel.app>

## 🔄 Multi-platform distribution (WechatSync)

1. Install the [Article Sync Assistant Chrome extension](https://chrome.google.com/webstore/detail/hchobocdmclopcbnibdnoafilagadion)
2. Log into your target platforms in the browser
3. Write / format your article in MoPai
4. Toolbar → **Export ▾** → **🚀 Distribute to multiple platforms**
5. Pick platforms in the WechatSync dialog and publish (as drafts you can review)

## 🛠️ CLI & MCP Server

Zero npm dependencies — runs directly on Node 22+:

```bash
node bin/mopai.mjs themes
node bin/mopai.mjs render article.md --theme tech --color "#07c160" --full -o out.html
node bin/mopai.mjs outline article.md --json
node bin/mopai.mjs publish-wechat article.md --theme tech --auto-cover --dry-run
node bin/mopai.mjs serve --port 8080
node bin/mopai-mcp.mjs   # stdio MCP server: list_themes, render_markdown, format_file, extract_outline, publish_wechat_draft
```

> The MCP server restricts filesystem access to `process.cwd()` by default; set `MOPAI_ALLOWED_ROOTS` (separated by `:` on POSIX or `;` on Windows) to allow additional directories.

## 🧪 Development

```bash
npm test   # runs Chrome CDP integration tests + CLI/MCP unit tests (needs Node 22+ and Chrome)
```

## 🙏 Credits

Inspired by [huasheng_editor](https://github.com/alchaincyf/huasheng_editor), [doocs/md](https://github.com/doocs/md), and built on [WechatSync](https://github.com/wechatsync/Wechatsync), [markdown-it](https://github.com/markdown-it/markdown-it), [Highlight.js](https://github.com/highlightjs/highlight.js), and [Mermaid](https://github.com/mermaid-js/mermaid).

## 📄 License

[MIT](LICENSE) © 2026 ye4wzp
