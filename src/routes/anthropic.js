'use strict';
/**
 * routes/anthropic.js —— Anthropic /v1/messages（SSE 流式 + tool_use 输出）
 * 与 /v1/messages/count_tokens（本地 token 估算）。
 *
 * Anthropic 的 content 为 block 数组（assistant 输出 tool_use，user 可带 tool_result）；
 * 此处转换为 OpenAI 风格 messages 供上传，再用 exportAnthropic 渲染回 Anthropic 流。
 *
 * stream 语义：Anthropic 规范里 stream 缺省为 false，但本端点历史上缺省发 SSE，
 * 而 Claude Code 这类客户端总会显式带上 stream:true。为不破坏既有客户端，
 * 缺省仍按流式处理，只在客户端**显式**传 stream:false 时走非流式 JSON 分支。
 */
const { Router } = require('express');
const { llmUtilsChat, consumeStream } = require('../upstream/client');
const { createStreamHandler } = require('../transform/sse');
const { isTruncatedFinish } = require('../transform/finish');
const config = require('../config');
const { exportAnthropic } = require('../transform/emitters');
const { logRequest, rtkLogFields } = require('../log/traffic');
const debugTrace = require('../log/debug-trace');
const pool = require('../credentials/pool');
const { createLineFeeder } = require('../lib/sse-lines');
const { attachSseHeartbeat } = require('../lib/sse-heartbeat');
const { estimateRequestTokens } = require('../lib/token-estimate');
const { sniffHead } = require('../lib/sse-sniff');
const { countToolErrors } = require('../transform/request');
const { resolveMaxTokens } = require('../lib/effort');
const { compressMessages } = require('../lib/rtk');
const { detectLocalAnswer } = require('../lib/local-answer');
// 模型 ACL 在模块加载期解析：若包在请求路径的 try/catch 里，require 失败
// 会变成 fail-open（ACL 静默跳过）。加载失败应表现为启动期错误，而非运行期放行。
const { canUseModel, isVirtualModel } = require('../middleware/model-access');

const router = Router();

// Anthropic block 转文本
function blockToText(block) {
  if (typeof block === 'string') return block;
  if (block.type === 'text') return block.text || '';
  if (block.type === 'tool_result') {
    const c = block.content;
    if (Array.isArray(c)) {
      return c.map((x) => {
        if (typeof x === 'string') return x;
        // 图片块由 anthropicToOpenAI 转成 image_url part 随 query 上传，
        // 不在文本里重复占位，避免模型读到一条「未附上」的假说明。
        if (x && x.type === 'image') return '';
        return (x && x.text) || '';
      }).join('\n');
    }
    return String(c || '');
  }
  return '';
}

/**
 * Anthropic 图片块 → OpenAI image_url 块（data URL 或原样 url）。
 * 此前 anthropicToOpenAI 只取 text，图片块被静默丢弃，模型永远看不到图。
 */
function imageBlockToOpenAI(block) {
  const src = block && block.source;
  if (!src || typeof src !== 'object') return null;
  if (src.type === 'base64' && typeof src.data === 'string' && src.data) {
    const mime = src.media_type || 'image/png';
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${src.data}` } };
  }
  if (typeof src.url === 'string' && src.url) return { type: 'image_url', image_url: { url: src.url } };
  return null;
}

/** 单个 Anthropic 非 tool_result 块 → OpenAI content part；无内容返回 null。 */
function blockToOpenAIPart(block) {
  if (typeof block === 'string') return block ? { type: 'text', text: block } : null;
  if (!block || typeof block !== 'object') return null;
  if (block.type === 'image') return imageBlockToOpenAI(block);
  const text = blockToText(block);
  return text ? { type: 'text', text } : null;
}

// Anthropic messages → OpenAI 风格，保留 tool_use / tool_result 原生结构
function anthropicToOpenAI(messages) {
  const out = [];
  for (const m of messages || []) {
    if (m.role === 'assistant') {
      const contentBlocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }];
      const text = contentBlocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('');
      const toolUses = contentBlocks.filter((b) => b.type === 'tool_use');
      const msg = { role: 'assistant' };
      const tool_calls = toolUses.map((b) => ({
        id: b.id || 'call_' + Math.random().toString(36).slice(2, 8),
        type: 'function',
        function_call: { name: b.name, arguments: JSON.stringify(b.input || {}) },
      }));
      if (tool_calls.length) { msg.content = []; msg.tool_calls = tool_calls; }
      else msg.content = text ? [{ type: 'text', text }] : [];
      out.push(msg);
    } else if (m.role === 'user') {
      const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }];
      // tool_result 视作 tool 消息
      if (blocks.some((b) => b.type === 'tool_result')) {
        for (const b of blocks) {
          if (b.type === 'tool_result') {
            // is_error 必须保留：它区分「工具正常返回」与「工具执行失败」。
            // 丢掉它，模型会把错误轨迹当正常结果读，于是重试同一次调用，
            // 用户为这个循环付钱（参照项目对 RTK 的错误轨迹跳过有同源论证）。
            // 注意：这是**内部信号**，不能上行——Trae 协议没有这个字段，
            // 而实测未知字段会偶发 503。由 buildBody 在序列化前剥掉。
            const parts = [];
            const text = blockToText(b);
            if (text) parts.push({ type: 'text', text });
            // tool_result 里的图片块不能静默丢弃：转成 image_url 块随 tool 消息上行，
            // 由 collectImages / uploadImages 上传后随 query 下发，模型才看得到。
            if (Array.isArray(b.content)) {
              for (const inner of b.content) {
                const img = inner && inner.type === 'image' ? imageBlockToOpenAI(inner) : null;
                if (img) parts.push(img);
              }
            }
            out.push({
              role: 'tool',
              tool_call_id: b.tool_use_id || '',
              content: parts.length ? parts : [{ type: 'text', text: '' }],
              ...(b.is_error === true ? { is_error: true } : {}),
            });
          } else {
            const part = blockToOpenAIPart(b);
            if (part) out.push({ role: 'user', content: [part] });
          }
        }
      } else {
        const parts = blocks.map(blockToOpenAIPart).filter(Boolean);
        if (parts.length) out.push({ role: 'user', content: parts });
      }
    } else {
      out.push({ role: m.role, content: [{ type: 'text', text: blockToText(m.content) }] });
    }
  }
  return out;
}

/** system 提示词拼成一条置顶消息（Anthropic 允许字符串或 block 数组两种形态）。 */
function systemMessage(system) {
  if (!system) return null;
  const text = Array.isArray(system) ? system.map((s) => s.text || '').join('\n') : system;
  return { role: 'system', content: [{ type: 'text', text }] };
}

/**
 * 两个端点共用的入参校验与归一化。
 *
 * 校验失败时**已写出响应**并返回 null，调用方直接 return。这样做的原因：
 * 早期实现把这段校验内联在 /v1/messages 里，新增 count_tokens 时若各自复制一份，
 * 两边的模型 ACL 迟早会漂移（一个放行一个拒绝），而 ACL 漂移是越权风险，
 * 不是风格问题。
 */
function normalizeRequest(req, res) {
  // 本端点仅实现 Trae 上游；WB Key / 虚拟模型调用时明确拒绝
  if (req.platform === 'workbuddy') {
    res.status(400).json({
      error: {
        message: '/v1/messages currently supports Trae only. Use a trae-bound API key or universal key (all).',
        type: 'invalid_request_error',
      },
    });
    return null;
  }
  const { model = 'glm-5', messages, system, max_tokens, tools, stream = true, thinking } = req.body || {};
  const acc = canUseModel(req.platform, model, req.authKey || null);
  if (!acc.ok || isVirtualModel(model) || String(model).startsWith('wb/')) {
    res.status(403).json({
      error: {
        message: acc.ok
          ? `/v1/messages currently supports Trae models only (got "${model}").`
          : acc.message,
        type: 'auth_error',
        code: 'MODEL_ACCESS_DENIED',
      },
    });
    return null;
  }
  if (!Array.isArray(messages) || !messages.length) {
    res.status(400).json({ error: { type: 'invalid_request_error', message: 'messages is required' } });
    return null;
  }
  return { model, messages, system, max_tokens, tools, stream, thinking };
}

/** 解析工具调用的 arguments（上游给的可能是 JSON 字符串或已是对象）。 */
function parseToolInput(args) {
  if (!args) return {};
  if (typeof args === 'object') return args;
  try {
    const v = JSON.parse(args);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * 把一次完成的 OpenAI 形态 completion 折叠成 Anthropic Message 对象。
 *
 * 非流式分支专用：Anthropic 非流式响应没有 SSE 帧，必须一次性给出完整
 * content block 数组。Anthropic 无 reasoning 字段，思维链不在此输出
 * （与流式分支的实际行为一致：exportAnthropic.text 只渲染 content）。
 */
function completionToAnthropic(data, { id, model }) {
  const choice = (data.choices && data.choices[0]) || {};
  const msg = choice.message || {};
  const text = typeof msg.content === 'string' && msg.content
    ? msg.content
    : (data.response || data.content || '');

  const content = [];
  if (text) content.push({ type: 'text', text });

  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (const c of calls) {
    const fn = c.function || c.function_call || {};
    content.push({
      type: 'tool_use',
      id: c.id || 'toolu_' + Math.random().toString(36).slice(2, 10),
      name: fn.name || '',
      input: parseToolInput(fn.arguments),
    });
  }
  // Anthropic 要求 content 非空；上游什么都没产出时给一个空文本块，
  // 让客户端能正常收尾而不是拿到畸形响应。
  if (!content.length) content.push({ type: 'text', text: '' });

  // 截断优先于 tool_use：参数可能半截，报 tool_use 会让客户端执行残缺调用
  const stopReason = isTruncatedFinish(choice.finish_reason)
    ? 'max_tokens'
    : (calls.length ? 'tool_use' : 'end_turn');

  const u = data.usage || null;
  return {
    body: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: {
        input_tokens: u ? (u.prompt_tokens || 0) : 0,
        output_tokens: u ? (u.completion_tokens || 0) : 0,
      },
    },
    toolCalls: calls.length,
    stopReason,
  };
}

/**
 * 本地估算输入 token（Anthropic /v1/messages/count_tokens）。
 *
 * 只做本地计算，不请求上游：该端点在上游没有对应能力，且客户端在每次
 * 请求前都会调它，转发一次会白白烧掉账号额度。精确度上优先用 tiktoken
 * （js-tiktoken cl100k_base），超长输入自动回退到字符启发式，见
 * lib/token-estimate.js。
 *
 * Anthropic 的响应体只有 input_tokens 一个字段，不要自行加 object/type
 * 之类的包装——按官方 SDK 的类型定义，多余字段会被逐字回给调用方。
 */
router.post('/v1/messages/count_tokens', (req, res) => {
  const norm = normalizeRequest(req, res);
  if (!norm) return;
  const { messages, system, tools } = norm;
  const built = anthropicToOpenAI(messages);
  const sys = systemMessage(system);
  if (sys) built.unshift(sys);
  try {
    const inputTokens = estimateRequestTokens(built, tools, true);
    res.json({ input_tokens: inputTokens });
  } catch (err) {
    res.status(500).json({ error: { type: 'api_error', message: err.message } });
  }
});

router.post('/v1/messages', async (req, res) => {
  debugTrace.traceClientIn(req, { handler: 'messages' });
  const norm = normalizeRequest(req, res);
  if (!norm) return;
  const { model, messages, system, max_tokens, tools, stream, thinking } = norm;

  const startedAt = Date.now();
  const msgId = `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  let lastUsage = null;
  let requestError = null;
  let requestStatus = 200;
  let toolCallCount = 0;
  let finishReasonForLog = null; // 下发给客户端的 stop_reason（可观测性）
  let logAccountId = null;

  const built = anthropicToOpenAI(messages);
  const sys = systemMessage(system);
  if (sys) built.unshift(sys);
  // 工具失败数：从**原始** Anthropic 形态统计（tool_result 上的 is_error）。
  // 只有 Anthropic 入口能表达它——OpenAI 协议的 tool 消息没有这个字段，
  // 故不要在 openai.js 那边也记一份「恒为 0」的口径。
  const toolErrors = countToolErrors(messages);
  // 思考强度折算（见 lib/effort.js）：Anthropic 客户端用 `thinking.budget_tokens`
  // 表达思考预算，而上游忽略该字段——翻译成唯一生效的 max_tokens。
  // 客户端已传 max_tokens 或没表达意图时，本模块不介入（零行为变化）。
  const effort = resolveMaxTokens({ requested: max_tokens, thinking });
  const effMaxTokens = effort.maxTokens;
  // RTK 节省的占位：压缩结果在**本地应答判定之后**才产生（不调上游就无字节可省），
  // 而 emitLog 要先定义好、并被本地应答分支复用，故这里先置 null。
  // 直接用后声明的 `const rtk` 会在本地应答分支里触发 TDZ ReferenceError（已踩过）。
  let rtkStats = null;

  /** 两个分支共用的一条流量日志（字段口径必须一致，否则同端点出现两种统计口径）。 */
  const emitLog = (extra) => {
    logRequest({
      endpoint: '/v1/messages',
      method: 'POST',
      model,
      account: logAccountId,
      status: requestStatus,
      toolCalls: toolCallCount,
      toolsIn: tools ? tools.length : 0,
      // 工具失败率（is_error 为内部信号，不上行；见 transform/request.js#countToolErrors）。
      // Anthropic 入口是工具最密集的客户端（Claude Code），这项最有参考价值。
      ...(toolErrors > 0 ? { toolErrors } : {}),
      // 思考强度折算是否介入（介入时记档位名，便于长期观察客户端都在要什么档）
      ...(effort.level ? { effortLevel: effort.level, maxTokensApplied: effMaxTokens } : {}),
      // 工具输出压缩节省（单位 UTF-8 字节；键名避开 token 以免被 sanitize 掩码）。
      // 字段拼装收口在 log/traffic.js#rtkLogFields，避免两处各写一套。
      // 本地应答时 rtkStats 仍为 null → 该函数返回空对象，不写这些字段。
      ...rtkLogFields(rtkStats),
      durationMs: Date.now() - startedAt,
      error: requestError,
      stream: stream !== false,
      // 无 usage 时**不写**这三个字段，而不是写 0。
      //
      // 写 0 会被 stats.js#isMetered 判成「有计量值」，于是 tokenSource 归入 exact
      // （上游真值）——失败请求与本地应答都会虚高「计量覆盖率」。
      // 「没测量」与「测到 0」是两件事，这里必须靠字段缺席来区分。
      // （本端点在修复前没有真实流量，故这是潜伏缺陷，不是正在发生的失真。）
      ...(lastUsage
        ? {
          promptTokens: lastUsage.prompt_tokens || 0,
          completionTokens: lastUsage.completion_tokens || 0,
          totalTokens: lastUsage.total_tokens || 0,
        }
        : {}),
      ...(finishReasonForLog
        ? { finishReason: finishReasonForLog, truncated: finishReasonForLog === 'max_tokens' }
        : {}),
      ...(extra || {}),
    });
  };

  // ---- 本地应答 ----
  //
  // 5 类「答案就在请求体里」的固定问题（额度探测 / 命令前缀 / 会话标题 / 建议模式 /
  // 文件路径提取）：转发一次要花一轮上游额度与往返，而答案有唯一正确值。
  // 命中就直接本地答，不调上游（检测器见 lib/local-answer.js）。
  const localHit = config.localAnswerEnabled ? detectLocalAnswer(req.body || {}) : null;
  const local = localHit && !config.localAnswerDisabled.includes(String(localHit.kind).toLowerCase())
    ? localHit
    : null;
  if (local) {
    requestStatus = 200;
    finishReasonForLog = local.stopReason || 'end_turn';
    // 记账：**一个 token 字段都不写**。写 0 会被 isMetered 判成 exact（上游真值），
    // 虚高计量覆盖率；写 tokensEstimated 同样是谎报。只打 localAnswer 标记，
    // 由 log/stats.js#tokenSource 归入第四类 local（与 none 分开，见那里的说明）。
    emitLog({ localAnswer: local.kind });
    if (stream === false) {
      res.json({
        id: msgId,
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: local.text }],
        stop_reason: local.stopReason || 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      return;
    }
    // 流式：照本文件既有的 data-only 帧风格补完整序列（客户端按 data.type 分派）
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    const stopReason = local.stopReason || 'end_turn';
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: local.text } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 0 } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
    return;
  }

  // 工具输出压缩（RTK）：在派发前就地重写工具结果的文本。
  // **只压一次**——pool.run 的账号重试与流式/非流式两条分支共用这份结果，
  // 否则同一次客户端请求会被重复计数，节省量虚高（记账口径见 log/stats.js）。
  // 放在本地应答之后：既然不调上游，就没有可省的输入字节。
  const rtk = compressMessages(built, { enabled: config.rtkEnabled });
  rtkStats = rtk.stats;
  const upstreamMessages = rtk.messages;

  // ---- 非流式分支 ----
  //
  // 早期实现解构出 stream 却忽略它，无条件设 SSE 头（旧 :112-115），
  // 于是显式传 stream:false 的客户端（Anthropic 官方 SDK 非流式调用、
  // 只做一次性补全的脚本）拿到的是 SSE 帧，会直接解析失败。
  if (stream === false) {
    try {
      const { result: up, accountId } = await pool.run(async (accountId) =>
        llmUtilsChat(upstreamMessages, model, false, { tools, max_tokens: effMaxTokens, accountId }), { model });
      logAccountId = accountId;
      const folded = completionToAnthropic(up.data || {}, { id: msgId, model });
      lastUsage = (up.data && up.data.usage) || null;
      toolCallCount = folded.toolCalls;
      finishReasonForLog = folded.stopReason;
      res.json(folded.body);
    } catch (err) {
      requestError = err.message;
      requestStatus = err.status && err.status >= 400 ? err.status : 500;
      // 非流式尚未下发响应体，可以正常用 HTTP 状态码表达失败
      res.status(requestStatus).json({
        type: 'error',
        error: {
          type: err.status === 429 ? 'overloaded_error' : 'api_error',
          message: err.message,
        },
      });
    } finally {
      emitLog();
    }
    return;
  }

  // ---- 流式分支 ----
  // 头与 message_start 延迟到首个上游事件：图片上传/校验失败是请求侧 400，
  // 尚未下发字节时可以正常回 HTTP 400 JSON 而不是 SSE error 帧。
  let heartbeat = null;
  let streamStarted = false;
  const startStream = () => {
    if (streamStarted) return;
    streamStarted = true;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    // 静默心跳：message_start 之后到首个上游事件之间同样可能静默数十秒，
    // 成因与取值见 lib/sse-heartbeat.js。
    heartbeat = attachSseHeartbeat(res, { intervalMs: config.sseHeartbeatMs });
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`);
  };

  const out = exportAnthropic();
  let hadToolCall = false;
  // content_block 序号分配：Anthropic 协议按 event.index 区分块，文本与每个
  // 工具调用各占一个块；全部压在 0 会让客户端把多个工具的参数拼进同一块。
  let anthropicNextBlock = 0;
  let anthropicTextBlock = -1; // 文本块序号：首个 text 事件分配，连续 delta 共用
  let upstreamFinish = null; // 上游 done 事件的结束原因（截断判定依据）
  // 形状判定兜底（见 lib/sse-sniff.js）：上游忽略 stream=true 返回 JSON 时，
  // 这里会照样收尾成 stop_reason=end_turn + 空 content —— 一个不报错的空答案。
  let sawEvent = false;
  let firstRaw = '';
  const handler = createStreamHandler((evt) => {
    sawEvent = true;
    let bytes = [];
    switch (evt.type) {
      case 'text':
        startStream();
        if (anthropicTextBlock < 0) {
          anthropicTextBlock = anthropicNextBlock++;
          // 严格按 Anthropic 协议解析的客户端要求 index 对应的 start 帧先于
          // delta；exportAnthropic.text 只发 delta，这里在首块时补 start。
          bytes.push(`data: ${JSON.stringify({
            type: 'content_block_start',
            index: anthropicTextBlock,
            content_block: { type: 'text', text: '' },
          })}\n\n`);
        }
        bytes = bytes.concat(out.text(msgId, model, evt.content, evt.reasoning, anthropicTextBlock));
        break;
      case 'tool_call':
        startStream();
        hadToolCall = true;
        toolCallCount += 1;
        bytes = out.toolCall(msgId, model, evt.call, anthropicNextBlock++);
        break;
      case 'done':
        if (!handler.terminalError()) upstreamFinish = evt.finish_reason || 'stop';
        return;
      case 'token_usage': lastUsage = evt.data || null; return;
      case 'error':
        // 流内错误统一由外层 terminalError 抛出后走 catch 写唯一一帧 error，
        // 避免同一条流里出现两帧错误（旧帧格式也不合规）。
        requestError = evt.message;
        return;
      default: return;
    }
    bytes.forEach((d) => { if (!res.writableEnded) res.write(d); });
  }, { markIncomplete: config.markIncompleteToolArgs });

  try {
    const { result: up, accountId } = await pool.run(async (accountId) =>
      llmUtilsChat(upstreamMessages, model, true, { tools, max_tokens: effMaxTokens, accountId }), { model });
    logAccountId = accountId;
    const feeder = createLineFeeder((line) => handler.feedLine(line));
    await consumeStream(up.body, (text) => {
      if (firstRaw.length < 200) firstRaw += text.slice(0, 200 - firstRaw.length);
      feeder.feed(text);
    });
    feeder.flush();
    handler.flushToolAccum();
    // 没解析出任何事件 = 上游故障，不是「空回复成功」。此处 message_start 已下发，
    // 故抛错走 catch 的流内错误帧路径（客户端至少能看到错误，而不是空答案）。
    if (!sawEvent) {
      const kind = sniffHead(firstRaw);
      const e = new Error(`upstream sent no SSE event (shape=${kind}) for a streaming request`
        + (kind === 'json' ? '：上游忽略了 stream=true，返回的是完整 JSON 正文' : ''));
      e.status = 502;
      e.code = 'UPSTREAM_NOT_STREAM';
      throw e;
    }
    if (handler.terminalError()) {
      const { code, message } = handler.terminalError();
      const e = new Error(message);
      e.code = 'UPSTREAM_STREAM_ERROR';
      if (code != null) e.upstreamCode = code;
      throw e;
    }
    startStream();
    if (!res.writableEnded) {
      // 结束原因：截断优先（避免客户端执行参数残缺的工具）。Anthropic 用
      // max_tokens 表达截断，tool_use 表达工具请求，end_turn 表达正常结束。
      const truncated = isTruncatedFinish(upstreamFinish)
        || (handler.sawIncompleteToolArgs && handler.sawIncompleteToolArgs());
      const stopReason = truncated ? 'max_tokens' : (hadToolCall ? 'tool_use' : 'end_turn');
      finishReasonForLog = stopReason;
      if (hadToolCall) {
        res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 0 } })}\n\n`);
      } else {
        // 文本块序号可能不是 0（工具调用先到时文本块排在后面）；
        // 没有文本事件时退回 0，保持旧行为。
        const textBlockIndex = anthropicTextBlock < 0 ? 0 : anthropicTextBlock;
        res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: textBlockIndex })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 0 } })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      heartbeat.stop();
      res.end();
    }
  } catch (err) {
    requestError = err.message;
    requestStatus = err.status && err.status >= 400 ? err.status : 500;
    if (heartbeat) heartbeat.stop();
    if (!res.writableEnded) {
      if (!res.headersSent) {
        return res.status(requestStatus).json({
          type: 'error',
          error: { type: requestStatus === 429 ? 'overloaded_error' : 'api_error', message: err.message },
        });
      }
      // SSE 头已下发，无法改 HTTP 状态码：用事件类型区分「过载可重试」与「服务错误」
      const type = err.status === 429 ? 'overloaded_error' : 'api_error';
      res.write(`data: ${JSON.stringify({ type: 'error', error: { type, message: err.message } })}\n\n`);
      res.end();
    }
  } finally {
    emitLog();
  }
});

module.exports = router;
