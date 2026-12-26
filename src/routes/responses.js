'use strict';
/**
 * routes/responses.js —— OpenAI Responses 最小兼容（Codex 友好）。
 * POST /v1/responses，入参 { model, input, instructions?, stream? }。
 * 实现：映射为 Chat 消息后复用 llmUtilsChat（非流式聚合 / 简化 SSE）。
 * 完整 Responses 事件族（response.output_item.* 等）待后续增强；当前保证：
 * 非流式返回 response.completed + output 文本；流式返回有限 SSE 事件
 * （response.created / output_text.delta / completed）。
 */
const { Router } = require('express');
const { llmUtilsChat, consumeStream } = require('../upstream/client');
const { normalizeTraeMessages } = require('../transform/request');
const { createStreamHandler } = require('../transform/sse');
const { sniffHead } = require('../lib/sse-sniff');
const { logRequest } = require('../log/traffic');
const debugTrace = require('../log/debug-trace');
const pool = require('../credentials/pool');
const sticky = require('../session/sticky');
const { createLineFeeder } = require('../lib/sse-lines');
const { attachSseHeartbeat } = require('../lib/sse-heartbeat');
const config = require('../config');
// 模型 ACL 在模块加载期解析：若包在请求路径的 try/catch 里，require 失败
// 会变成 fail-open（ACL 静默跳过）。加载失败应表现为启动期错误，而非运行期放行。
const { canUseModel, isVirtualModel } = require('../middleware/model-access');

const router = Router();

function inputToMessages(body) {
  const messages = [];
  if (body.instructions) {
    messages.push({ role: 'system', content: String(body.instructions) });
  }
  const input = body.input;
  if (typeof input === 'string' && input) {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      if (typeof item === 'string') {
        messages.push({ role: 'user', content: item });
      } else if (item.type === 'message' && Array.isArray(item.content)) {
        // 保留图片块（input_image 等），只把文本类块归一为 {type:'text'}；
        // 此前整段 join 成字符串，input_image 被静默丢弃。
        const parts = item.content.map((c) => {
          if (typeof c === 'string') return c ? { type: 'text', text: c } : null;
          if (!c || typeof c !== 'object') return null;
          if (c.type === 'input_text' || c.type === 'output_text' || c.type === 'text') {
            return { type: 'text', text: c.text || '' };
          }
          return c;
        }).filter(Boolean);
        messages.push({ role: item.role || 'user', content: parts });
      } else if (item.role && item.content != null) {
        messages.push({ role: item.role, content: item.content });
      }
    }
  }
  if (!messages.length) {
    throw new Error('input is required');
  }
  return messages;
}

function sseWrite(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

router.post('/v1/responses', async (req, res) => {
  debugTrace.traceClientIn(req, { handler: 'responses' });
  // 本端点仅实现 Trae 上游；WB Key / 虚拟模型调用时明确拒绝
  if (req.platform === 'workbuddy') {
    return res.status(400).json({
      error: {
        message: '/v1/responses currently supports Trae only. Use a trae-bound API key or universal key (all).',
        type: 'invalid_request_error',
      },
    });
  }
  const body = req.body || {};
  const model = body.model || 'auto';
  const acc = canUseModel(req.platform, model, req.authKey || null);
  if (!acc.ok || isVirtualModel(model) || String(model).startsWith('wb/')) {
    return res.status(403).json({
      error: {
        message: acc.ok
          ? `/v1/responses currently supports Trae models only (got "${model}").`
          : acc.message,
        type: 'auth_error',
        code: 'MODEL_ACCESS_DENIED',
      },
    });
  }
  // Responses 协议尚未实现工具调用事件族（m-39）：此前携带 tools 的 agentic
  // 请求会得到「成功但工具调用被静默丢弃」的响应，客户端无从感知能力缺失。
  // 已改为 fail-closed 显式拒绝；待事件族补全（Q-08）后移除本闸门。
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    return res.status(400).json({
      error: {
        message: 'The Responses endpoint does not support tool calls yet. Use /v1/chat/completions or /v1/messages for tool-enabled agents.',
        type: 'invalid_request_error',
        code: 'TOOLS_UNSUPPORTED',
      },
    });
  }
  const stream = body.stream !== false;
  const startedAt = Date.now();

  let messages;
  try {
    messages = inputToMessages(body);
  } catch (e) {
    return res.status(400).json({ error: { message: e.message, type: 'invalid_request_error' } });
  }

  const stickyKey = sticky.stickyKeyFromRequest(req);
  const stickyAccountId = sticky.lookup(stickyKey);
  const responseId = `resp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  if (stream) {
    // 头与 response.created 延迟到首个上游事件：图片上传/校验失败尚未下发字节，
    // 可如实回 HTTP 400 JSON，避免客户端把请求侧错误当成流中断。
    let heartbeat = null;
    let streamStarted = false;
    const startStream = () => {
      if (streamStarted) return;
      streamStarted = true;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      sseWrite(res, 'response.created', {
        type: 'response.created',
        response: { id: responseId, status: 'in_progress', model },
      });
      // 静默心跳：response.created 之后到首个 output_text.delta 之间可能静默数十秒，
      // 成因与取值见 lib/sse-heartbeat.js。
      heartbeat = attachSseHeartbeat(res, { intervalMs: config.sseHeartbeatMs });
    };

    let lastUsage = null;
    try {
      const { result: up, accountId } = await pool.run(async (accountId) =>
        llmUtilsChat(normalizeTraeMessages(messages), model, true, { tools: body.tools, accountId }),
        { stickyKey, stickyAccountId, model });
      if (stickyKey && accountId) sticky.bind(stickyKey, accountId);

      // 形状判定兜底（见 lib/sse-sniff.js）：上游忽略 stream=true 返回 JSON 时，
      // SSE 解析器零事件，而这里会照样发 response.completed —— 一个不报错的空答案。
      let sawEvent = false;
      let firstRaw = '';
      const handler = createStreamHandler((evt) => {
        sawEvent = true;
        if (evt.type === 'text' && (evt.content || evt.reasoning)) {
          startStream();
          sseWrite(res, 'response.output_text.delta', {
            type: 'response.output_text.delta',
            delta: evt.content,
          });
        } else if (evt.type === 'token_usage') {
          lastUsage = evt.data || null;
        } else if (evt.type === 'error') {
          // 上游流内错误（如 3004）：转成异常走统一 catch，回灌账号池并返回 response.failed
          const e = new Error(evt.message || 'upstream stream error');
          e.code = 'UPSTREAM_STREAM_ERROR';
          if (evt.code != null) e.upstreamCode = evt.code;
          throw e;
        }
      }, { markIncomplete: config.markIncompleteToolArgs });
      // 保留跨块残行：上游 JSON 事件被 chunk 边界切开时，整行解析会失败并丢事件
      const feeder = createLineFeeder((line) => handler.feedLine(line));
      await consumeStream(up.body, (text) => {
        if (firstRaw.length < 200) firstRaw += text.slice(0, 200 - firstRaw.length);
        feeder.feed(text);
      });
      feeder.flush();
      handler.flushToolAccum();
      if (handler.terminalError()) {
        const { message, code } = handler.terminalError();
        const e = new Error(message);
        e.code = 'UPSTREAM_STREAM_ERROR';
        if (code != null) e.upstreamCode = code;
        throw e;
      }
      if (!sawEvent) {
        const kind = sniffHead(firstRaw);
        const e = new Error(`upstream sent no SSE event (shape=${kind}) for a streaming request`
          + (kind === 'json' ? '：上游忽略了 stream=true，返回的是完整 JSON 正文' : ''));
        e.status = 502;
        e.code = 'UPSTREAM_NOT_STREAM';
        throw e;
      }
      startStream();
      sseWrite(res, 'response.completed', {
        type: 'response.completed',
        response: { id: responseId, status: 'completed', model, account_id: accountId || null },
      });
      if (heartbeat) heartbeat.stop();
      res.end();
      logRequest({
        endpoint: '/v1/responses', method: 'POST', model, account: accountId, status: 200,
        durationMs: Date.now() - startedAt,
        promptTokens: lastUsage ? lastUsage.prompt_tokens || 0 : 0,
        completionTokens: lastUsage ? lastUsage.completion_tokens || 0 : 0,
        totalTokens: lastUsage ? lastUsage.total_tokens || 0 : 0,
      });
    } catch (err) {
      // 流内错误经 handler 抛出，这里回灌账号池触发冷却/轮换
      const status = err.status && err.status >= 400 ? err.status : 500;
      if (heartbeat) heartbeat.stop();
      if (!res.headersSent) {
        return res.status(status).json({
          error: { message: err.message, type: status >= 500 ? 'internal_error' : 'invalid_request_error' },
        });
      }
      sseWrite(res, 'response.failed', {
        type: 'response.failed',
        response: {
          id: responseId,
          status: 'failed',
          error: { message: err.message, code: err.status === 429 ? 'overloaded' : null },
        },
      });
      res.end();
      logRequest({ endpoint: '/v1/responses', method: 'POST', model, status, durationMs: Date.now() - startedAt, error: err.message });
    }
    return;
  }

  // 非流式分支
  try {
    const { result: up, accountId } = await pool.run(async (accountId) =>
      llmUtilsChat(normalizeTraeMessages(messages), model, false, { tools: body.tools, accountId }),
      { stickyKey, stickyAccountId, model });
    if (stickyKey && accountId) sticky.bind(stickyKey, accountId);
    const data = up.data || {};
    let text = '';
    if (data.choices && data.choices[0]) {
      const m = data.choices[0].message || {};
      text = m.content || '';
      if (Array.isArray(text)) text = text.map((c) => c.text || '').join('');
    } else {
      text = data.response || data.content || '';
    }
    logRequest({ endpoint: '/v1/responses', method: 'POST', model, account: accountId, status: 200, durationMs: Date.now() - startedAt });
    res.json({
      id: responseId,
      object: 'response',
      status: 'completed',
      model,
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: String(text) }],
        },
      ],
      output_text: String(text),
      usage: data.usage || null,
    });
  } catch (err) {
    const status = err.status && err.status >= 400 ? err.status : 500;
    logRequest({ endpoint: '/v1/responses', method: 'POST', model, status, durationMs: Date.now() - startedAt, error: err.message });
    res.status(status).json({
      error: { message: err.message, type: status >= 500 ? 'internal_error' : 'invalid_request_error' },
    });
  }
});

module.exports = router;
