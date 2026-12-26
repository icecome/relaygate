'use strict';
/**
 * routes/openai.js —— OpenAI /v1/chat/completions（SSE + 非流式）。
 * Agent 场景要求：有 tool_calls 时 finish_reason 必须是 tool_calls，
 * 否则客户端会在首段文本后认为任务已完成而自动停止。
 */
const { Router } = require('express');
const { llmUtilsChat, consumeStream } = require('../upstream/client');
const { isModelConfigError } = require('../upstream/errors');
const { sniffHead } = require('../lib/sse-sniff');
const { resolveMaxTokens } = require('../lib/effort');
const wbChat = require('../workbuddy/chat');
const auth = require('../auth');
const { normalizeTraeMessages } = require('../transform/request');
const { createStreamHandler } = require('../transform/sse');
const { isTruncatedFinish } = require('../transform/finish');
const { outputCapOf, maybeTruncatedFinish } = require('../transform/truncation');
const catalog = require('../models/catalog');
// 非流式分支仍用 runWithContinuation（客户端本来就要等整轮，无 TTFT 问题）；
// 流式分支改为「首轮边收边发 + 仅 length 时追加」，见下方注释。
const { runWithContinuation, buildContinueMessages, shouldContinue } = require('../transform/continue');
const { exportOpenAI } = require('../transform/emitters');
const { logRequest, usageToLogFields } = require('../log/traffic');
const debugTrace = require('../log/debug-trace');
const { estimateCost } = require('../models/rates');
const pool = require('../credentials/pool');
const sticky = require('../session/sticky');
const availability = require('../models/availability');
const config = require('../config');
const modelRouter = require('../model-router');
const { canUseModel, isRaccoonModel } = require('../middleware/model-access');
const ownership = require('../models/platform-ownership');
const { createLineFeeder } = require('../lib/sse-lines');
const raccoonDispatch = require('../raccoon/dispatch');
const raccoonStream = require('../raccoon/stream');
const raccoonChat = require('../raccoon/chat');
const { replyUpstreamError, clientMessage } = require('../lib/upstream-error');
const { attachSseHeartbeat } = require('../lib/sse-heartbeat');

const router = Router();

/** 兼容 tools 与旧版 functions 字段。 */
function extractTools(body) {
  if (Array.isArray(body.tools) && body.tools.length) return body.tools;
  if (Array.isArray(body.functions) && body.functions.length) {
    return body.functions.map((f) => ({ type: 'function', function: f }));
  }
  return null;
}

/**
 * 统一端点的 Raccoon 分派（`sn-*` 模型）。
 *
 * ## 为什么单独一段而不是复用 routes/raccoon.js
 *
 * 两条入口的**协议出口不同**：显式端点（`/v1/raccoon/chat/completions`）是纯直通
 * （上游 SSE 原样转发），而统一端点必须与其他平台的出口形状一致（model 字段回写、
 * 非流式走 res.json）。但**调度语义完全一样** —— 两者都走
 * `raccoon/dispatch.run`，所以并发闸门、冷却、换号只有一份实现。
 *
 * ## 与 Trae/WB 分支的差异（刻意）
 *
 * - **不做续写（autoContinue）**：那条逻辑是为 Trae 的截断语义写的，套到
 *   OpenAI 兼容上游上没有意义（上游自己给 `finish_reason`）。
 * - **不做 RTK 压缩**：Raccoon 的计费按 token，压缩确实能省钱，但压缩会改
 *   messages 内容而这条链路是「原样透传」语义。要开由 model-router 的虚拟模型
 *   路径处理（那里已经有 rtk）。
 * - **模型名原样上行**：不剥 `sn-` 前缀 —— 它就是上游的 id。
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {object} ctx
 */
async function handleRaccoonChat(req, res, ctx) {
  const {
    model, messages, stream, tools, tool_choice,
    max_tokens, startedAt,
    // 会话粘性键：由调用方（路由层）算好后传进来。
    //
    // ⚠️ 这里**必须由外层传**，不能在本函数里 `sticky.stickyKeyFromRequest(req)`
    // 再算一次：路由层对 sn-* 是**提前 return** 的（见 isRaccoonModel 分支），
    // 那条路径上根本走不到后面「虚拟模型」段里的 stickyKey 计算。
    // 2026-11-25 事故就是这样发生的 —— 直连 sn-* 时 stickyAccountId 恒为 null，
    // `raccoon/dispatch#pickAccount` 退化成「最久未选优先」，于是两个号
    // **严格轮流**（实测 36/53 = 68% 的请求在换号），同一段对话的 prompt cache
    // 被劈成两半分别落在两个账号上，单次最多 107,415 token 全额重算。
    stickyKey = null, stickyAccountId = null,
  } = ctx;
  let requestError = null;
  let lastUsage = null;
  let usedAccountId = null;
  let finishReason = null;
  let cooledInfo = null;
  /** 上游业务码（200108 / 100004 / 200103…），供 traffic 日志按码聚合。 */
  let upstreamCode = null;
  /** 本轮是否被本地 `RACCOON_TIMEOUT_MS` 掐断（与上游失败区分）。 */
  let timedOut = false;

/*
 * 与 /v1/raccoon/chat/completions 完全相同的请求体：逐字透传调用方字段，
 * 只覆盖网关自己派生的 model / messages / stream / max_tokens / tools。
 *
 * 旧实现按白名单挑 10 个字段，把 reasoning_effort / thinking / seed / n /
 * response_format / extra_body 等静默丢了；其中 reasoning_effort 与 thinking
 * 是 raccoonChat.resolveThinking 生成 extra_body.thinking 的唯一输入 ——
 * 丢了它们，统一端点的思考档位与「关闭思考」全部失效，而显式端点正常。
 */
  const upBody = raccoonChat.buildUpstreamBody({
    ...(req.body || {}),
    model,
    messages,
    stream: stream !== false,
    max_tokens,
    tools: tools || undefined,
    tool_choice: tool_choice || undefined,
  });

  /*
   * 单次输入预算守门（2026-11-26 新增）。
   *
   * 虚拟模型路径有 `model-router#checkContextLimit` 守门，但 `sn-*` 直连是
   * **提前 return** 的，完全不经过它 —— 11-26 下午 78/100 次请求在 40-56 万
   * token，全都被原样发给了上游。这里补上同一道门。
   *
   * 超限返回 400 而不是截断：静默截掉头部会让模型丢失 system 与早期上下文，
   * 产出「看着合理实则错乱」的回答，比 400 更难排查。
   */
  const inputBudget = require('../raccoon/input-budget');
  const size = inputBudget.checkInputSize(messages, tools);
  if (size.exceeded) {
    const e = inputBudget.inputTooLargeError(size.estimated, size.limit);
    requestError = e.message;
    replyUpstreamError(res, e, {
      tag: 'raccoon',
      writeFrame: (r, msg) => raccoonStream.writeErrorFrame(r, msg),
    });
    // traffic 日志在 finally 里统一写（含 upstreamCode/timedOut 等口径）。
    // 这里补记一条 400，让面板能看出「是被网关拦下的，不是上游故障」。
    logRequest({
      endpoint: '/v1/chat/completions', method: 'POST', model,
      account: null,
      status: 400,
      toolCalls: 0, toolsIn: tools ? tools.length : 0,
      durationMs: Date.now() - startedAt,
      error: e.message,
      platform: 'raccoon',
      pricedModel: model,
      routedTo: `raccoon/${model}`,
      estimatedInputTokens: size.estimated,
      inputLimitTokens: size.limit,
    });
    return;
  }

  try {
    const { result } = await raccoonDispatch.run(async (acct, runOpts) => {
      usedAccountId = acct.id;
      if (stream !== false) {
        const up = await raccoonChat.chatStream(acct, upBody, { signal: runOpts.signal });
        raccoonStream.setSseHeaders(res);
        const r = await raccoonStream.pipeToClient(up.body, res);
        return { streamed: true, ...r };
      }
      const data = await raccoonChat.chatNonStream(acct, upBody, { signal: runOpts.signal });
      return { streamed: false, data };
    }, {
      model,
      signal: res.locals.clientSignal || null,
      // 粘性账号：同一会话优先复用同一号，缓存才能连续命中（见上方注释）。
      stickyAccountId: stickyAccountId || null,
      onAccount: (id) => { usedAccountId = id; },
    });

    // 成功后回写绑定：下一次同会话请求由 pickAccount 的粘性分支直接命中。
    // 只在**成功**时绑，失败（尤其 200108 风控）不该把这个会话钉死在一个坏号上。
    if (stickyKey && usedAccountId) sticky.bind(stickyKey, usedAccountId);

    if (!result.streamed) {
      lastUsage = result.data && result.data.usage;
      const choice = result.data && result.data.choices && result.data.choices[0];
      finishReason = choice && choice.finish_reason ? choice.finish_reason : null;
      // 回写请求中的模型名（统一端点的契约：model 字段等于调用方给的那个）
      if (result.data && typeof result.data === 'object') result.data.model = model;
      if (!res.writableEnded) res.json(result.data);
    } else {
      lastUsage = result.usage;
      finishReason = result.finishReason;
      // 半截流：上游流被本地超时掐断（pipeToClient 打标）。这类回合 HTTP 头早已
      // 下发（200），但内容不完整 —— 必须显式记成 timedOut，否则统计层会把它
      // 当成一次成功回合（2026-11-25 实测有 8 次这样的记录，全部 finishReason=null）。
      if (result.timedOut) timedOut = true;
    }
  } catch (err) {
    // traffic 日志记泛化摘要即可；上游原始报文由 replyUpstreamError 单独全量落 console.error。
    requestError = clientMessage(err);
    cooledInfo = err.raccoonCooldown || null;
    // 上游业务码单独落一列：此前只能从 error 字符串里正则抠，且 6 位码会被
    // 旧正则截断。现在分类器已回填 err.upstreamCode（见 upstream/errors.js），
    // 直接记原值，面板与排障脚本都能按码聚合（200108 / 100004 / 200103 …）。
    if (err && err.upstreamCode != null) upstreamCode = Number(err.upstreamCode);
    if (err && err.timedOut) timedOut = true;
    // 客户端只拿泛化文案；上游原始报文（err.message / err.body）由
    // replyUpstreamError 写进服务端日志，限流分类仍读 err.body，不受影响。
    replyUpstreamError(res, err, {
      tag: 'raccoon',
      writeFrame: (r, msg) => raccoonStream.writeErrorFrame(r, msg),
    });
  } finally {
    const usageFields = usageToLogFields(lastUsage);
    const cost = usageFields.totalTokens
      ? estimateCost(model, usageFields.promptTokens, usageFields.completionTokens, {
        cacheRead: Number(usageFields.cacheReadTokens) || 0,
        platform: 'raccoon',
      })
      : null;
    logRequest({
      endpoint: '/v1/chat/completions', method: 'POST', model,
      account: usedAccountId,
      // 超时用 504（而不是 502）：它与「上游坏了」是两回事，运维看到 504
      // 该去调 RACCOON_TIMEOUT_MS / 减少单轮输入，而不是去查上游状态。
      status: requestError ? (timedOut ? 504 : (cooledInfo ? 429 : 502)) : 200,
      toolCalls: 0, toolsIn: tools ? tools.length : 0,
      durationMs: Date.now() - startedAt,
      error: requestError,
      platform: 'raccoon',
      pricedModel: model,
      routedTo: `raccoon/${model}`,
      ...(upstreamCode != null ? { upstreamCode } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(cooledInfo ? { raccoonCooledForMs: cooledInfo.cooldownMs, raccoonCooldownStreak: cooledInfo.streak } : {}),
      ...usageFields,
      ...(cost != null ? { estimatedCost: cost } : {}),
    });
  }
}

function lastUserText(messages) {
  let userText = '';
  for (const m of messages || []) {
    if (m.role === 'user') {
      userText = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
    }
  }
  return userText;
}

/**
 * 通用密钥（platform=all）按模型名分派到实际上游平台（trae 或 workbuddy）。
 * 虚拟模型在调用前已被 model-router 拦截，此处只处理物理模型。
 *
 * 分派依据是 models/platform-ownership 的双平台归属表（不是单看 WB 静态名单）：
 * `wb/` 前缀恒归 WB；其余名字「Trae 服务就归 Trae」，只有 Trae 明确不服务、
 * WB 服务时才归 WB。此前只看 WB 名单，导致通用密钥把 `glm-5.3` 这类两平台
 * 都有的名字分派给 WorkBuddy（Trae 侧本来就能用，白占 WB 配额，且 WB 目录
 * 若没有该 id 就变成 11102）。
 *
 * Qoder 模型不在此分派：它有专属端点 /v1/qoder/chat/completions，
 * 在这里被当成 Trae 模型只会拿到「模型不存在」而非「你走错端点了」。
 * 拒绝由 canUseModel 的 isQoderOnlyModel 分支负责（见 middleware/model-access.js）。
 */
function resolveKeyPlatform(keyPlatform, model) {
  if (keyPlatform === 'all') {
    return ownership.ownerPlatformOf(model);
  }
  return keyPlatform === 'workbuddy' ? 'workbuddy' : 'trae';
}

/**
 * 按 Key 绑定平台解析实际 model id：
 * - workbuddy：剥离可选 wb/ 前缀（客户端可能保留或剥离）
 * - trae：若误带 wb/ 前缀则报错（应换 WB Key 或通用 Key）
 * @returns {{ok:true, platform:string, modelId:string}|{ok:false, message:string}}
 */
function resolveModelForPlatform(platform, model) {
  const raw = String(model == null ? '' : model);
  if (platform === 'workbuddy') {
    const id = raw.startsWith('wb/') ? raw.slice(3) : raw;
    if (!id) {
      return { ok: false, message: 'model is required' };
    }
    return { ok: true, platform, modelId: id };
  }
  // trae
  if (raw.startsWith('wb/')) {
    return {
      ok: false,
      message: `model "${raw}" is WorkBuddy-only. Use a workbuddy-bound API key, or call a Trae model id without the wb/ prefix.`,
    };
  }
  if (!raw) {
    return { ok: false, message: 'model is required' };
  }
  // WB 独有（WB 服务、Trae 不服务）：明确报错，避免上游 4001 难以排查。
  // 判据用 platform-ownership 的双平台归属，不再只看静态 WB 名单——
  // 后者把 Trae 上游真实存在的 glm-5.3 等名字误报成「WB 模型」。
  if (ownership.isWorkBuddyExclusive(raw)) {
    return {
      ok: false,
      message: `model "${raw}" is a WorkBuddy-only model. Use a workbuddy-bound API key.`,
    };
  }
  return { ok: true, platform, modelId: raw };
}

router.post('/v1/chat/completions', async (req, res) => {
  debugTrace.traceClientIn(req, { handler: 'chat/completions' });
  const body = req.body || {};
  const {
    model = 'auto',
    messages,
    stream = true,
    temperature,
    top_p,
    max_tokens,
    seed,
    stop,
    tool_choice,
    reasoning_effort,
    thinking,
  } = body;
  const tools = extractTools(body);
  // 思考强度折算（见 lib/effort.js）：客户端没传 max_tokens、但表达了思考预算时，
  // 把它翻译成上游**唯一真正生效**的参数 max_tokens；两者都没给则 undefined
  // （不设上限，与改动前完全一致）。已传 max_tokens 时原样尊重客户端。
  const effort = resolveMaxTokens({ requested: max_tokens, reasoningEffort: reasoning_effort, thinking });
  const effMaxTokens = effort.maxTokens;
  const startedAt = Date.now();
  let toolCalls = 0;
  let requestError = null;
  let requestStatus = 200;
  let lastUsage = null; // 上游 token_usage 事件（流式与非流式均捕获）
  let resolvedPlatformTag = null; // 命中的平台（'trae'|'workbuddy'），供费率标定选表
  // 计费模型名：直连路径下 model 就是物理模型；WB 路径会剥掉 wb/ 前缀后另存。
  // 必须与 model 分开——费率表/标定表按物理模型名建键，别名查不到条目。
  let pricedModel = model;
  let finalFinishReason = null; // 实际下发给客户端的结束原因（可观测性：能直接查出截断）
  let continueCount = 0; // 截断自动续写的实际轮数
  const finishFields = () => {
    if (!finalFinishReason) return {};
    return {
      finishReason: finalFinishReason,
      truncated: isTruncatedFinish(finalFinishReason),
      ...(continueCount > 0 ? { continues: continueCount } : {}),
    };
  };
  // 末帧结束原因：上游截断信号优先，其次 tool_calls，无信号时取 stop
  const finalFinish = (upstreamFinish) => {
    if (isTruncatedFinish(upstreamFinish)) return upstreamFinish;
    if (upstreamFinish === 'tool_calls') return 'tool_calls';
    if (toolCalls > 0) return 'tool_calls';
    return upstreamFinish || 'stop';
  };
  const usageFields = () => {
    // 统一走 usageToLogFields：兼容蛇形/驼峰键名，并抽出缓存读/写 token
    // （标定费率对三类 token 分别计价，缺缓存字段会系统性高估积分消耗）。
    const base = usageToLogFields(lastUsage);
    // 费用估算：有 token 用量时按模型费率估算积分（标定系数优先）
    if (base.promptTokens || base.completionTokens || base.totalTokens) {
      const c = estimateCost(pricedModel, base.promptTokens, base.completionTokens, {
        cacheRead: Number(base.cacheReadTokens) || 0,
        platform: resolvedPlatformTag || undefined,
      });
      if (c != null) base.estimatedCost = c;
    }
    return base;
  };

  const userText = lastUserText(messages);

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: { message: 'messages is required', type: 'invalid_request_error' } });
  }

  // 虚拟模型 ID 走 model-router 分发（限流自动切换、优先级权重）。
  // 权限：通用密钥（all）可调；平台密钥拒绝。
  if (modelRouter.hasVirtualModel(model)) {
    const vAccess = canUseModel(req.platform, model, req.authKey || null);
    if (!vAccess.ok) {
      logRequest({
        endpoint: '/v1/chat/completions', method: 'POST', model,
        account: null, status: 403, toolCalls: 0, toolsIn: tools ? tools.length : 0,
        durationMs: Date.now() - startedAt, error: vAccess.message,
        platform: req.platform || 'trae',
      });
      return res.status(403).json({ error: { message: vAccess.message, type: 'auth_error', code: 'MODEL_ACCESS_DENIED' } });
    }
    const stickyKey = sticky.stickyKeyFromRequest(req);
    const stickyAccountId = sticky.lookup(stickyKey);
    try {
      await modelRouter.handleChat(req, res, {
        model,
        messages,
        stream,
        temperature,
        top_p,
        max_tokens: effMaxTokens,
        stop,
        tools: tools || undefined,
        tool_choice,
        stickyKey,
        stickyAccountId,
        startedAt,
        keyPlatform: req.platform || 'all',
      });
    } catch (err) {
      logRequest({
        endpoint: '/v1/chat/completions', method: 'POST', model,
        account: null, status: err.status && err.status >= 400 ? err.status : 500,
        toolCalls: 0, toolsIn: tools ? tools.length : 0,
        durationMs: Date.now() - startedAt, error: err.message,
        platform: 'virtual', virtualModel: model,
      });
      if (!res.writableEnded && !res.headersSent) {
        res.status(err.status && err.status >= 400 ? err.status : 500).json({
          error: { message: err.message, type: 'upstream_error', ...(err.code ? { code: err.code } : {}) },
        });
      }
    }
    return;
  }

  // 密钥权限与平台路由
  // 通用密钥（all）：虚拟模型 / 按模型名自动分派 trae|workbuddy
  // 平台密钥：仅限本平台；虚拟模型与外平台模型一律拒绝
  const access = canUseModel(req.platform, model, req.authKey || null);
  if (!access.ok) {
    logRequest({
      endpoint: '/v1/chat/completions', method: 'POST', model,
      account: null, status: 403, toolCalls: 0, toolsIn: tools ? tools.length : 0,
      durationMs: Date.now() - startedAt, error: access.message,
      platform: req.platform || 'trae',
    });
    return res.status(403).json({ error: { message: access.message, type: 'auth_error', code: 'MODEL_ACCESS_DENIED' } });
  }
  const keyPlatform = resolveKeyPlatform(req.platform, model);
  const resolved = resolveModelForPlatform(keyPlatform, model);
  if (!resolved.ok) {
    logRequest({
      endpoint: '/v1/chat/completions', method: 'POST', model,
      account: null, status: 400, toolCalls: 0, toolsIn: tools ? tools.length : 0,
      durationMs: Date.now() - startedAt, error: resolved.message,
      platform: keyPlatform,
    });
    return res.status(400).json({ error: { message: resolved.message, type: 'invalid_request_error' } });
  }

  if (resolved.platform === 'workbuddy') {
    const wbModel = resolved.modelId;
    resolvedPlatformTag = 'workbuddy';
    const wbBody = {
      model: wbModel,
      messages,
      temperature, top_p, max_tokens: effMaxTokens, stop,
      tools: tools || undefined,
      tool_choice,
    };
    const wbStickyKey = sticky.stickyKeyFromRequest(req);
    const wbStickyAcct = sticky.lookup(wbStickyKey);
    const wbRunOpts = { stickyKey: wbStickyKey, stickyAccountId: wbStickyAcct, edition: 'workbuddy', model: wbModel };
    // 会话/请求幂等键：与 model-router 走同一份派生逻辑，保证「同一客户端会话」
    // 在直连 WB 与虚拟模型两条路径上发出相同的 X-Conversation-ID。
    const wbConvOpts = require('../model-router/dispatch').wbConversationOpts({ stickyKey: wbStickyKey });
    // 直连 WB 路径的 usage：非流式取聚合结果，流式需从 SSE 旁路提取。
    // 原实现两条路径都不写日志，导致 WB 直连请求的 token 恒为 0。
    let wbUsage = null;
    // 失败时真实下发的状态码：此前 traffic 一律记 500，把 429（模型频控）与
    // 400（上下文超限）都抹平成 500，事后按日志排查会把限流误读成上游故障。
    let wbErrorStatus = 0;
    // 流式心跳句柄（非流式分支为 null）；停表统一放在下方 finally。
    let wbHeartbeat = null;
    try {
      if (stream !== false) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();
        /*
         * 静默心跳（与 Trae 直连路径同口径）。
         *
         * 这条路径的静默期比 Trae 短（WB 上游 TTFB 通常在秒级），但 flushHeaders
         * 之后到首个 chunk 之间同样可能什么都不写：pool.run 可能排队等号、
         * 上游可能慢。既有客户端用同一条隧道，就同样会被「无进展」判据牵连。
         * 统一挂上，代价只是一条注释帧（有字节流动时一帧都不发）。
         * 停表在下方 finally —— 成功与失败两条路都经过它。
         */
        wbHeartbeat = attachSseHeartbeat(res, { intervalMs: config.sseHeartbeatMs });
        await pool.run(async (accountId) => {
          const acct = await auth.ensureAuth(accountId);
          req.accountId = accountId;
          const up = await wbChat.chatStream(acct, Object.assign({ stream: true }, wbBody), wbConvOpts);
          if (up.status !== 200 || !up.body) {
            const e = new Error('WorkBuddy upstream HTTP ' + up.status + ' ' + (up.text || '').slice(0, 200));
            e.status = up.status;
            try {
              const parsed = JSON.parse(up.text || '');
              const code = parsed && parsed.code != null ? parsed.code : null;
              if (code != null && !Number.isNaN(Number(code))) e.upstreamCode = Number(code);
            } catch { /* 非 JSON 体忽略 */ }
            throw e;
          }
          if (wbStickyKey && accountId) sticky.bind(wbStickyKey, accountId);
          // SSE 直通（上游即 OpenAI 格式）；旁路读取 usage，不影响转发的字节
          const reader = up.body.getReader();
          const dec = new TextDecoder();
          const feeder = createLineFeeder((line) => {
            const t = line.trim();
            if (!t.startsWith('data:')) return;
            const payload = t.slice(5).trim();
            if (!payload || payload === '[DONE]') return;
            try {
              const ev = JSON.parse(payload);
              if (ev && ev.usage) wbUsage = ev.usage;
            } catch { /* 非 JSON 帧忽略 */ }
          });
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const text = dec.decode(value, { stream: true });
            feeder.feed(text);
            if (text && !res.writableEnded) res.write(text);
          }
          feeder.flush();
          if (!res.writableEnded) res.end();
        }, wbRunOpts);
      } else {
        const { result } = await pool.run(async (accountId) => {
          const acct = await auth.ensureAuth(accountId);
          req.accountId = accountId;
          if (wbStickyKey && accountId) sticky.bind(wbStickyKey, accountId);
          return wbChat.chatAggregate(acct, Object.assign({}, wbBody, { stream: true }), wbConvOpts);
        }, wbRunOpts);
        wbUsage = result && result.usage;
        return res.json(result);
      }
    } catch (err) {
      requestError = err.message;
      wbErrorStatus = err.status && err.status >= 400 ? err.status : 500;
      if (!res.writableEnded) {
        if (res.headersSent) {
          // SSE 头已下发：补错误帧后结束，避免 ERR_HTTP_HEADERS_SENT
          try {
            res.write(`data: ${JSON.stringify({ error: { message: err.message, type: 'upstream_error' } })}\n\n`);
            res.write('data: [DONE]\n\n');
          } catch { /* ignore */ }
          res.end();
        } else {
          res.status(err.status && err.status >= 400 ? err.status : 500).json({ error: { message: err.message, type: 'upstream_error' } });
        }
      }
    } finally {
      // 心跳停表：成功与失败两条路都经过这里，不必在每个出口各写一次。
      if (wbHeartbeat) wbHeartbeat.stop();
      // 费率按真实模型 wbModel 计（model 可能是 WB 别名，费率表里没有条目）
      const wbUsageFields = usageToLogFields(wbUsage);
      const wbCost = wbUsageFields.totalTokens
        ? estimateCost(wbModel, wbUsageFields.promptTokens, wbUsageFields.completionTokens, {
          cacheRead: Number(wbUsageFields.cacheReadTokens) || 0,
          platform: 'workbuddy',
        })
        : null;
      logRequest({
        endpoint: '/v1/chat/completions', method: 'POST', model,
        account: req.accountId || null,
        // 记真实下发状态：429（模型频控）与 400（上下文超限）必须能与 5xx 区分，
        // 否则事后按日志复盘会把限流/超限一律读成「上游故障」。
        status: requestError ? (wbErrorStatus || 500) : 200,
        toolCalls: 0, toolsIn: tools ? tools.length : 0,
        durationMs: Date.now() - startedAt,
        error: requestError,
        platform: 'workbuddy',
        wbModel,
        pricedModel: wbModel,
        routedTo: `workbuddy/${wbModel}`,
        ...wbUsageFields,
        ...(wbCost != null ? { estimatedCost: wbCost } : {}),
      });
    }
    return;
  }

  // Raccoon 模型（`sn-` 前缀）：统一端点按模型名分派到独立的 Raccoon 账号池。
  //
  // 为什么在这里分派而不是让客户端换 baseURL：一个客户端配两个 baseURL 基本
  // 不可行（DSH / Claude Code 都是一个 baseURL 走天下）。此前这里对 sn-* 直接
  // 403 并提示「请用 /v1/raccoon/...」，那等于把「换端点」这件事强加给用户。
  //
  // 权限边界没有松动：canUseModel 已在上方把「平台密钥调 Raccoon 模型」拒成
  // platform_mismatch，能走到这里的只有通用密钥（platform=all）。
  if (isRaccoonModel(model)) {
    // effMaxTokens 是给 Trae/WB 的思考预算折算值；Raccoon 上游按自己的
    // max_tokens 语义处理，这里传调用方原值（未传则 undefined）。
    //
    // ⚠️ stickyKey / stickyAccountId **必须在这里算并传下去**。下面「虚拟模型」
    // 段里的同名变量在本分支 return 之后才执行，用不到它。
    // 少了这两个参数，Raccoon 直连路径就没有任何会话粘性，账号会按
    // 「最久未选优先」严格轮流，prompt cache 逐请求失效（2026-11-25 事故根因）。
    const raccoonStickyKey = sticky.stickyKeyFromRequest(req);
    return handleRaccoonChat(req, res, {
      model, messages, stream, tools, tool_choice,
      max_tokens,
      startedAt,
      stickyKey: raccoonStickyKey,
      stickyAccountId: sticky.lookup(raccoonStickyKey),
    });
  }

  const completionId = `chatcmpl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const stickyKey = sticky.stickyKeyFromRequest(req);
  const stickyAccountId = sticky.lookup(stickyKey);
  const runOpts = { stickyKey, stickyAccountId, model };
  const callOpts = {
    tools: tools || undefined,
    tool_choice: tool_choice || undefined,
    userText,
    temperature: typeof temperature === 'number' ? temperature : undefined,
    top_p: typeof top_p === 'number' ? top_p : undefined,
    max_tokens: effMaxTokens,
    seed: typeof seed === 'number' ? seed : undefined,
    stop: Array.isArray(stop) ? stop : undefined,
    // 图片上传结果按请求共享：AUTO_CONTINUE 续写轮复用同一批 image_id，不重复上传。
    imageCache: new Map(),
  };
  resolvedPlatformTag = resolved.platform;

  /*
   * 输出触顶截断兜底（见 transform/truncation.js）。
   * Trae dev 档在输出触顶时上报 finish_reason=stop 而非 length，AUTO_CONTINUE
   * 因此不触发，客户端把半截回答当自然结束、agent 会话作废（2026-12-01 事故）。
   * 这里按 usage 的输出 token 数 + 目录里的输出上限独立判定。目录有 10min 缓存；
   * 查不到条目或上限未知时 outputCap=0，判据自动跳过，绝不猜测。
   */
  let outputCap = 0;
  try {
    const cat = await catalog.loadCatalog({ force: false });
    const entry = (cat.models || []).find((m) => m && m.id === model);
    outputCap = outputCapOf(entry, model);
  } catch { /* 目录不可用：不启用兜底，安全降级为原行为 */ }

  if (stream !== false) {
    /*
     * 头延迟到首个上游事件才下发：图片上传/申请资源地址失败是请求侧 400，
     * 此时响应头尚未写出，可以如实回 HTTP 400 JSON；一旦开始输出字节就
     * 只能补 SSE error 帧。心跳在首帧写出时再挂，见 ensureStart。
     */
    let heartbeat = null;
    const startHeaders = () => {
      if (res.headersSent) return;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      // 静默心跳：见 lib/sse-heartbeat.js（p90 19s / p99 45s / max 110s）。
      heartbeat = attachSseHeartbeat(res, { intervalMs: config.sseHeartbeatMs });
    };

    const out = exportOpenAI();
    let finished = false;
    let toolCallIndex = 0;
    let started = false; // out.start 是否已下发（延迟到首个上游事件，保证流未开始时可整体轮换）

    const write = (bytes) => bytes.forEach((d) => { if (!res.writableEnded) res.write(d); });
    const ensureStart = () => {
      if (!started) {
        started = true;
        startHeaders();
        write(out.start(completionId, model));
      }
    };

    /**
     * 单轮流式消费。emitBytes=true 时边收边发给客户端。
     *
     * emitBytes=false 只缓冲不下发——当前**没有调用点**使用它（续写已改为追加式，
     * 见下方 while 循环）。保留该分支是为了让「先聚合再决定」这类需求将来能直接
     * 复用同一份解析状态机，而不是另写一套 SSE 消费逻辑。
     */
    const runRound = async (roundMessages, accountId, emitBytes) => {
      let roundContent = '';
      let roundFinish = null;
      let roundUsage = null;
      const roundToolCalls = [];
      let roundIncompleteTools = false;
      // 形状判定兜底（见 lib/sse-sniff.js）：上游忽略 stream=true 返回 JSON 时，
      // SSE 解析器一个事件都不产出，而这里会照样收尾成「正常结束、内容为空」。
      let sawEvent = false;
      let firstRaw = '';

      const handler = createStreamHandler((evt) => {
        sawEvent = true;
        switch (evt.type) {
          case 'text':
            if (evt.content) roundContent += evt.content;
            if (emitBytes) { ensureStart(); write(out.text(completionId, model, evt.content, evt.reasoning)); }
            break;
          case 'tool_call':
            roundToolCalls.push(evt.call);
            if (emitBytes) {
              ensureStart();
              write(out.toolCall(completionId, model, evt.call, toolCallIndex));
              toolCallIndex += 1;
            }
            break;
          case 'done':
            if (handler.terminalError()) break;
            roundFinish = evt.finish_reason || 'stop';
            break;
          case 'error': {
            // 抛错交还账号池：流未开始时由外层整体轮换；已开始则由外层补错误帧
            requestError = evt.message;
            const e = new Error(evt.message || 'upstream stream error');
            e.code = 'UPSTREAM_STREAM_ERROR';
            if (evt.code != null) e.upstreamCode = evt.code;
            throw e;
          }
          case 'token_usage':
            roundUsage = evt.data || null;
            lastUsage = evt.data || null;
            return;
          default:
            return;
        }
      }, { userText, markIncomplete: config.markIncompleteToolArgs });

      const up = await llmUtilsChat(normalizeTraeMessages(roundMessages), model, true, { ...callOpts, accountId });
      const feeder = createLineFeeder((line) => handler.feedLine(line));
      await consumeStream(up.body, (text) => {
        if (firstRaw.length < 200) firstRaw += text.slice(0, 200 - firstRaw.length);
        feeder.feed(text);
      }, { requestId: completionId, accountId, model });
      feeder.flush();
      handler.flushToolAccum();
      if (handler.terminalError()) {
        const { message, code } = handler.terminalError();
        const e = new Error(message);
        e.code = 'UPSTREAM_STREAM_ERROR';
        if (code != null) e.upstreamCode = code;
        throw e;
      }

      // 没解析出任何事件 = 上游故障，不是「空回复成功」。抛错交还 pool.run：
      // 流未开始时整体轮换账号；已开始时由外层补错误帧。绝不让客户端拿到空答案。
      if (!sawEvent) {
        const kind = sniffHead(firstRaw);
        const e = new Error(`upstream sent no SSE event (shape=${kind}) for a streaming request`
          + (kind === 'json' ? '：上游忽略了 stream=true，返回的是完整 JSON 正文' : ''));
        e.status = 502;
        e.code = 'UPSTREAM_NOT_STREAM';
        throw e;
      }

      // B2：参数残缺的工具调用按截断收尾（不续写工具轮，交由客户端处置）
      if (handler.sawIncompleteToolArgs && handler.sawIncompleteToolArgs()) {
        roundFinish = 'length';
        roundIncompleteTools = true;
      } else {
        // 输出触顶兜底：上游报 stop 但输出 token 已达上限时改写为 length，
        // 让现有 AUTO_CONTINUE 循环续写，并向客户端如实标记 truncated。
        // 残缺工具轮走上面的分支，不进入这里（有工具调用时判据本身也会跳过）。
        roundFinish = maybeTruncatedFinish({
          finishReason: roundFinish,
          toolCalls: roundToolCalls,
          usage: roundUsage,
          maxOutputTokens: outputCap,
        });
      }
      return { content: roundContent, finishReason: roundFinish, usage: roundUsage, toolCalls: roundToolCalls, incompleteTools: roundIncompleteTools };
    };

    const continueEnabled = config.autoContinue && config.maxContinues > 0;

    try {
      await pool.run(async (accountId) => {
        // 每次尝试使用独立的流解析状态；轮换重试时全部复位
        finished = false;
        toolCallIndex = 0;
        toolCalls = 0;
        started = false;
        requestError = null;

        let finalContent = '';
        let finalToolCalls = [];
        let finalReason = null;

        /*
         * 首轮**边收边发**（emitBytes=true），续写改为「追加」而不是「先全缓冲」。
         *
         * 原实现是 `emitDuringRound = !continueEnabled`：一旦打开 AUTO_CONTINUE，
         * 整轮都要缓冲到结束才下发第一帧。代价是首字节延迟 = 整轮耗时——
         * 实测这条路径 p50 4.9s / p90 19.1s / p99 45.5s，而它换来的收益接近于零
         * （全库 Trae 通道 6315 条请求里 truncated 只有 1 条，0.02%）。
         *
         * 关键在于：**续写是「追加」，与流式并不冲突**。客户端看到的是一段连续
         * 增长的正文，中途多一次上游调用它无从分辨；唯一必须推迟的是末帧
         * `done`（不能在第一轮就告诉客户端「结束了」）。所以这里把首轮与续写轮
         * 全部按 emitBytes=true 消费，只把 done 挪到最后。
         *
         * 关于「已发字节不可撤回」：这是流式出口的固有取舍，本改动不新增风险。
         * pool.run 只在 auth / quota / rate_limit 三类错误上换号重试，而这三类都在
         * `llmUtilsChat` 返回 HTTP 状态时抛出——那时响应体还没被消费，一个字节
         * 都没下发。流中途的错误被标成 UPSTREAM_STREAM_ERROR，分类落到 other，
         * 不重试、直接补错误帧（见下方 catch）。故不会出现「A 的半截 + B 的正文」。
         */
        const r = await runRound(messages, accountId, true);
        finalContent = r.content;
        finalToolCalls = r.toolCalls;
        finalReason = r.finishReason;
        toolCalls = r.toolCalls.length;
        continueCount = 0;

        // 续写条件与 transform/continue.js 同口径：仅 length 触发，有工具调用即停
        // （残缺工具参数二次拼接风险高，交由客户端处置）。
        while (continueEnabled
          && shouldContinue(finalReason)
          && finalToolCalls.length === 0
          && continueCount < config.maxContinues) {
          continueCount += 1;
          const contMsgs = buildContinueMessages(messages, finalContent);
          const r2 = await runRound(contMsgs, accountId, true);
          if (r2.content) finalContent += r2.content;
          finalToolCalls = finalToolCalls.concat(r2.toolCalls);
          finalReason = r2.finishReason || finalReason;
          toolCalls = finalToolCalls.length;
        }

        req.accountId = accountId;
        ensureStart();

        if (!finished) {
          const fr = finalFinish(finalReason);
          finalFinishReason = fr;
          write(out.done(completionId, model, fr));
          finished = true;
        }
        heartbeat.stop();
        if (!res.writableEnded) res.end();
      }, runOpts);
      if (req.accountId && stickyKey) sticky.bind(stickyKey, req.accountId);
      if (model && model !== 'auto') availability.markUsable(model);
    } catch (err) {
      requestError = err.message;
      requestStatus = err.status && err.status >= 400 ? err.status : 500;
      if (model && model !== 'auto' && isModelConfigError(err)) {
        availability.markUnavailable(model, err.message);
      }
      if (heartbeat) heartbeat.stop();
      if (!res.writableEnded) {
        if (!res.headersSent) {
          // 图片上传/校验等请求侧错误在首帧之前暴露：如实回 HTTP 状态码与 JSON，
          // 客户端才能识别是 400 请求错误而不是流中断。
          const status = err.status && err.status >= 400 ? err.status : 500;
          return res.status(status).json({
            error: { message: err.message, type: status >= 500 ? 'internal_error' : 'invalid_request_error' },
          });
        }
        // SSE 头已下发，无法改状态码：code 传 429 让客户端识别为「过载可重试」
        write(out.error(completionId, model, err.upstreamCode ?? (err.status === 429 ? 429 : null), err.message));
        res.end();
      }
    } finally {
      logRequest({
        endpoint: '/v1/chat/completions',
        method: 'POST',
        model,
        account: req.accountId || null,
        status: requestStatus,
        toolCalls,
        toolsIn: tools ? tools.length : 0,
        durationMs: Date.now() - startedAt,
        error: requestError,
        platform: resolvedPlatformTag || undefined,
        pricedModel,
        ...usageFields(),
        ...finishFields(),
      });
    }
    return;
  }

  // 非流式分支
  try {
    const continueEnabled = config.autoContinue && config.maxContinues > 0;
    let up = null;
    let accountId = null;

    if (!continueEnabled) {
      const r = await pool.run(async (id) =>
        llmUtilsChat(normalizeTraeMessages(messages), model, false, { ...callOpts, accountId: id }), runOpts);
      up = r.result;
      accountId = r.accountId;
    } else {
      // 续写模式：逐轮调用，把截断的产出拼回上下文直到正常结束或达上限
      const agg = await runWithContinuation({
        messages,
        maxContinues: config.maxContinues,
        callOnce: async (msgs) => {
          const r = await pool.run(async (id) =>
            llmUtilsChat(normalizeTraeMessages(msgs), model, false, { ...callOpts, accountId: id }), runOpts);
          accountId = r.accountId;
          const d = (r.result && r.result.data) || {};
          const choice = (d.choices && d.choices[0]) || {};
          const msg = choice.message || {};
          const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
          const usage = d.usage || null;
          return {
            content: msg.content || d.response || d.content || '',
            // 与流式分支同口径：输出触顶而上游报 stop 时改写为 length，
            // 使 runWithContinuation 的续写循环正常触发。
            finishReason: maybeTruncatedFinish({
              finishReason: choice.finish_reason || 'stop',
              toolCalls,
              usage,
              maxOutputTokens: outputCap,
            }),
            toolCalls,
            usage,
          };
        },
      });
      // 组装成本地 completion 对象，与原非流式响应形态保持一致
      up = {
        data: {
          id: completionId,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: agg.content,
              ...(agg.toolCalls.length ? { tool_calls: agg.toolCalls } : {}),
            },
            finish_reason: agg.toolCalls.length
              ? (isTruncatedFinish(agg.finishReason) ? agg.finishReason : 'tool_calls')
              : (agg.finishReason || 'stop'),
          }],
          usage: agg.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        },
      };
      continueCount = agg.continues || 0;
    }

    req.accountId = accountId || req.accountId;
    if (stickyKey && accountId) sticky.bind(stickyKey, accountId);
    if (model && model !== 'auto') availability.markUsable(model);
    const data = up.data || {};
    if (data.usage && (data.usage.total_tokens || data.usage.prompt_tokens)) {
      lastUsage = data.usage; // 非流式：聚合层已回填真实 usage
    }
    if (data.choices && data.choices[0]) {
      const msg = data.choices[0].message || {};
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
        toolCalls = msg.tool_calls.length;
        // 截断优先于 tool_calls：参数可能半截，报 tool_calls 会让客户端执行残缺调用
        const fr = data.choices[0].finish_reason;
        if (!isTruncatedFinish(fr)) data.choices[0].finish_reason = 'tool_calls';
      }
      finalFinishReason = data.choices[0].finish_reason || null;
      logRequest({
        endpoint: '/v1/chat/completions',
        method: 'POST',
        model,
        account: req.accountId,
        status: 200,
        toolCalls,
        toolsIn: tools ? tools.length : 0,
        durationMs: Date.now() - startedAt,
        platform: resolvedPlatformTag || undefined,
        pricedModel,
        ...usageFields(),
        ...finishFields(),
      });
      return res.json(data);
    }
    const content = data.response || data.content || '';
    finalFinishReason = 'stop';
    logRequest({
      endpoint: '/v1/chat/completions',
      method: 'POST',
      model,
      account: req.accountId,
      status: 200,
      toolCalls,
      toolsIn: tools ? tools.length : 0,
      durationMs: Date.now() - startedAt,
      platform: resolvedPlatformTag || undefined,
      pricedModel,
      ...usageFields(),
      ...finishFields(),
    });
    return res.json({
      id: completionId,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: lastUsage ? {
        prompt_tokens: lastUsage.prompt_tokens || 0,
        completion_tokens: lastUsage.completion_tokens || 0,
        total_tokens: lastUsage.total_tokens || 0,
      } : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  } catch (err) {
    const status = err.status && err.status >= 400 ? err.status : 500;
    logRequest({
      endpoint: '/v1/chat/completions',
      method: 'POST',
      model,
      status,
      toolCalls,
      toolsIn: tools ? tools.length : 0,
      durationMs: Date.now() - startedAt,
      error: err.message,
    });
    return res.status(status).json({
      error: { message: err.message, type: status >= 500 ? 'internal_error' : 'invalid_request_error' },
    });
  }
});

module.exports = router;
