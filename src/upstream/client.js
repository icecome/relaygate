'use strict';
/**
 * upstream/client.js — 唯一上游通道：与 Trae `llm_utils_chat` 通信。
 * 复用 src/lib/auth.js 的 header/设备构造，错误处理走 errors.js 分类重试。
 * SSE 调试：TRAE_DEBUG_SSE=true 时记录上游原始 SSE 事件到 logs/<date>/sse-debug.jsonl（T2）。
 */
const config = require('../config');
const auth = require('../auth');
const libAuth = require('../lib/auth');
const headersLib = require('../lib/headers');
const { v4: uuidv4 } = require('../lib/uuid');
const { localDateKey } = require('../lib/util');
const { logsDir } = require('../lib/paths');
const { sniffHead } = require('../lib/sse-sniff');
const { retryWithBackoff } = require('./errors');
const { createStreamHandler } = require('../transform/sse');
const { isTruncatedFinish } = require('../transform/finish');
const debugTrace = require('../log/debug-trace');
const agentV3 = require('./agent-v3');
const fs = require('fs');
const path = require('path');

// T2 SSE 调试：可选写入原始事件
const SSE_DEBUG = () => process.env.TRAE_DEBUG_SSE === 'true';
let sseDebugSeq = 0;

function sseDebugWrite(requestId, accountId, model, event) {
  if (!SSE_DEBUG()) return;
  try {
    sseDebugSeq += 1;
    const dir = path.join(logsDir(), localDateKey());
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      seq: sseDebugSeq,
      requestId: requestId || null,
      accountId: accountId || null,
      model: model || null,
      event,
    });
    fs.appendFileSync(path.join(dir, 'sse-debug.jsonl'), line + '\n', 'utf-8');
  } catch { /* best-effort */ }
}

// 模型名 → 上游 model_name（__dev 后缀）映射。
// 规则与 TraeWorkAssistant 对 batch_get_detail_param 的实测表（2026-09）一致；
// 未命中表项的模型回退 `config_name + '__dev'`。
const MODEL_DEV_NAME = {
  'doubao-seed-evolving': 'Doubao-Seed-Evolving__dev',
  'doubao-seed-2.1-pro': 'Doubao-Seed-2.1-Pro__dev',
  'seed-code-pro-0430': 'Doubao-Seed-2.1-Pro__dev',
  'doubao-seed-2.1-turbo': 'Doubao-Seed-2.1-Turbo__dev',
  'doubao-seed-code': 'Doubao-Seed-Code__dev',
  'glm-5.3-flash': 'glm-5.3-flash__dev',
  'qwen3.8-flash': 'qwen3.8-flash__dev',
  'glm-5.2': 'glm-5.2__dev',
  'glm-5.3': 'glm-5.3__dev',
  'glm-5': 'glm-5__dev',
  'glm-5-turbo': 'glm-5-turbo__dev',
  'deepseek-v4-flash': 'deepseek_v4_flash__dev',
  'deepseek-v4-flash-official': 'DeepSeek-V4-Flash-Official__dev',
  'deepseek-v4-pro': 'deepseek_v4_pro__dev',
  'deepseek-v4-pro-official': 'DeepSeek-V4-Pro-Official__dev',
  'kimi-k2.6': 'kimi-k2.6__dev',
  'kimi-k2.7-code': 'kimi-k2.7-code__dev',
  'kimi-k3': 'kimi-k3__dev',
  'minimax-m3': 'minimax-m3__dev',
  'qwen3.8-max': 'qwen3.8-max__dev',
  'qwen-3.7-plus': 'qwen-3.7-plus__dev',
};

function upstreamModelName(cfgName, model) {
  const raw = String(model || '');
  // '@max' 后缀 = 上行长上下文档（__max）；先剥后缀再查映射表
  const wantMax = /@max$/i.test(raw);
  const key = raw.toLowerCase().replace(/@max$/i, '');
  const base = MODEL_DEV_NAME[key] || `${cfgName}__dev`;
  return wantMax && !/__max$/i.test(base) ? base.replace(/__dev$/i, '__max') : base;
}

// 代理 agent：多个模块共用，按需从环境变量创建
let _httpsAgent = null;
let _socksAgent = null;

function applyProxy(options) {
  const HTTPS_PROXY = process.env.HTTPS_PROXY || process.env.https_proxy || '';
  const HTTP_PROXY = process.env.HTTP_PROXY || process.env.http_proxy || '';
  const ALL_PROXY = process.env.ALL_PROXY || process.env.all_proxy || '';
  const proxyUrl = HTTPS_PROXY || HTTP_PROXY || ALL_PROXY;
  if (!proxyUrl) return options;
  try {
    if (proxyUrl.startsWith('socks')) {
      if (!_socksAgent) {
        const { SocksProxyAgent } = require('socks-proxy-agent');
        _socksAgent = new SocksProxyAgent(proxyUrl);
      }
      options.agent = _socksAgent;
    } else {
      if (!_httpsAgent) {
        const { HttpsProxyAgent } = require('https-proxy-agent');
        _httpsAgent = new HttpsProxyAgent(proxyUrl);
      }
      options.agent = _httpsAgent;
    }
  } catch (e) {
    console.error(`[proxy] failed to create agent: ${e.message}`);
  }
  return options;
}

/**
 * 组装发往 llm_utils_chat 的请求体。
 * @param {object|null} authInfo ensureAuth 返回的账号（用于请求体增强字段），单测可省略
 */
function buildBody(messages, model, stream, options, authInfo) {
  const modelOpts = config.resolveModelOptions(model, options?.config_name);
  // TraeWork 身份：TRAE_WORK_IDENTITY=on 时 function 用 solo_work_lite（真机 Work 值），
  // options.function 显式指定时优先；inline_chat（auto）协议不同不切换。
  const workOn = process.env.TRAE_WORK_IDENTITY === 'on';
  const baseFunc = options?.function
    || config.upstreamFunction
    || modelOpts.function
    || 'chat_v3';
  const funcName = options?.function
    || (workOn && baseFunc !== 'inline_chat' ? 'solo_work_lite' : baseFunc);

  /**
   * 上行前剥掉**仅供内部使用**的字段。
   *
   * messages 是原样进 body 的，任何内部标记都会随之上行——而参照项目实测过
   * 「未知字段偶发 503」。`is_error` 是唯一这类字段：它标记工具执行失败，
   * 供统计与将来的工具输出压缩跳过错误轨迹用，Trae 协议并不认识它。
   *
   * 新增内部字段时**必须**加进这里，否则会静默泄漏到上游。
   */
  const INTERNAL_MESSAGE_FIELDS = ['is_error'];
  const wireMessages = INTERNAL_MESSAGE_FIELDS.some((f) => messages && messages.some && messages.some((m) => m && f in m))
    ? messages.map((m) => {
      if (!m || typeof m !== 'object') return m;
      const copy = { ...m };
      for (const f of INTERNAL_MESSAGE_FIELDS) delete copy[f];
      return copy;
    })
    : messages;

  const body = {
    messages: wireMessages,
    function: funcName,
    stream: stream !== false,
  };

  // 原生 tools 原样传给下游（native 协议）
  if (Array.isArray(options?.tools) && options.tools.length > 0) {
    body.tools = options.tools.map((t) => {
      const fn = (t && (t.function || t)) || {};
      // Anthropic 形态用 input_schema 承载 JSON Schema；不映射会让 parameters
      // 退化成空对象，客户端拿到的工具参数定义全部丢失。
      const schema = fn.parameters || fn.input_schema || { type: 'object', properties: {} };
      return {
        type: 'function',
        function: {
          name: fn.name || 'unnamed_tool',
          description: fn.description || '',
          parameters: typeof schema === 'string' ? schema : JSON.stringify(schema),
        },
      };
    });
  }

  // llm_utils_chat 不认识 config_name，只认 model 字段
  const cfgName = options?.config_name || modelOpts?.config_name;
  if (cfgName && funcName !== 'inline_chat') {
    // '@max' 是网关侧档位标记：上游只认 model_name 的 __max 后缀，config_name/model 须剥掉
    const wantMax = /@max$/i.test(String(cfgName));
    const baseCfgName = wantMax ? cfgName.replace(/@max$/i, '') : cfgName;
    body.model = baseCfgName;
    // 请求体增强：与官方客户端指纹统一（对比分析见 docs/06-deliverables/comparisons/workbuddy-comparison-report.md §1.3 风控与指纹）。
    // 保留 model 字段（chat_v3 通道依赖），额外补充 config_name/model_name 及会话/设备字段。
    if (process.env.TRAE_BODY_ENRICH !== 'off') {
      body.config_name = baseCfgName;
      body.model_name = upstreamModelName(baseCfgName, model);
      body.conversation_id = uuidv4();
      body.session_id = uuidv4();
      body.project_id = uuidv4();
      // 输入保护上限按档下发：max 档 936000（上游实测值），dev 档 168000（客户端实测常量）
      body.prompt_max_tokens = wantMax ? 936000 : 168000;
      body.mode = 'FunctionCall';
      body.ide_version = headersLib.getIdeVersion();
      body.app_version = headersLib.getAppVersion();
      // ide_version_code 是域内语义版本码（字符串，如 20261217），不能 Number() 化：
      // 20260811 曾是纯数字才没暴露，换成 2.3.122315 后 Number 会得 NaN 被 JSON 序列化成 null。
      body.ide_version_code = headersLib.getIdeVersionCode();
      body.app_id = process.env.TRAE_APP_ID || '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8';
      body.package_type = 'stable_cn';
      if (authInfo) {
        body.user_id = String(authInfo.userId || '');
        const dev = authInfo.devices || {};
        body.device_id = dev.deviceId || '';
        body.machine_id = dev.machineId || '';
      }
    }
  } else {
    const modelName = options?.model_name || (model && model !== 'auto' ? model : null);
    if (modelName) body.model = modelName;
  }

  if (options?.max_tokens && typeof options.max_tokens === 'number') {
    body.max_tokens = options.max_tokens;
  }
  for (const p of ['temperature', 'top_p', 'presence_penalty', 'frequency_penalty', 'seed']) {
    if (options?.[p] != null && typeof options[p] === 'number') body[p] = options[p];
  }
  if (Array.isArray(options?.stop)) body.stop = options.stop;
  if (options?.tool_choice != null) body.tool_choice = options.tool_choice;
  // TraeWork 身份：common_params 与 SOLO 真机统一（product_name=lite + chat_mode=work）
  if (workOn) {
    body.common_params = { product_name: 'lite', chat_mode: 'work' };
  }
  return body;
}

/**
 * 对话通道选择：Trae CN 个人版默认走 agent-v3 加密主对话端点
 * create_agent_task（3.4.42+ 明文 llm_utils_chat 全量 4011 access_rejected）。
 * 回退方式：TRAE_CHAT_TRANSPORT=llm_utils_chat；企业版 / SG 非 CN 区域 / 自定义
 * TRAE_UPSTREAM_CHAT_PATH 时保持旧 llm_utils_chat 通道。
 */
function useAgentV3Transport(authInfo, options) {
  const mode = String(process.env.TRAE_CHAT_TRANSPORT || 'auto').toLowerCase();
  if (mode === 'llm_utils_chat' || mode === 'off') return false;
  if (process.env.TRAE_UPSTREAM_CHAT_PATH) return false;
  if (options && options.transport === 'llm_utils_chat') return false;
  const edition = String((authInfo && (authInfo._edition || authInfo.edition)) || '').toLowerCase();
  if (edition === 'workbuddy') return false;
  // userRegion 可能是对象、纯字符串，或 JSON 字符串（官方客户端落盘形态：
  // '{"region":"CN","_aiRegion":"CN"}'）；不解析 JSON 字符串会让 region
  // 变成整段 JSON 文本，region !== 'CN' 从而误判为非 CN 账号、退回旧通道。
  let regionObj = authInfo && authInfo.userRegion;
  if (typeof regionObj === 'string') {
    const trimmed = regionObj.trim();
    if (trimmed.startsWith('{')) {
      try { regionObj = JSON.parse(trimmed); } catch { regionObj = trimmed; }
    } else {
      regionObj = trimmed;
    }
  }
  const regionRaw = regionObj && typeof regionObj === 'object' && regionObj.region !== undefined
    ? regionObj.region : regionObj;
  const region = String(regionRaw || '').toUpperCase();
  if (region && region !== 'CN' && edition !== 'cn') return false;
  return edition === 'cn' || region === 'CN' || (!edition && !region && mode === 'agent_v3');
}

async function readUpstreamError(resp, pathLabel) {
  const text = await resp.text();
  const err = new Error(`${pathLabel} failed: ${resp.status} ${text}`);
  err.status = resp.status;
  err.bodyText = text;
  const raRaw = resp.headers.get('retry-after');
  if (raRaw) {
    const sec = Number(raRaw);
    if (Number.isFinite(sec) && sec > 0) {
      err.retryAfterMs = Math.round(sec * 1000);
    } else {
      const at = Date.parse(raRaw);
      if (Number.isFinite(at) && at > Date.now()) err.retryAfterMs = at - Date.now();
    }
  }
  try {
    const parsed = JSON.parse(text);
    const code = parsed && (parsed.code ?? parsed.error_code);
    if (code != null && !Number.isNaN(Number(code))) err.upstreamCode = Number(code);
  } catch { /* non-json body */ }
  return err;
}

/**
 * 调用 Trae 对话上游（默认 agent-v3 create_agent_task，可回退 llm_utils_chat）。
 * stream=true 返回 { body: ReadableStream, function, logId }；
 * stream=false 返回 { data, function, logId }。
 */
async function llmUtilsChat(messages, model, stream, options = {}) {
  // 图片上传缓存按 URL 维度复用：同一请求内的重试（4011 抽样拒单）与
  // AUTO_CONTINUE 续写轮共用，避免同一张图被反复上传。调用方可通过
  // options.imageCache（Map<url,image_id>）跨 llmUtilsChat 调用共享。
  const imageUploadCache = options.imageCache instanceof Map ? options.imageCache : new Map();
  return retryWithBackoff(async () => {
    const authInfo = await auth.ensureAuth(options.accountId);
    const useV3 = useAgentV3Transport(authInfo, options);
    const baseHeaders = auth.headersFor(authInfo, options.requestId, options.lastEventId);
    // agent-v3 图片：官方链路是先把图片上传到资源服务拿 image_id，再随 query 下发。
    // 上游是无状态任务（不带 history_id），多轮追问要看到早前图片，user 轮图片全部重传。
    // 上传失败直接抛 400（AgentV3ImageError），不静默丢图也不回退旧通道。
    let v3Options = options;
    if (useV3 && !Array.isArray(options.imageIds)) {
      const imageUrls = agentV3.collectImages(messages);
      if (imageUrls.length) {
        // 上游单轮最多 5 张：超限时保留最近的 5 张，早前图片在文本里退回占位说明
        // （slots 与 collectImages 一一对齐，null 表示该图本轮未随 query 下发）。
        const keep = imageUrls.slice(-agentV3.IMAGE_MAX_COUNT);
        const missing = keep.filter((u) => !imageUploadCache.has(u));
        if (missing.length) {
          const ids = await agentV3.uploadImages(missing, authInfo, {
            apiHost: auth.getApiHost(authInfo),
            headers: baseHeaders,
          });
          missing.forEach((u, i) => imageUploadCache.set(u, ids[i]));
        }
        const ids = keep.map((u) => imageUploadCache.get(u));
        const slots = new Array(imageUrls.length - keep.length).fill(null).concat(ids);
        v3Options = { ...options, imageIds: slots };
      }
    }
    const built = useV3 ? agentV3.buildAgentV3TaskBody(messages, model, v3Options, authInfo) : null;
    const body = useV3 ? built.body : buildBody(messages, model, stream, options, authInfo);
    const endpoint = useV3
      ? `${auth.getApiHost(authInfo)}${agentV3.AGENT_V3_PATH}`
      : `${auth.getApiHost(authInfo)}${config.upstreamChatPath}`;
    const label = useV3 ? 'agent_v3' : 'llm_utils_chat';
    const enc = useV3 ? agentV3.encryptAgentV3Body(JSON.stringify(body)) : null;
    const wireHeaders = useV3 ? agentV3.buildAgentV3Headers(baseHeaders, endpoint, enc) : baseHeaders;
    const wirePayload = useV3 ? enc.body : JSON.stringify(body);
    // 调试探针：记录发往上游的请求形状（header 摘要 + body 关键字段），
    // 与入口 client_in 事件按 turnId 对齐，用于判断官方客户端经网关的调用与
    // 直连上游的差异。默认关闭（DEBUG_TRACE=1 开启），失败不影响转发。
    // headers 原样传入（含 Authorization）；traceUpstream 内部只落形状，
    // 凭据字段走 masked/sha，不落原值。
    const traceAccount = options.accountId || (authInfo && authInfo.id) || null;
    debugTrace.traceUpstream('request', {
      phase: 'request',
      endpoint,
      account: traceAccount,
      attemptKey: options.requestId || null,
      headers: wireHeaders,
      body,
      chat: {
        function: body.function || null,
        model: body.model || body.config_name || null,
        stream: stream !== false,
        tools: Array.isArray(body.tools) ? body.tools.length : (body.mcp_tool_list ? body.mcp_tool_list.reduce((n, s) => n + ((s.tools || []).length), 0) : 0),
        messages: Array.isArray(messages) ? messages.length : 0,
        transport: label,
      },
    });
    const t0 = Date.now();

    // 与 traffic.js 同口径（m-34）：服务形态下 stdout 经 start.bat 重定向进
    // relay.out.log，每请求一行会使日志持续增长；traffic.jsonl 已完整留档，
    // 故仅 debug 级输出。
    if (config.logLevel === 'debug') {
      console.log(JSON.stringify({
        ts: new Date().toISOString(),
        tag: 'upstream',
        path: useV3 ? agentV3.AGENT_V3_PATH : config.upstreamChatPath,
        function: body.function,
        model: body.model || body.config_name || null,
        stream: stream !== false,
        tools: Array.isArray(body.tools) ? body.tools.length : 0,
        account: options.accountId || null,
      }));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.requestTimeoutMs);

    let resp;
    try {
      resp = await fetch(endpoint, applyProxy({
        method: 'POST',
        headers: wireHeaders,
        body: wirePayload,
        signal: controller.signal,
      }));
    } catch (err) {
      clearTimeout(timer);
      if (err.name === 'AbortError') {
        const e = new Error(`${label} timed out after ${Math.round(config.requestTimeoutMs / 1000)}s`);
        e.code = 'ETIMEDOUT';
        throw e;
      }
      // 保留底层网络错误码（ECONNREFUSED/ETIMEDOUT 等）：classifyError 依赖
      // err.code 与 err.cause.code 判 network，包一层时丢掉会让重试层判成 other。
      const causeCode = err.code || (err.cause && err.cause.code);
      const wrapped = new Error(`${label} request failed: ${err.message}`, { cause: err.cause || err });
      if (causeCode) wrapped.code = causeCode;
      throw wrapped;
    }
    clearTimeout(timer);

    if (!resp.ok) {
      const err = await readUpstreamError(resp, useV3 ? agentV3.AGENT_V3_PATH : config.upstreamChatPath);
      const text = err.bodyText || '';
      debugTrace.traceAttempt({
        attempt: 'error',
        status: resp.status,
        upstreamCode: err.upstreamCode != null ? Number(err.upstreamCode) : null,
        ms: Date.now() - t0,
        account: traceAccount,
        endpoint,
        contentType: resp.headers.get('content-type') || null,
        ttLogId: resp.headers.get('x-tt-logid') || null,
        retryAfter: resp.headers.get('retry-after') || null,
        bodyHead: String(text || '').slice(0, 200),
      });
      throw err;
    }

    const outStream = useV3 ? agentV3.translateAgentV3Stream(resp.body, built.allowedNames) : resp.body;
    if (stream !== false) {
      debugTrace.traceAttempt({
        attempt: 'ok',
        status: resp.status,
        ms: Date.now() - t0,
        stream: true,
        account: traceAccount,
        endpoint,
        contentType: resp.headers.get('content-type') || null,
        ttLogId: resp.headers.get('x-tt-logid') || null,
      });
      return { body: outStream, function: body.function };
    }

    // 非流式：上游有时仍返回 SSE（Content-Type 或正文以 event:/data: 开头）
    const contentType = useV3 ? 'text/event-stream' : String(resp.headers.get('content-type') || '');
    let raw;
    if (useV3) {
      const chunks = [];
      await consumeStream(outStream, (c) => chunks.push(c));
      raw = chunks.join('');
    } else {
      raw = await resp.text();
    }
    const nonStreamShape = contentType.includes('text/event-stream') || looksLikeSse(raw) ? 'sse'
      : /^\s*\{/.test(raw) ? 'json'
        : /^\s*</.test(raw) ? 'xml'
          : 'text';
    const traceOk = () => debugTrace.traceAttempt({
      attempt: 'ok',
      status: resp.status,
      ms: Date.now() - t0,
      stream: false,
      responseShape: nonStreamShape,
      account: traceAccount,
      endpoint,
      contentType: resp.headers.get('content-type') || null,
      ttLogId: resp.headers.get('x-tt-logid') || null,
    });
    if (nonStreamShape !== 'json') {
      // 非 json 响应体（如 SSE 包裹或正文异常）按原形状落盘，便于事后对照
      debugTrace.traceAttempt({
        attempt: 'ok',
        status: resp.status,
        ms: Date.now() - t0,
        stream: false,
        responseShape: nonStreamShape,
        account: traceAccount,
        endpoint,
        contentType: resp.headers.get('content-type') || null,
        ttLogId: resp.headers.get('x-tt-logid') || null,
        bodyHead: String(raw || '').slice(0, 120),
      });
    }
    if (nonStreamShape === 'sse') {
      const data = await aggregateSseToCompletion(raw, {
        model: body.model || body.config_name || model || 'auto',
        userText: options.userText || '',
      });
      if (!data || !data.choices || !data.choices.length) {
        throw new Error('unexpected aggregate SSE response');
      }
      return { data, function: body.function };
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      debugTrace.traceAttempt({
        attempt: 'parse_fail',
        status: resp.status,
        ms: Date.now() - t0,
        stream: false,
        responseShape: nonStreamShape,
        account: traceAccount,
        endpoint,
        bodyHead: String(raw || '').slice(0, 200),
        error: e && e.message ? String(e.message).slice(0, 160) : 'JSON.parse failed',
      });
      throw e;
    }
    if (nonStreamShape === 'json') traceOk();
    return { data, function: body.function };
  }, {
    // 调用方显式传入时优先（测试用 maxRetries:0 禁用重试，不能被子配置覆盖）。
    maxRetries: options.maxRetries ?? config.maxRetries,
    baseDelay: options.retryBaseDelay ?? config.retryBaseDelay,
  });
}

/**
 * 获取模型配置详情（用于 /v1/models/detail）。
 */
async function getModelDetailParam(functionName) {
  const authInfo = await auth.ensureAuth();
  const headers = auth.headersFor(authInfo);
  const body = {
    function: functionName || 'chat_v3',
    config_names: null,
    need_prompt: false,
    current_config_info: null,
    poly_prompt: true,
    mode_type: null,
    agent_type: null,
  };
  const endpoint = `${auth.getApiHost(authInfo)}/api/ide/v1/get_detail_param`;
  const resp = await fetch(endpoint, applyProxy({
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
  if (!resp.ok) {
    const e = new Error(`get_detail_param failed: ${resp.status}`);
    e.status = resp.status;
    throw e;
  }
  return resp.json();
}

/**
 * 粗判正文是否为 SSE。
 *
 * 判定收口到 lib/sse-sniff（原实现只看 64 字符、只认三种前缀，且与流式侧的
 * 形状判断各写一套）。这里是对**已全量缓冲**的正文判定，没有理由再省字节。
 */
function looksLikeSse(text) {
  return sniffHead(text) === 'sse';
}

/**
 * 把上游 SSE 正文聚合成 OpenAI 非流式 completion 对象。
 * 复用 transform/sse 的 createStreamHandler，保证与流式路径工具语义一致。
 */
async function aggregateSseToCompletion(rawText, { model, userText } = {}) {
  let content = '';
  let reasoning = '';
  let finishReason = 'stop';
  let usage = null; // 上游 token_usage 事件（真实 token 消耗）
  const toolCalls = [];

  const handler = createStreamHandler((evt) => {
    switch (evt.type) {
      case 'text':
        if (evt.content) content += evt.content;
        if (evt.reasoning) reasoning += evt.reasoning;
        break;
      case 'tool_call':
        toolCalls.push(evt.call);
        break;
      case 'done':
        finishReason = evt.finish_reason || 'stop';
        break;
      case 'token_usage':
        usage = evt.data;
        break;
      default:
        break;
    }
  }, { userText, markIncomplete: config.markIncompleteToolArgs });

  const lines = String(rawText || '').split('\n');
  for (const line of lines) handler.feedLine(line);
  handler.flushToolAccum();

  if (handler.terminalError()) {
    const { message, code } = handler.terminalError();
    const e = new Error(message);
    e.code = 'UPSTREAM_STREAM_ERROR';
    if (code != null) e.upstreamCode = code;
    throw e;
  }

  const message = { role: 'assistant', content };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) {
    message.tool_calls = toolCalls.map((c) => ({
      id: c.id,
      type: 'function',
      function: { name: c.name, arguments: c.arguments || '{}' },
    }));
  }

  // B2：工具参数被截断（半截 JSON）而上游未标 length 时，补上截断语义，
  // 让客户端走「续写」而不是执行一个参数残缺的工具调用。
  if (handler.sawIncompleteToolArgs && handler.sawIncompleteToolArgs()) {
    finishReason = 'length';
  }

  return {
    id: `chatcmpl-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || 'auto',
    choices: [{
      index: 0,
      message,
      // 截断（length/max_tokens/content_filter）优先于 tool_calls：截断时工具参数可能是
      // 半截，报 tool_calls 会让客户端执行残缺调用。让客户端走续写或提示超长才安全。
      finish_reason: isTruncatedFinish(finishReason)
        ? finishReason
        : (toolCalls.length ? 'tool_calls' : finishReason),
    }],
    usage: {
      prompt_tokens: (usage && usage.prompt_tokens) || 0,
      completion_tokens: (usage && usage.completion_tokens) || 0,
      total_tokens: (usage && usage.total_tokens) || 0,
      reasoning_tokens: (usage && usage.reasoning_tokens) || 0,
    },
  };
}

/**
 * 消费上游流，逐块回调（兼容 Web ReadableStream / Node stream）。
 * @param {import('stream').Readable | ReadableStream} body
 * @param {(chunk: string)=>void} onText
 * @param {{requestId?:string, accountId?:string, model?:string}} [debugCtx] T2 SSE 调试上下文
 */
async function consumeStream(body, onText, debugCtx) {
  // Web ReadableStream 可异步迭代
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        if (SSE_DEBUG()) sseDebugWrite(debugCtx && debugCtx.requestId, debugCtx && debugCtx.accountId, debugCtx && debugCtx.model, { type: 'chunk', chunk: chunk.slice(0, 2000) });
        if (chunk) onText(chunk);
      }
    } finally {
      // 异常退出（含客户端断开、上游中断）必须释放 body，否则连接与 pool 的
      // inFlight 租约都不归还。cancel 失败不应掩盖原始错误。
      try {
        await reader.cancel();
      } catch {
        /* 已关闭或已取消，忽略 */
      }
    }
    return;
  }
  // Node stream
  try {
    for await (const chunk of body) {
      if (chunk) {
        const s = typeof chunk === 'string' ? chunk : chunk.toString();
        if (SSE_DEBUG()) sseDebugWrite(debugCtx && debugCtx.requestId, debugCtx && debugCtx.accountId, debugCtx && debugCtx.model, { type: 'chunk', chunk: s.slice(0, 2000) });
        onText(s);
      }
    }
  } finally {
    // Node stream 同理：destroy 释放底层 socket
    try {
      if (typeof body.destroy === 'function' && !body.destroyed) body.destroy();
    } catch {
      /* 忽略 */
    }
  }
}

module.exports = { llmUtilsChat, getModelDetailParam, buildBody, upstreamModelName, consumeStream, aggregateSseToCompletion };
