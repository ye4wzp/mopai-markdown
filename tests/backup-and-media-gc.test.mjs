import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const docsModulePath = path.resolve(import.meta.dirname, '../js/docs-store.js');
const mediaModulePath = path.resolve(import.meta.dirname, '../js/media-store.js');
const humanizerModulePath = path.resolve(import.meta.dirname, '../js/humanizer.js');
const aiClientModulePath = path.resolve(import.meta.dirname, '../js/ai-client.js');
const xhsModulePath = path.resolve(import.meta.dirname, '../js/xhs-cards.js');

async function loadFreshUmd(filePath, globalName, { indexedDB: mockIdb = undefined, fetch: mockFetch = globalThis.fetch } = {}) {
  const code = await readFile(filePath, 'utf8');
  const root = { fetch: mockFetch };
  const runner = new Function('window', 'globalThis', 'module', 'exports', 'indexedDB', 'fetch', `${code}\nreturn window.${globalName};`);
  return runner(root, root, undefined, undefined, mockIdb, mockFetch);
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
  assert.match(appSrc, /humanizerHelper\.applyRewritePatch\(/, 'app.js applyHumanizeProposal must route through fail-closed applyRewritePatch');
});

test('humanizer applyRewritePatch fails closed when selection is modified, ambiguous, or doc switched', async () => {
  const humanizer = await loadFreshUmd(humanizerModulePath, 'MoPaiHumanizer');
  const doc = '# 开头\n\n需要改写的一段话，字数足够长。\n\n结尾段落。';
  const before = '需要改写的一段话，字数足够长。';
  const selStart = doc.indexOf(before);
  const selEnd = selStart + before.length;

  // 1. Exact range match replaces only the selected slice
  const exact = humanizer.applyRewritePatch({
    currentDoc: doc,
    currentDocId: 'doc-a',
    proposalDocId: 'doc-a',
    before,
    after: '改写后的自然句子。',
    isSelection: true,
    selStart,
    selEnd,
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.matchedBy, 'range');
  assert.equal(exact.nextDoc, '# 开头\n\n改写后的自然句子。\n\n结尾段落。');

  // 2. Shifted unique match still replaces only that unique paragraph
  const shiftedDoc = '# 新增前言\n\n' + doc;
  const shifted = humanizer.applyRewritePatch({
    currentDoc: shiftedDoc,
    currentDocId: 'doc-a',
    proposalDocId: 'doc-a',
    before,
    after: '改写后的自然句子。',
    isSelection: true,
    selStart,
    selEnd,
  });
  assert.equal(shifted.ok, true);
  assert.equal(shifted.matchedBy, 'unique-substring');
  assert.equal(shifted.nextDoc, '# 新增前言\n\n# 开头\n\n改写后的自然句子。\n\n结尾段落。');

  // 3. User edited inside the selected paragraph while waiting for AI -> MUST fail closed, NEVER overwrite full doc
  const editedDoc = doc.replace('字数足够长', '我刚手改过');
  const missing = humanizer.applyRewritePatch({
    currentDoc: editedDoc,
    currentDocId: 'doc-a',
    proposalDocId: 'doc-a',
    before,
    after: '改写后的自然句子。',
    isSelection: true,
    selStart,
    selEnd,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'selection-missing');
  assert.equal(missing.nextDoc, undefined);

  // 4. Shifted doc with duplicate occurrences -> MUST refuse ambiguous replacement
  const dupDoc = '# 新增较长前言导致选区偏移\n\n' + before + '\n\n中间\n\n' + before + '\n\n结尾';
  const ambiguous = humanizer.applyRewritePatch({
    currentDoc: dupDoc,
    currentDocId: 'doc-a',
    proposalDocId: 'doc-a',
    before,
    after: '改写后的自然句子。',
    isSelection: true,
    selStart,
    selEnd,
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.reason, 'selection-ambiguous');

  // 5. Switched to another doc while waiting -> MUST refuse both selection and whole-doc overwrite
  const switched = humanizer.applyRewritePatch({
    currentDoc: '# 另一篇草稿',
    currentDocId: 'doc-b',
    proposalDocId: 'doc-a',
    before,
    after: '改写后的自然句子。',
    isSelection: false,
    selStart: 0,
    selEnd: doc.length,
  });
  assert.equal(switched.ok, false);
  assert.equal(switched.reason, 'doc-switched');

  // 6. Whole-doc rewrite flags whether doc changed during AI wait
  const fullChanged = humanizer.applyRewritePatch({
    currentDoc: doc + '\n新增一句',
    currentDocId: 'doc-a',
    proposalDocId: 'doc-a',
    before: doc,
    after: '# 新全文',
    isSelection: false,
  });
  assert.equal(fullChanged.ok, true);
  assert.equal(fullChanged.docChanged, true);

  // 7. Empty proposalDocId vs non-empty currentDocId must fail closed
  const emptyDocId = humanizer.applyRewritePatch({
    currentDoc: doc,
    currentDocId: 'doc-b',
    proposalDocId: '',
    before,
    after: '不应写入',
    isSelection: true,
    selStart,
    selEnd,
  });
  assert.equal(emptyDocId.ok, false);
  assert.equal(emptyDocId.reason, 'doc-switched');
});

test('ai-client.js blocks __proto__ tool_call index pollution and non-loopback http endpoints', async () => {
  const sseChunks = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":"__proto__","id":"bad","function":{"name":"polluted","arguments":"{}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":999999,"id":"oom","function":{"name":"huge","arguments":"{}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n',
    'data: [DONE]\n\n',
  ];
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        for (const chunk of sseChunks) controller.enqueue(enc.encode(chunk));
        controller.close();
      },
    }),
  });
  const client = await loadFreshUmd(aiClientModulePath, 'aiClient', { fetch: mockFetch });
  assert.throws(() => client.resolveEndpoint('http://api.example.com/v1'), /HTTPS|https/);
  assert.doesNotThrow(() => client.resolveEndpoint('http://127.0.0.1:11434/v1'));

  const res = await client.chatStream({
    provider: 'custom',
    baseUrl: 'http://127.0.0.1:11434/v1',
    messages: [{ role: 'user', content: 'hi' }],
    onDelta: () => {},
  });
  assert.equal(res.text, 'hello');
  assert.equal(res.toolCalls.length, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(Array.prototype, 'polluted'), false);
});

test('media-store.js rejects SVG/malformed data URLs and unsafe GitHub path segments', async () => {
  const media = await loadFreshUmd(mediaModulePath, 'MoPaiMedia');
  assert.equal(media.normalizeLocalImageRecord({ id: 'img_1', dataUrl: 'data:image/png;charset=utf-8,)' }), null);
  assert.equal(media.normalizeLocalImageRecord({ id: 'img_2', dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' }), null);
  assert.ok(media.normalizeLocalImageRecord({ id: 'img_3', dataUrl: TINY_PNG }));

  const fakePrepared = { mime: 'image/png', dataUrl: TINY_PNG, size: 100 };
  await assert.rejects(
    () => media.uploadToGithub
      ? media.uploadToGithub(fakePrepared, 'a.png', { owner: '../evil', repo: 'r', branch: 'main', token: 't' })
      : media.uploadImage({ type: 'image/png', name: 'a.png' }, { provider: 'github', github: { owner: '../evil', repo: 'r', branch: 'main', token: 't' } }),
    /非法|无效|字符|路径|owner|用户名|compress|FileReader/i
  );
  assert.throws(() => media.buildGithubUrl({ owner: 'u', repo: 'r', branch: 'main', cdnType: 'custom', customDomain: 'javascript:alert(1)' }, 'a.png'));
});

test('humanizer.js hardening: quickCleanLocal, sanitizeRewriteOutput, maskNonProse, verifyFidelity, computeLineDiff', async () => {
  const h = await loadFreshUmd(humanizerModulePath, 'MoPaiHumanizer');

  // quickCleanLocal keeps frontmatter, substantive long lines, and blank lines inside code blocks
  const doc = [
    '---',
    'title: 希望以上内容对您有所帮助',
    '---',
    '好的！以下为您整理：',
    '',
    '下面是一段包含重要数据 42% 和 https://example.com 的实质正文，绝不能因为开头像总结就被误删，希望以上内容对您有所帮助！',
    '',
    '```js',
    'const a = 1;',
    '',
    '',
    'const b = 2;',
    '```',
  ].join('\n');
  const cleaned = h.quickCleanLocal(doc);
  assert(cleaned.text.includes('title: 希望以上内容对您有所帮助'), 'Frontmatter must not be stripped');
  assert(cleaned.text.includes('42%'), 'Substantive line with facts/URL must not be stripped');
  assert(cleaned.text.includes('const a = 1;\n\n\nconst b = 2;'), 'Blank lines inside code block must be preserved');

  // sanitizeRewriteOutput keeps two separate fenced code blocks intact
  const twoFences = '```js\nconst a = 1;\n```\n\n中间正文。\n\n```py\nb = 2\n```';
  assert.equal(h.sanitizeRewriteOutput(twoFences, twoFences), twoFences);

  // maskNonProse & extractPlainTextForDetector preserve prose between < and >
  const mathDoc = '当 x < 10 时很稳定，而当 y > 20 时需要限流。';
  const plain = h.extractPlainTextForDetector(mathDoc);
  assert(plain.includes('时很稳定') && plain.includes('而当'), 'Math < ... > must not swallow prose between them');

  // verifyFidelity catches 10% -> 110% and dropped img:img_1, accepts 100MB -> 100mb
  const fid1 = h.verifyFidelity('耗时下降 10%，见 ![图](img:img_1)，内存 100MB。', '耗时下降 110%，内存 100mb。');
  assert.equal(fid1.ok, false);
  assert(fid1.missing.includes('10%'), '10% must not falsely match 110%');
  assert(fid1.missing.includes('img:img_1'), 'Dropped img:img_1 must be flagged');
  const fid2 = h.verifyFidelity('内存 100MB。', '内存 100mb。');
  assert.equal(fid2.ok, true, 'Unit case 100MB -> 100mb should pass');

  // computeLineDiff normalizes CRLF and trims prefix/suffix on 400-line docs
  const beforeLines = Array.from({ length: 400 }, (_, i) => `line-${i}`);
  const afterLines = beforeLines.slice();
  afterLines[200] = 'line-200-edited';
  const diff = h.computeLineDiff(beforeLines.join('\r\n'), afterLines.join('\n'));
  assert.equal(diff.changed, true);
  assert.equal(diff.removed, 1);
  assert.equal(diff.added, 1);
});

test('xhs-cards.js validates data URLs strictly', async () => {
  const xhs = await loadFreshUmd(xhsModulePath, 'MoPaiXhsCards');
  assert.throws(() => xhs.dataUrlToUint8Array('data:,'));
  assert.throws(() => xhs.dataUrlToUint8Array(null));
  assert.throws(() => xhs.dataUrlToUint8Array('not-a-data-url'));
  const bytes = xhs.dataUrlToUint8Array(TINY_PNG);
  assert(bytes instanceof Uint8Array && bytes.length > 0);

  // Split ordered list keeps start offset (start="3")
  const pages = xhs.paginateBlocksWithMeasurer(
    [{
      html: '<ol><li>1</li><li>2</li><li>3</li><li>4</li></ol>',
      listItems: ['<li>1</li>', '<li>2</li>', '<li>3</li>', '<li>4</li>'],
      wrapList: (items, offset) => `<ol start="${1 + offset}">${items.join('')}</ol>`,
    }],
    {
      maxBodyHeight: 100,
      splitByHr: false,
      measureHeight: (blocks) => blocks.reduce((sum, b) => sum + ((b.html.match(/<li>/g) || []).length * 45), 0),
    }
  );
  assert.equal(pages.length, 2);
  assert.match(pages[1][0].html, /start="3"/);

  // buildZipBytes strips dot-only / traversal path segments iteratively
  const zipBytes = xhs.buildZipBytes([{ name: '....//a/../evil.txt', bytes: new Uint8Array([65, 66]) }]);
  const zipAscii = Buffer.from(zipBytes).toString('latin1');
  assert(!zipAscii.includes('..'), 'ZIP entry name must never contain .. segments');
  assert(zipAscii.includes('a/evil.txt'));
});
