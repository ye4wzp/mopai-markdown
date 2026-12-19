# AGENTS.md

Instructions for coding agents working on MoPai 墨排.

## Agent skills

### Issue tracker

Issues live as GitHub issues on `ye4wzp/mopai-markdown`, driven through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: one `CONTEXT.md` and one `docs/adr/` at the repo root, both created lazily. See `docs/agents/domain.md`.

## Data safety & storage invariants

MoPai persists user data across **four** browser storage surfaces:
1. `localStorage` (`md-converter-*`): active draft mirror (`md-converter-draft`), paired draft metadata (`md-converter-draft-meta`, guarding against multi-tab/quota overwrite), history snapshots, settings, cloud upload records.
2. `sessionStorage` (`md-converter-draft`): isolated single-document draft when opened via `?load=<same-origin .md path>`.
3. IndexedDB `mopai-docs-db` (`js/docs-store.js`): multi-document drafts.
4. IndexedDB `mopai-media-db` (`js/media-store.js`): local compressed images (`img:<id>`).

Whenever adding/migrating any persistent store, or modifying backup, restore, export, history deletion, or media cleanup:
- **Full-surface backup & restore**: `exportBackup` / `importBackup` in `js/app.js` MUST include every persistent store (flushing debounced writes before export, halting autosave races during import, and staying backward-compatible with legacy v1–v3 backups without wiping existing IndexedDB data).
- **Full-surface reference GC**: Image reference collection (`collectUsedImageIdsSafe`) MUST scan the active editor, `md-converter-draft`, `md-converter-history`, AND every document in `mopai-docs-db` (`listDocs({ strict: true })`).
- **Fail-closed on read error**: Never prune or delete images if any reference source fails to load; abort cleanup and alert instead of falling back to an empty set.
- **Fail-closed on async rewrite/patch apply**: Selection rewrites and AI text tools MUST verify target `docId` and exact/unique selection match via `MoPaiHumanizer.applyRewritePatch` before mutating `markdownText`; if the selection was edited mid-flight, became ambiguous, or the active document switched, abort and surface an error rather than overwriting the full document.
- **Rendering XSS & DOMPurify fail-closed**: Pre-sanitize `markdown-it` output before parsing inside an inert document (`document.implementation.createHTMLDocument('')`), then post-sanitize styled HTML. When `window.DOMPurify` is unavailable, fall back to `markdown-it({ html: false })` instead of raw HTML.
- **MCP filesystem confinement**: `bin/mopai-mcp.mjs` restricts file access (`format_file`, `extract_outline`, `publish_wechat_draft`) to `MOPAI_ALLOWED_ROOTS` (defaults to `[process.cwd()]`), enforcing `realpathSync`, file size cap, and `overwrite: false` by default.
- **Automated guardrails**: Register any new IndexedDB store and update regression tests in `tests/backup-and-media-gc.test.mjs` and `tests/publish-html.test.mjs` (`npm test` enforces IndexedDB coverage).
