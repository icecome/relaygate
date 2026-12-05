'use strict';
/**
 * workbuddy/cat-trip.js — WorkBuddy 成长中心上游客户端。
 *
 * 真实上游（本机有效 token 实测确认，2026-09-24），base = https://www.workbuddy.cn：
 *   GET  /activity/growth/buddy/travel/status   → 旅行状态（idle/traveling/arrived）
 *   GET  /activity/growth/buddy/travel/config   → 可派地点目录（时长/奖励区间）
 *   POST /activity/growth/buddy/travel/depart   → 派猫出发（{location_id, duration_hours}）
 *   POST /activity/growth/buddy/travel/claim    → 领取到达奖励
 *   GET  /activity/growth/buddy/info            → 当前 Buddy 卡
 *   GET  /activity/growth/buddy/quota           → 能量与可开箱数
 *   POST /activity/growth/buddy/open            → 消耗能量开 Buddy 盲盒（{count, client_token}）
 *   GET  /activity/growth/tasks                 → 任务列表（code/status）
 *   POST /activity/growth/tasks/accept          → 接单（{task_codes:[], client_token}）
 *   POST /activity/growth/tasks/{code}/claim    → 任务领奖
 *   GET  /activity/growth/streak                → 连登 + 补登卡 + 兑换档位
 *   GET  /activity/growth/heatmap               → 一年热力墙（逐日 score + 今日状态）
 *   POST /activity/growth/makeup-cards/use      → 用补登卡（{target_date, client_token}）
 *   GET  /activity/growth/redeem/summary        → 兑换档位状态
 *   POST /activity/growth/redeem                → 兑换（{tier:"7d|14d|28d", client_token}）
 *   GET  /activity/growth/lottery/chances       → 抽奖次数
 *   POST /activity/growth/lottery/draw          → 抽奖（{client_token}）
 *
 * 关键语义（实测）：
 *   - travel.state 权威三态 idle|traveling|arrived；arrived 才有奖可领。
 *   - daily_limit_reached = 今日已派过（≠已领奖），不可当「已领」短路。
 *   - 写接口（depart/claim/redeem/draw/open/accept/makeup）多数需 client_token 幂等键。
 *   - 业务失败走 4xx + JSON 信封：400 invalid request / 403 天数不足 / 409 已兑换 / 400 无机会。
 * 认证：统一头（见 auth.js）+ X-Product-Code: workbuddy；带 /v2 与不带前缀实测均 200。
 */
const crypto = require('crypto');
const wbAuth = require('./auth');
const variant = require('../platform/variant');

const GROWTH_HOST = variant.variantOf(variant.WORKBUDDY).hosts.growth;
const GROWTH_BASE = GROWTH_HOST + '/activity/growth';
const PATH_STATUS = '/buddy/travel/status';
const PATH_CONFIG = '/buddy/travel/config';
const PATH_DEPART = '/buddy/travel/depart';
const PATH_CLAIM = '/buddy/travel/claim';
const PATH_BUDDY_INFO = '/buddy/info';
const PATH_BUDDY_QUOTA = '/buddy/quota';
const PATH_BUDDY_OPEN = '/buddy/open';
const PATH_TASKS = '/tasks';
const PATH_TASKS_ACCEPT = '/tasks/accept';
const PATH_STREAK = '/streak';
const PATH_HEATMAP = '/heatmap';
const PATH_MAKEUP_USE = '/makeup-cards/use';
const PATH_REDEEM_SUMMARY = '/redeem/summary';
const PATH_REDEEM = '/redeem';
const PATH_LOTTERY_CHANCES = '/lottery/chances';
const PATH_LOTTERY_DRAW = '/lottery/draw';

/**
 * 幂等键。
 *
 * 官方前端用 "u-<uuid>"，服务端据此去重：同一个 key 的重复写请求只生效一次。
 * 早期实现每次调用都新生成 uuid，等于没有幂等键——自动编排被重跑时
 * （调度补跑、重启后续跑、用户重复点「自动成长」）会以全新 key 再次提交，
 * 上游认不出这是同一次操作，可重复发奖的接口就会重复入账。
 *
 * 因此分两种来源：
 *   - **传 seed**（自动编排按「账号 + 本地日期」派生）：同一账号同一天内、
 *     跨进程重启都得到同一个 key，重跑天然幂等。所有这些动作上游本就是
 *     按日限次的，同一天重放不会让用户少拿东西。
 *   - **不传 seed**（用户在面板上手动点单次动作）：每次新的 uuid。用户点第二次
 *     是明确想再执行一次（如再抽一次奖），不能用同一个 key 把它去重掉。
 *
 * @param {string} scope 动作标识，保证同一天内不同动作拿到不同 key
 * @param {string} [seed] 账号 + 本地日期派生串；缺省时退化为随机 uuid
 */
function clientToken(scope, seed) {
  if (!seed) return 'u-' + crypto.randomUUID();
  const h = crypto.createHash('sha1').update(`${seed}|${scope}`).digest('hex');
  return 'u-' + h.slice(0, 32);
}

function growthHeaders(info) {
  return wbAuth.authHeaders(info, {
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'X-Product-Code': 'workbuddy',
    'Origin': GROWTH_HOST,
    'Referer': GROWTH_HOST + '/profile/growth-center',
  });
}

async function readJson(resp) {
  const text = await resp.text().catch(() => '');
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 保留原文 */ }
  return { status: resp.status, text, json };
}

/** 请求带 JSON body 的变体（POST depart 需要 Content-Type）。 */
function jsonHeaders(info) {
  return growthHeaders(info);
}

/**
 * 底层请求。`absolute:true` 时 path 直接当完整 URL 用（v2 任务中心不在 GROWTH_BASE 下，
 * 见 fetchTasksV2），其余情况拼在 GROWTH_BASE 之后。
 */
async function doReq(path, info, { method = 'GET', body, absolute = false } = {}) {
  const url = absolute ? path : GROWTH_BASE + path;
  const resp = await fetch(url, {
    method,
    headers: jsonHeaders(info),
    body: body != null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const { status, text, json } = await readJson(resp);
  // 401 才是登录态失效；403 在成长中心是业务语义（如连登天数不足），必须原样带出
  if (status === 401) {
    return { ok: false, reason: 'token 无效或已过期（HTTP 401）', http: 401, code: 401 };
  }
  if (!json) {
    return { ok: false, reason: '上游异常 HTTP ' + status + ' ' + text.slice(0, 120), http: status };
  }
  const code = json.code != null ? Number(json.code) : 0;
  const msg = json.msg || json.message || '';
  if (code !== 0) {
    return { ok: false, code, reason: msg || ('上游返回 code ' + code), msg, raw: json, http: status };
  }
  return { ok: true, code, data: (json.data && typeof json.data === 'object') ? json.data : {}, raw: json };
}

/** 归一化旅行状态（由 travel/status 的 data 字段）。 */
function normalizeStatus(d) {
  const location = d.location && typeof d.location === 'object'
    ? {
      id: d.location.id ?? null,
      code: d.location.code || null,
      name: d.location.name || null,
      duration_hours: d.location.duration_hours ?? null,
    }
    : null;
  return {
    state: d.state || 'idle',
    buddyId: d.buddy_id ?? null,
    recordId: d.record_id ?? null,
    location,
    departAt: d.depart_at || null,
    arriveAt: d.arrive_at || null,
    serverNow: d.server_now || null,
    letter: d.letter || null,
    useDeeplink: d.use_deeplink || '',
    dailyLimitReached: !!d.daily_limit_reached,
    durationHours: d.duration_hours ?? null,
    rewardCredit: d.reward_credit ?? null,
  };
}

/** 查询当前旅行状态（只读）。 */
async function fetchStatus(info) {
  const r = await doReq(PATH_STATUS, info, { method: 'GET' });
  if (!r.ok) return { ok: false, reason: r.reason, code: r.code, http: r.http, raw: r.raw };
  return { ok: true, ...normalizeStatus(r.data), raw: r.raw };
}

/** 拉取可派地点目录（只读）。 */
async function fetchConfig(info) {
  const r = await doReq(PATH_CONFIG, info, { method: 'GET' });
  if (!r.ok) return { ok: false, reason: r.reason, code: r.code, http: r.http, raw: r.raw };
  const locations = Array.isArray(r.data.locations) ? r.data.locations.map((l) => ({
    id: l.id,
    code: l.code || null,
    name: l.name || null,
    durationHoursMin: l.duration_hours_min ?? null,
    durationHoursMax: l.duration_hours_max ?? null,
    rewardCreditMin: l.reward_credit_min ?? null,
    rewardCreditMax: l.reward_credit_max ?? null,
  })) : [];
  return { ok: true, locations, serverNow: r.data.server_now ?? null, raw: r.raw };
}

/**
 * 派猫出发。body {location_id, duration_hours}。
 * 地点/时长决定奖励（reward_credit）；有每日次数上限。
 */
async function depart(info, body) {
  const locationId = Number(body.location_id);
  const durationHours = Number(body.duration_hours);
  if (!Number.isFinite(locationId) || locationId <= 0) {
    return { ok: false, reason: 'location_id required（先调 config 拿到地点 id）', code: 400 };
  }
  if (!Number.isFinite(durationHours) || durationHours <= 0) {
    return { ok: false, reason: 'duration_hours required 且 > 0', code: 400 };
  }
  const r = await doReq(PATH_DEPART, info, { method: 'POST', body: { location_id: locationId, duration_hours: durationHours } });
  if (!r.ok) {
    if (r.code === 400 && /already traveling/i.test(r.reason)) return { ok: false, code: 400, result: 'already_traveling', reason: r.reason, raw: r.raw };
    if (r.code === 400 && /daily limit reached/i.test(r.reason)) return { ok: false, code: 400, result: 'daily_limit', reason: r.reason, raw: r.raw };
    return { ok: false, code: r.code, reason: r.reason, raw: r.raw };
  }
  return { ok: true, result: 'departed', ...normalizeStatus(r.data), raw: r.raw };
}

/** 领取到达奖励（确认动作）。 */
async function claimTravelReward(info) {
  const resp = await fetch(GROWTH_BASE + PATH_CLAIM, {
    method: 'POST',
    headers: jsonHeaders(info),
    body: '{}',
    signal: AbortSignal.timeout(15000),
  });
  const { status, text, json } = await readJson(resp);

  if (status === 401) {
    return { ok: false, reason: 'token 无效或已过期（HTTP 401）', http: 401, code: 401 };
  }
  if (!json) {
    return { ok: false, reason: '上游异常 HTTP ' + status + ' ' + text.slice(0, 120), http: status };
  }
  const code = json.code != null ? Number(json.code) : 0;
  const msg = json.msg || json.message || '';
  const d = (json.data && typeof json.data === 'object') ? json.data : {};

  if (code === 0) {
    return {
      ok: true,
      code,
      state: d.state || null,
      recordId: d.record_id ?? null,
      rewardCredit: d.reward_credit ?? null,
      letter: d.letter && typeof d.letter === 'object' ? d.letter : null,
      raw: json,
      http: status,
    };
  }
  if (code === 400 && /not arrived yet/i.test(msg)) {
    return { ok: false, code, result: 'not_arrived', reason: msg, raw: json };
  }
  if (code === 400 && /no unclaimed travel/i.test(msg)) {
    return { ok: false, code, result: 'no_unclaimed', reason: msg, raw: json };
  }
  return { ok: false, code, result: 'error', reason: msg || ('上游返回 code ' + code + ' / HTTP ' + status), raw: json };
}

// Buddy 卡 / 能量盲盒

/** 当前 Buddy 卡（只读）。 */
async function fetchBuddyInfo(info) {
  const r = await doReq(PATH_BUDDY_INFO, info, { method: 'GET' });
  if (!r.ok) return { ok: false, reason: r.reason, code: r.code };
  const b = r.data.buddy && typeof r.data.buddy === 'object' ? r.data.buddy : {};
  return {
    ok: true,
    name: b.name || null,
    rarity: b.rarity || null,
    personality: b.personality || null,
    soulDesc: b.soul_desc || null,
    instanceId: b.instance_id ?? null,
    baseStaticUrl: b.base_static_url || null,
    pollIntervalSeconds: r.data.poll_interval_seconds ?? null,
  };
}

/** 能量与可开箱数（只读）。 */
async function fetchBuddyQuota(info) {
  const r = await doReq(PATH_BUDDY_QUOTA, info, { method: 'GET' });
  if (!r.ok) return { ok: false, reason: r.reason, code: r.code };
  return {
    ok: true,
    balance: r.data.balance ?? null,
    affordable: r.data.affordable ?? 0,
    costPerOpen: r.data.cost_per_open ?? null,
    maxOpenCount: r.data.max_open_count ?? null,
  };
}

/** 消耗能量开 Buddy 盲盒（写；需 client_token）。 */
async function openBuddyBox(info, count = 1, opts = {}) {
  const n = Number(count) > 0 ? Math.floor(Number(count)) : 1;
  const r = await doReq(PATH_BUDDY_OPEN, info, { method: 'POST', body: { count: n, client_token: clientToken('buddy-open', opts.seed) } });
  if (!r.ok) return { ok: false, code: r.code, reason: r.reason };
  const results = Array.isArray(r.data.results) ? r.data.results : [];
  const names = results.map((x) => {
    const inst = x && x.instance ? x.instance : {};
    return inst.name || x.name || null;
  }).filter(Boolean);
  return { ok: true, count: r.data.count ?? n, results, names };
}

// 任务

/** 任务列表（只读）。status: available|accepted|completed|claimed…
 *
 * ⚠️ 这是 **v1** 端点（`/activity/growth/tasks`），只回 5 个新手徽章任务，
 * 字段仅 {code,title,status,level_name}；accept/claim 写链路依赖它的 `code`，
 * 因此**不要改这个函数**。要看「任务中心」的完整进度（accept_status/progress/
 * reward_credit/valid_end），用下方 fetchTasksV2。 */
async function fetchTasks(info) {
  const r = await doReq(PATH_TASKS, info, { method: 'GET' });
  if (!r.ok) return { ok: false, reason: r.reason, code: r.code };
  const tasks = Array.isArray(r.data.tasks) ? r.data.tasks.map((t) => ({
    code: t.code || null,
    title: t.title || null,
    status: t.status || null,
    levelName: t.level_name || null,
  })) : [];
  return { ok: true, tasks };
}

/**
 * 任务中心完整任务列表（只读，**v2**）。
 *
 * 与 v1 的区别（2026-10-30 探针实证，见 scripts/probes/probe-growth-plan-v2.js）：
 *   v1 `/activity/growth/tasks`         → 5 个新手徽章，无进度/无奖励字段
 *   v2 `/v2/activity/growth/tasks`      → 任务中心页真实数据，带 accept_status /
 *                                          progress{current,target} / reward_credit /
 *                                          reward_energy / valid_end / description
 *
 * 返回**上游原始形状**（不做归一），归一化交给调用方：
 * 成长每日汇总需要 task_code/reward_*，而 accept/claim 仍走 v1 的 code ——
 * 两套字段名不同，在各自消费点处理才不会串。
 *
 * v2 不可用（老客户端/灰度未开）时回退 v1，并把 v2 的失败原因带出供上层标注。
 */
async function fetchTasksV2(info) {
  const r = await doReq(GROWTH_HOST + '/v2/activity/growth/tasks', info, { method: 'GET', absolute: true });
  if (!r.ok) {
    return { ok: false, reason: r.reason, code: r.code, http: r.http, source: 'v2' };
  }
  const tasks = Array.isArray(r.data.tasks) ? r.data.tasks : [];
  return { ok: true, tasks, source: 'v2' };
}

/**
 * 任务中心任务（优先 v2，失败回退 v1 并标记 source）。
 * 供只读汇总使用；写链路（accept/claim）仍用 fetchTasks 的 v1 code。
 */
async function fetchTasksForProgress(info) {
  const v2 = await fetchTasksV2(info).catch((e) => ({ ok: false, reason: e.message, source: 'v2' }));
  if (v2.ok) return v2;
  const v1 = await fetchTasks(info).catch((e) => ({ ok: false, reason: e.message, source: 'v1' }));
  if (v1.ok) {
    // v1 字段与 v2 不同名：把 code/status 映射成 progress 需要的键，
    // 让归一化只有一套读法（v1 无进度与奖励，对应字段缺省为 0/null，不伪造）。
    const tasks = v1.tasks.map((t) => ({
      task_code: t.code,
      title: t.title,
      accept_status: t.status,
      description: null,
      valid_end: null,
      reward_credit: null,
      reward_energy: null,
      progress: null,
    }));
    return { ok: true, tasks, source: 'v1', v2Error: v2.reason || null };
  }
  return { ok: false, reason: v2.reason || v1.reason, source: 'none', v2Error: v2.reason || null };
}

/** 批量接单（写；{task_codes:[], client_token}）。 */
async function acceptTasks(info, codes, opts = {}) {
  const list = Array.isArray(codes) ? codes.filter(Boolean).slice(0, 20) : [];
  if (!list.length) return { ok: false, reason: 'task_codes required', code: 400 };
  const r = await doReq(PATH_TASKS_ACCEPT, info, { method: 'POST', body: { task_codes: list, client_token: clientToken('tasks-accept', opts.seed) } });
  if (!r.ok) return { ok: false, code: r.code, reason: r.reason };
  const results = Array.isArray(r.data.results) ? r.data.results : [];
  return { ok: true, results };
}

/** 单任务领奖（写；路径带 code，body 空）。 */
async function claimTask(info, code) {
  const c = String(code || '').trim();
  if (!c) return { ok: false, reason: 'task code required', code: 400 };
  const r = await doReq('/tasks/' + encodeURIComponent(c) + '/claim', info, { method: 'POST', body: {} });
  if (!r.ok) {
    if (r.code === 400 && /already|已领/i.test(r.reason)) return { ok: false, code: 400, result: 'already_claimed', reason: r.reason };
    return { ok: false, code: r.code, result: 'error', reason: r.reason };
  }
  return {
    ok: true,
    alreadyClaimed: r.data.already_claimed === true,
    credit: r.data.credit ?? null,
    energy: r.data.energy ?? null,
  };
}

// 连登 / 补登 / 兑换

/** 连登状态 + 补登卡 + 兑换档位（只读）。 */
async function fetchStreak(info) {
  const r = await doReq(PATH_STREAK, info, { method: 'GET' });
  if (!r.ok) return { ok: false, reason: r.reason, code: r.code };
  const s = r.data.streak && typeof r.data.streak === 'object' ? r.data.streak : {};
  const cards = r.data.makeup_cards;
  const cardBalance = typeof cards === 'object' && cards ? cards.balance : cards;
  const rs = r.data.redemption_status && typeof r.data.redemption_status === 'object' ? r.data.redemption_status : {};
  return {
    ok: true,
    days: s.days ?? null,
    monthTotalDays: s.month_total_days ?? null,
    nextTier: s.next_tier || null,
    nextTierRemaining: s.next_tier_remaining ?? null,
    makeupDates: Array.isArray(s.makeup_dates) ? s.makeup_dates : [],
    makeupCards: cardBalance ?? 0,
    tiers: Array.isArray(rs.tiers) ? rs.tiers : [],
  };
}

/**
 * 热力墙（只读）：逐日 score 与今日状态。
 * data.cells 为约一年（365 天）的 {date, score, has_new_buddy}，date 按上游
 * 时区（Asia/Shanghai）本地日；today = {date, score, is_active, status_text}。
 * score > 0 即该日活跃（点亮）；0 分日就是断登日——这是补登候选的权威来源
 * （/streak 的 makeup_dates 不可靠，见 useMakeupCard 注释）。
 */
async function fetchHeatmap(info) {
  const r = await doReq(PATH_HEATMAP, info, { method: 'GET' });
  if (!r.ok) return { ok: false, reason: r.reason, code: r.code };
  const cells = Array.isArray(r.data.cells) ? r.data.cells : [];
  return {
    ok: true,
    cells: cells.map((c) => ({
      date: c.date || null,
      score: Number(c.score) || 0,
      hasNewBuddy: c.has_new_buddy === true,
    })),
    today: r.data.today && typeof r.data.today === 'object'
      ? {
        date: r.data.today.date || null,
        score: Number(r.data.today.score) || 0,
        isActive: !!r.data.today.is_active,
        // 上游的档位文案（如「今日已活跃，继续点亮成长热力墙」）。
        // 轮换页「说明」列直接展示它，与 score 派生的 level 拼在一起。
        statusText: r.data.today.status_text || '',
      }
      : null,
    updatedAt: r.data.updated_at || null,
  };
}

/**
 * 使用补登卡（写；{target_date, client_token}）。
 * /streak 的 makeup_dates 偶尔会列出实际已签到的日期（与 heatmap 不一致），
 * 上游以 400 "date is not broken" 拒绝——属业务常态，非失败。
 *
 * ⚠️ 候选日**不要**只取 makeup_dates（2026-10-30 实测）：
 *   - 补登成功后该日期仍留在列表里（已补的也列出来，无法据此判断还剩哪些真缺口）；
 *   - 真正断登的孤立日期反而不在列表里，导致有卡却「无处可用」。
 * 权威来源是 fetchHeatmap() 的 0 分日期；且 28 天档位按**连续**登录天数判定，
 * 补孤立断登日只增加 month_total_days、不延长连登段，等于浪费卡。
 * 详见 jobs/growth-auto.js 的 makeupCandidateDates()。
 */
async function useMakeupCard(info, targetDate, opts = {}) {
  const d = String(targetDate || '').trim();
  if (!d) return { ok: false, reason: 'target_date required', code: 400 };
  const r = await doReq(PATH_MAKEUP_USE, info, { method: 'POST', body: { target_date: d, client_token: clientToken('makeup', opts.seed) } });
  if (!r.ok) {
    if (r.code === 400 && /not broken|no makeup needed/i.test(r.reason || '')) {
      return { ok: false, code: 400, result: 'not_broken', reason: r.reason };
    }
    return { ok: false, code: r.code, result: 'error', reason: r.reason };
  }
  const cards = r.data.makeup_cards;
  const left = typeof cards === 'object' && cards ? cards.balance : cards;
  return { ok: true, date: d, cardsLeft: left ?? null };
}

/** 兑换档位状态（只读）。 */
async function fetchRedeemSummary(info) {
  const r = await doReq(PATH_REDEEM_SUMMARY, info, { method: 'GET' });
  if (!r.ok) return { ok: false, reason: r.reason, code: r.code };
  const d = r.data;
  return {
    ok: true,
    tiers: [
      { tier: '7d', status: d.starter_status || null },
      { tier: '14d', status: d.advanced_status || null },
      { tier: '28d', status: d.legendary_status || null },
    ],
    remainingDays: d.remaining_days ?? null,
  };
}

/**
 * 兑换连登奖励（写）。tier 必须是档位标识 "7d"/"14d"/"28d"，
 * 传天数或档位名会 400。403 = 连登天数不足（业务常态，不算失败）。
 */
async function redeemTier(info, tier, opts = {}) {
  const t = String(tier || '').trim();
  if (!['7d', '14d', '28d'].includes(t)) {
    return { ok: false, reason: 'tier must be one of 7d/14d/28d', code: 400 };
  }
  const r = await doReq(PATH_REDEEM, info, { method: 'POST', body: { tier: t, client_token: clientToken('redeem', opts.seed) } });
  if (!r.ok) {
    if (r.code === 403) return { ok: false, code: 403, result: 'tier_locked', reason: r.reason };
    if (r.code === 409) return { ok: false, code: 409, result: 'already_redeemed', reason: r.reason };
    return { ok: false, code: r.code, result: 'error', reason: r.reason };
  }
  return {
    ok: true,
    tier: t,
    credit: r.data.credit_granted ?? null,
    energy: r.data.energy_granted ?? null,
  };
}

// 抽奖

/** 抽奖次数（只读）。 */
async function fetchLotteryChances(info) {
  const r = await doReq(PATH_LOTTERY_CHANCES, info, { method: 'GET' });
  if (!r.ok) return { ok: false, reason: r.reason, code: r.code };
  return { ok: true, balance: r.data.balance ?? 0 };
}

/** 抽奖（写；{client_token}）。 */
async function drawLottery(info, opts = {}) {
  const r = await doReq(PATH_LOTTERY_DRAW, info, { method: 'POST', body: { client_token: clientToken('lottery-draw', opts.seed) } });
  if (!r.ok) {
    if (r.code === 400 && /chance/i.test(r.reason)) return { ok: false, code: 400, result: 'no_chance', reason: r.reason };
    return { ok: false, code: r.code, result: 'error', reason: r.reason };
  }
  const prize = r.data.prize_name || r.data.prize || null;
  return {
    ok: true,
    prize: typeof prize === 'string' ? prize : (prize == null ? null : String(prize)),
    needAddress: r.data.need_address === true || r.data.require_address === true,
  };
}

module.exports = {
  fetchStatus,
  fetchConfig,
  depart,
  claimTravelReward,
  fetchBuddyInfo,
  fetchBuddyQuota,
  openBuddyBox,
  fetchTasks,
  fetchTasksV2,
  fetchTasksForProgress,
  acceptTasks,
  claimTask,
  fetchStreak,
  fetchHeatmap,
  useMakeupCard,
  fetchRedeemSummary,
  redeemTier,
  fetchLotteryChances,
  drawLottery,
  clientToken,
  GROWTH_HOST,
  GROWTH_BASE,
  PATH_STATUS,
  PATH_CONFIG,
  PATH_DEPART,
  PATH_CLAIM,
};