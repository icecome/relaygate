'use strict';
/**
 * transform/truncation.js — 输出触顶截断兜底判据（纯函数，无内部 require）。
 *
 * 背景：Trae 通道在 dev 档输出触顶（16000 token）时，上游 SSE 的
 * finish_reason 上报 stop 而不是 length。网关的 AUTO_CONTINUE 只认
 * length/max_tokens，于是半截回答被当成自然结束：客户端 agent 停止推进，
 * 会话作废。本模块提供独立判据——输出 token 数接近模型上限即视为截断。
 *
 * 为什么是纯函数：upstream/client、routes/openai、model-router/dispatch
 * 都可能需要同一口径，放叶子模块避免循环依赖（参见 transform/finish.js）。
 *
 * 严守边界（与 AUTO_CONTINUE 的边界一致）：
 * - 有工具调用不改写：参数残缺时续写风险高，交由客户端处置；
 * - 上游已报 length/max_tokens 不改写：本来就走续写；
 * - content_filter 等策略拦截不改写：重试无意义；
 * - 无输出上限数据不改写：安全降级，绝不猜。
 */

/** 触顶判定比例：输出达到上限的 98% 即视为触顶。留出 usage 统计口径的微小误差。 */
const DEFAULT_RATIO = 0.98;

/**
 * 从 usage 对象里取输出 token 数。
 * 兼容 completion_tokens（OpenAI / Trae）与 outputTokens（部分平台）两种键名。
 * @param {object|null|undefined} usage
 * @returns {number} 非负数取不到时返回 0
 */
function completionTokensOf(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const raw = usage.completion_tokens ?? usage.completionTokens ?? usage.outputTokens ?? usage.output_tokens;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 从目录条目里取当前请求档位的输出上限。
 * 模型名带 @max 后缀时取 maxTier.maxOutputTokens（长上下文档上限更高）。
 * @param {object|null|undefined} entry catalog.models[] 中的条目
 * @param {string|null|undefined} model 请求模型名
 * @returns {number} 无数据时返回 0
 */
function outputCapOf(entry, model) {
  if (!entry || typeof entry !== 'object') return 0;
  const wantMax = /@max$/i.test(String(model || ''));
  // @max 档优先取 maxTier；无 maxTier（单档模型）时回退 dev 上限，
  // 不能因为后缀就判成「未知」而放弃兜底。
  const tierCap = wantMax && entry.maxTier ? Number(entry.maxTier.maxOutputTokens) : 0;
  const chosen = Number.isFinite(tierCap) && tierCap > 0 ? tierCap : Number(entry.maxOutputTokens);
  return Number.isFinite(chosen) && chosen > 0 ? chosen : 0;
}

/**
 * 判定一轮输出是否被「输出上限触顶」截断。
 * @param {object} input
 * @param {string|null|undefined} input.finishReason 上游回报的 finish_reason
 * @param {Array} input.toolCalls 本轮工具调用
 * @param {object|null|undefined} input.usage 本轮 token 用量
 * @param {number} input.maxOutputTokens 当前档位输出上限；0 = 未知
 * @param {number} [input.ratio] 自定义触顶比例，默认 0.98
 * @returns {boolean}
 */
function looksTruncatedByUsage({
  finishReason, toolCalls, usage, maxOutputTokens, ratio = DEFAULT_RATIO,
} = {}) {
  // 上游已明确报截断：不属于兜底场景，交由既有逻辑处理
  if (finishReason === 'length' || finishReason === 'max_tokens') return false;
  // 策略拦截与显式工具调用结束都不改写
  if (finishReason === 'content_filter' || finishReason === 'tool_calls') return false;
  // 有工具调用不改写：残缺参数二次拼接风险高
  if (Array.isArray(toolCalls) && toolCalls.length > 0) return false;
  const cap = Number(maxOutputTokens);
  if (!Number.isFinite(cap) || cap <= 0) return false;
  const completed = completionTokensOf(usage);
  if (completed <= 0) return false;
  const r = Number(ratio);
  const threshold = cap * (Number.isFinite(r) && r > 0 ? r : DEFAULT_RATIO);
  return completed >= threshold;
}

/**
 * 返回可能已被改写的 finishReason。
 * @param {object} input 同 looksTruncatedByUsage
 * @returns {string|null} 命中时返回 'length'，否则返回原 finishReason
 */
function maybeTruncatedFinish(input) {
  if (looksTruncatedByUsage(input)) return 'length';
  return input && input.finishReason ? input.finishReason : null;
}

module.exports = {
  DEFAULT_RATIO,
  completionTokensOf,
  outputCapOf,
  looksTruncatedByUsage,
  maybeTruncatedFinish,
};
