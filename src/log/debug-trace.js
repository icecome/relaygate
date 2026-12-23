'use strict';
/**
 * log/debug-trace.js — 请求链路调试探针（按需开启，默认零成本）。
 *
 * 目的：定位「4011 access_rejected」这类间歇性失败时，需要一份**逐跳可对齐**的
 * 时间线：官方客户端以什么头/体打到网关 → 网关翻译后的请求（含上游 header 摘要）
 * → 每次尝试的响应（status/4011/耗时）→ 换号或重试的决策。traffic.jsonl 只记
 * 结果摘要，丢了客户端原始形状与每跳时序，无法据此判断「官方客户端与网关发出的
 * 请求是否同形」。
 *
 * 开启：`DEBUG_TRACE=1`（或 `RELAY_DEBUG_TRACE`），不改 config 默认值；
 * 落盘：`logs/<YYYY-MM-DD>/debug-trace.jsonl`，一行一个 JSON 事件，带同一
 * `turnId`（来自 requestContext）与 `traceId`（每个上游尝试一次）。
 *
 * 安全约束：
 * - 客户端请求头只落「形状」（是否存在、长度、SHA-256 前 12 位、UA），**不落
 *   Authorization / x-api-key / Cookie 等凭据原值**；令牌一律 `maskSecret`。
 * - 消息正文不落全文：只记条数、角色序列、总字符数、最后一条 user 的长度与
 *   前 80 字（供判断是 chat 还是 agent 系统提示搬运，若含敏感文本请勿开启）。
 * - 上游 header 同样只记形状；Authorization 只记是否带、长度、sha 前 12 位。
 * - 写失败静默忽略（best-effort），绝不因调试日志影响转发。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const requestContext = require('../lib/request-context');
const { localDateKey } = require('../lib/util');
const { logsDir } = require('../lib/paths');
const { maskSecret } = require('../lib/mask');

/** 是否开启调试探针：每次调用实时读 env，允许热切换（无需重启即可停）。 */
function enabled() {
  const v = process.env.DEBUG_TRACE || process.env.RELAY_DEBUG_TRACE || '';
  return v === '1' || v === 'true' || v === 'on';
}

let seq = 0;

/** 短哈希：只看「是不是同一个值/同一个形状」，不可逆。 */
function shortHash(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v == null ? '' : v);
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
}

/** 头名归一化：小写、保留完整名，不截断（便于与官方抓包对照）。 */
function headerShape(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    const name = String(k).toLowerCase();
    const raw = Array.isArray(v) ? v.join(', ') : String(v == null ? '' : v);
    if (/authorization|api[-_]?key|cookie|token/i.test(name)) {
      out[name] = { present: true, len: raw.length, sha: shortHash(raw), masked: maskSecret(raw) };
    } else {
      out[name] = { len: raw.length, sha: shortHash(raw), value: raw.length > 160 ? `${raw.slice(0, 160)}…` : raw };
    }
  }
  return out;
}

/**
 * 消息形状摘要：只描述结构，不落正文。
 * @param {Array<object>} messages
 */
function messageShape(messages) {
  if (!Array.isArray(messages)) return { count: 0 };
  const roles = [];
  let chars = 0;
  let last = null;
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || '?');
    roles.push(role);
    const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
    chars += content.length;
    if (role === 'user') {
      last = {
        len: content.length,
        head: content.slice(0, 80).replace(/\s+/g, ' '),
        sha: shortHash(content),
      };
    }
  }
  return { count: messages.length, roles, chars, last };
}

/** 工具定义形状：名字列表 + 总字符数（不落完整 schema）。 */
function toolsShape(tools) {
  if (!Array.isArray(tools)) return { count: 0 };
  const names = [];
  let chars = 0;
  for (const t of tools) {
    const fn = (t && (t.function || t)) || {};
    names.push(String(fn.name || 'unnamed_tool'));
    chars += JSON.stringify(t || '').length;
  }
  return { count: tools.length, names: names.slice(0, 60), namesTruncated: tools.length > 60, chars };
}

/** 写入一行事件。失败静默，不影响转发。 */
function emit(event, payload) {
  if (!enabled()) return;
  try {
    seq += 1;
    const ctx = requestContext.current();
    const dir = path.join(logsDir(), localDateKey());
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      seq,
      turnId: ctx && ctx.turnId ? ctx.turnId : null,
      event,
      ...payload,
    });
    fs.appendFileSync(path.join(dir, 'debug-trace.jsonl'), line + '\n', 'utf-8');
  } catch { /* best-effort */ }
}

/**
 * 入口（客户端 → 网关）：记录客户端原始请求头形状、body 摘要与认证结果。
 * 在 chat handler 最前面调用；与认证中间件同一路由链，req 上已有 key 信息。
 */
function traceClientIn(req, extra = {}) {
  if (!enabled()) return;
  const body = req && req.body && typeof req.body === 'object' ? req.body : {};
  emit('client_in', {
    path: req && (req.originalUrl || req.path || ''),
    method: req && req.method,
    ua: req && req.headers ? String(req.headers['user-agent'] || '') : '',
    headers: headerShape(req && req.headers),
    auth: {
      kind: req && req.keyKind || null,
      platform: req && req.platform || null,
      apiKeyId: req && req.apiKeyId || null,
      tokenSha: req && req.headers
        ? shortHash(String(req.headers['authorization'] || req.headers['x-api-key'] || ''))
        : null,
    },
    body: {
      model: body.model || null,
      stream: body.stream !== false,
      messageShape: messageShape(body.messages),
      tools: toolsShape(body.tools),
      temperature: body.temperature,
      top_p: body.top_p,
      max_tokens: body.max_tokens,
      max_completion_tokens: body.max_completion_tokens,
      reasoning_effort: body.reasoning_effort,
      thinking: body.thinking,
      seed: body.seed,
      stop: body.stop,
      tool_choice: body.tool_choice,
      otherKeys: Object.keys(body).filter((k) => ![
        'model', 'stream', 'messages', 'tools', 'temperature', 'top_p', 'max_tokens',
        'max_completion_tokens', 'reasoning_effort', 'thinking', 'seed', 'stop', 'tool_choice',
      ].includes(k)),
    },
    ...extra,
  });
}

/**
 * 网关 → 上游：记录本次尝试的请求形状（header 摘要、body 关键字段）。
 * @param {object} info
 * @param {string} info.phase 'request' | 'response'
 */
function traceUpstream(kind, info = {}) {
  if (!enabled()) return;
  const payload = { kind, ...info };
  if (payload.headers) payload.headers = headerShape(payload.headers);
  if (payload.body && typeof payload.body === 'object') {
    const b = payload.body;
    payload.body = {
      keys: Object.keys(b),
      model: b.model || null,
      model_name: b.model_name || null,
      config_name: b.config_name || null,
      function: b.function || null,
      stream: b.stream,
      ide_version: b.ide_version || null,
      app_version: b.app_version || null,
      ide_version_code: b.ide_version_code || null,
      app_id: b.app_id || null,
      package_type: b.package_type || null,
      conversation_id: b.conversation_id || null,
      session_id: b.session_id || null,
      project_id: b.project_id || null,
      prompt_max_tokens: b.prompt_max_tokens || null,
      mode: b.mode || null,
      user_id: b.user_id ? shortHash(String(b.user_id)) : null,
      device_id: b.device_id ? shortHash(String(b.device_id)) : null,
      machine_id: b.machine_id ? shortHash(String(b.machine_id)) : null,
      common_params: b.common_params || null,
      messages: messageShape(b.messages),
      tools: toolsShape(b.tools),
    };
  }
  emit('upstream', payload);
}

/** 单次尝试结果：status/code/耗时/是否流式/响应形状，供与 client_in 对齐。 */
function traceAttempt(info = {}) {
  if (!enabled()) return;
  emit('attempt', info);
}

module.exports = {
  enabled,
  traceClientIn,
  traceUpstream,
  traceAttempt,
  headerShape,
  messageShape,
  toolsShape,
};
