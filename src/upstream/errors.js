'use strict';
/**
 * upstream/errors.js — 错误分类与重试策略。
 * 吸收自 workbuddy2api 的稳定性设计：将上游错误分门别类，
 * 不同错误类型采用不同的重试/丢弃策略，避免无条件指数退避造成长阻塞。
 *
 * 业务码语义来自 platform/variant.js（单一事实源）：Trae 与 WorkBuddy 各有
 * 一套码，合并判定时取并集——分类器不区分平台，同一码在两个平台语义一致。
 */
const { sleep } = require('../lib/util');
const variant = require('../platform/variant');
const debugTrace = require('../log/debug-trace');

const TRAE_ERR = variant.variantOf(variant.TRAE).errors;
const WB_ERR = variant.variantOf(variant.WORKBUDDY).errors;
const RACCOON_ERR = variant.variantOf(variant.RACCOON).errors;

/** 限流类业务码（三平台并集，去重）。 */
const RATE_LIMIT_CODES = Array.from(new Set([
  ...(TRAE_ERR.rateLimitCodes || []),
  ...(WB_ERR.rateLimitCodes || []),
]));

/**
 * Raccoon 对话面业务码（2026-11-25 新增）。
 *
 * 为什么必须单独一组而不是并进 RATE_LIMIT_CODES：这三个码的处置**互不相同**，
 * 混在一起会让「该长冷」的码拿到短冷、「该换模型」的码去换账号。
 *
 * | 码 | 语义 | 正确动作 |
 * |---|---|---|
 * | 100004 `param model unsupport` | 模型 id 过期/拼错 | 换模型，**不换账号**，**不重试** |
 * | 200108 `accountRiskControlled` | 账号被风控处置 3h | 长冷该账号，**不换模型**，**不重试** |
 * | 200103 `limiter_request_error` | 瞬时排队超时 | 短冷后重试即可 |
 */
const CODE_MODEL_UNSUPPORTED = RACCOON_ERR.modelUnsupported;
const CODE_ACCOUNT_RISK_CONTROLLED = RACCOON_ERR.accountRiskControlled;
const CODE_LIMITER_REQUEST_ERROR = RACCOON_ERR.limiterRequestError;

/**
 * 上游业务码回填。
 *
 * ⚠️ **这里曾经是 `(\d{3,5})`，而小浣熊的业务码是 6 位** —— 2026-11-25 实测：
 * `200108` 被截成 `20010`、`100004` 被截成 `10000`，于是所有下游分类器
 * （`isChannelBlockedError` / `isModelConfigError` / `isRateLimitCode`）
 * 全部匹配不上，一律退化成 `'other'`，进而触发换候选重试 ——
 * **一次无效调用被放大成一场无效调用风暴**，正好喂给上游风控。
 *
 * 现在放宽到 `(\d{4,9})`：既能覆盖 4 位（Trae 4001）、5 位（WorkBuddy 11128）、
 * 6 位（Raccoon 200108），也不会误吞报文里的年份/毫秒时间戳（那些不进 `"code"` 键）。
 * 上限 9 位是为了防止把长数字串整段吃进来。
 */
const CODE_RE = /"code"\s*:\s*(\d{4,9})/;

/** 传输层错误码（模块级单一事实源，避免每次分类重建 Set）。 */
const NETWORK_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'ENOTFOUND', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT',
]);

/** 模型在当前 function 下不可用。 */
const CODE_MODEL_UNAVAILABLE = TRAE_ERR.modelUnavailable;
/** WorkBuddy 侧「模型服务不存在 / 后端类型不支持」的业务码。 */
const WB_MODEL_UNAVAILABLE_CODES = Array.from(new Set([
  WB_ERR.modelUnavailable,
  WB_ERR.modelBackendUnsupported,
].filter((c) => Number.isFinite(Number(c)))));
/** 模型级限流（非账号问题，不冷却整号）。 */
const CODE_MODEL_RATE_LIMIT = WB_ERR.modelRateLimit ?? TRAE_ERR.modelRateLimit;
/** 套餐额度耗尽（账号级，应换号）。 */
const CODE_PLAN_LIMIT = TRAE_ERR.planLimit;
/**
 * 渠道校验拒绝（WorkBuddy 2026-10-21 起）：HTTP 400，
 * {"code":11128,"msg":"Illegal API invocation from an unapproved channel"}。
 *
 * 语义是「请求形状不像官方客户端」——与账号权益、模型可用性、限流都无关。
 * 因此：不冷却账号（账号本身健康），不在同平台内换候选（换模型同样是同一个
 * 渠道校验），但**允许 failover 到其他平台**（Trae 链路有自己的身份体系）。
 */
const CODE_CHANNEL_BLOCKED = WB_ERR.channelBlocked;
/**
 * 账号受限（WorkBuddy 11140，HTTP 403）。语义是「账号被风控处置」，
 * 与请求形状无关：换号有效，改请求/续期无效。与 11128 的关键差别：
 * 11128 是请求问题（号是好的），11140 是账号问题（号不能用）。
 * 社区案例显示它是封号/积分清零的前置信号，需要强冷却 + 提醒换号。
 */
const CODE_ACCOUNT_RESTRICTED = WB_ERR.accountRestricted;
/**
 * 上下文窗口超限码（两平台并集）：WorkBuddy 11115；Trae 无独立码（null），
 * 靠 isContextLengthError 的文案正则兜底。
 */
const CONTEXT_TOO_LONG_CODES = Array.from(new Set([
  TRAE_ERR.contextTooLong,
  WB_ERR.contextTooLong,
].filter((c) => Number.isFinite(Number(c)))));

/** 上游 context_length / "prompt is too long" 的识别（两平台同语义）。 */
function isContextLengthError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  if (err.code === 'context_length_exceeded') return true;
  if (CONTEXT_TOO_LONG_CODES.some((c) => Number(err.upstreamCode) === c || err.status === c)) return true;
  // 上游正文：{"code":11115,"msg":"prompt is too long: 100001 tokens > 100000 maximum"}
  if (CONTEXT_TOO_LONG_CODES.some((c) => new RegExp(`"code"\\s*:\\s*${c}\\b`).test(msg))) return true;
  return /context[_\s-]?length[_\s-]?exceeded/i.test(msg)
    || /prompt is too long/i.test(msg)
    || /上下文.*超(?:长|出)|超出.*上下文|token.*超过.*(?:上限|最大)/i.test(msg);
}

/**
 * 解析上游错误，返回分类标签。
 * @param {Error} err
 * @returns {'rate_limit'|'auth'|'network'|'5xx'|'quota'|'model'|'context_length'|'channel'|'account'|'request'|'other'}
 */
function classifyError(err) {
  if (!err) return 'other';
  // agent-v3 图片上传/校验失败是请求侧问题（图太大、超数量、上传被拒），
  // 与账号、模型健康度无关：不可重试、不换候选、不记账号错误。
  if (err.name === 'AgentV3ImageError' || err.name === 'AgentV3UnsupportedImageError') return 'request';
  const msg = String(err.message || '');
  // 从消息体回填业务码（WorkBuddy 429 body: {"code":6004,...} 等）
  if (err.upstreamCode == null) {
    const m = msg.match(CODE_RE);
    if (m) err.upstreamCode = Number(m[1]);
  }
  // 本地超时（`err.timedOut`，由 raccoon/chat.js 打标）**先于 5xx**：
  // 它被标成 504，若不提前拦截会落进 `5xx` 分支，而 5xx 是**可重试**的 ——
  // 「这轮跑满 RACCOON_TIMEOUT_MS 还没完」重试几乎必然再超时，只会把整轮
  // 成本再付一次。它也不是 network（那是连接层失败，值得重试）。
  if (err.timedOut) return 'timeout';
  // 渠道校验先于一切：它不是账号/模型/窗口问题，判成 'other' 会去逐个候选撞同一
  // 堵墙并冷却健康账号；判成 'auth' 会触发续期（无效，token 完全正常）。
  if (isChannelBlockedError(err)) return 'channel';
  // 账号受限（11140）先于泛化 403：判成 'auth' 会触发续期 + 短冷却后反复撞墙，
  // 但受限账号续不了期也等不好——正确动作是长冷却 + 尽快换号。
  if (isAccountRestrictedError(err)) return 'account';
  // 小浣熊账号级异常调用风控（200108）：必须**先于**泛化 429 判定。
  //
  // 判成 'rate_limit' 的后果是「换个模型再撞一次」——而 200108 是账号被处置，
  // 换模型一点用都没有，只会多撞几次、加深风控。它也不是 'account'（11140 那种
  // 「账号不可用」，语义上要换号）：200108 有明确解禁时刻，等就是了。
  if (isAccountRiskControlledError(err)) return 'account_risk';
  // 上下文超限先于其他分类：窗口问题与账号/模型健康度无关，
  // 误判成 'other' 会触发无意义 failover（逐个候选撞同一天花板）并冷却健康模型。
  if (isContextLengthError(err)) return 'context_length';
  // 套餐额度耗尽（账号级额度问题）：应换号；额度与扣费口径对比见
  // docs/06-deliverables/comparisons/workbuddy-comparison-report.md
  //
  // 1005 PlanLimit 有两种语义，不能合并成 'quota'：
  //   - 账号套餐整体失效 → 换号有效，'quota' 正确；
  //   - 该模型不在本套餐内 → 换号无效、换模型有效，属 'model'。
  // 探测单个高配模型（glm-5.4 / kimi-k3.1-pro / qwen4-max）时上游回的正是后者：
  // 2026-12-02 有 7 个 Trae 账号因此被 pool.record 按 'quota' 冷到次日 04:00，
  // 而同一账号其余模型完全可用、上游健康。err.modelScoped 由调用方标明该错误
  // 属于「模型维度」；探测链路统一设它。
  if (Number(err.upstreamCode) === CODE_PLAN_LIMIT || /PlanLimit|plan.?limit/i.test(msg)) {
    return err.modelScoped ? 'model' : 'quota';
  }
  if (err.status === 402 || /quota|积分已耗尽|余额不足|credits.?exhaust/i.test(msg)) return 'quota';
  // 小浣熊模型名不受支持（100004）：模型问题非账号问题，换候选即可。
  // 必须**先于** 'other' 兜底 —— 之前 6 位码被正则截断成 10000 匹配不上，
  // 400 一律落到 'other'，于是被 switchOn 的 'other' 放行去逐个候选撞墙。
  if (Number(err.upstreamCode) === CODE_MODEL_UNSUPPORTED
    || /param model unsupport/i.test(msg)) return 'model';
  // 模型级限流须先于泛化 429 判定：模型问题非账号问题，换号/冷却整号无意义
  if (isModelRateLimitError(err)) return 'model';
  // 模型在当前 function 下不可用（model config is empty / WorkBuddy 11102、11103）——
  // 模型问题非账号问题，换候选即可
  if (isModelConfigError(err)) return 'model';
  if (err.status >= 500 && err.status < 600) return '5xx';
  // 4011 access_rejected [U002] 必须先于 rate_limit：它是上游网关的
  // 前置抽样拒单（实测 50–70ms 即时返回、无 Retry-After、与账号/间隔/UUID
  // 均无关），瞬时恢复，既不能冷却账号（冷却会放大成几十秒不可用），
  // 也不是真正的限流（不记 rateStreak）。独立分类让 retryWithBackoff 用
  // 毫秒级同号重试，而不是账号级退避。
  if (isAccessRejectedError(err)) return 'access_rejected';
  if (isRateLimitCode(err.upstreamCode)) return 'rate_limit';
  if (err.status === 401 || err.status === 403) return 'auth';
  // 上游 SSE 内嵌 error 事件（HTTP 200）时，错误码只能靠 err.upstreamCode 携带
  if (err.status === 429 || RATE_LIMIT_CODES.some((c) => msg.includes(String(c)))) return 'rate_limit';
  if (NETWORK_CODES.has(err.code) || NETWORK_CODES.has(err.cause && err.cause.code)) return 'network';
  return 'other';
}

/**
 * 上游业务码是否为真实限流（SSE error 事件与异常对象共用）。
 * 4011 已由 classifyError 归为 access_rejected（网关抽样拒单，不冷却、同号短退避重试），
 * 不能再被当成 rate_limit 记冷却；RATE_LIMIT_CODES 保持 variant 单一事实源不动。
 */
function isRateLimitCode(code) {
  if (code == null) return false;
  const n = Number(code);
  return n !== 4011 && RATE_LIMIT_CODES.includes(n);
}

/**
 * 是否为「账号池耗尽」类错误（pool.js 的 POOL_UNAVAILABLE，或上游把池空以
 * 429/文案形态原样抛出）。
 *
 * 为什么必须是独立判据而不是只看 e.code：pool.run() 在 lastErr 存在时会把
 * 上游错误原样抛出（errors.js:850 `if (lastErr) throw lastErr;`），只有池里
 * 一个账号都没选出来时才造出带 code='POOL_UNAVAILABLE' 的合成错误。探活链路
 * （scheduler / repair-model-key-access）拿到的失败两种形态都有——2026-11-13
 * 现场：deepseek-v4.1-flash 探活赶上整池冷却，抛的是池空的 lastErr（文案
 * "No account available in pool (all accounts throttled or cooling)"），不带
 * POOL_UNAVAILABLE 标记，被当「模型结论」写进归属表，Trae 平台密钥调它
 * 403 platform_mismatch，客户端显示「API 密钥无效」。池空是临时状态，
 * 永远不是模型级结论。
 */
function isPoolUnavailableError(err) {
  if (!err) return false;
  if (err.code === 'POOL_UNAVAILABLE') return true;
  const msg = String(err.message || '');
  return /No account available in pool/i.test(msg)
    || /all accounts throttled or cooling/i.test(msg);
}

/**
 * 是否为模型配置问题（上游业务码 modelUnavailable / modelBackendUnsupported /
 * "model config is empty" / "service info not found"）：
 * 模型在当前 function 下不可用，属模型问题非账号问题。
 */
function isModelConfigError(err) {
  if (!err) return false;
  // 请求信封字段绑定失败（如 app_version_code 类型不符）也是 HTTP 400 / code=4001，
  // 但含义是「网关请求报文与上游 schema 不匹配」，与模型是否存在无关。
  if (isRequestBindingError(err)) return false;
  const code = Number(err.upstreamCode);
  if (WB_MODEL_UNAVAILABLE_CODES.includes(code)) return true;
  if (code === CODE_MODEL_UNAVAILABLE || err.status === CODE_MODEL_UNAVAILABLE) return true;
  const msg = String(err.message || '');
  return /model config is empty/i.test(msg)
    || /service info not found/i.test(msg)
    || /Backend \[[^\]]*\] is not supported/i.test(msg);
}

/**
 * 是否为请求信封绑定错误（binding: expr_path=... / parameter type does not match binding data）。
 * 这类 4001 由网关参数校验层返回，同一次报文问题会影响所有模型，绝不能记成「模型不可用」。
 */
function isRequestBindingError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  return /expr_path\s*=/i.test(msg)
    || /parameter type does not match binding data/i.test(msg)
    || /bad request:\s*binding:/i.test(msg);
}

/** 是否为套餐额度耗尽（planLimit）。 */
function isPlanLimitError(err) {
  if (!err) return false;
  return Number(err.upstreamCode) === CODE_PLAN_LIMIT || /PlanLimit|plan.?limit/i.test(String(err.message || ''));
}

/**
 * 是否为模型级限流（modelRateLimit / "exceeded the rate limit"）：
 * 模型在当前时刻被限流，属模型问题非账号问题，不冷却账号（与 Sliverkiss 一致）。
 */
function isModelRateLimitError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  if (Number(err.upstreamCode) === CODE_MODEL_RATE_LIMIT || err.status === CODE_MODEL_RATE_LIMIT) return true;
  // WorkBuddy 中文「使用量已超出频率限制…切换其他模型」；勿用过宽的英文
  // 「exceeded the rate limit」——那会把 3004 账号级限流误判成 model 类
  return /model rate limit/i.test(msg)
    || (/使用量已超出频率限制/.test(msg) && /切换其他模型/.test(msg));
}

/**
 * 从上游限流文案中解析精确恢复时刻。
 * 实测两种形态（输入面与 hub parse_rate_limit_reset 一致）：
 *   - WorkBuddy 6004 中文: "…将在 2026-09-29 20:48:47 UTC+8 重置…"
 *   - 英文: "usage will reset at 2026-10-04 23:00:00"（按本地时区解释）
 * 解析失败返回 null，调用方退回指数退避。
 * @param {string} text
 * @returns {string|null} ISO 时刻
 */
function parseRateLimitReset(text) {
  const s = String(text || '');
  // 中文形态：UTC+8（固定偏移，不依赖本机时区）
  const zh = s.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?\s*UTC\+8/);
  if (zh) {
    const [, y, mo, d, h, mi, sec] = zh;
    // Date.UTC 的 month 从 0 起
    const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec || 0)) - 8 * 3600 * 1000;
    return new Date(ms).toISOString();
  }
  // 英文形态：无时区后缀，按上游惯用的 UTC 解释（与 hub 口径一致）
  const en = s.match(/(?:usage will )?reset at (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/i);
  if (en) {
    const [, y, mo, d, h, mi, sec] = en;
    const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec || 0));
    return new Date(ms).toISOString();
  }
  return null;
}

/**
 * 是否为账号受限（11140）。三路判定：业务码、HTTP 状态恰好等于该码（少见）、
 * 以及文案兜底（上游换码或改文案时仍能识别）。
 */
function isAccountRestrictedError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  if (Number(err.upstreamCode) === CODE_ACCOUNT_RESTRICTED) return true;
  if (err.status === CODE_ACCOUNT_RESTRICTED) return true;
  if (new RegExp(`"code"\\s*:\\s*${CODE_ACCOUNT_RESTRICTED}\\b`).test(msg)) return true;
  // 上游 403 body：{"code":11140,"msg":"request illegal"}，客户端文案「服务出现异常请重试」。
  // 不用「服务异常」做正则——太宽，会吞掉真正的 5xx 文案。
  return /账号受限/.test(msg);
}

/**
 * 是否为渠道校验拒绝（11128）。三路判定：业务码、HTTP 状态恰好等于该码（少见）、
 * 以及文案兜底（上游换码或改文案时仍能识别）。
 */
function isAccessRejectedError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  if (Number(err.upstreamCode) === 4011) return true;
  return /"code"\s*:\s*4011\b/.test(msg) || /access_rejected/i.test(msg) || /\[U002\]/.test(msg);
}

function isChannelBlockedError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  if (Number(err.upstreamCode) === CODE_CHANNEL_BLOCKED) return true;
  if (err.status === CODE_CHANNEL_BLOCKED) return true;
  if (new RegExp(`"code"\\s*:\\s*${CODE_CHANNEL_BLOCKED}\\b`).test(msg)) return true;
  return /unapproved channel/i.test(msg)
    || /Illegal API invocation/i.test(msg)
    || /没通过渠道校验/.test(msg);
}

/**
 * 是否为小浣熊**账号级异常调用风控**（200108）。
 *
 * 这是本次（2026-11-25）新增的独立分类，与 `rate_limit` / `account` 都不同：
 *
 * - 不是 `rate_limit`：它不是并发/配额超限，换模型、等 5 分钟都没用
 *   （实测该账号下 7 个模型同时 429，恢复窗口 3 小时）；
 * - 不是 `account`（11140）：11140 是「账号不可用，去换号」，而 200108 有
 *   上游明示的解禁时刻（`Retry-After: 10800`），动作是**按该时刻长冷却 + 停手**；
 * - 不是 `model`：模型本身是好的，是账号被处置。
 *
 * 三路判定（业务码 / 状态码巧等 / 文案兜底），与 11140/11128 同构 ——
 * 上游换码或改文案时仍能识别。文案取「异常调用」这个特征词，它足够独特
 * （不会出现在正常的限流/配额报文里）。
 */
function isAccountRiskControlledError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  if (Number(err.upstreamCode) === CODE_ACCOUNT_RISK_CONTROLLED) return true;
  if (err.status === CODE_ACCOUNT_RISK_CONTROLLED) return true;
  if (new RegExp(`"code"\\s*:\\s*${CODE_ACCOUNT_RISK_CONTROLLED}\\b`).test(msg)) return true;
  return /异常调用/.test(msg)
    || /模型调用功能已暂时受限/.test(msg);
}

/**
 * 是否值得重试：限流/网络/5xx 可重试；auth、channel、other、context_length 不重试。
 * 渠道校验是确定性的请求形状判定，同账号同请求重试结果不变，只会白白多打一次上游。
 * 上下文超限属终端错误——换候选与冷却账号都解决不了窗口问题，重试只会
 * 把每个候选都撞一遍同一天花板并污染健康度表。
 */
function isRetryable(kind) {
  // access_rejected（4011）是上游抽样拒单，同账号同请求立刻重试可能即通过，
  // 必须可重试；它不走账号冷却（见 pool.record），所以同号重试不会放大成本。
  return kind === 'access_rejected' || kind === 'rate_limit' || kind === 'network' || kind === '5xx';
}

/**
 * 是否「换账号」有效（跨账号 failover 的判据）。
 *
 * 与 {@link isRetryable}（同账号重试）是两个不同的问题，此前只有前者、
 * 后者靠各调用点的 switchOn 白名单拼，结果是 `account_risk` 这种
 * 「换号完全无效」的类别被放进去重试。
 *
 * - `account`（11140 账号不可用）→ 换号**有效**：另一个号可能健康；
 * - `account_risk`（200108 风控）→ 换号**无效**：本机同 IP 的号会被一起处置，
 *   而且换号重试本身就是「异常调用」的特征。正确动作是按 `Retry-After` 停手；
 * - `model`（100004/11102 模型不可用）→ 换号无效、换模型有效；
 * - `context_length` / `channel` → 换号无效。
 */
function isAccountSwitchHelpful(kind) {
  return kind === 'account' || kind === 'auth' || kind === 'quota';
}

/** 是否为上下文超限（输入超模型真实窗口）：终端错误，不 failover、不冷却。 */
function isContextLengthErrorKind(kind) {
  return kind === 'context_length';
}

/**
 * 指数退避重试，仅对可重试错误生效。
 * @param {Function} fn
 * @param {{maxRetries?:number, baseDelay?:number, classify?:(err: Error) => string|null}} opts
 */
async function retryWithBackoff(fn, opts = {}) {
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelay = opts.baseDelay ?? 2000;

  // 循环自身不设上限：终止只由 isRetryable/last 抛错或成功返回决定。
  // 旧写法 `attempt <= maxRetries` 会在 maxRetries:0 时返回 undefined，
  // 或在自定义 maxAttempt 超过 maxRetries 时静默成功返回 undefined。
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const kind = opts.classify ? (opts.classify(err) || classifyError(err)) : classifyError(err);
      // 4011 抽样拒单是毫秒级瞬时态：同号立即短退避重试（上限 4 次，~0.33^4 仍失败的概率极低）。
      // 它不走账号冷却，所以这里多试几次成本只有请求延迟，不烧账号健康度。
      const maxAttempt = kind === 'access_rejected'
        ? Math.min(maxRetries, 4)
        : kind === 'rate_limit' ? Math.min(maxRetries, 1) : maxRetries;
      const last = attempt >= maxAttempt;
      if (debugTrace.enabled()) {
        debugTrace.traceAttempt({
          phase: 'retry_decision',
          kind,
          attempt: attempt + 1,
          maxAttempt,
          retry: !(!isRetryable(kind) || last),
          waitMs: !isRetryable(kind) || last ? 0 : (kind === 'access_rejected'
            ? 80 + attempt * 120
            : Math.round(baseDelay * Math.pow(2, attempt))),
          status: err && err.status != null ? err.status : null,
          upstreamCode: err && err.upstreamCode != null ? Number(err.upstreamCode) : null,
          error: err && err.message ? String(err.message).slice(0, 200) : null,
        });
      }
      if (!isRetryable(kind) || last) throw err;
      const wait = kind === 'access_rejected'
        ? 80 + attempt * 120
        : baseDelay * Math.pow(2, attempt) + Math.random() * 1000;
      console.log(`[retry] ${kind}, waiting ${kind === 'access_rejected' ? `${wait}ms` : `${Math.round(wait / 1000)}s`} (attempt ${attempt + 1}/${maxAttempt})`);
      await sleep(wait);
    }
  }
}

module.exports = {
  classifyError,
  isRetryable,
  isAccountSwitchHelpful,
  retryWithBackoff,
  isRateLimitCode,
  isModelConfigError,
  isRequestBindingError,
  isPlanLimitError,
  isModelRateLimitError,
  isPoolUnavailableError,
  isContextLengthError,
  isContextLengthErrorKind,
  isChannelBlockedError,
  isAccountRestrictedError,
  isAccountRiskControlledError,
  parseRateLimitReset,
  RATE_LIMIT_CODES,
  CONTEXT_TOO_LONG_CODES,
  CODE_CHANNEL_BLOCKED,
  CODE_ACCOUNT_RESTRICTED,
  CODE_MODEL_UNSUPPORTED,
  CODE_ACCOUNT_RISK_CONTROLLED,
  CODE_LIMITER_REQUEST_ERROR,
};
