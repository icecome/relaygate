'use strict';
/**
 * scripts/verify/trae/verify-cooling-attribution.js — 冷却归因：上游限流 vs 本地拦截。
 *
 * 回答一个问题：池里那些 coolUntil 未到的账号，究竟是上游 Trae 真的在限流他们，
 * 还是本项目 pick() 主动判冷却/节流。
 *
 * 方法：**绕开账号池**，直接用账号自己的 token 打一次 llm_utils_chat。
 *   - 上游回 200       => 账号在上游是健康的，本地 coolUntil 是本地自造的事实
 *   - 上游回 3004/4011 => 真实上游限流，本地冷却时长只是估算（Trae 不发 Retry-After）
 *   - 上游回 402/1005  => 额度耗尽，不是限流
 *   - 网络/超时        => 不可判定，标注出来而不是当成健康
 *
 * 为什么不用 src/upstream/client.js#llmUtilsChat：它内部走 retryWithBackoff，
 * 3004 会被重试（maxAttempt=1 仍会多打一次），且不暴露原始状态码与业务码。
 * 归因要求「单发、零重试、原样留证」。
 *
 * 用法：
 *   node scripts/verify/trae/verify-cooling-attribution.js
 *   node scripts/verify/trae/verify-cooling-attribution.js --model glm-5.3-flash
 *   node scripts/verify/trae/verify-cooling-attribution.js --all      # 含未冷却账号做对照
 *   node scripts/verify/trae/verify-cooling-attribution.js --dry      # 只读本地状态，不打上游
 *
 * 注意：每次运行会给每个账号真实消耗 1 次极小请求（prompt 约 10 token）。
 * 冷却中的账号被上游限流时，这一发不计费也不消耗额度；健康的账号会消耗极少量积分。
 */
const path = require('path');
process.env.LOGS_DIR = process.env.LOGS_DIR || path.join(__dirname, '..', '..', '..', 'logs');

const store = require('../../../src/credentials/store');
const auth = require('../../../src/auth');
const headersLib = require('../../../src/lib/headers');
const variant = require('../../../src/platform/variant');
const config = require('../../../src/config');
const pool = require('../../../src/credentials/pool');

const TRAE = variant.variantOf(variant.TRAE);
const CHAT_PATH = config.upstreamChatPath || TRAE.paths.chat;

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
const MODEL = opt('model', 'glm-5.3-flash');
const INCLUDE_ALL = argv.includes('--all');
const DRY = argv.includes('--dry');

/** 解析上游回包里的业务码（Trae 是 4 位，如 3004/4011/4001/1005）。 */
function extractCode(text) {
  try {
    const j = JSON.parse(text);
    const c = j && (j.code ?? j.error_code
      ?? (j.error && j.error.code) ?? (j.data && j.data.code));
    if (c != null && !Number.isNaN(Number(c))) return Number(c);
  } catch { /* 非 JSON */ }
  const m = String(text || '').match(/"code"\s*:\s*(\d{4,9})/);
  return m ? Number(m[1]) : null;
}

function truncate(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/**
 * 分类上游结论。
 * @returns {{verdict:string, upstreamLimited:boolean|null, note:string}}
 */
function classify(httpStatus, code, text) {
  if (httpStatus === 200) {
    return { verdict: 'UPSTREAM_OK', upstreamLimited: false, note: '上游正常接受，本地冷却为自造事实' };
  }
  if (code === 3004 || code === 4011 || httpStatus === 429) {
    return { verdict: 'UPSTREAM_RATE_LIMITED', upstreamLimited: true, note: '真实上游限流' };
  }
  if (code === 6004) {
    return { verdict: 'UPSTREAM_MODEL_RATE_LIMITED', upstreamLimited: true, note: '上游模型级频控（非账号级）' };
  }
  if (code === 1005 || httpStatus === 402 || /PlanLimit|积分已耗尽|余额不足/i.test(text)) {
    return { verdict: 'UPSTREAM_QUOTA', upstreamLimited: false, note: '额度耗尽，不是限流' };
  }
  if (code === 4001) {
    // 注意：4001 有两个来源。请求体格式错时上游也回 4001，那种情况不代表账号状态，
    // 故这里用文案区分「账号/模型不可用」与「请求被解析拒绝」。
    if (/cannot unmarshal|bad request/i.test(text)) {
      return { verdict: 'PROBE_BAD_REQUEST', upstreamLimited: null, note: '探测请求体被上游拒收，不代表账号状态' };
    }
    return { verdict: 'UPSTREAM_MODEL_UNAVAILABLE', upstreamLimited: null, note: '模型不可用，与限流无关' };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return { verdict: 'UPSTREAM_AUTH', upstreamLimited: null, note: '鉴权失败，需重新导入凭据' };
  }
  return { verdict: 'UPSTREAM_OTHER', upstreamLimited: null, note: `其他错误 ${httpStatus}` };
}

/** 本地侧：为什么这个账号没被选中（与 pick() 同源的判据）。 */
function localReasons(a) {
  const now = Date.now();
  const r = [];
  const coolUntil = a.coolUntil ? new Date(a.coolUntil).getTime() : 0;
  if (coolUntil > now) r.push(`certCool:${Math.ceil((coolUntil - now) / 1000)}s`);
  const mc = a.modelCooldowns || {};
  for (const [m, iso] of Object.entries(mc)) {
    const t = new Date(iso).getTime();
    if (t > now) r.push(`modelCool[${m}]:${Math.ceil((t - now) / 1000)}s`);
  }
  if (!a.enabled) r.push('disabled');
  const gap = now - (a.lastPickedAt || 0);
  const pace = Number(config.ratePaceMs) > 0 ? Number(config.ratePaceMs) : 5000;
  if (gap < pace) r.push(`paceGap:${pace - gap}ms`);
  return r;
}

async function probeOne(a, model) {
  const full = store.get(a.id);
  const info = await auth.ensureAuth(a.id);
  const acct = { ...full, ...info };
  const host = (auth.getApiHost(acct) || '').replace(/\/$/, '');
  const url = `${host}${CHAT_PATH}`;
  const headers = auth.headersFor(acct, `attrib-${Date.now()}`, null);

  // 最小请求体：function 必需，stream=false 拿完整 JSON 便于读 code
  const body = {
    function: config.upstreamFunction || 'chat_v3',
    model,
    model_name: `${model}__dev`,
    config_name: model,
    // 上游 Go 结构体要求 content 是 []*LLMRawMessageContent，字符串会被 4001 拒收
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    stream: false,
    max_tokens: 8,
    prompt_max_tokens: 168000,
    mode: 'FunctionCall',
    ide_version: headersLib.getIdeVersion(),
    ide_version_code: headersLib.getIdeVersionCode(),
    app_id: process.env.TRAE_APP_ID || '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
    package_type: 'stable_cn',
    user_id: String(acct.userId || ''),
    device_id: (acct.devices && acct.devices.deviceId) || '',
    machine_id: (acct.devices && acct.devices.machineId) || '',
    conversation_id: `attrib-${Date.now()}`,
    session_id: `attrib-${Date.now()}`,
  };

  const t0 = Date.now();
  let resp;
  let text = '';
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    text = await resp.text();
  } catch (e) {
    return {
      url,
      httpStatus: null,
      code: null,
      verdict: 'NETWORK_FAIL',
      upstreamLimited: null,
      note: e && e.name === 'TimeoutError' ? '20s 超时' : `网络失败: ${e.message}`,
      latencyMs: Date.now() - t0,
      sample: '',
    };
  }
  const httpStatus = resp.status;
  const code = extractCode(text);
  const c = classify(httpStatus, code, text);
  return {
    url,
    httpStatus,
    code,
    ...c,
    latencyMs: Date.now() - t0,
    sample: truncate(text, 220),
  };
}

(async () => {
  const all = store.list().filter((a) => variant.isTrae(a.edition));
  const cooling = all.filter((a) => pool.inCooldown(a));
  const targets = INCLUDE_ALL ? all : cooling;

  console.log('=== 冷却归因 ===');
  console.log(`网关配置: host=${(process.env.TRAE_API_HOST || 'auto')} path=${CHAT_PATH} function=${config.upstreamFunction}`);
  console.log(`账号: trae 总数=${all.length} 本地判冷却=${cooling.length} 本次探测=${targets.length} 模型=${MODEL}${DRY ? ' [DRY 不打上游]' : ''}`);

  if (!targets.length) {
    console.log('没有账号处于本地冷却。用 --all 可以探测全部账号做对照。');
    return;
  }

  const rows = [];
  for (const a of targets) {
    const reasons = localReasons(a);
    let p = { verdict: DRY ? 'SKIPPED' : '-', httpStatus: null, code: null, upstreamLimited: null, note: '', sample: '', latencyMs: 0 };
    if (!DRY) {
      try {
        p = await probeOne(a, MODEL);
      } catch (e) {
        p = { verdict: 'PROBE_ERROR', httpStatus: null, code: null, upstreamLimited: null, note: e.message, sample: '', latencyMs: 0 };
      }
    }
    rows.push({ label: a.label || a.id, id: a.id, reasons, ...p });
    console.log([
      String(p.verdict).padEnd(30),
      String(a.label || a.id).padEnd(14),
      `http=${String(p.httpStatus ?? '-').padEnd(4)}`,
      `code=${String(p.code ?? '-').padEnd(5)}`,
      `本地=[${reasons.join(',') || '无'}]`,
    ].join(' '));
    if (p.sample) console.log(`   upstream: ${p.sample}`);
  }

  // 汇总：这是结论本身，不要靠人眼从上面几十行里推
  const tally = rows.reduce((m, r) => { m[r.verdict] = (m[r.verdict] || 0) + 1; return m; }, {});
  console.log('\n=== 汇总 ===');
  for (const [k, v] of Object.entries(tally)) console.log(`${k}: ${v}`);

  const upstreamLimited = rows.filter((r) => r.upstreamLimited === true).length;
  const upstreamOk = rows.filter((r) => r.upstreamLimited === false && r.verdict === 'UPSTREAM_OK').length;
  const unknown = rows.filter((r) => r.upstreamLimited == null && r.verdict !== 'SKIPPED').length;

  console.log('\n=== 判定 ===');
  if (upstreamOk > 0) {
    console.log(`${upstreamOk} 个「本地冷却中」的账号在上游是健康的 => 这些剩余时长是本地自造的，可以清冷却立即恢复。`);
  }
  if (upstreamLimited > 0) {
    console.log(`${upstreamLimited} 个账号上游仍在限流 => 真实上游限流，清冷却只会立刻撞回去。`);
  }
  if (unknown > 0) {
    console.log(`${unknown} 个不可判定（网络/鉴权/其他），见上方 upstream 原文。`);
  }
  console.log('\n清冷却命令（仅对 UPSTREAM_OK 的账号执行）：');
  console.log('  管理面: PATCH /v1/accounts/<id>  body={"coolUntil":null}');
  console.log('  或直接改库: UPDATE accounts SET cool_until=NULL, error_count=0, rate_streak=0 WHERE id=?;');
})().catch((e) => {
  console.error('归因脚本失败:', e);
  process.exitCode = 1;
});
