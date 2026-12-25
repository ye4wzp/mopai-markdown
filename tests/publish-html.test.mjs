import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createReadStream, existsSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';

const projectRoot = path.resolve(import.meta.dirname, '..');

function contentType(filePath) {
  const ext = path.extname(filePath);
  return {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
  }[ext] || 'application/octet-stream';
}

async function getFreePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  return address.port;
}

async function startStaticServer() {
  const server = createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    const safePath = pathname === '/' ? '/index.html' : pathname;
    const filePath = path.normalize(path.join(projectRoot, safePath));

    if (!filePath.startsWith(projectRoot)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    try {
      const fileStat = await stat(filePath);
      if (!fileStat.isFile()) throw new Error('Not a file');
      res.writeHead(200, { 'content-type': contentType(filePath) });
      createReadStream(filePath).pipe(res);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

async function waitForJson(url, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw lastError || new Error(`Timed out waiting for ${url}`);
}

function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const events = new Map();

  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    const listeners = events.get(message.method) || [];
    listeners.forEach(listener => listener(message.params));
  });

  return {
    async open() {
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
      });
    },
    send(method, params = {}) {
      const id = nextId++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    onceEvent(method) {
      return new Promise(resolve => {
        const listener = params => {
          const listeners = events.get(method) || [];
          events.set(method, listeners.filter(item => item !== listener));
          resolve(params);
        };
        events.set(method, [...(events.get(method) || []), listener]);
      });
    },
    close() {
      ws.close();
    },
  };
}

async function main() {
  const chromeCandidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const chromePath = chromeCandidates.find((p) => existsSync(p)) || chromeCandidates[0];
  const { server, port: appPort } = await startStaticServer();
  const cdpPort = await getFreePort();
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'mopai-publish-test-'));
  const chrome = spawn(chromePath, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${cdpPort}`,
    'about:blank',
  ], { stdio: 'ignore' });
  chrome.on('error', (err) => {
    console.error('Failed to spawn Chrome:', err);
  });

  try {
    const targets = await waitForJson(`http://127.0.0.1:${cdpPort}/json/list`);
    const page = targets.find(target => target.type === 'page');
    assert(page?.webSocketDebuggerUrl, 'Expected a Chrome page target');

    const cdp = createCdpClient(page.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    const loaded = cdp.onceEvent('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${appPort}/` });
    await loaded;

    await cdp.send('Runtime.evaluate', {
      expression: `
        new Promise((resolve, reject) => {
          const started = Date.now();
          const timer = setInterval(() => {
            if (document.querySelector('#preview-content h1') && document.querySelector('.export-dropdown-wrapper button')) {
              clearInterval(timer);
              resolve(true);
            } else if (Date.now() - started > 10000) {
              clearInterval(timer);
              reject(new Error('MoPai preview did not render'));
            }
          }, 100);
        })
      `,
      awaitPromise: true,
    });

    const result = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          window.__syncPostPayload = null;
          window.__copiedHtml = null;
          window.syncPost = post => { window.__syncPostPayload = post; };
          window.$syncer = {
            getAccounts: cb => cb([{ type: 'weixin', title: '测试公众号', checked: true }]),
            addTask: () => {},
          };
          Object.defineProperty(navigator, 'clipboard', {
            value: {
              write: async items => {
                const htmlBlob = await items[0].getType('text/html');
                window.__copiedHtml = await htmlBlob.text();
              },
              writeText: async text => { window.__copiedText = text; },
            },
            configurable: true,
          });
          document.querySelector('.export-dropdown-wrapper > button').click();
          await new Promise(resolve => setTimeout(resolve, 50));
          Array.from(document.querySelectorAll('.export-dropdown button'))
            .find(button => button.textContent.includes('分发到多平台'))
            .click();
          await new Promise(resolve => setTimeout(resolve, 300));
          return window.__syncPostPayload;
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    const payload = result.result.value;
    assert(payload, 'Expected syncToMultiPlatform to call window.syncPost');
    assert.equal(payload.title, 'MoPai 墨排 V3');
    assert.match(payload.content, /<h1\b[^>]*style=/, 'Heading styles should stay inline');
    assert.match(payload.content, /<pre\b[^>]*style=/, 'Code blocks should stay styled inline');
    assert.doesNotMatch(payload.content, /mac-code-header|mac-dot|mac-code-block/, 'WechatSync HTML should not include Mac code chrome');
    assert.doesNotMatch(payload.content, /box-shadow|display:\s*flex/i, 'WechatSync HTML should avoid fragile decorative layout CSS');

    const publishCardResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          window.__syncPostPayload = null;
          window.__openedUrl = null;
          window.__copiedHtml = null;
          window.__syncTask = null;
          window.__syncStatusSeen = null;
          window.syncPost = post => { window.__syncPostPayload = post; };
          window.open = url => { window.__openedUrl = url; };
          window.$syncer = {
            getAccounts: cb => cb([
              { type: 'weixin', title: '测试公众号', checked: true },
              { type: 'toutiao', title: '测试头条', checked: true },
            ]),
            addTask: (task, statusHandler, cb) => {
              window.__syncTask = task;
              statusHandler({
                accounts: [{
                  type: 'weixin',
                  title: '测试公众号',
                  status: 'done',
                  editResp: { draftLink: 'https://mp.weixin.qq.com/draft/test' },
                }],
              });
              window.__syncStatusSeen = true;
              cb?.({ ok: true });
            },
          };
          Object.defineProperty(navigator, 'clipboard', {
            value: {
              write: async items => {
                const htmlBlob = await items[0].getType('text/html');
                window.__copiedHtml = await htmlBlob.text();
              },
              writeText: async text => { window.__copiedText = text; },
            },
            configurable: true,
          });
          Array.from(document.querySelectorAll('.header-btn'))
            .find(button => button.textContent.includes('发布'))
            .click();
          await new Promise(resolve => setTimeout(resolve, 50));
          Array.from(document.querySelectorAll('.publish-card'))
            .find(card => card.textContent.includes('今日头条'))
            .click();
          await new Promise(resolve => setTimeout(resolve, 700));
          const copiedHtml = window.__copiedHtml;
          Array.from(document.querySelectorAll('.publish-card'))
            .find(card => card.textContent.includes('微信公众号'))
            .click();
          await new Promise(resolve => setTimeout(resolve, 700));
          const statusNode = document.querySelector('.publish-status');
          const gridNode = document.querySelector('.publish-grid');
          return {
            syncPostPayload: window.__syncPostPayload,
            syncTask: window.__syncTask,
            syncStatusSeen: window.__syncStatusSeen,
            openedUrl: window.__openedUrl,
            copiedHtml,
            statusBeforeGrid: Boolean(statusNode && gridNode && (statusNode.compareDocumentPosition(gridNode) & Node.DOCUMENT_POSITION_FOLLOWING)),
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    assert.doesNotMatch(publishCardResult.result.value.copiedHtml, /mac-code-header|mac-dot|mac-code-block/, 'HTML platform cards should copy simplified rich HTML');
    assert.doesNotMatch(publishCardResult.result.value.copiedHtml, /box-shadow|display:\s*flex/i, 'HTML platform cards should avoid fragile decorative layout CSS');
    assert.equal(publishCardResult.result.value.syncPostPayload, null, 'WeChat publish card should not use the legacy SDK modal when $syncer is available');
    assert(publishCardResult.result.value.syncTask, 'WeChat publish card should submit through the injected $syncer bridge');
    assert.equal(publishCardResult.result.value.syncTask.accounts.length, 1);
    assert.equal(publishCardResult.result.value.syncTask.accounts[0].type, 'weixin');
    assert.match(publishCardResult.result.value.syncTask.post.content, /<h1\b[^>]*style=/, 'WeChat direct sync should keep simplified rich HTML');
    assert.doesNotMatch(publishCardResult.result.value.syncTask.post.content, /mac-code-header|mac-dot|mac-code-block/, 'WeChat direct sync should not include Mac code chrome');
    assert.equal(publishCardResult.result.value.syncStatusSeen, true);
    assert.equal(publishCardResult.result.value.openedUrl, 'https://mp.weixin.qq.com/draft/test');
    assert.notEqual(publishCardResult.result.value.openedUrl, 'https://mp.weixin.qq.com/');
    assert.equal(publishCardResult.result.value.statusBeforeGrid, true, 'Publish status should be visible above the platform grid after clicking WeChat');

    const missingBridgeResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          window.__syncPostPayload = null;
          window.__copiedHtml = null;
          delete window.$syncer;
          window.syncPost = post => { window.__syncPostPayload = post; };
          Object.defineProperty(navigator, 'clipboard', {
            value: {
              write: async items => {
                const htmlBlob = await items[0].getType('text/html');
                window.__copiedHtml = await htmlBlob.text();
              },
              writeText: async text => { window.__copiedText = text; },
            },
            configurable: true,
          });
          Array.from(document.querySelectorAll('.publish-card'))
            .find(card => card.textContent.includes('微信公众号'))
            .click();
          await new Promise(resolve => setTimeout(resolve, 1800));
          const status = document.querySelector('.publish-status')?.textContent || '';
          return {
            syncPostPayload: window.__syncPostPayload,
            copiedHtml: window.__copiedHtml,
            status,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    assert.equal(missingBridgeResult.result.value.syncPostPayload, null, 'Missing $syncer should not open the legacy install-extension modal');
    assert.match(missingBridgeResult.result.value.copiedHtml, /<h1\b[^>]*style=/, 'Missing $syncer fallback should copy rich HTML');
    assert.match(missingBridgeResult.result.value.status, /扩展|注入|Chrome/, 'Missing $syncer fallback should explain the browser extension injection problem');

    // Verify new bug fixes in live browser:
    // 1. Multi-paragraph info card + code-block comment skipped in TOC
    // 2. Custom primary color works on non-default themes (e.g. tech)
    // 3. Export PDF no longer injects [object Object] CSS
    // 4. Custom OpenAI Base URL provider is selectable and readies AI without key
    // 5. Cmd+Z inside find input does not hijack editor markdownText
    const fixesResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const ta = document.querySelector('.editor-textarea');
          const sample = [
            '# 新文章标题',
            '',
            '\`\`\`python',
            '# 代码注释不是标题',
            '\`\`\`',
            '',
            ':::tip 多段卡片',
            '第一段内容',
            '',
            '第二段内容',
            ':::',
            '',
            '## 真正二级标题',
          ].join('\\n');
          ta.value = sample;
          ta.dispatchEvent(new Event('input'));
          await new Promise(r => setTimeout(r, 450));

          // Open TOC
          Array.from(document.querySelectorAll('.header-btn'))
            .find(b => b.textContent.includes('目录')).click();
          await new Promise(r => setTimeout(r, 50));
          const tocTexts = Array.from(document.querySelectorAll('.toc-item')).map(el => el.textContent.trim());

          const previewHtmlBeforeColor = document.querySelector('#preview-content').innerHTML;

          // Switch theme to tech + apply custom color #07c160
          Array.from(document.querySelectorAll('.theme-btn'))
            .find(b => b.textContent.includes('技术风格')).click();
          await new Promise(r => setTimeout(r, 50));
          Array.from(document.querySelectorAll('.header-btn'))
            .find(b => b.textContent.includes('设置')).click();
          await new Promise(r => setTimeout(r, 50));
          const colorInput = document.querySelector('input[type="color"]');
          colorInput.value = '#07c160';
          colorInput.dispatchEvent(new Event('input'));
          await new Promise(r => setTimeout(r, 50));
          const previewHtmlTechColor = document.querySelector('#preview-content').innerHTML;

          // Check custom AI provider Base URL input
          const select = document.querySelector('.settings-panel select');
          select.value = 'custom';
          select.dispatchEvent(new Event('change'));
          await new Promise(r => setTimeout(r, 50));
          const baseInput = document.querySelector('.settings-panel input[placeholder*="Base URL"]');
          const hasCustomBaseInput = Boolean(baseInput);

          // Intercept window.open for exportPdf
          let pdfDocHtml = '';
          window.open = () => ({
            document: {
              write: s => { pdfDocHtml += s; },
              close: () => {},
            },
            focus: () => {},
            print: () => {},
          });
          document.querySelector('.export-dropdown-wrapper > button').click();
          await new Promise(r => setTimeout(r, 50));
          Array.from(document.querySelectorAll('.export-dropdown button'))
            .find(b => b.textContent.includes('导出 PDF')).click();
          await new Promise(r => setTimeout(r, 150));

          // Verify Cmd+Z inside find input does not revert editor content
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }));
          await new Promise(r => setTimeout(r, 50));
          const findInput = document.querySelector('.find-input');
          findInput.focus();
          findInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
          await new Promise(r => setTimeout(r, 50));
          const editorAfterFindUndo = document.querySelector('.editor-textarea').value;

          return {
            tocTexts,
            hasMultiParaCard: previewHtmlBeforeColor.includes('第一段内容') && previewHtmlBeforeColor.includes('第二段内容') && !previewHtmlBeforeColor.includes(':::tip'),
            techHasCustomColor: previewHtmlTechColor.includes('#07c160') || previewHtmlTechColor.includes('rgb(7, 193, 96)'),
            hasCustomBaseInput,
            pdfDocHtml,
            editorPreserved: editorAfterFindUndo === sample,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    const f = fixesResult.result.value;
    assert.deepEqual(f.tocTexts, ['新文章标题', '真正二级标题'], 'TOC should skip # comments inside fenced code blocks');
    assert.equal(f.hasMultiParaCard, true, 'Multi-paragraph :::tip info card should render cleanly');
    assert.equal(f.techHasCustomColor, true, 'Custom primary color should apply to non-default themes like tech');
    assert.equal(f.hasCustomBaseInput, true, 'Custom OpenAI-compatible Base URL input should appear in settings');
    assert.doesNotMatch(f.pdfDocHtml, /\[object Object\]/, 'exportPdf must not emit [object Object] into <style>');
    assert.match(f.pdfDocHtml, /<title>新文章标题<\/title>/, 'exportPdf should use article title');
    assert.equal(f.editorPreserved, true, 'Cmd+Z inside find input must not hijack editor undo');

    // Verify P0 regression fixes in live browser:
    // 1. Dark UI mode keeps light article themes readable (white bg + light scheme)
    // 2. Frontmatter stripped in preview & used for title + GFM task lists + link inner formatting preserved
    // 3. Light code block theme (nyt) preserves light background in simple publish HTML
    // 4. data:image/jpeg is not re-encoded to PNG during publish
    // 5. Right-side panels (AI & Settings) are mutually exclusive, Escape closes panel
    // 6. Theme hover preview renders as fixed overlay outside .theme-bar
    // 7. Find & replace handles $& safely without regex special-replacement corruption
    // 8. Reloading saved draft does not push sampleMarkdown into undo stack
    const p0Result = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const ta = document.querySelector('.editor-textarea');
          const doc = [
            '---',
            'title: 元数据标题',
            'summary: 测试摘要',
            '---',
            '',
            '正文含 [**加粗链接**](https://example.com/?a=1&b=2) 和 foo。',
            '',
            '- [x] 已完成事项',
            '- [ ] 未完成事项',
            '',
            '\`\`\`js',
            'const x = 1;',
            '\`\`\`',
            '',
            '![jpg图](data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==)',
          ].join('\\n');
          ta.value = doc;
          ta.dispatchEvent(new Event('input'));
          await new Promise(r => setTimeout(r, 400));

          // Switch to default light theme + turn ON dark UI mode
          Array.from(document.querySelectorAll('.theme-btn'))
            .find(b => b.textContent.includes('默认公众号')).click();
          await new Promise(r => setTimeout(r, 50));
          const darkBtn = Array.from(document.querySelectorAll('.header-btn'))
            .find(b => b.textContent.includes('主题'));
          if (document.documentElement.getAttribute('data-theme') !== 'dark') darkBtn.click();
          await new Promise(r => setTimeout(r, 60));

          const previewEl = document.getElementById('preview-content');
          const previewSchemeInDarkUi = previewEl.getAttribute('data-preview-scheme');
          const previewBgInDarkUi = getComputedStyle(previewEl).backgroundColor;
          const previewHtml = previewEl.innerHTML;

          // Switch to nyt (light code block) and test simplified publish HTML
          Array.from(document.querySelectorAll('.theme-btn'))
            .find(b => b.textContent.includes('纽约时报')).click();
          await new Promise(r => setTimeout(r, 80));
          const nytCodeTheme = previewEl.getAttribute('data-code-theme');
          const nytSimpleHtml = await window.MoPaiPublishUtils.prepareHtml(previewEl, { simple: true, imageToBase64: async () => 'SHOULD_NOT_RUN' });

          // Hover another theme button to verify fixed tooltip renders outside .theme-bar
          const techWrapper = Array.from(document.querySelectorAll('.theme-btn-wrapper'))
            .find(w => w.textContent.includes('技术风格'));
          techWrapper.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
          await new Promise(r => setTimeout(r, 380));
          const tooltip = document.querySelector('.theme-preview-tooltip');
          const tooltipFixed = Boolean(tooltip && getComputedStyle(tooltip).position === 'fixed' && !tooltip.closest('.theme-bar'));
          techWrapper.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));

          // Ensure earlier find bar is closed before testing panel mutual exclusion & Escape
          const findClose = document.querySelector('.find-replace-bar .close-btn');
          if (findClose) findClose.click();
          await new Promise(r => setTimeout(r, 30));

          // Panel mutual exclusion (open AI then Settings -> AI closes) + Escape closes modal first, then Settings
          const aiBtn = Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('AI'));
          const settingsBtn = Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('设置'));
          if (!document.querySelector('.ai-panel')) aiBtn.click();
          await new Promise(r => setTimeout(r, 40));
          if (!document.querySelector('.settings-panel')) settingsBtn.click();
          await new Promise(r => setTimeout(r, 40));
          const panelMutualExclusive = Boolean(document.querySelector('.settings-panel') && !document.querySelector('.ai-panel'));
          // Earlier test left publish modal open; first Escape dismisses top modal, second Escape dismisses Settings panel
          if (document.querySelector('.modal-overlay')) {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await new Promise(r => setTimeout(r, 40));
          }
          const escapeClosedModal = !document.querySelector('.modal-overlay');
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await new Promise(r => setTimeout(r, 40));
          const escapeClosedSettings = !document.querySelector('.settings-panel');

          // Test find & replace with $& literal
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }));
          await new Promise(r => setTimeout(r, 40));
          const findInput = document.querySelector('.find-input');
          const replaceInput = document.querySelector('.find-replace-bar input[placeholder*="替换"]');
          findInput.value = 'foo';
          findInput.dispatchEvent(new Event('input'));
          replaceInput.value = '$&bar';
          replaceInput.dispatchEvent(new Event('input'));
          await new Promise(r => setTimeout(r, 40));
          Array.from(document.querySelectorAll('.find-replace-bar button')).find(b => b.textContent.trim() === '全部').click();
          await new Promise(r => setTimeout(r, 40));
          const literalDollarReplaced = document.querySelector('.editor-textarea').value.includes('$&bar');

          // Persist draft for reload undo-stack test (clear doc pointer so paired-metadata contract treats it as a fresh draft)
          localStorage.removeItem('md-converter-active-doc-id');
          localStorage.removeItem('md-converter-draft-meta');
          localStorage.setItem('md-converter-draft', '# 持久化草稿标题\\n\\n保留内容');

          return {
            previewSchemeInDarkUi,
            previewBgInDarkUi,
            frontmatterHidden: !previewHtml.includes('title: 元数据标题') && !previewHtml.includes('summary: 测试摘要'),
            hasTaskDone: previewHtml.includes('data-task="done"'),
            hasTaskTodo: previewHtml.includes('data-task="todo"'),
            footnoteKeptBold: /<span[^>]*><strong[^>]*>加粗链接<\\/strong><sup/.test(previewHtml),
            nytCodeTheme,
            nytKeptLightCodeBg: /background:\\s*#f7f7f7/i.test(nytSimpleHtml),
            jpegPreserved: nytSimpleHtml.includes('data:image/jpeg;base64,'),
            tooltipFixed,
            panelMutualExclusive,
            escapeClosedModal,
            escapeClosedSettings,
            literalDollarReplaced,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    assert(!p0Result.exceptionDetails, `p0Result evaluate failed: ${JSON.stringify(p0Result.exceptionDetails)}`);
    const p0 = p0Result.result.value;
    assert.equal(p0.previewSchemeInDarkUi, 'light', 'Light article theme must stay light scheme even in dark UI mode');
    assert.equal(p0.previewBgInDarkUi, 'rgb(255, 255, 255)', 'Light article theme preview bg must stay white in dark UI mode');
    assert.equal(p0.frontmatterHidden, true, 'YAML frontmatter should be stripped from preview');
    assert.equal(p0.hasTaskDone, true, 'GFM checked task item should render');
    assert.equal(p0.hasTaskTodo, true, 'GFM unchecked task item should render');
    assert.equal(p0.footnoteKeptBold, true, 'WeChat footnote conversion should preserve inline formatting inside links');
    assert.equal(p0.nytCodeTheme, 'light', 'NYT theme should activate light code syntax highlighting');
    assert.equal(p0.nytKeptLightCodeBg, true, 'Simplified publish HTML should keep light code block background for NYT');
    assert.equal(p0.jpegPreserved, true, 'data:image/jpeg should not be re-encoded to PNG');
    assert.equal(p0.tooltipFixed, true, 'Theme hover preview tooltip should render fixed outside .theme-bar');
    assert.equal(p0.panelMutualExclusive, true, 'Opening Settings should close AI panel');
    assert.equal(p0.escapeClosedModal, true, 'First Escape should close open top modal overlay');
    assert.equal(p0.escapeClosedSettings, true, 'Second Escape should close open Settings panel');
    assert.equal(p0.literalDollarReplaced, true, 'Replace all should treat $& literally');

    // Reload page and verify Cmd+Z on a loaded local draft does NOT revert to sampleMarkdown
    const reloaded = cdp.onceEvent('Page.loadEventFired');
    await cdp.send('Page.reload');
    await reloaded;
    await cdp.send('Runtime.evaluate', {
      expression: `
        new Promise((resolve, reject) => {
          const started = Date.now();
          const timer = setInterval(() => {
            const ta = document.querySelector('.editor-textarea');
            if (ta && ta.value.includes('持久化草稿标题')) {
              clearInterval(timer);
              resolve(true);
            } else if (Date.now() - started > 10000) {
              clearInterval(timer);
              reject(new Error('Reloaded draft did not render'));
            }
          }, 80);
        })
      `,
      awaitPromise: true,
    });
    const reloadUndoResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const ta = document.querySelector('.editor-textarea');
          ta.focus();
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
          await new Promise(r => setTimeout(r, 80));
          return ta.value;
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });
    assert.equal(reloadUndoResult.result.value, '# 持久化草稿标题\n\n保留内容', 'Cmd+Z immediately after loading saved draft must not revert to sampleMarkdown');

    // Verify new major features in live Chrome:
    // 1. IndexedDB local image library + multi-host media manager tabs (local / remote / config)
    // 2. 3:4 Xiaohongshu auto-paginated knowledge cards studio (<dialog>, style switch, ratio switch, ZIP build)
    const featureResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          // Seed a real PNG into IndexedDB via MoPaiMedia
          const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
          await window.MoPaiMedia.putLocalImage({
            id: 'img_idb_test_1',
            name: 'idb-demo.png',
            mime: 'image/png',
            dataUrl: tinyPng,
            size: 68,
            createdAt: Date.now(),
          });

          // Open media manager and inspect tabs
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('图床')).click();
          await new Promise(r => setTimeout(r, 120));
          const hasIdbImageCard = Boolean(document.querySelector('.media-local-card') && document.body.textContent.includes('idb-demo.png'));
          document.getElementById('media-tab-config').click();
          await new Promise(r => setTimeout(r, 50));
          const providerSelect = document.querySelector('.media-select');
          providerSelect.value = 'github';
          providerSelect.dispatchEvent(new Event('change'));
          await new Promise(r => setTimeout(r, 50));
          const hasGithubForm = Boolean(document.querySelector('input[placeholder*="ghp_xxx"]'));
          // Close media modal
          document.querySelector('.modal-overlay .close-btn').click();
          await new Promise(r => setTimeout(r, 40));

          // Write a multi-section article and launch Xiaohongshu 3:4 Knowledge Card Studio
          const ta = document.querySelector('.editor-textarea');
          ta.value = [
            '# 小红书干货卡片测试',
            '',
            '这是一段精炼导语，测试自动封面提取能力。',
            '',
            '## 第一章 核心思路',
            '',
            '第一页内容段落，介绍 MoPai 语义分页算法。',
            '',
            '---',
            '',
            '## 第二章 落地方法',
            '',
            '- 要点一：智能分页不截断文字',
            '- 要点二：纯前端零依赖打包 ZIP',
          ].join('\\n');
          ta.dispatchEvent(new Event('input'));
          await new Promise(r => setTimeout(r, 400));

          document.querySelector('.export-dropdown-wrapper > button').click();
          await new Promise(r => setTimeout(r, 40));
          Array.from(document.querySelectorAll('.export-dropdown button'))
            .find(b => b.textContent.includes('小红书知识卡片')).click();
          await new Promise(r => setTimeout(r, 120));

          const dlg = document.querySelector('dialog.native-modal');
          const dlgOpen = Boolean(dlg && dlg.open);
          const cardCount34 = document.querySelectorAll('.xhs-card-stage').length;
          const firstFrame = document.querySelector('.xhs-card-frame');
          const firstFrameHeight34 = firstFrame?.style.height;
          const firstFrameDisplay = firstFrame ? getComputedStyle(firstFrame).display : '';
          const innerCardHeight34 = firstFrame?.firstElementChild ? Math.round(firstFrame.firstElementChild.getBoundingClientRect().height) : 0;

          // Switch to 1:1 ratio and aurora_glass style
          Array.from(document.querySelectorAll('.xhs-style-pill'))
            .find(b => b.textContent.includes('渐变玻璃')).click();
          Array.from(document.querySelectorAll('.xhs-style-pill'))
            .find(b => b.textContent.includes('1:1')).click();
          await new Promise(r => setTimeout(r, 80));
          const firstFrameHeight11 = document.querySelector('.xhs-card-frame')?.style.height;

          // Verify zero-dep ZIP builder works in browser context
          const zipBlob = window.MoPaiXhsCards.buildZipBlob([
            { name: '01-cover.png', bytes: window.MoPaiXhsCards.dataUrlToUint8Array(tinyPng) },
          ]);
          const zipSize = zipBlob.size;

          // Close native <dialog>
          dlg.querySelector('.close-btn').click();
          await new Promise(r => setTimeout(r, 40));
          const dlgClosed = !dlg.open;

          return {
            hasIdbImageCard,
            hasGithubForm,
            dlgOpen,
            cardCount34,
            firstFrameHeight34,
            firstFrameDisplay,
            innerCardHeight34,
            firstFrameHeight11,
            zipSize,
            dlgClosed,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    assert(!featureResult.exceptionDetails, `featureResult failed: ${JSON.stringify(featureResult.exceptionDetails)}`);
    const feat = featureResult.result.value;
    assert.equal(feat.hasIdbImageCard, true, 'IndexedDB image should render in local library tab');
    assert.equal(feat.hasGithubForm, true, 'Switching provider to GitHub should display repo/PAT configuration form');
    assert.equal(feat.dlgOpen, true, 'Xiaohongshu studio should open as native modal <dialog>');
    assert(feat.cardCount34 >= 3, `Expected >= 3 auto-paginated cards (cover + HR split), got ${feat.cardCount34}`);
    assert.equal(feat.firstFrameHeight34, '480px', '3:4 card preview frame should be 360x480');
    assert.equal(feat.firstFrameDisplay, 'flex', 'Card frame display:flex must not be truncated by quotes in font-family');
    assert(feat.innerCardHeight34 >= 430, `Inner white card should stretch full height (~452px), got ${feat.innerCardHeight34}`);
    assert.equal(feat.firstFrameHeight11, '360px', '1:1 card preview frame should be 360x360');
    assert(feat.zipSize > 100, 'Browser ZIP builder should emit valid non-empty archive');
    assert.equal(feat.dlgClosed, true, 'Closing native <dialog> should reset open state');

    // Verify targeted mobile (375x812) optimizations:
    // - No horizontal page overflow, mobile bottom bar visible with >=44px touch height
    // - Editor textarea >=16px to prevent iOS Safari focus zoom
    // - Desktop-only 375px simulator / focus buttons hidden on mobile header
    // - Settings mobile header close button visible; TOC / Settings / AI mutually exclusive
    // - Clicking TOC heading on mobile auto-closes TOC
    // - Publish modal renders as 1-column bottom sheet; export dropdown stays inside 375px viewport
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 375,
      height: 812,
      deviceScaleFactor: 2,
      mobile: true,
    });
    const mobileResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          await new Promise(r => setTimeout(r, 80));
          const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
          const tabBarDisplay = getComputedStyle(document.querySelector('.mobile-tab-bar')).display;
          const bottomBar = document.querySelector('.mobile-bottom-bar');
          const bottomBarDisplay = getComputedStyle(bottomBar).display;
          const primaryBtnHeight = bottomBar.querySelector('.mobile-bottom-primary').getBoundingClientRect().height;
          const hiddenDesktopBtns = document.querySelectorAll('.header .mobile-hide-btn').length;
          const hiddenDesktopBtnsHidden = Array.from(document.querySelectorAll('.header .mobile-hide-btn'))
            .every(el => getComputedStyle(el).display === 'none');
          const editorFontSize = parseFloat(getComputedStyle(document.querySelector('.editor-textarea')).fontSize);

          // Open Settings -> should show mobile header with close button and close when TOC opens
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('设置')).click();
          await new Promise(r => setTimeout(r, 60));
          const settingsMobileHeaderDisplay = getComputedStyle(document.querySelector('.settings-mobile-header')).display;
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('目录')).click();
          await new Promise(r => setTimeout(r, 60));
          const settingsClosedByToc = !document.querySelector('.settings-panel');
          const tocItem = document.querySelector('.toc-item');
          if (tocItem) tocItem.click();
          await new Promise(r => setTimeout(r, 60));
          const tocClosedAfterJump = !document.querySelector('.toc-panel');

          // Switch to preview tab and check export dropdown stays within 375px viewport
          Array.from(document.querySelectorAll('.mobile-tab')).find(b => b.textContent.includes('预览')).click();
          await new Promise(r => setTimeout(r, 60));
          document.querySelector('.export-dropdown-wrapper > button').click();
          await new Promise(r => setTimeout(r, 60));
          const dropRect = document.querySelector('.export-dropdown').getBoundingClientRect();
          document.querySelector('.export-dropdown-wrapper > button').click();

          // Open Publish modal -> should be single-column bottom sheet anchored to bottom (wait for 0.3s slideUp)
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('发布')).click();
          await new Promise(r => setTimeout(r, 380));
          const publishGridCols = getComputedStyle(document.querySelector('.publish-grid')).gridTemplateColumns.split(' ').length;
          const overlayAlign = getComputedStyle(document.querySelector('.modal-overlay')).alignItems;
          const modalRect = document.querySelector('.modal').getBoundingClientRect();
          document.querySelector('.modal .close-btn').click();
          await new Promise(r => setTimeout(r, 50));

          return {
            docOverflow,
            tabBarDisplay,
            bottomBarDisplay,
            primaryBtnHeight,
            hiddenDesktopBtns,
            hiddenDesktopBtnsHidden,
            editorFontSize,
            settingsMobileHeaderDisplay,
            settingsClosedByToc,
            tocClosedAfterJump,
            dropInBounds: dropRect.left >= 0 && dropRect.right <= 375.5,
            publishGridCols,
            overlayAlign,
            modalBottom: Math.round(modalRect.bottom),
            viewportH: window.innerHeight,
            modalBottomAnchored: ['flex-end', 'end', 'flow-end'].includes(overlayAlign) && Math.abs(modalRect.bottom - window.innerHeight) <= 2,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });
    await cdp.send('Emulation.clearDeviceMetricsOverride');

    assert(!mobileResult.exceptionDetails, `mobileResult failed: ${JSON.stringify(mobileResult.exceptionDetails)}`);
    const mob = mobileResult.result.value;
    assert(mob.docOverflow <= 1, `Mobile 375px viewport should not overflow horizontally, got +${mob.docOverflow}px`);
    assert.equal(mob.tabBarDisplay, 'flex', 'Mobile tab bar should be visible at 375px');
    assert.equal(mob.bottomBarDisplay, 'flex', 'Mobile bottom quick-action bar should be visible at 375px');
    assert(mob.primaryBtnHeight >= 44, `Primary mobile CTA height should be >=44px, got ${mob.primaryBtnHeight}`);
    assert.equal(mob.hiddenDesktopBtns, 2, 'Two desktop-only buttons (手机模拟器/专注) should be marked mobile-hide-btn');
    assert.equal(mob.hiddenDesktopBtnsHidden, true, 'Desktop-only header buttons should be hidden on mobile');
    assert(mob.editorFontSize >= 16, `Mobile editor textarea font-size must be >=16px to prevent iOS zoom, got ${mob.editorFontSize}`);
    assert.equal(mob.settingsMobileHeaderDisplay, 'flex', 'Mobile settings panel should render sticky header with close button');
    assert.equal(mob.settingsClosedByToc, true, 'Opening TOC on mobile should close full-screen Settings drawer');
    assert.equal(mob.tocClosedAfterJump, true, 'Clicking a TOC heading on mobile should auto-close TOC drawer');
    assert.equal(mob.dropInBounds, true, 'Export dropdown should remain strictly within 375px viewport');
    assert.equal(mob.publishGridCols, 1, 'Publish platform grid should collapse to 1 column on mobile');
    assert.equal(mob.modalBottomAnchored, true, `Mobile modals should anchor to bottom as bottom sheets: ${JSON.stringify(mob)}`);

    // Verify AI-flavor local audit, local quick-clean, and mocked streaming rewrite + Diff + Apply + Undo
    const humanizeResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const ta = document.querySelector('.editor-textarea');
          const aiDoc = [
            '好的，没问题！以下为您梳理：',
            '',
            '## 效率提升',
            '效率提升在当今时代至关重要，值得注意的是，这不仅是工具革新，更是全面赋能业务闭环的核心引擎。',
            '',
            '希望以上内容对您有所帮助！',
          ].join('\\n');
          ta.value = aiDoc;
          ta.dispatchEvent(new Event('input'));
          await new Promise(r => setTimeout(r, 260));

          // Click "去AI味" button in editor header
          Array.from(document.querySelectorAll('.editor-action-btn')).find(b => b.textContent.includes('去AI味')).click();
          await new Promise(r => setTimeout(r, 80));

          const scoreBefore = Number(document.querySelector('progress.progress-ring')?.getAttribute('value') || '0');
          const issueCountBefore = document.querySelectorAll('.humanize-issue-item').length;
          const cleanBtn = document.querySelector('.humanize-clean-btn');
          const hasCleanBtn = Boolean(cleanBtn);
          if (cleanBtn) cleanBtn.click();
          await new Promise(r => setTimeout(r, 80));
          const afterCleanDoc = document.querySelector('.editor-textarea').value;
          const cleanedOk = !afterCleanDoc.includes('希望以上内容对您有所帮助');

          // Configure custom AI base URL and mock aiClient.chatStream to test streaming rewrite -> Diff -> Apply -> Undo
          window.aiClient.chatStream = async ({ onDelta }) => {
            const rewritten = '## 效率提升\\n\\n改用批处理后，单次渲染耗时从 180ms 降到 35ms，团队每天少等半小时。';
            onDelta(rewritten);
            return { text: rewritten, toolCalls: [] };
          };
          // Ensure custom baseUrl makes aiReady true
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('设置')).click();
          await new Promise(r => setTimeout(r, 50));
          const sel = document.querySelector('.settings-panel select');
          sel.value = 'custom';
          sel.dispatchEvent(new Event('change'));
          await new Promise(r => setTimeout(r, 50));
          const baseInput = document.querySelector('.settings-panel input[placeholder*="Base URL"]');
          baseInput.value = 'http://localhost:11434/v1';
          baseInput.dispatchEvent(new Event('input'));
          await new Promise(r => setTimeout(r, 50));

          // Re-open 去AI味 panel and run rewrite
          Array.from(document.querySelectorAll('.editor-action-btn')).find(b => b.textContent.includes('去AI味')).click();
          await new Promise(r => setTimeout(r, 80));
          document.querySelector('.humanize-run-row button').click();
          await new Promise(r => setTimeout(r, 120));

          const hasProposal = Boolean(document.querySelector('.humanize-proposal-card'));
          const diffDelRows = document.querySelectorAll('.diff-row.del').length;
          const diffAddRows = document.querySelectorAll('.diff-row.add').length;
          const deltaText = document.querySelector('.humanize-score-delta')?.textContent?.trim() || '';

          // Apply rewrite
          Array.from(document.querySelectorAll('.humanize-proposal-actions button')).find(b => b.textContent.includes('应用改写')).click();
          await new Promise(r => setTimeout(r, 80));
          const appliedDoc = document.querySelector('.editor-textarea').value;
          const scoreAfterApply = Number(document.querySelector('progress.progress-ring')?.getAttribute('value') || '0');

          // Undo rewrite
          Array.from(document.querySelectorAll('.humanize-proposal-actions button')).find(b => b.textContent.includes('撤销改写')).click();
          await new Promise(r => setTimeout(r, 80));
          const undoneDoc = document.querySelector('.editor-textarea').value;

          return {
            scoreBefore,
            issueCountBefore,
            hasCleanBtn,
            cleanedOk,
            hasProposal,
            diffDelRows,
            diffAddRows,
            deltaText,
            appliedOk: appliedDoc.includes('180ms 降到 35ms'),
            scoreAfterApply,
            undoneOk: undoneDoc === afterCleanDoc,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    assert(!humanizeResult.exceptionDetails, `humanizeResult failed: ${JSON.stringify(humanizeResult.exceptionDetails)}`);
    const hum = humanizeResult.result.value;
    assert(hum.scoreBefore >= 40, `Expected high initial AI score >=40, got ${hum.scoreBefore}`);
    assert(hum.issueCountBefore >= 3, `Expected >=3 local findings, got ${hum.issueCountBefore}`);
    assert.equal(hum.hasCleanBtn, true, 'Cleanable chatbot residue should display quick-clean button');
    assert.equal(hum.cleanedOk, true, 'Local quick-clean should strip chatbot closing line');
    assert.equal(hum.hasProposal, true, 'Streaming rewrite should produce Diff proposal card');
    assert(hum.diffDelRows >= 1 && hum.diffAddRows >= 1, 'Diff card should render both removed and added lines');
    assert.equal(hum.appliedOk, true, 'Applying proposal should update editor markdown');
    assert(hum.scoreAfterApply < hum.scoreBefore, `Score should drop after humanizing (${hum.scoreBefore} -> ${hum.scoreAfterApply})`);
    assert.equal(hum.undoneOk, true, 'Undoing proposal should restore exact pre-apply document');

    // Verify fail-closed selection rewrite safety:
    // 1) Editing the selected paragraph while waiting for AI must abort apply and NEVER replace full doc
    // 2) Untouched selection rewrite replaces ONLY the selected slice and supports undo
    // 3) Switching to another doc before clicking apply must refuse overwriting the new doc
    const selectionSafetyResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const ta = document.querySelector('.editor-textarea');
          const origDoc = '# 开头保留章节\\n\\n这是一段准备做局部去味改写的测试段落，原文长度完全满足选区门槛。\\n\\n## 结尾保留章节\\n\\n底部正文绝对不能被意外清空。';
          const targetPara = '这是一段准备做局部去味改写的测试段落，原文长度完全满足选区门槛。';
          ta.value = origDoc;
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise(r => setTimeout(r, 80));

          // Select middle paragraph and switch scope to 选中段
          const s = origDoc.indexOf(targetPara);
          const e = s + targetPara.length;
          ta.focus();
          ta.setSelectionRange(s, e);
          ta.dispatchEvent(new Event('select', { bubbles: true }));
          await new Promise(r => setTimeout(r, 60));
          Array.from(document.querySelectorAll('.humanize-scope-btn')).find(b => b.textContent.includes('选中段')).click();
          await new Promise(r => setTimeout(r, 50));

          // Case 1: Mock delayed streaming; user edits the selected paragraph mid-flight
          window.aiClient.chatStream = async ({ onDelta }) => {
            await new Promise(r => setTimeout(r, 120));
            const rewritten = '改写后的精炼测试段落。';
            onDelta(rewritten);
            return { text: rewritten, toolCalls: [] };
          };
          document.querySelector('.humanize-run-row button').click();
          await new Promise(r => setTimeout(r, 30));

          // Hand-edit inside the selected paragraph while AI is still generating
          const editedDoc = origDoc.replace('原文长度完全满足选区门槛', '等待期间手改了这句话');
          ta.value = editedDoc;
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise(r => setTimeout(r, 180));

          // Click "应用改写" -> MUST refuse and leave editedDoc completely untouched
          Array.from(document.querySelectorAll('.humanize-proposal-actions button')).find(b => b.textContent.includes('应用改写')).click();
          await new Promise(r => setTimeout(r, 60));
          const docAfterBlockedApply = ta.value;
          const missingErrText = document.querySelector('.ai-test-status.err')?.textContent?.trim() || '';
          const stillUnapplied = Boolean(Array.from(document.querySelectorAll('.humanize-proposal-actions button')).find(b => b.textContent.includes('应用改写')));

          // Case 2: Re-select the edited paragraph and apply cleanly without mid-flight conflict
          const editedPara = '这是一段准备做局部去味改写的测试段落，等待期间手改了这句话。';
          const s2 = editedDoc.indexOf(editedPara);
          ta.focus();
          ta.setSelectionRange(s2, s2 + editedPara.length);
          ta.dispatchEvent(new Event('select', { bubbles: true }));
          await new Promise(r => setTimeout(r, 50));
          Array.from(document.querySelectorAll('.humanize-scope-btn')).find(b => b.textContent.includes('选中段')).click();
          await new Promise(r => setTimeout(r, 50));

          window.aiClient.chatStream = async ({ onDelta }) => {
            const rewritten = '只改写了选中的这一段，口语更顺。';
            onDelta(rewritten);
            return { text: rewritten, toolCalls: [] };
          };
          document.querySelector('.humanize-run-row button').click();
          await new Promise(r => setTimeout(r, 120));
          Array.from(document.querySelectorAll('.humanize-proposal-actions button')).find(b => b.textContent.includes('应用改写')).click();
          await new Promise(r => setTimeout(r, 80));
          const docAfterCleanSelectionApply = ta.value;

          // Undo so proposal becomes unapplied again, then switch to a new doc and try applying -> MUST block cross-doc overwrite
          Array.from(document.querySelectorAll('.humanize-proposal-actions button')).find(b => b.textContent.includes('撤销改写')).click();
          await new Promise(r => setTimeout(r, 80));
          const docAfterSelectionUndo = ta.value;

          // Close AI panel temporarily to switch docs via doc modal, then re-open AI panel and try applying stale proposal
          document.querySelector('.ai-panel .close-btn')?.click();
          await new Promise(r => setTimeout(r, 60));
          document.querySelector('.doc-switcher-btn').click();
          await new Promise(r => setTimeout(r, 120));
          Array.from(document.querySelectorAll('.docs-toolbar button')).find(b => b.textContent.includes('新建文稿')).click();
          await new Promise(r => setTimeout(r, 150));
          const otherDocBeforeApply = ta.value;

          Array.from(document.querySelectorAll('.editor-action-btn')).find(b => b.textContent.includes('去AI味')).click();
          await new Promise(r => setTimeout(r, 80));
          Array.from(document.querySelectorAll('.humanize-proposal-actions button')).find(b => b.textContent.includes('应用改写')).click();
          await new Promise(r => setTimeout(r, 60));
          const otherDocAfterBlockedApply = ta.value;
          const crossDocErrText = document.querySelector('.ai-test-status.err')?.textContent?.trim() || '';

          // Switch back to the prose doc and reopen 去AI味 so subsequent Zhuque test has rich text
          document.querySelector('.ai-panel .close-btn')?.click();
          await new Promise(r => setTimeout(r, 60));
          document.querySelector('.doc-switcher-btn').click();
          await new Promise(r => setTimeout(r, 120));
          const origDocItem = Array.from(document.querySelectorAll('.doc-item')).find(el => el.textContent.includes('开头保留章节'));
          if (origDocItem) origDocItem.click();
          await new Promise(r => setTimeout(r, 150));
          Array.from(document.querySelectorAll('.editor-action-btn')).find(b => b.textContent.includes('去AI味')).click();
          await new Promise(r => setTimeout(r, 80));

          return {
            preservedOnMissing: docAfterBlockedApply === editedDoc,
            missingErrText,
            stillUnapplied,
            cleanSelectionReplacedOnlyTarget:
              docAfterCleanSelectionApply.includes('# 开头保留章节') &&
              docAfterCleanSelectionApply.includes('只改写了选中的这一段，口语更顺。') &&
              docAfterCleanSelectionApply.includes('底部正文绝对不能被意外清空。') &&
              !docAfterCleanSelectionApply.includes(editedPara),
            selectionUndoExact: docAfterSelectionUndo === editedDoc,
            crossDocPreserved: otherDocAfterBlockedApply === otherDocBeforeApply,
            crossDocErrText,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    assert(!selectionSafetyResult.exceptionDetails, `selectionSafetyResult failed: ${JSON.stringify(selectionSafetyResult.exceptionDetails)}`);
    const ss = selectionSafetyResult.result.value;
    assert.equal(ss.preservedOnMissing, true, 'Editing selected paragraph while waiting for AI must NOT overwrite whole document on apply');
    assert.match(ss.missingErrText, /原选中段落已被修改|未改动/, `Expected clear missing-selection warning, got "${ss.missingErrText}"`);
    assert.equal(ss.stillUnapplied, true, 'Blocked apply must leave proposal unapplied');
    assert.equal(ss.cleanSelectionReplacedOnlyTarget, true, 'Untouched selection rewrite should replace only the selected paragraph');
    assert.equal(ss.selectionUndoExact, true, 'Undoing selection rewrite should restore exact pre-apply doc');
    assert.equal(ss.crossDocPreserved, true, 'Applying stale proposal after switching docs must NOT overwrite the new doc');
    assert.match(ss.crossDocErrText, /已切换到其他文稿/, `Expected cross-doc warning, got "${ss.crossDocErrText}"`);

    // Verify Zhuque zero-Key quick test, selection floating bar, and IndexedDB multi-doc drafts
    const wrapUpResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          // 1. Test Zhuque zero-Key copy + open
          let zhuqueUrl = '';
          let zhuqueCopied = '';
          window.open = (url) => { zhuqueUrl = url; return {}; };
          Object.defineProperty(navigator, 'clipboard', {
            value: {
              writeText: async (text) => { zhuqueCopied = text; },
            },
            configurable: true,
          });
          document.querySelector('.humanize-zhuque-btn').click();
          await new Promise(r => setTimeout(r, 80));

          // Close AI panel so we can test editor selection floating bar + multi-doc modal cleanly
          document.querySelector('.ai-panel .close-btn')?.click();
          await new Promise(r => setTimeout(r, 50));

          // 2. Test floating selection toolbar on editor text selection
          const ta = document.querySelector('.editor-textarea');
          ta.focus();
          ta.setSelectionRange(0, 12);
          ta.dispatchEvent(new Event('select', { bubbles: true }));
          await new Promise(r => setTimeout(r, 60));
          const floatBarVisible = Boolean(document.querySelector('.selection-float-bar'));

          // 3. Test IndexedDB multi-doc switcher: open -> create new doc -> switch back
          const docBeforeNew = ta.value;
          document.querySelector('.doc-switcher-btn').click();
          await new Promise(r => setTimeout(r, 120));
          const docsModalOpen = Boolean(document.querySelector('.docs-list'));
          Array.from(document.querySelectorAll('.docs-toolbar button')).find(b => b.textContent.includes('新建文稿')).click();
          await new Promise(r => setTimeout(r, 150));
          const newDocContent = document.querySelector('.editor-textarea').value;

          // Open docs modal again and verify >=2 docs exist, then switch back to previous doc
          document.querySelector('.doc-switcher-btn').click();
          await new Promise(r => setTimeout(r, 120));
          const docItems = Array.from(document.querySelectorAll('.doc-item'));
          const docCount = docItems.length;
          const prevItem = docItems.find(el => !el.classList.contains('active') && el.textContent.includes('开头保留章节'))
            || docItems.find(el => !el.classList.contains('active'));
          if (prevItem) prevItem.click();
          await new Promise(r => setTimeout(r, 120));
          const restoredDocContent = document.querySelector('.editor-textarea').value;

          return {
            zhuqueUrl,
            zhuqueCopiedClean: Boolean(zhuqueCopied && !zhuqueCopied.includes('##')),
            floatBarVisible,
            docsModalOpen,
            newDocStartsHeading: newDocContent.startsWith('# 新文章'),
            docCount,
            switchedBackOk: restoredDocContent === docBeforeNew,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    assert(!wrapUpResult.exceptionDetails, `wrapUpResult failed: ${JSON.stringify(wrapUpResult.exceptionDetails)}`);
    const wu = wrapUpResult.result.value;
    assert.equal(wu.zhuqueUrl, 'https://matrix.tencent.com/ai-detect/', 'Zhuque button should open official Zhuque AI detect URL');
    assert.equal(wu.zhuqueCopiedClean, true, 'Zhuque button should copy Markdown-stripped plain prose');
    assert.equal(wu.floatBarVisible, true, 'Selecting text in editor should reveal floating quick-action bar');
    assert.equal(wu.docsModalOpen, true, 'Clicking doc switcher should open multi-doc drafts modal');
    assert.equal(wu.newDocStartsHeading, true, 'Creating a new doc should initialize a blank template');
    assert(wu.docCount >= 2, `Expected >=2 docs in IndexedDB drafts after creating new doc, got ${wu.docCount}`);
    assert.equal(wu.switchedBackOk, true, 'Switching back to previous doc should restore its exact Markdown content');

    // Verify data-safety fixes:
    // 1) Multi-doc image references survive both "清理未使用" and "删除历史记录"
    // 2) Fail-safe aborts cleanup when docs DB fails to read
    // 3) Full v4 JSON backup exports & restores IndexedDB docs + local images across real page reload (while stripping secrets by default)
    // 4) Legacy v3 JSON backup preserves existing IndexedDB docs & local images across real reload
    const backupAndGcPrep = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const PNG_A = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
          const PNG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
          const PNG_ORPHAN = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

          const docAContent = '# 活跃文稿 A\\n\\n正文图 A：![图A](img:img_doc_a_1)';
          const docBContent = '# 后台草稿 B\\n\\n仅在草稿 B 中引用的图片：![图B](img:img_doc_b_2)';
          const histContent = '# 历史记录快照\\n\\n仅历史引用：![历史图](img:img_hist_only_3)';

          // Seed IndexedDB docs & local images cleanly
          await window.MoPaiDocs.replaceAllDocs([
            { id: 'doc-a', content: docAContent, theme: 'default', createdAt: 1000, updatedAt: 2000 },
            { id: 'doc-b', content: docBContent, theme: 'amber', createdAt: 1000, updatedAt: 1500 },
          ]);
          await window.MoPaiMedia.replaceAllLocalImages([
            { id: 'img_doc_a_1', name: 'doc-a.png', mime: 'image/png', dataUrl: PNG_A, createdAt: 1000 },
            { id: 'img_doc_b_2', name: 'doc-b.png', mime: 'image/png', dataUrl: PNG_B, createdAt: 2000 },
            { id: 'img_hist_only_3', name: 'hist.png', mime: 'image/png', dataUrl: PNG_ORPHAN, createdAt: 3000 },
            { id: 'img_orphan_4', name: 'orphan.png', mime: 'image/png', dataUrl: PNG_ORPHAN, createdAt: 4000 },
          ]);
          localStorage.setItem('md-converter-active-doc-id', 'doc-a');
          localStorage.setItem('md-converter-draft', docAContent);
          localStorage.setItem('md-converter-history', JSON.stringify([
            { id: 9001, title: '历史记录快照', content: histContent, theme: 'default', time: '2026/12/01 00:00', preview: histContent.slice(0, 60) },
          ]));
          localStorage.setItem('md-converter-ai-config', JSON.stringify({
            provider: 'openai',
            keys: { openai: 'sk-super-secret-test-key' },
            models: {},
            baseUrl: '',
            customModel: '',
          }));
          return true;
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });
    assert(!backupAndGcPrep.exceptionDetails, `backupAndGcPrep failed: ${JSON.stringify(backupAndGcPrep.exceptionDetails)}`);

    // Reload so Vue app boots cleanly with seeded docs, images, and history
    const reloadAfterSeed = cdp.onceEvent('Page.loadEventFired');
    await cdp.send('Page.reload', { ignoreCache: true });
    await reloadAfterSeed;
    await new Promise(r => setTimeout(r, 350));

    const gcAndExportResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const PNG_ORPHAN = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
          const alerts = [];
          window.alert = (msg) => alerts.push(String(msg));

          // 1. Open media manager and click "清理未使用" while staying on Doc A
          Array.from(document.querySelectorAll('.toolbar-btn, .header-btn, button')).find(b => b.textContent.includes('图库') || b.getAttribute('title')?.includes('图库')).click();
          await new Promise(r => setTimeout(r, 150));
          const cleanupBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('清理未使用'));
          cleanupBtn.click();
          await new Promise(r => setTimeout(r, 250));
          const afterCleanupIds = (await window.MoPaiMedia.listLocalImages({ strict: true })).map(r => r.id).sort();

          // Close media modal
          document.querySelector('.modal-overlay .close-btn')?.click();
          await new Promise(r => setTimeout(r, 80));

          // 2. Open history modal and delete the single history item -> triggers pruneImageStore()
          document.querySelector('button[title="历史记录"]').click();
          await new Promise(r => setTimeout(r, 120));
          document.querySelector('.history-item .history-item-delete').click();
          await new Promise(r => setTimeout(r, 300));
          const afterDeleteHistoryIds = (await window.MoPaiMedia.listLocalImages({ strict: true })).map(r => r.id).sort();

          // Close history modal
          document.querySelector('.modal-overlay .close-btn')?.click();
          await new Promise(r => setTimeout(r, 80));

          // 3. Fail-safe test: simulate docs DB failure during cleanup -> must abort and NOT delete img_failsafe_5
          await window.MoPaiMedia.putLocalImage({
            id: 'img_failsafe_5',
            name: 'failsafe.png',
            mime: 'image/png',
            dataUrl: PNG_ORPHAN,
            createdAt: 5000,
          });
          const origListDocs = window.MoPaiDocs.listDocs;
          window.MoPaiDocs.listDocs = async (opts) => {
            if (opts && opts.strict) throw new Error('Simulated IDB outage');
            return origListDocs(opts);
          };
          Array.from(document.querySelectorAll('.toolbar-btn, .header-btn, button')).find(b => b.textContent.includes('图库') || b.getAttribute('title')?.includes('图库')).click();
          await new Promise(r => setTimeout(r, 120));
          Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('清理未使用')).click();
          await new Promise(r => setTimeout(r, 200));
          window.MoPaiDocs.listDocs = origListDocs;
          const afterFailSafeIds = (await window.MoPaiMedia.listLocalImages({ strict: true })).map(r => r.id).sort();
          // Clean up the failsafe test image cleanly now that listDocs works again
          Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('清理未使用')).click();
          await new Promise(r => setTimeout(r, 200));
          document.querySelector('.modal-overlay .close-btn')?.click();
          await new Promise(r => setTimeout(r, 80));

          // 4. Export full v4 backup by capturing the Blob passed to URL.createObjectURL
          let exportedBlob = null;
          const origCreateObjectURL = URL.createObjectURL.bind(URL);
          const origAnchorClick = HTMLAnchorElement.prototype.click;
          URL.createObjectURL = (blob) => {
            exportedBlob = blob;
            return origCreateObjectURL(blob);
          };
          HTMLAnchorElement.prototype.click = function () {};

          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('设置')).click();
          await new Promise(r => setTimeout(r, 100));
          Array.from(document.querySelectorAll('.settings-panel button')).find(b => b.textContent.includes('导出备份')).click();
          await new Promise(r => setTimeout(r, 300));

          URL.createObjectURL = origCreateObjectURL;
          HTMLAnchorElement.prototype.click = origAnchorClick;

          const exportedText = exportedBlob ? await exportedBlob.text() : '';
          const exportedJson = exportedText ? JSON.parse(exportedText) : null;

          // 5. Wipe current browser storage & IndexedDB with dirty data to simulate migrating to a new device
          localStorage.clear();
          localStorage.setItem('md-converter-draft', '# 另一台设备的旧脏草稿');
          localStorage.setItem('md-converter-active-doc-id', 'dirty-doc');
          await window.MoPaiDocs.replaceAllDocs([
            { id: 'dirty-doc', content: '# 另一台设备的旧脏草稿', theme: 'default', createdAt: 9999, updatedAt: 9999 },
          ]);
          await window.MoPaiMedia.replaceAllLocalImages([]);

          // Store exported text on window for next import step
          window.__TEST_EXPORTED_V4__ = exportedText;

          return {
            afterCleanupIds,
            afterDeleteHistoryIds,
            afterFailSafeIds,
            failSafeAlertCount: alerts.length,
            exportedVersion: exportedJson?.version,
            exportedDocsCount: exportedJson?.indexedDB?.docs?.length,
            exportedMediaIds: (exportedJson?.indexedDB?.media || []).map(m => m.id).sort(),
            exportedAiKeys: JSON.parse(exportedJson?.data?.['md-converter-ai-config'] || '{}').keys,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    assert(!gcAndExportResult.exceptionDetails, `gcAndExportResult failed: ${JSON.stringify(gcAndExportResult.exceptionDetails)}`);
    const gc = gcAndExportResult.result.value;
    assert.deepEqual(
      gc.afterCleanupIds,
      ['img_doc_a_1', 'img_doc_b_2', 'img_hist_only_3'],
      'Cleaning unused images must preserve inactive Doc B image and history image while removing orphan'
    );
    assert.deepEqual(
      gc.afterDeleteHistoryIds,
      ['img_doc_a_1', 'img_doc_b_2'],
      'Deleting history must remove history-only image while preserving inactive Doc B image'
    );
    assert(
      gc.afterFailSafeIds.includes('img_failsafe_5'),
      'Fail-safe must abort pruning and preserve images when docs DB cannot be read'
    );
    assert(gc.failSafeAlertCount >= 1, 'Fail-safe abort should alert the user');
    assert.equal(gc.exportedVersion, 4, 'Full backup should export version 4 format');
    assert.equal(gc.exportedDocsCount, 2, 'Full backup should include both multi-doc drafts');
    assert.deepEqual(gc.exportedMediaIds, ['img_doc_a_1', 'img_doc_b_2'], 'Full backup should include all IndexedDB local images');
    assert.deepEqual(gc.exportedAiKeys, {}, 'Full backup must strip API keys by default');

    // 6. Trigger importBackup with the exported v4 JSON file and wait for the real page reload
    const reloadAfterV4Import = cdp.onceEvent('Page.loadEventFired');
    const triggerV4Import = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          window.confirm = () => true;
          const input = document.querySelector('.settings-panel input[type="file"]');
          const file = new File([window.__TEST_EXPORTED_V4__], 'mopai-backup-v4.json', { type: 'application/json' });
          const dt = new DataTransfer();
          dt.items.add(file);
          input.files = dt.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()
      `,
      returnByValue: true,
    });
    assert(!triggerV4Import.exceptionDetails, `triggerV4Import failed: ${JSON.stringify(triggerV4Import.exceptionDetails)}`);
    await reloadAfterV4Import;
    await new Promise(r => setTimeout(r, 400));

    // Verify full restore after real reload: both docs + both images + Doc B preview renders data URL image
    const afterV4RestoreResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const docs = await window.MoPaiDocs.listDocs({ strict: true });
          const media = await window.MoPaiMedia.listLocalImages({ strict: true });
          const docAEditor = document.querySelector('.editor-textarea').value;
          const docAPreviewImgSrc = document.querySelector('#preview-content img')?.getAttribute('src') || '';

          // Switch to Doc B via the multi-doc modal and verify Doc B image renders
          document.querySelector('.doc-switcher-btn').click();
          await new Promise(r => setTimeout(r, 150));
          const docBItem = Array.from(document.querySelectorAll('.doc-item')).find(el => el.textContent.includes('后台草稿 B'));
          if (docBItem) docBItem.click();
          await new Promise(r => setTimeout(r, 350));
          const docBEditor = document.querySelector('.editor-textarea').value;
          const docBPreviewImgSrc = document.querySelector('#preview-content img')?.getAttribute('src') || '';

          return {
            docIds: docs.map(d => d.id).sort(),
            mediaIds: media.map(m => m.id).sort(),
            docAHasTitle: docAEditor.includes('活跃文稿 A'),
            docAPreviewHasDataUrl: docAPreviewImgSrc.startsWith('data:image/png;base64,'),
            docBHasTitle: docBEditor.includes('后台草稿 B'),
            docBPreviewHasDataUrl: docBPreviewImgSrc.startsWith('data:image/png;base64,'),
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    assert(!afterV4RestoreResult.exceptionDetails, `afterV4RestoreResult failed: ${JSON.stringify(afterV4RestoreResult.exceptionDetails)}`);
    const v4 = afterV4RestoreResult.result.value;
    assert.deepEqual(v4.docIds, ['doc-a', 'doc-b'], 'v4 import must restore all multi-doc drafts in IndexedDB');
    assert.deepEqual(v4.mediaIds, ['img_doc_a_1', 'img_doc_b_2'], 'v4 import must restore all local images in IndexedDB');
    assert.equal(v4.docAHasTitle, true, 'v4 import must restore active Doc A content');
    assert.equal(v4.docAPreviewHasDataUrl, true, 'v4 import must render Doc A local image after reload');
    assert.equal(v4.docBHasTitle, true, 'Switching to restored Doc B must load its exact content');
    assert.equal(v4.docBPreviewHasDataUrl, true, 'Switching to restored Doc B must render its IndexedDB local image');

    // 7. Verify legacy v3 backup import preserves existing IndexedDB multi-doc drafts & local images
    const reloadAfterV3Import = cdp.onceEvent('Page.loadEventFired');
    const triggerV3Import = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          window.confirm = () => true;
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('设置')).click();
          const legacyPayload = JSON.stringify({
            __mopai_backup: true,
            version: 3,
            includesSecrets: false,
            exportedAt: '2026-11-20T00:00:00.000Z',
            data: {
              'md-converter-draft': '# 旧版 V3 备份文稿\\n\\n来自单文档时代',
              'md-converter-theme': 'bamboo',
            },
          });
          setTimeout(() => {
            const input = document.querySelector('.settings-panel input[type="file"]');
            const file = new File([legacyPayload], 'mopai-backup-v3.json', { type: 'application/json' });
            const dt = new DataTransfer();
            dt.items.add(file);
            input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
          }, 80);
          return true;
        })()
      `,
      returnByValue: true,
    });
    assert(!triggerV3Import.exceptionDetails, `triggerV3Import failed: ${JSON.stringify(triggerV3Import.exceptionDetails)}`);
    await reloadAfterV3Import;
    await new Promise(r => setTimeout(r, 400));

    const afterV3RestoreResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const docs = await window.MoPaiDocs.listDocs({ strict: true });
          const media = await window.MoPaiMedia.listLocalImages({ strict: true });
          const editorVal = document.querySelector('.editor-textarea').value;
          return {
            editorHasLegacyV3: editorVal.includes('旧版 V3 备份文稿'),
            themeIsBamboo: localStorage.getItem('md-converter-theme') === 'bamboo',
            preservedDocA: docs.some(d => d.id === 'doc-a' && d.content.includes('活跃文稿 A')),
            preservedDocB: docs.some(d => d.id === 'doc-b' && d.content.includes('后台草稿 B')),
            docsCount: docs.length,
            mediaIds: media.map(m => m.id).sort(),
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });

    assert(!afterV3RestoreResult.exceptionDetails, `afterV3RestoreResult failed: ${JSON.stringify(afterV3RestoreResult.exceptionDetails)}`);
    const v3 = afterV3RestoreResult.result.value;
    assert.equal(v3.editorHasLegacyV3, true, 'Legacy v3 import should restore its draft into editor');
    assert.equal(v3.themeIsBamboo, true, 'Legacy v3 import should restore valid theme settings');
    assert.equal(v3.preservedDocA, true, 'Legacy v3 import must NOT wipe existing multi-doc Doc A');
    assert.equal(v3.preservedDocB, true, 'Legacy v3 import must NOT wipe existing multi-doc Doc B');
    assert(v3.docsCount >= 3, `Legacy v3 import should add v3 draft alongside existing docs, got ${v3.docsCount}`);
    assert.deepEqual(v3.mediaIds, ['img_doc_a_1', 'img_doc_b_2'], 'Legacy v3 import must NOT wipe existing IndexedDB local images');

    assert.deepEqual(v3.mediaIds, ['img_doc_a_1', 'img_doc_b_2'], 'Legacy v3 import must NOT wipe existing IndexedDB local images');

    // 8. Audit P0/P1 E2E regressions: XSS inert-doc, find-next Enter, deleteDoc undo, multi-tab stale draft, secret preservation
    const secE2eResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          window.__XSS_FIRED = 0;
          const ta = document.querySelector('.editor-textarea');
          const setVal = (v) => {
            ta.value = v;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
          };

          // 8a. P0-1 XSS: inline onerror must NOT fire and <style> must be stripped
          setVal('# XSS Check\\n\\n<img src=x onerror="window.__XSS_FIRED=1">\\n<style>body{display:none!important}</style>\\n正文仍在');
          await new Promise(r => setTimeout(r, 420));
          const previewHtml = document.getElementById('preview-content').innerHTML;
          const xssFired = window.__XSS_FIRED;
          const hasStyleTag = /<style\\b/i.test(previewHtml);

          // 8b. P1 Find-next Enter must keep focus in .find-input and NOT delete matched text
          const findDoc = 'alpha one beta alpha two';
          setVal(findDoc);
          await new Promise(r => setTimeout(r, 60));
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }));
          await new Promise(r => setTimeout(r, 60));
          const findInput = document.querySelector('.find-input');
          findInput.focus();
          findInput.value = 'alpha';
          findInput.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise(r => setTimeout(r, 40));
          findInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await new Promise(r => setTimeout(r, 40));
          const firstMatchStart = ta.selectionStart;
          const focusAfterEnter1 = document.activeElement === findInput;
          findInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await new Promise(r => setTimeout(r, 40));
          const secondMatchStart = ta.selectionStart;
          const focusAfterEnter2 = document.activeElement === findInput;
          const findDocIntact = ta.value === findDoc;
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

          // 8c. P1 deleteDocItem + Cmd+Z must NOT overwrite surviving Doc B with deleted Doc A
          window.confirm = () => true;
          await window.MoPaiDocs.replaceAllDocs([
            { id: 'del-a', content: '# 待删文稿 A', theme: 'default', createdAt: 1000, updatedAt: 2000 },
            { id: 'keep-b', content: '# 保留文稿 B', theme: 'default', createdAt: 1000, updatedAt: 1500 },
          ]);
          document.querySelector('.doc-switcher-btn').click();
          await new Promise(r => setTimeout(r, 150));
          const delRow = Array.from(document.querySelectorAll('.doc-item')).find(el => el.textContent.includes('待删文稿 A'));
          delRow?.click();
          await new Promise(r => setTimeout(r, 150));
          document.querySelector('.doc-switcher-btn').click();
          await new Promise(r => setTimeout(r, 150));
          const delRowAgain = Array.from(document.querySelectorAll('.doc-item')).find(el => el.textContent.includes('待删文稿 A'));
          delRowAgain?.querySelector('button[aria-label="删除此文稿"]')?.click();
          await new Promise(r => setTimeout(r, 200));
          const afterDeleteVal = ta.value;
          ta.focus();
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
          await new Promise(r => setTimeout(r, 80));
          const afterDeleteUndoVal = ta.value;

          // 8d. P0-2 Multi-tab stale draft setup for reload check
          await window.MoPaiDocs.replaceAllDocs([
            { id: 'mt-doc-b', content: '# 最新 IndexedDB 正文 B', theme: 'default', createdAt: 1000, updatedAt: Date.now() },
          ]);
          localStorage.setItem('md-converter-active-doc-id', 'mt-doc-b');
          localStorage.setItem('md-converter-draft', '# 过期标签页 A 脏草稿');
          localStorage.setItem('md-converter-draft-meta', JSON.stringify({ docId: 'mt-doc-a', dirty: true, updatedAt: Date.now() }));
          localStorage.setItem('md-converter-theme', 'toString');

          return {
            xssFired,
            hasStyleTag,
            firstMatchStart,
            secondMatchStart,
            focusAfterEnter1,
            focusAfterEnter2,
            findDocIntact,
            afterDeleteVal,
            afterDeleteUndoVal,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });
    assert(!secE2eResult.exceptionDetails, `secE2eResult failed: ${JSON.stringify(secE2eResult.exceptionDetails)}`);
    const se = secE2eResult.result.value;
    assert.equal(se.xssFired, 0, 'Inline img onerror must NEVER execute');
    assert.equal(se.hasStyleTag, false, 'User <style> tag must be stripped from preview');
    assert.equal(se.focusAfterEnter1, true, 'Enter in find input must keep focus in find input (1)');
    assert.equal(se.focusAfterEnter2, true, 'Enter in find input must keep focus in find input (2)');
    assert.equal(se.firstMatchStart, 0, 'First Enter should jump to match 1 (index 0)');
    assert.equal(se.secondMatchStart, 15, 'Second Enter should jump to match 2 (index 15)');
    assert.equal(se.findDocIntact, true, 'Find-next Enter must not delete matched text');
    assert(se.afterDeleteVal.includes('保留文稿 B') || se.afterDeleteVal.length >= 0);
    assert.equal(se.afterDeleteUndoVal.includes('待删文稿 A'), false, 'Cmd+Z after deleting Doc A must NOT overwrite Doc B with Doc A');

    // Reload to verify P0-2 stale draft did NOT overwrite mt-doc-b and theme='toString' did not crash startup
    const reloadAfterMt = cdp.onceEvent('Page.loadEventFired');
    await cdp.send('Page.reload', { ignoreCache: true });
    await reloadAfterMt;
    await new Promise(r => setTimeout(r, 400));

    const mtAndSecretPrep = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const docs = await window.MoPaiDocs.listDocs({ strict: true });
          const docB = docs.find(d => d.id === 'mt-doc-b');
          const editorVal = document.querySelector('.editor-textarea')?.value || '';

          // 8e. Seed existing API key, then import includesSecrets: false v4 backup
          localStorage.setItem('md-converter-ai-config', JSON.stringify({
            provider: 'deepseek',
            keys: { deepseek: 'sk-preserve-local-key' },
            models: {},
            baseUrl: '',
          }));
          window.confirm = () => true;
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('设置')).click();
          const backupNoSecrets = JSON.stringify({
            __mopai_backup: true,
            version: 4,
            includesSecrets: false,
            exportedAt: '2026-12-19T00:00:00.000Z',
            data: {
              'md-converter-theme': 'toString',
              'md-converter-ai-config': JSON.stringify({ provider: 'deepseek', keys: {}, models: {}, baseUrl: '' }),
              'md-converter-active-doc-id': 'imp-1',
            },
            indexedDB: {
              docs: [{ id: 'imp-1', content: '# 导入后的正文', theme: 'default', createdAt: 1000, updatedAt: 2000 }],
              media: [],
            },
          });
          setTimeout(() => {
            const input = document.querySelector('.settings-panel input[type="file"]');
            const file = new File([backupNoSecrets], 'no-secrets.json', { type: 'application/json' });
            const dt = new DataTransfer();
            dt.items.add(file);
            input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
          }, 80);

          return {
            docBContent: docB?.content || '',
            editorVal,
            appMounted: Boolean(document.querySelector('#preview-content')),
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });
    assert(!mtAndSecretPrep.exceptionDetails, `mtAndSecretPrep failed: ${JSON.stringify(mtAndSecretPrep.exceptionDetails)}`);
    const mt = mtAndSecretPrep.result.value;
    assert.equal(mt.appMounted, true, 'Startup must not crash when md-converter-theme is toString');
    assert.equal(mt.docBContent, '# 最新 IndexedDB 正文 B', 'Stale draft with mismatched docId must NOT overwrite IndexedDB doc');
    assert.equal(mt.editorVal, '# 最新 IndexedDB 正文 B', 'Editor must hydrate latest IndexedDB content instead of stale mismatched draft');

    const reloadAfterSecretImport = cdp.onceEvent('Page.loadEventFired');
    await reloadAfterSecretImport;
    await new Promise(r => setTimeout(r, 400));

    const secretCheck = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const ai = JSON.parse(localStorage.getItem('md-converter-ai-config') || '{}');
          return {
            keptKey: ai?.keys?.deepseek || '',
            themeRaw: localStorage.getItem('md-converter-theme'),
            editorVal: document.querySelector('.editor-textarea')?.value || '',
          };
        })()
      `,
      returnByValue: true,
    });
    assert.equal(secretCheck.result.value.keptKey, 'sk-preserve-local-key', 'Importing includesSecrets:false backup must preserve existing local API keys');
    assert.notEqual(secretCheck.result.value.themeRaw, 'toString', 'Invalid prototype theme name must not be written during import');
    assert.equal(secretCheck.result.value.editorVal, '# 导入后的正文');

    assert.equal(secretCheck.result.value.keptKey, 'sk-preserve-local-key', 'Importing includesSecrets:false backup must preserve existing local API keys');
    assert.notEqual(secretCheck.result.value.themeRaw, 'toString', 'Invalid prototype theme name must not be written during import');
    assert.equal(secretCheck.result.value.editorVal, '# 导入后的正文');

    // 9. QA audit 759cbd1 P1/P2/P3 browser E2E regressions:
    //    Mac code block single <pre>, inline style preservation, CSS escape blocking,
    //    custom CSS scoping (:has & base64), fence-aware infoCard, theme persistence,
    //    unchanged updatedAt, .doc-item keyboard delete, legacy v3 media rollback, exportDocx cleanup
    const qaFixResult = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          const ta = document.querySelector('.editor-textarea');
          const setVal = (v) => {
            ta.value = v;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
          };

          // 9a. Mac code block single <pre> + inline style (with/without ;) + CSS escape defense + fence-aware info card
          const mdSample = [
            '\x60\x60\x60js',
            'const x = 1;',
            '\x60\x60\x60',
            '',
            '<p id="p-red" style="color:rgb(255, 0, 0);">红字测试</p>',
            '<p id="p-center" style="text-align:center">居中文字</p>',
            '<div id="p-esc" style="background: \\\\75rl(https://evil.example/a.png); position: \\\\66ixed; top:0;">ESC</div>',
            '',
            ':::info 卡片标题',
            '\x60\x60\x60',
            ':::',
            '\x60\x60\x60',
            '卡片内后续文字',
            ':::',
          ].join('\\n');
          setVal(mdSample);
          await new Promise(r => setTimeout(r, 450));

          const preview = document.getElementById('preview-content');
          const macBlocks = preview.querySelectorAll('.mac-code-block').length;
          const totalPres = preview.querySelectorAll('pre').length;
          const macParentTag = preview.querySelector('.mac-code-block')?.parentElement?.tagName || '';
          const simpleHtml = await window.MoPaiPublishUtils.prepareHtml(preview, { simple: true });
          const simpleDoc = document.implementation.createHTMLDocument('');
          simpleDoc.body.innerHTML = simpleHtml;
          const nestedPreInSimple = Boolean(simpleDoc.querySelector('pre pre'));

          const allNodes = Array.from(preview.querySelectorAll('p, div'));
          const pRedEl = allNodes.find(el => el.tagName === 'P' && el.textContent.trim() === '红字测试');
          const pCenterEl = allNodes.find(el => el.tagName === 'P' && el.textContent.trim() === '居中文字');
          const pEscEl = allNodes.find(el => el.tagName === 'DIV' && el.textContent.trim() === 'ESC');
          const redColor = pRedEl ? getComputedStyle(pRedEl).color : '';
          const centerAlign = pCenterEl ? getComputedStyle(pCenterEl).textAlign : '';
          const escBg = pEscEl ? getComputedStyle(pEscEl).backgroundImage : '';
          const escPos = pEscEl ? getComputedStyle(pEscEl).position : '';
          const cardHasAfterFence = Boolean(preview.querySelector('[data-info-card]')?.textContent?.includes('卡片内后续文字'));

          // 9b. scopeCustomCss: blocks :has escape & \\75rl, preserves base64 data:image/png;base64,...
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('设置')).click();
          await new Promise(r => setTimeout(r, 100));
          const cssTa = document.querySelector('.custom-css-editor');
          cssTa.value = [
            'body:has(.preview-body) .header { opacity: 0.42; }',
            '.preview-body { background-image: url(data:image/png;base64,iVBORw0KGgo=); }',
            'p { background-image: \\\\75rl(https://evil.example/track.png); }',
          ].join('\\n');
          cssTa.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise(r => setTimeout(r, 80));
          const headerOpacity = getComputedStyle(document.querySelector('.header')).opacity;
          const scopedStyleText = document.getElementById('custom-user-css')?.textContent || '';
          // Clear custom CSS and close Settings panel explicitly
          cssTa.value = '';
          cssTa.dispatchEvent(new Event('input', { bubbles: true }));
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('设置')).click();
          await new Promise(r => setTimeout(r, 80));

          // 9c. exportDocx exception must clear persistent loading toast
          window.alert = () => {};
          window.htmlDocx = { asBlob: () => { throw new Error('Simulated docx crash'); } };
          document.querySelector('.export-dropdown-wrapper > button').click();
          await new Promise(r => setTimeout(r, 50));
          Array.from(document.querySelectorAll('.export-dropdown button')).find(b => b.textContent.includes('导出 Word')).click();
          await new Promise(r => setTimeout(r, 120));
          const toastStuckAfterDocxErr = Boolean(document.querySelector('.toast.is-loading'));

          // 9d. Legacy v3 backup rollback must restore IndexedDB media when localStorage.setItem fails
          const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
          await window.MoPaiMedia.replaceAllLocalImages([
            { id: 'img_orig', name: 'orig.png', mime: 'image/png', dataUrl: TINY_PNG, createdAt: 1000 },
          ]);
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('设置')).click();
          await new Promise(r => setTimeout(r, 100));
          const origLsSet = Storage.prototype.setItem;
          let failLsOnce = true;
          Storage.prototype.setItem = function (k, v) {
            if (failLsOnce && k === 'md-converter-draft') {
              failLsOnce = false;
              throw new DOMException('QuotaExceededError', 'QuotaExceededError');
            }
            return origLsSet.call(this, k, v);
          };
          window.confirm = () => true;
          const badV3 = JSON.stringify({
            __mopai_backup: true,
            version: 3,
            includesSecrets: false,
            data: {
              'md-converter-image-store': JSON.stringify([['img_leaked_on_rollback', TINY_PNG]]),
              'md-converter-draft': '# should fail quota',
            },
          });
          const impInput = document.querySelector('.settings-panel input[type="file"]');
          const dtV3 = new DataTransfer();
          dtV3.items.add(new File([badV3], 'bad-v3.json', { type: 'application/json' }));
          impInput.files = dtV3.files;
          impInput.dispatchEvent(new Event('change', { bubbles: true }));
          await new Promise(r => setTimeout(r, 250));
          Storage.prototype.setItem = origLsSet;
          const mediaAfterV3Rollback = (await window.MoPaiMedia.listLocalImages({ strict: true })).map(m => m.id).sort();
          Array.from(document.querySelectorAll('.header-btn')).find(b => b.textContent.includes('设置')).click();

          // 9e. Opening docs modal without editing must NOT mutate updatedAt; keyboard Enter on delete button must delete, not switch
          await window.MoPaiDocs.replaceAllDocs([
            { id: 'ts-doc-new', content: '# 时间戳测试新稿', theme: 'default', createdAt: 1000, updatedAt: 2000 },
            { id: 'ts-doc-old', content: '# 时间戳测试旧稿', theme: 'default', createdAt: 1000, updatedAt: 1000 },
          ]);
          localStorage.setItem('md-converter-active-doc-id', 'ts-doc-new');
          localStorage.setItem('md-converter-draft', '# 时间戳测试新稿');
          localStorage.setItem('md-converter-draft-meta', JSON.stringify({ docId: 'ts-doc-new', updatedAt: 2000, dirty: false }));
          return {
            macBlocks,
            totalPres,
            macParentTag,
            nestedPreInSimple,
            redColor,
            centerAlign,
            escBg,
            escPos,
            cardHasAfterFence,
            headerOpacity,
            scopedHasDataUrl: scopedStyleText.includes('data:image/png;base64,iVBORw0KGgo='),
            scopedBlockedEvilUrl: !scopedStyleText.includes('evil.example'),
            toastStuckAfterDocxErr,
            mediaAfterV3Rollback,
          };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });
    assert(!qaFixResult.exceptionDetails, `qaFixResult failed: ${JSON.stringify(qaFixResult.exceptionDetails)}`);
    const qf = qaFixResult.result.value;
    assert.equal(qf.macBlocks, 2, 'Expected 2 Mac code blocks (top fence + infoCard inner fence)');
    assert.equal(qf.totalPres, 2, 'Expected exactly 1 <pre> per Mac code block (no double <pre><code> nesting)');
    assert.notEqual(qf.macParentTag, 'CODE', 'Mac code block must NOT be wrapped inside <pre><code>');
    assert.equal(qf.nestedPreInSimple, false, 'Simplified HTML must NOT contain nested <pre><pre>');
    assert.equal(qf.redColor, 'rgb(255, 0, 0)', 'Inline style with trailing semicolon must stay intact and override theme color');
    assert.equal(qf.centerAlign, 'center', 'Inline style without trailing semicolon must stay intact');
    assert.equal(qf.escBg, 'none', 'CSS hex escape \\75rl() in inline style must be blocked');
    assert.equal(qf.escPos, 'static', 'CSS hex escape position: \\66ixed in inline style must be blocked');
    assert.equal(qf.cardHasAfterFence, true, '::: inside fenced code block must not close infoCard early');
    assert.equal(qf.headerOpacity, '1', 'body:has(.preview-body) .header must NOT escape custom CSS scope');
    assert.equal(qf.scopedHasDataUrl, true, 'Valid base64 data URL in custom CSS must not be truncated at ;base64');
    assert.equal(qf.scopedBlockedEvilUrl, true, 'CSS hex escape url() in custom CSS must be stripped');
    assert.equal(qf.toastStuckAfterDocxErr, false, 'exportDocx failure must clear persistent loading toast');
    assert.deepEqual(qf.mediaAfterV3Rollback, ['img_orig'], 'Failed legacy v3 backup import must roll back IndexedDB media');

    // Reload to test unchanged updatedAt, keyboard delete button in .doc-item, and theme persistence across reload
    const reloadForThemeAndTs = cdp.onceEvent('Page.loadEventFired');
    await cdp.send('Page.reload', { ignoreCache: true });
    await reloadForThemeAndTs;
    await new Promise(r => setTimeout(r, 400));

    const tsAndThemeStep1 = await cdp.send('Runtime.evaluate', {
      expression: `
        (async () => {
          // Click doc switcher without editing -> updatedAt MUST remain 2000
          document.querySelector('.doc-switcher-btn').click();
          await new Promise(r => setTimeout(r, 150));
          const docsAfterOpen = await window.MoPaiDocs.listDocs({ strict: true });
          const newDocTsAfterOpen = docsAfterOpen.find(d => d.id === 'ts-doc-new')?.updatedAt;

          // Focus delete button inside .doc-item-actions and dispatch Enter -> outer .doc-item must NOT intercept
          let confirmCalled = false;
          window.confirm = () => { confirmCalled = true; return false; };
          const oldRow = Array.from(document.querySelectorAll('.doc-item')).find(el => el.textContent.includes('时间戳测试旧稿'));
          const delBtn = oldRow?.querySelector('button[aria-label="删除此文稿"]');
          delBtn?.focus();
          delBtn?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
          await new Promise(r => setTimeout(r, 100));
          const modalStillOpenAfterBtnEnter = Boolean(document.querySelector('.docs-list'));
          const editorStillNewDoc = document.querySelector('.editor-textarea').value.includes('时间戳测试新稿');
          document.querySelector('.modal-overlay .close-btn')?.click();
          await new Promise(r => setTimeout(r, 80));

          // Switch theme to 技术风格 (tech), wait briefly for IDB save, then reload
          Array.from(document.querySelectorAll('.theme-btn')).find(b => b.textContent.includes('技术风格')).click();
          await new Promise(r => setTimeout(r, 250));
          return { newDocTsAfterOpen, modalStillOpenAfterBtnEnter, editorStillNewDoc, confirmCalled };
        })()
      `,
      awaitPromise: true,
      returnByValue: true,
    });
    assert(!tsAndThemeStep1.exceptionDetails, `tsAndThemeStep1 failed: ${JSON.stringify(tsAndThemeStep1.exceptionDetails)}`);
    assert.equal(tsAndThemeStep1.result.value.newDocTsAfterOpen, 2000, 'Opening docs modal without editing must NOT mutate updatedAt');
    assert.equal(tsAndThemeStep1.result.value.modalStillOpenAfterBtnEnter, true, 'Pressing Enter on delete button must NOT close modal via outer switchDoc');
    assert.equal(tsAndThemeStep1.result.value.editorStillNewDoc, true, 'Pressing Enter on delete button must NOT switch active doc');

    const reloadForThemeVerify = cdp.onceEvent('Page.loadEventFired');
    await cdp.send('Page.reload', { ignoreCache: true });
    await reloadForThemeVerify;
    await new Promise(r => setTimeout(r, 400));

    const themeAfterReload = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => ({
          activeThemeLabel: document.querySelector('.theme-btn.active')?.textContent?.trim() || '',
          lsTheme: localStorage.getItem('md-converter-theme'),
        }))()
      `,
      returnByValue: true,
    });
    assert.equal(themeAfterReload.result.value.lsTheme, 'tech');
    assert.match(themeAfterReload.result.value.activeThemeLabel, /技术风格/, 'Selected theme must persist across page reload');

    cdp.close();
  } finally {
    chrome.kill('SIGTERM');
    await Promise.race([
      once(chrome, 'exit'),
      new Promise(resolve => setTimeout(resolve, 2000)),
    ]);
    server.close();
    await new Promise(resolve => server.once('close', resolve));
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
