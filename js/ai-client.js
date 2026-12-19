// ============================================
// MoPai 墨排 — LLM 传输层（OpenAI 兼容协议 + SSE 流式）
// 纯传输：不依赖 Vue、不碰 DOM
// ============================================

const aiClient = (() => {

  // ─── 服务商表（全部为 OpenAI 兼容协议，差异只在 base/extraHeaders）──
  // proxy: true 表示国内网络通常需要代理才能连通
  const PROVIDERS = {
    deepseek: {
      name: 'DeepSeek',
      base: 'https://api.deepseek.com',
      defaultModel: 'deepseek-chat',
      keyUrl: 'https://platform.deepseek.com/api_keys',
    },
    glm: {
      name: '智谱 GLM',
      base: 'https://open.bigmodel.cn/api/paas/v4',
      defaultModel: 'glm-4.7-flash',
      keyUrl: 'https://bigmodel.cn/usercenter/apikeys',
    },
    siliconflow: {
      name: 'SiliconFlow',
      base: 'https://api.siliconflow.cn/v1',
      defaultModel: 'Qwen/Qwen3-8B',
      keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    },
    dashscope: {
      name: '通义千问',
      base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      defaultModel: 'qwen-plus',
      keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    },
    openai: {
      name: 'OpenAI',
      base: 'https://api.openai.com/v1',
      defaultModel: 'gpt-5.4-mini',
      keyUrl: 'https://platform.openai.com/api-keys',
      proxy: true,
    },
    openrouter: {
      name: 'OpenRouter',
      base: 'https://openrouter.ai/api/v1',
      defaultModel: 'deepseek/deepseek-chat',
      keyUrl: 'https://openrouter.ai/keys',
      proxy: true,
      extraHeaders: { 'HTTP-Referer': 'https://mopai-markdown.vercel.app', 'X-Title': 'MoPai' },
    },
    custom: {
      name: '自定义 (OpenAI 兼容)',
      base: '',
      defaultModel: 'gpt-4o-mini',
      keyUrl: '',
      customBase: true,
      allowEmptyKey: true,
    },
  };

  function isLoopbackHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  }

  function resolveEndpoint(base) {
    const clean = (base || '').trim().replace(/\/+$/, '');
    if (!clean) return '';
    let u;
    try { u = new URL(clean); } catch {
      throw new Error('自定义 API Base URL 格式无效，请填写完整的 https:// 地址');
    }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(u.hostname))) {
      throw new Error('自定义 API Base URL 仅允许 https://（本机 localhost/127.0.0.1 可用 http://）');
    }
    const normalized = u.toString().replace(/\/+$/, '');
    return normalized.endsWith('/chat/completions') ? normalized : normalized + '/chat/completions';
  }

  function redactErrorText(str) {
    return String(str || '')
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [REDACTED]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]')
      .slice(0, 300);
  }

  async function httpError(resp, p) {
    let detail = '';
    try { const d = await resp.json(); detail = redactErrorText(d?.error?.message || d?.message || ''); } catch {}
    const tail = detail ? '：' + detail : '';
    if (resp.status === 401 || resp.status === 403) return `${p.name} Key 无效或无权限${tail}`;
    if (resp.status === 404) return `${p.name} 找不到该模型或接口路径，请检查模型名与 Base URL${tail}`;
    if (resp.status === 429) return `${p.name} 限流或额度不足${tail}`;
    return `${p.name} 返回错误 ${resp.status}${tail}`;
  }

  const MAX_TOOL_CALL_INDEX = 64;
  const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;
  const MAX_RESPONSE_TEXT_CHARS = 1024 * 1024;

  // 流式对话。onDelta(fullText) 每收到一段增量调用一次；返回 { text, toolCalls }
  async function chatStream({ provider, key, model, baseUrl, messages, tools, onDelta, signal }) {
    const p = Object.prototype.hasOwnProperty.call(PROVIDERS, provider) ? PROVIDERS[provider] : null;
    if (!p) throw new Error('未知服务商：' + provider);

    const endpoint = resolveEndpoint(p.customBase ? baseUrl : p.base);
    if (!endpoint) throw new Error('请先在设置中填写自定义 API Base URL（如 http://localhost:11434/v1）');
    if (!key && !p.allowEmptyKey) throw new Error(`请先在设置中配置 ${p.name} API Key`);

    const headers = { 'Content-Type': 'application/json', ...p.extraHeaders };
    if (key) headers.Authorization = 'Bearer ' + key;

    let resp;
    try {
      resp = await fetch(endpoint, {
        method: 'POST',
        credentials: 'omit',
        headers,
        body: JSON.stringify({
          model: model || p.defaultModel,
          messages,
          stream: true,
          ...(tools && tools.length ? { tools } : {}),
        }),
        signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      // fetch 抛错 = 网络不可达或跨域被拦，与 HTTP 错误码是两类问题，文案要分开
      const hint = p.customBase
        ? '，请确认接口地址可访问且已开启 CORS'
        : (p.proxy ? '，国内网络可能需要代理，可改用 DeepSeek / 智谱 GLM' : '，请检查网络');
      throw new Error(`无法连接 ${p.name}${hint}`);
    }
    if (!resp.ok) throw new Error(await httpError(resp, p));
    if (!resp.body || typeof resp.body.getReader !== 'function') {
      throw new Error(`${p.name} 未返回可读的流式响应体`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '', text = '';
    const toolCallMap = new Map();

    const consumeLine = (line) => {
      const s = line.trim();
      if (!s.startsWith('data:')) return;
      const payload = s.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let delta;
      try { delta = JSON.parse(payload)?.choices?.[0]?.delta; } catch { return; }
      if (!delta || typeof delta !== 'object') return;
      if (typeof delta.content === 'string' && text.length < MAX_RESPONSE_TEXT_CHARS) {
        text += delta.content.slice(0, MAX_RESPONSE_TEXT_CHARS - text.length);
        onDelta?.(text);
      }
      // tool_call 在流式下按整数 index 分片下发，使用 Map 防止 __proto__ 污染与稀疏数组 OOM
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const idx = tc.index;
          if (!Number.isInteger(idx) || idx < 0 || idx >= MAX_TOOL_CALL_INDEX) continue;
          let slot = toolCallMap.get(idx);
          if (!slot) {
            slot = { id: '', name: '', args: '' };
            toolCallMap.set(idx, slot);
          }
          if (typeof tc.id === 'string' && tc.id) slot.id = tc.id;
          if (typeof tc.function?.name === 'string') slot.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string' && slot.args.length < MAX_RESPONSE_TEXT_CHARS) {
            slot.args += tc.function.arguments.slice(0, MAX_RESPONSE_TEXT_CHARS - slot.args.length);
          }
        }
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (buf.length > MAX_SSE_BUFFER_CHARS) {
        try { await reader.cancel(); } catch {}
        throw new Error(`${p.name} 流式响应单行超过大小限制`);
      }
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) consumeLine(line);
    }
    if (buf.trim()) consumeLine(buf);

    const toolCalls = [...toolCallMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, slot]) => slot);
    return { text, toolCalls };
  }

  return { PROVIDERS, resolveEndpoint, chatStream };
})();

if (typeof globalThis !== 'undefined') {
  globalThis.aiClient = aiClient;
}
