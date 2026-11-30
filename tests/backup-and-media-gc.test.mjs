import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const docsModulePath = path.resolve(import.meta.dirname, '../js/docs-store.js');
const mediaModulePath = path.resolve(import.meta.dirname, '../js/media-store.js');

async function loadFreshUmd(filePath, globalName, { indexedDB: mockIdb = undefined } = {}) {
  const code = await readFile(filePath, 'utf8');
  const root = {};
  const runner = new Function('window', 'globalThis', 'module', 'exports', 'indexedDB', `${code}\nreturn window.${globalName};`);
  return runner(root, root, undefined, undefined, mockIdb);
}

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('collectUsedImageIds scans current texts, all multi-doc drafts, and history entries', async () => {
  const media = await loadFreshUmd(mediaModulePath, 'MoPaiMedia');
  const used = media.collectUsedImageIds({
    texts: ['# 当前稿件\n![a](img:img_active_1)'],
    docs: [
      { id: 'doc-1', content: '![a](img:img_active_1)' },
      { id: 'doc-2', content: '其他草稿独有图片 ![b](img:img_other_draft_2) 和 ![c](img:img_other_draft_3)' },
    ],
    history: [
      { id: 1, content: '历史快照独有图片 ![h](img:img_hist_4)' },
    ],
  });

  assert.deepEqual(
    [...used].sort(),
    ['img_active_1', 'img_hist_4', 'img_other_draft_2', 'img_other_draft_3']
  );
});

test('media-store pruneUnusedLocalImages preserves images referenced by inactive drafts and removes orphans', async () => {
  const media = await loadFreshUmd(mediaModulePath, 'MoPaiMedia');
  await media.replaceAllLocalImages([
    { id: 'img_active_1', name: 'a.png', dataUrl: TINY_PNG, createdAt: 1000 },
    { id: 'img_other_2', name: 'b.png', dataUrl: TINY_PNG, createdAt: 2000 },
    { id: 'img_orphan_3', name: 'c.png', dataUrl: TINY_PNG, createdAt: 3000 },
  ]);

  const used = media.collectUsedImageIds({
    texts: ['![a](img:img_active_1)'],
    docs: [{ id: 'doc-b', content: '![b](img:img_other_2)' }],
    history: [],
  });

  const result = await media.pruneUnusedLocalImages(used);
  assert.equal(result.removed, 1);

  const remaining = await media.listLocalImages();
  assert.deepEqual(remaining.map((r) => r.id).sort(), ['img_active_1', 'img_other_2']);
});

test('media-store replaceAllLocalImages filters unsafe/invalid URLs and deduplicates by id', async () => {
  const media = await loadFreshUmd(mediaModulePath, 'MoPaiMedia');
  const rows = await media.replaceAllLocalImages([
    { id: 'img_ok_1', name: 'ok.png', dataUrl: TINY_PNG, createdAt: 100 },
    { id: 'img_bad_xss', name: 'bad.html', dataUrl: 'data:text/html;base64,PHNjcmlwdD4=', createdAt: 200 },
    { id: 'img_bad_js', name: 'js.png', dataUrl: 'javascript:alert(1)', createdAt: 300 },
    { id: 'img_ok_1', name: 'ok-updated.png', dataUrl: TINY_PNG, createdAt: 400 },
  ]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'img_ok_1');
  assert.equal(rows[0].name, 'ok-updated.png');
  await assert.rejects(() => media.replaceAllLocalImages('not-an-array'), TypeError);
  await assert.rejects(() => media.pruneUnusedLocalImages(null), TypeError);
});

test('docs-store replaceAllDocs normalizes, deduplicates by latest updatedAt, and replaces atomically', async () => {
  const docs = await loadFreshUmd(docsModulePath, 'MoPaiDocs');
  await docs.saveDoc({ id: 'stale-doc', content: '# 旧草稿' });

  const restored = await docs.replaceAllDocs([
    { id: 'doc-a', content: '# 第一篇旧版', theme: 'default', createdAt: 1000, updatedAt: 1000 },
    { id: 'doc-a', content: '# 第一篇新版', theme: 'amber', createdAt: 1000, updatedAt: 2000 },
    { id: 'doc-b', content: '# 第二篇', theme: 'forest', createdAt: 1500, updatedAt: 1500 },
  ]);

  assert.equal(restored.length, 2);
  assert.equal(restored[0].id, 'doc-a');
  assert.equal(restored[0].title, '第一篇新版');
  assert.equal(restored[0].theme, 'amber');
  assert.equal(restored[1].id, 'doc-b');

  const listed = await docs.listDocs();
  assert.deepEqual(listed.map((d) => d.id), ['doc-a', 'doc-b']);
  await assert.rejects(() => docs.replaceAllDocs(null), TypeError);
});

test('docs-store and media-store fail closed under strict mode when IndexedDB fails to open', async () => {
  const failingIndexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.error = new Error('Simulated IDB open failure');
        if (typeof req.onerror === 'function') req.onerror();
      });
      return req;
    },
  };

  const docs = await loadFreshUmd(docsModulePath, 'MoPaiDocs', { indexedDB: failingIndexedDB });
  const media = await loadFreshUmd(mediaModulePath, 'MoPaiMedia', { indexedDB: failingIndexedDB });

  await assert.rejects(() => docs.listDocs({ strict: true }), /IndexedDB/);
  await assert.rejects(() => docs.replaceAllDocs([]), /IndexedDB/);
  await assert.rejects(() => media.listLocalImages({ strict: true }), /IndexedDB/);
  await assert.rejects(() => media.replaceAllLocalImages([]), /IndexedDB/);
  await assert.rejects(() => media.pruneUnusedLocalImages(new Set()), /IndexedDB/);
});

test('guardrail: every IndexedDB store in js/ is registered and wired into backup, restore, and fail-closed GC', async () => {
  const jsDir = path.resolve(import.meta.dirname, '../js');
  const files = (await readdir(jsDir)).filter((f) => f.endsWith('.js')).sort();
  const discoveredDbs = [];

  for (const file of files) {
    const src = await readFile(path.join(jsDir, file), 'utf8');
    if (!src.includes('indexedDB.open')) continue;
    const m = src.match(/const\s+DB_NAME\s*=\s*['"]([^'"]+)['"]/);
    assert(m, `${file} calls indexedDB.open() without declaring const DB_NAME = '...'`);
    discoveredDbs.push(m[1]);
  }

  // Any new IndexedDB store added in the future MUST be wired into exportBackup, importBackup,
  // and image-reference GC (if it stores Markdown/content) before updating this list.
  assert.deepEqual(
    discoveredDbs.sort(),
    ['mopai-docs-db', 'mopai-media-db'],
    'Unregistered IndexedDB database detected! Wire it into full backup/restore and GC, then update this guardrail.'
  );

  const appSrc = await readFile(path.join(jsDir, 'app.js'), 'utf8');
  assert.match(appSrc, /docsHelper\.listDocs\(\{\s*strict:\s*true\s*\}\)/, 'app.js must strictly read mopai-docs-db for backup and GC');
  assert.match(appSrc, /mediaHelper\.listLocalImages\(\{\s*strict:\s*true\s*\}\)/, 'app.js must strictly read mopai-media-db for backup');
  assert.match(appSrc, /docsHelper\.replaceAllDocs\(/, 'app.js importBackup must restore mopai-docs-db');
  assert.match(appSrc, /mediaHelper\.replaceAllLocalImages\(/, 'app.js importBackup must restore mopai-media-db');
});
