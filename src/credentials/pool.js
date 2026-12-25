'use strict';
/**
 * credentials/pool.js — 账号池：积分优先调度、分级冷却、在途租约、签到解冻。
 * pick()：过滤 enabled / coolUntil / 模型级冷却 / 余额低于阈值；least_balance 余额高优先
 * （对照 trae2api-web / Sliverkiss）；round_robin 按 errorCount → lastPickedAt；
 * 排除 maxInFlight 满员账号与 100ms 防撞间隔。
 * record()：ok 清 errorCount、余额高于阈值可解冻；auth 短冷却；quota(402) 硬冷却到次日 04:00；
 * rate_limit 优先用上游恢复时刻否则指数退避、带 model 时只冷 (账号, 模型)；
 * model 为 6004 类模型级冷却、不冷却整号；5xx 计数熔断。
 * run()：租约 acquire/release；auth/quota 换号。
 */
const store = require('./store');
const { classifyError, parseRateLimitReset } = require('../upstream/errors');
const { summarizeExpiry, summarizeFefo, roundCredits } = require('./credits');
const config = require('../config');
const { notify } = require('../notify');
const variant = require('../platform/variant');

const COOL_AUTH_MS = 10 * 60 * 1000;
const COOL_5XX_MS = 5 * 60 * 1000;
const COOL_THRESHOLD = 5;
const MAX_ERROR_COUNT = 50;
const WAIT_CAPACITY_PROBE_MS = 200; // 在途满时的探测步长（无法精确预测完成时刻）

/**
 * 等号最长等待时长。
 *
 * 默认 30s，可用 `POOL_WAIT_TIMEOUT_MS` 覆盖。之所以要能调：滚动窗口
 * （`RATE_WINDOW_MS`）打满时，等待时长可能逼近窗口长度本身，而默认窗口也是
 * 30s —— 两者相等意味着「窗口刚被打满的那一瞬间来的请求，必然等不到释放」。
 * 想放宽背压容忍度就把它调到大于 `RATE_WINDOW_MS`。
 */
function waitTimeoutMs() {
  const n = Number(process.env.POOL_WAIT_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 30_000;
}

/** 模型级冷却的指数退避基数与封顶（6004 类：上游未给恢复时刻时用）。 */
const MODEL_COOL_BASE_MS = 60 * 1000;
const MODEL_COOL_MAX_MS = 6 * 60 * 60 * 1000;

/** 进程内在途计数（不持久化）。 */
const inFlight = new Map();

/** 每账号近窗内的请求起点时间戳（内存，用于滚动窗口槽位上限）。 */
const recentStart = new Map();

/**
 * FIFO 等待队列：账号满载或节流时请求在此排队，由 release() 驱动唤醒。
 * 队列长度即并发连接堆积量，受 maxWaiters() 限制，超出直接拒绝（429），
 * 避免高并发下连接无限堆积压垮进程。
 */
const waiters = [];
let waitSeq = 0;

let _enabledCount = 1;
let _enabledCountAt = 0;

/** 排队上限：默认取「账号并发上限 × 倍数」，保证有界且随池规模伸缩。 */
function maxWaiters() {
  const n = Number(process.env.POOL_MAX_WAITERS);
  if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
  // 缓存账号数：避免每次入队都全表扫描（list() 含逐行解密）
  const now = Date.now();
  if (now - _enabledCountAt > 5000) {
    _enabledCount = store.list().filter((a) => a.enabled).length || 1;
    _enabledCountAt = now;
  }
  return Math.max(8, _enabledCount * maxInFlight() * 4);
}

/** 当前排队长度（调度状态观测用）。 */
function waiterCount() {
  return waiters.length;
}

/**
 * 入队等待。返回 Promise：
 * - 被唤醒 → resolve('ready')，调用方需自行重新 pick
 * - 超时   → resolve('timeout')
 * - 队满   → reject(QueueFullError)
 */
function enqueueWaiter(opts) {
  if (waiters.length >= maxWaiters()) {
    const e = new Error(`pool wait queue full (${waiters.length}/${maxWaiters()})`);
    e.code = 'POOL_QUEUE_FULL';
    e.status = 429;
    return Promise.reject(e);
  }
  return new Promise((resolve) => {
    const id = ++waitSeq;
    // 不 unref：超时是排队者的最后放行路径，被 unref 会在进程空闲时永久悬挂
    const timer = setTimeout(() => {
      removeWaiter(id);
      resolve({ reason: 'timeout' });
    }, waitTimeoutMs());
    waiters.push({ id, opts, resolve, timer, enqueuedAt: Date.now() });
    /*
     * 入队即安排唤醒。
     *
     * 这是**纯时间型阻塞的唯一放行路径**。wakeWaiters() 的三个入口
     * （release / record('ok') / unfreezeIfHealthy）全是事件驱动：账号完成一次
     * 请求、或某个账号被解冻。当整池被滚动窗口占满（RATE_WINDOW_MAX 打满）
     * 而此刻**没有任何在途请求**时，这三条路径一条都不会触发 —— 池里没有
     * 回调，窗口到期也不产生事件，于是等待者只能睡满等待超时（默认 30s）被判池空。
     *
     * 2026-12-07 实测：02:26:24.879 两个请求入队，当时在途 0、8 个 WorkBuddy
     * 账号全部 2/2，最早槽位 0.55 秒后释放，请求却等了 30.01 秒拿 429。
     * 历史同形态：11-10 / 11-20 / 11-24 / 11-25 / 12-02 / 12-03 共 26 次（不含今日 2 次），
     * 时长全部是 30s 整 —— 走的都是这条等待超时，不是上游限流。
     */
    scheduleWake();
  });
}

function removeWaiter(id) {
  const i = waiters.findIndex((w) => w.id === id);
  if (i === -1) return null;
  const [w] = waiters.splice(i, 1);
  clearTimeout(w.timer);
  return w;
}

/**
 * 唤醒队首等待者（FIFO，避免饥饿）。
 * 只唤醒当前确实可能拿到号的请求；队首条件不满足则停止，
 * 保持顺序语义，防止后到者插队。取不到号时按下一个最早可用时刻
 * 安排精确定时唤醒，避免空转。
 */
function wakeWaiters() {
  let woken = 0;
  while (waiters.length) {
    const head = waiters[0];
    if (!couldPick(head.opts)) break;
    removeWaiter(head.id);
    head.resolve({ reason: 'ready' });
    woken++;
  }
  /*
   * 只要队列里还有人，就必须留下一次定时唤醒 —— 不论本轮唤醒了几个。
   *
   * 原条件是 `woken === 0`，漏掉「唤醒了一部分、剩下的等的是时间型约束」这一档：
   * 比如 2 个等待者、1 个账号解冻，队首被唤醒后队尾仍在等冷却到期或滚动窗口，
   * 而此时池里已没有在途请求可以再触发 release()，队尾就睡满 30s 被判池空。
   * 时间型阻塞不产生事件，定时器是唯一兜底。
   */
  if (waiters.length) scheduleWake();
  return woken;
}

/**
 * 判断该请求此刻是否可能取到号（与 pick() 相同的完整过滤条件）。
 * 口径必须与 pick() 一致，避免唤醒后却拿不到号的空转。
 */
function couldPick(opts = {}) {
  return pickCandidate(opts) !== null;
}

/**
 * 返回最早可能取到号的账号（无副作用），过滤条件与 pick() 一致。
 */
function pickCandidate(opts = {}) {
  const now = Date.now();
  const exclude = new Set(opts.exclude || []);
  return store.list().find((a) =>
    a.enabled
    && !inCooldown(a)
    && !modelCooling(a, opts.model)
    && balanceOk(a)
    && groupOk(a)
    && editionOk(a, opts.edition)
    && hasCapacity(a)
    && !exclude.has(a.id)
    && now - (a.lastPickedAt || 0) >= minPickGapMs()
    && recentCount(a.id) < rateWindowMax()) || null;
}

/**
 * 计算距离最早可能有号还有多少毫秒。
 * 遍历所有账号，对容量、节流、窗口、冷却约束取各自解除时刻的最小值。
 */
function nextAvailableIn(opts = {}) {
  const now = Date.now();
  const exclude = new Set(opts.exclude || []);
  let best = Infinity;
  for (const a of store.list()) {
    if (!a.enabled || balanceOk(a) === false || !groupOk(a) || !editionOk(a, opts.edition) || exclude.has(a.id)) continue;
    if (modelCooling(a, opts.model)) {
      // 模型级冷却可精确计算解除时刻
      const until = modelCooldownMap(a)[String(opts.model)];
      const t = until ? new Date(until).getTime() - now : 0;
      if (t > 0) best = Math.min(best, Math.max(0, t));
      continue;
    }
    let wait = 0;
    // 冷却
    if (a.coolUntil) wait = Math.max(wait, new Date(a.coolUntil).getTime() - now);
    // 容量：在途满则需等待任一请求完成，完成时刻无法精确预测，用一个探测步长
    if (!hasCapacity(a)) wait = Math.max(wait, WAIT_CAPACITY_PROBE_MS);
    // 出站节流
    wait = Math.max(wait, minPickGapMs() - (now - (a.lastPickedAt || 0)));
    // 滚动窗口
    const starts = recentStart.get(a.id) || [];
    const w = rateWindowMs();
    const inWindow = starts.filter((t) => now - t < w);
    if (inWindow.length >= rateWindowMax()) {
      const oldest = Math.min(...inWindow);
      wait = Math.max(wait, w - (now - oldest));
    }
    if (wait < best) best = wait;
  }
  if (!Number.isFinite(best)) return null; // 无账号可救
  return Math.max(0, best);
}

let _wakeTimer = null;
let _wakeTimerFor = null; // 该定时器服务的队首 id

/**
 * 安排一次精确定时唤醒（去重，多个等待者共用一个定时器）。
 *
 * 去重键是**队首 id**，不只是「有没有定时器」：队首变化时，旧定时器瞄准的是
 * 前一个等待者的约束解除时刻，可能比新队首需要的时间晚得多（例如旧队首等 10s
 * 冷却，新队首只需 1s）。只判 `_wakeTimer` 非空会把新队首拖到旧时刻。
 */
function scheduleWake() {
  if (!waiters.length) return;
  const head = waiters[0];
  if (_wakeTimer && _wakeTimerFor === head.id) return; // 已为该队首排过
  const delay = nextAvailableIn(head.opts);
  if (delay === null) return; // 无账号可救，交由等待者超时处理
  if (_wakeTimer) {
    clearTimeout(_wakeTimer);
    _wakeTimer = null;
  }
  _wakeTimerFor = head.id;
  // 不 unref：唤醒定时器是排队者的唯一放行路径，被 unref 会在进程空闲时丢失
  _wakeTimer = setTimeout(() => {
    _wakeTimer = null;
    _wakeTimerFor = null;
    if (waiters.length) wakeWaiters();
  }, Math.min(Math.max(delay, 0) + 5, waitTimeoutMs()));
}

/** 队列快照（诊断 / 压测观测用）。 */
function waiterSnapshot() {
  const now = Date.now();
  return {
    count: waiters.length,
    limit: maxWaiters(),
    // 队首等待时长（ms），用于判断背压是否成为瓶颈
    headWaitMs: waiters.length ? now - waiters[0].enqueuedAt : 0,
    oldestWaitMs: waiters.length ? now - Math.min(...waiters.map((w) => w.enqueuedAt)) : 0,
  };
}

function maxInFlight() {
  const n = Number(config.maxInFlightPerAccount);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 2;
}

/** 同账号两次请求开始的最小间隔（出站节流，防 3004）。 */
function minPickGapMs() {
  const n = Number(config.ratePaceMs);
  return Number.isFinite(n) && n > 0 ? n : 5000;
}

/** rate_limit 后账号冷却基数。 */
function rateCooldownMs() {
  const n = Number(config.rateCooldownMs);
  return Number.isFinite(n) && n > 0 ? n : 20000;
}

/** rate_limit 指数退避封顶（连续 429 时按次数翻倍，到此为止）。 */
function rateCooldownMaxMs() {
  const n = Number(config.rateCooldownMaxMs);
  return Number.isFinite(n) && n > 0 ? n : 30 * 60 * 1000;
}

/**
 * 连续 rate_limit 的退避时长：基数 × 2^(连续次数-1)，封顶 maxMs。
 * @param {number} streak 当前账号连续 rate_limit 次数（≥1）
 */
function backoffMs(streak) {
  const s = Math.max(1, Math.trunc(streak) || 1);
  const capped = Math.min(s, 16); // 2^16 已远超封顶，防溢出与无意义计算
  return Math.min(rateCooldownMs() * Math.pow(2, capped - 1), rateCooldownMaxMs());
}

/** 滚动窗口长度。 */
function rateWindowMs() {
  const n = Number(config.rateWindowMs);
  return Number.isFinite(n) && n > 0 ? n : 30000;
}

/** 滚动窗口内单账号最大承载请求数。 */
function rateWindowMax() {
  const n = Number(config.rateWindowMax);
  return Number.isFinite(n) && n > 0 ? n : 2;
}

function pruneRecent() {
  const now = Date.now();
  const w = rateWindowMs();
  for (const [id, arr] of recentStart) {
    const kept = arr.filter((t) => now - t < w);
    if (kept.length) recentStart.set(id, kept);
    else recentStart.delete(id);
  }
}

/** 账号在滚动窗口内的当前请求数。 */
function recentCount(id) {
  pruneRecent();
  return (recentStart.get(id) || []).length;
}

/** 记录一次请求起点。 */
function markStart(id) {
  pruneRecent();
  const arr = recentStart.get(id) || [];
  arr.push(Date.now());
  recentStart.set(id, arr);
}

function strategy() {
  return config.poolStrategy === 'round_robin' ? 'round_robin' : 'least_balance';
}

function inCooldown(a) {
  if (!a.coolUntil) return false;
  return new Date(a.coolUntil).getTime() > Date.now();
}

/** 模型级冷却表（账号字段 modelCooldowns: { [model]: ISO }）。 */
function modelCooldownMap(a) {
  return a && a.modelCooldowns && typeof a.modelCooldowns === 'object' && !Array.isArray(a.modelCooldowns)
    ? a.modelCooldowns
    : {};
}

/** 该账号对指定模型是否处于冷却中。model 为空时只看整号冷却（此处只负责模型维度）。 */
function modelCooling(a, model) {
  if (!a || !model) return false;
  const until = modelCooldownMap(a)[String(model)];
  if (!until) return false;
  const t = new Date(until).getTime();
  if (!Number.isFinite(t)) return false;
  if (t <= Date.now()) return false; // 过期条目惰性清理（写入时顺带删除）
  return true;
}

/** 清理已过期的模型冷却条目（返回 null 表示无可清理）。 */
function pruneModelCooldowns(a) {
  const map = modelCooldownMap(a);
  const now = Date.now();
  const kept = {};
  let changed = false;
  for (const [m, until] of Object.entries(map)) {
    const t = new Date(until).getTime();
    if (Number.isFinite(t) && t > now) kept[m] = until;
    else changed = true;
  }
  return changed ? kept : null;
}

/**
 * 把过期冷却条目写入数据库 —— 这是写操作，必须由定时任务显式调用。
 *
 * 不让 explainCandidates / snapshot 顺手写：/v1/admin/runtime 与 /status 都会
 * 调这两个（snapshot / explain），而 /status 在 STATUS_PUBLIC=true 时免鉴权 ——
 * 一个 GET 请求不应产生 N 次数据库写（既是正确性问题，也是可被外部触发的写放大）。
 * 改由 jobs/balance-refresh 定期调用本函数。
 *
 * @returns {number} 实际清理并写入数据库的账号数
 */
function sweepModelCooldowns() {
  let swept = 0;
  for (const a of store.list()) {
    const pruned = pruneModelCooldowns(a);
    if (pruned) {
      try {
        store.update(a.id, { modelCooldowns: pruned });
        swept += 1;
      } catch (e) {
        // 并发写冲突：下轮再清即可，不打断整个 sweep
        if (e && e.code === 'WRITE_CONFLICT') continue;
        throw e;
      }
    }
  }
  return swept;
}

/** 写一条模型级冷却（durationMs 或精确 ISO 时刻二选一）。 */
function coolModel(a, model, { durationMs, untilIso } = {}) {
  if (!a || !model) return;
  const map = { ...modelCooldownMap(a) };
  const prev = map[model] ? new Date(map[model]).getTime() : 0;
  const until = untilIso ? new Date(untilIso).getTime() : Date.now() + (durationMs || 0);
  // 只延长不缩短：短时间内多次命中时保留最严格的约束
  if (until <= prev) return;
  map[String(model)] = new Date(until).toISOString();
  store.update(a.id, { modelCooldowns: map });
}

function getInFlight(id) {
  return inFlight.get(id) || 0;
}

function acquire(id) {
  const n = getInFlight(id) + 1;
  inFlight.set(id, n);
  return n;
}

function release(id) {
  const n = Math.max(0, getInFlight(id) - 1);
  if (n === 0) inFlight.delete(id);
  else inFlight.set(id, n);
  // 腾出容量即唤醒排队者（事件驱动，替代空转轮询）
  wakeWaiters();
  return n;
}

function balanceOf(a) {
  return typeof a.balance === 'number' && Number.isFinite(a.balance) ? a.balance : null;
}

/**
 * 跨平台账号级调度信号（poolAccountPriority）。
 *
 * 返回值语义：
 * - tier=1：池内存在 priorityWindowDays 内到期的未用尽权益包（含已过期未清理的，
 *   即「临期/到期」——作废是硬损失，必须抢占）。soonestMs = 最早到期毫秒。
 * - tier=2：无临期包。balance = 池内可用账号的余额合计（跨池比较用「总量」而非
 *   单账号最大值：池是资源池，一个富裕账号配七个穷账号不代表这个池更有余量）。
 * - 池内无任何启用账号时返回 null（该池不参与跨池排序）。
 *
 * 该信号供 model-router 在「跨池选候选」时比较 trae 池与 workbuddy 池的账号权益；
 * 池内账号排序（pick）仍走各自的 FEFO 完整键，两处口径不重叠。
 *
 * 结果按 edition 缓存 5 秒：路由是每请求热路径，信号只依赖快照（分钟级刷新），
 * 5s 缓存对新鲜度无感，却把每请求的重复全表扫描降为每 5s 一次。
 */
const _signalCache = new Map(); // edition -> { at, value }
const SIGNAL_TTL_MS = 5000;

function poolSignals(edition) {
  const now = Date.now();
  const cached = _signalCache.get(edition);
  if (cached && now - cached.at < SIGNAL_TTL_MS) return cached.value;
  const windowDays = config.poolAccountPriorityWindowDays || 7;
  const horizonMs = now + windowDays * 86400000;
  let soonestMs = null; // 窗口内最早到期（含已过期但尚未被上游清理的包）
  let balanceSum = 0;   // 可用账号余额合计
  let hasAccount = false;
  for (const a of store.list()) {
    if (!a.enabled || !variant.isEdition(a.edition, edition)) continue;
    hasAccount = true;
    // 与 pick 同口径：低于 minBalanceToUse 的账号不参与调度，
    // 其余额也不应计入池的「可用余额合计」，否则跨池比较会把用不上的额度算进来。
    const b = balanceOk(a) ? balanceOf(a) : null;
    if (b != null && b > 0) balanceSum += b;
    for (const p of packsOf(a)) {
      if (!p || p.remaining == null || p.unlimited === true) continue;
      if (!(p.remaining > 0)) continue; // 已用尽
      if (typeof p.expireTime !== 'number' || p.expireTime <= 0) continue; // 无到期
      const ms = p.expireTime * 1000;
      if (ms > horizonMs) continue; // 窗口外不算临期
      if (soonestMs === null || ms < soonestMs) soonestMs = ms;
    }
  }
  const value = hasAccount
    ? {
      tier: soonestMs !== null ? 1 : 2,
      soonestMs,
      balance: roundCredits(balanceSum),
    }
    : null;
  _signalCache.set(edition, { at: now, value });
  return value;
}

/** 供测试与余额刷新后失效缓存（快照刚变时不必等 5s）。 */
function invalidateSignalCache() {
  _signalCache.clear();
}

/** 账号快照里的权益包列表（两平台结构一致：{ packs: [...] }）。 */
function packsOf(a) {
  return a && a.entitlementSnapshot && Array.isArray(a.entitlementSnapshot.packs)
    ? a.entitlementSnapshot.packs
    : [];
}

function balanceOk(a) {
  const min = Number(config.minBalanceToUse) || 0;
  const b = balanceOf(a);
  // 未知余额（null）视为可用，避免从未刷过余额的号全被拒
  if (b == null) return true;
  return b >= min;
}

function hasCapacity(a) {
  return getInFlight(a.id) < maxInFlight();
}

/** 分组过滤（POOL_GROUPS env，逗号分隔；空 = 不限分组）。 */
function groupOk(a) {
  const raw = String(process.env.POOL_GROUPS || '').trim();
  if (!raw) return true;
  const allowed = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
  if (!allowed.size) return true;
  return !!a.group && allowed.has(a.group);
}

/**
 * 平台过滤：workbuddy 账号（edition='workbuddy'）与 trae 账号分池调度，
 * 由 opts.edition 指定目标平台；未指定时仅取 trae 系账号（保持既有行为）。
 *
 * 平台判定走 variant.canChat（单一事实源）：新增平台（如 zcode）的
 * capability.chat=false，未声明 chat 能力前不可能被误选进转发池。
 * 未知 edition 显式排除，不放进任何池。
 *
 * Qoder 的特殊性：它的 capability.chat 为 true，但**只对国际版成立**
 * （variant.qoderChatRealms 白名单，国内版 /model/v1/* 实测 503）。
 * 因此 qoder 账号进池必须同时满足：
 *   - opts.edition === 'qoder'（显式指定，绝不落入「未指定」的 Trae 默认池），
 *   - 账号 realm 在白名单内。
 * 未指定目标平台时显式排除 qoder：routes/openai 的 Trae 直连分支、
 * routes/anthropic 与 routes/responses 都有不传 edition 的 pool.run 调用
 * （fallback 到 Trae 池），若不排除，国内版 qoder 账号会被静默选进这些链路，
 * 而上游对它必然 503 —— 表现为「Trae 请求随机失败」。
 *
 * 平台归属一律走 variant.isEdition —— 它内部用 isTrae（白名单 cn/sg/us/manual）
 * 归一化 Trae 系历史值。此前这里用 editionOf(a.edition) === editionOf(wanted)
 * 直接字符串比较，而 editionOf 只做 toLowerCase 不做归一，导致库里 edition='cn'
 * 的 Trae 账号永远不等于 wanted='trae'，全部 Trae 账号被静默排除出池
 * （表现为整池 429 "No account available in pool"）。
 */
function editionOk(a, wanted) {
  const edition = variant.editionOf(a.edition);
  if (wanted) {
    if (!variant.isEdition(edition, wanted) || !variant.canChat(edition)) return false;
    // Qoder 只在显式指定 edition='qoder' 且 realm 受支持时进池
    if (variant.isEdition(edition, variant.QODER)) return variant.qoderChatOk(a);
    return true;
  }
  // 未指定目标平台时：**只取归一化后属于 Trae 的账号**。
  //
  // 此前这里是「canChat 为真且非 workbuddy」，并逐个排除 qoder —— 那意味着每接入
  // 一个 chat=true 的新平台，它都会被静默放进 Trae 默认池，于是 Trae 请求会拿着
  // 别家的 token 去打别家上游，表现为「Trae 请求随机失败」。Raccoon 就是下一个
  // （capability.chat=true，但只有自己的专属端点，不进池）。
  //
  // ⚠️ 这里刻意用 `variantOf(...).id === TRAE` 而**不是** `isTrae(edition)`：
  // isTrae 是显式白名单（trae/cn/sg/us/manual），对**空 edition 与未知 edition
  // 返回 false**；而默认池历来把「空/未知 edition 的历史账号」视为 Trae 系并放行
  // （旧实现的注释与此处的单测都依赖这一点）。isTrae 会把这些账号静默踢出池，
  // 表现为整池 "No account available in pool" —— 实测已踩到（4 个 pool 用例红）。
  // variantOf 的「未知值回退 Trae」在这里正是需要的历史语义；而四家已知平台
  // （workbuddy/zcode/qoder/raccoon）都能被正确排除。
  return variant.variantOf(edition).id === variant.TRAE;
}

/**
 * 从启用账号中选一个可用账号。
 * @param {string} excludeId
 * @param {{exclude?: string[], edition?: 'trae'|'workbuddy'}} opts
 */
function pick(excludeId, opts = {}) {
  const now = Date.now();
  const exclude = new Set(opts.exclude || []);
  if (excludeId) exclude.add(excludeId);

  const all = store.list().filter((a) =>
    a.enabled
    && !inCooldown(a)
    && !modelCooling(a, opts.model)
    && balanceOk(a)
    && groupOk(a)
    && editionOk(a, opts.edition)
    && hasCapacity(a)
    && !exclude.has(a.id)
    && now - (a.lastPickedAt || 0) >= minPickGapMs()
    && recentCount(a.id) < rateWindowMax()
  );

  if (!all.length) return null;

  const prioOf = (a) => Number(a.priority) || 0;
  // 成本分层：costTier 越小越优先（0=免费额度包，1=未知/默认，2=收费）；参照 Sliverkiss 成本优先选号
  const costTierOf = (a) => (Number.isFinite(Number(a.costTier)) ? Number(a.costTier) : 1);
  let chosen = null;
  if (strategy() === 'least_balance') {
    // FEFO（先到期先用）：临期积分作废是硬损失，优先于余额。
    // 从权益包（entitlementSnapshot.packs）取最近一个未用尽包的到期时刻，
    // 到期越近的账号越先被调度，避免按余额排序把临期积分拖过期。
    //
    // Schwartzian 变换：先给每个账号算一次排序键，再排键。
    // 原实现在比较器里调 summarizeFefo/summarizeExpiry（每次都遍历 packs），
    // sort 会重复调用比较器 O(n log n) 次 → 每请求重复解析权益包 O(n·log n·m) 次。
    // 排序键只依赖快照（分钟级刷新），预计算后每请求只解析一遍。
    const keyed = all.map((a) => {
      const packs = packsOf(a);
      const f = summarizeFefo(packs) || {};
      const e = summarizeExpiry(packs) || { d3: 0, d7: 0 };
      const b = balanceOf(a);
      return {
        a,
        prio: prioOf(a),
        // FEFO 主键：soonestMs（升序，越小越先）；null = 无可计量到期包（沉底）
        soonestMs: f.soonestMs == null ? null : f.soonestMs,
        soonestAmount: f.soonestAmount || 0,
        d3: e.d3,
        d7: e.d7,
        costTier: costTierOf(a),
        // 未知余额按 -1 计（沉底），与原比较器 sx/sy 口径一致
        balance: b == null ? -1 : b,
        lastPickedAt: a.lastPickedAt || 0,
      };
    });
    keyed.sort((x, y) => {
      if (x.prio !== y.prio) return y.prio - x.prio; // 置顶优先级高的先
      // 1) FEFO：到期时刻升序（先到期先用）。无到期包的账号沉底，不与临期账号抢。
      const hx = x.soonestMs == null;
      const hy = y.soonestMs == null;
      if (hx !== hy) return hx ? 1 : -1;
      if (!hx && !hy) {
        if (x.soonestMs !== y.soonestMs) return x.soonestMs - y.soonestMs;
        // 同一到期时刻：临期金额多的先消耗
        if (x.soonestAmount !== y.soonestAmount) return y.soonestAmount - x.soonestAmount;
      }
      // 2) 同到期档位再按 d3/d7 金额分档
      if (x.d3 !== y.d3) return y.d3 - x.d3; // 3 天内到期积分多者优先
      if (x.d7 !== y.d7) return y.d7 - x.d7; // 7 天内到期积分多者次之
      if (x.costTier !== y.costTier) return x.costTier - y.costTier; // 免费层优先
      if (x.balance !== y.balance) return y.balance - x.balance; // 余额大优先
      return x.lastPickedAt - y.lastPickedAt;
    });
    chosen = keyed[0].a;
  } else {
    all.sort((x, y) => prioOf(y) - prioOf(x)
      || (x.errorCount || 0) - (y.errorCount || 0)
      || (x.lastPickedAt || 0) - (y.lastPickedAt || 0));
    chosen = all[0];
  }

  store.update(chosen.id, { lastPickedAt: now });
  markStart(chosen.id);
  return chosen;
}

/** 池内可用账号为 0 时告警（去重由 notify 模块处理）。 */
function alertIfPoolEmpty() {
  try {
    const all = store.list().filter((a) =>
      a.enabled
      && !inCooldown(a)
      && balanceOk(a)
      && hasCapacity(a));
    if (!all.length) {
      notify('pool_empty', { message: 'no usable account in pool' }).catch(() => { });
    }
  } catch { /* best-effort */ }
}

/** 硬冷却：次日本地时区 04:00。 */
function nextDayFourAmIso() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(4, 0, 0, 0);
  return d.toISOString();
}

/**
 * 记录一次调用结果。
 * @param {string} id
 * @param {'ok'|'auth'|'network'|'5xx'|'rate_limit'|'quota'|'model'|'other'} kind
 * @param {{model?:string, message?:string, retryAfterMs?:number}} [info] model=触发限流的模型；
 *   message=上游错误文案（解析精确恢复时刻）；retryAfterMs=上游 Retry-After 头（权威恢复窗口）
 */
function record(id, kind, info = {}) {
  if (!id) return;
  const a = store.get(id);
  if (!a) return;

  if (kind === 'ok') {
    const pruned = pruneModelCooldowns(a);
    // 成功即重置连续限流计数：否则再次限流时退避会从上次残留次数继续翻倍
    store.update(id, {
      errorCount: 0,
      coolUntil: null,
      rateStreak: 0,
      modelCoolStreak: 0,
      ...(pruned ? { modelCooldowns: pruned } : {}),
    });
    // 该账号解冻后重新可用，唤醒排队者
    wakeWaiters();
    return;
  }

  // request：请求侧错误（如 agent-v3 图片校验/上传失败），账号本身健康，不记错误。
  if (kind === 'network' || kind === 'access_rejected' || kind === 'request') return;

  // 模型级限流（6004 类）：只冷 (账号, 模型) 组合，不冷却整号。
  // 此前完全放行会让同一账号对同一模型被反复撞限；有恢复时刻用精确值，否则指数退避。
  if (kind === 'model') {
    const model = info.model ? String(info.model) : null;
    if (!model) return;
    const untilIso = parseRateLimitReset(info.message || '')
      || new Date(Date.now() + Math.min(
        MODEL_COOL_BASE_MS * Math.pow(2, Math.min(a.modelCoolStreak || 0, 10)),
        MODEL_COOL_MAX_MS,
      )).toISOString();
    coolModel(a, model, { untilIso });
    store.update(id, { modelCoolStreak: Math.min((a.modelCoolStreak || 0) + 1, 16) });
    return;
  }

  if (kind === 'quota') {
    store.update(id, {
      errorCount: Math.min((a.errorCount || 0) + 1, MAX_ERROR_COUNT),
      coolUntil: nextDayFourAmIso(),
    });
    return;
  }

  if (kind === 'rate_limit') {
    const model = info.model ? String(info.model) : null;
    // 恢复时刻取值链：上游报文里的精确时刻 → 上游 Retry-After 头 → 本地指数退避。
    // Retry-After 是服务端承诺，必须优先于本地估算；上限封顶防异常值把账号永久排掉。
    const raMs = Number(info.retryAfterMs) > 0 ? Number(info.retryAfterMs) : 0;
    const untilIso = parseRateLimitReset(info.message || '')
      || (raMs ? new Date(Date.now() + Math.min(raMs, rateCooldownMaxMs())).toISOString() : null);
    if (model) {
      // 模型维度记录：只冷该模型，账号其余模型继续服务
      coolModel(a, model, untilIso ? { untilIso } : { durationMs: backoffMs((a.rateStreak || 0) + 1) });
    }
    if (!model || !untilIso) {
      // 账号级最后手段：无 model 或无精确时刻时，按连续限流次数指数退避（替代此前固定 20s）
      const streak = Math.min((a.rateStreak || 0) + 1, 16);
      store.update(id, {
        coolUntil: untilIso || new Date(Date.now() + backoffMs(streak)).toISOString(),
        rateStreak: streak,
      });
    } else {
      store.update(id, { rateStreak: Math.min((a.rateStreak || 0) + 1, 16) });
    }
    return;
  }

  const next = Math.min((a.errorCount || 0) + 1, MAX_ERROR_COUNT);
  const patch = { errorCount: next, rateStreak: 0, modelCoolStreak: 0 };

  if (kind === 'auth') {
    patch.coolUntil = new Date(Date.now() + COOL_AUTH_MS).toISOString();
  } else if (kind === '5xx' && next >= COOL_THRESHOLD) {
    patch.coolUntil = new Date(Date.now() + COOL_5XX_MS).toISOString();
  }

  store.update(id, patch);
}

/** 签到/刷余额后：余额恢复则清冷却（解冻）。 */
function unfreezeIfHealthy(id) {
  // 空值直接返回：调用方传 item.accountId 时，任何平台漏了这个字段都会把
  // undefined 送进 store.get → node:sqlite 抛
  // 「Provided value cannot be bound to SQLite parameter 1」，
  // 让整轮解冻与低额告警中断（2026-11-03 实测，Raccoon 分支漏 accountId 起，静默 19 天）。
  if (!id) return false;
  const a = store.get(id);
  if (!a || !a.enabled) return false;
  if (balanceOf(a) != null && balanceOf(a) < (Number(config.minBalanceToUse) || 0)) return false;
  if (a.coolUntil) {
    store.update(id, { coolUntil: null, errorCount: 0 });
    wakeWaiters();
    return true;
  }
  return false;
}

/**
 * 粘性账号的权益守门（creditStealGuard）。
 *
 * 问题：sticky 绑定会在 TTL（1h）内无条件复用同一账号，完全绕过 FEFO。
 * 若绑定账号已无临期权益、而同池其他账号有临期/到期积分，这一小时内的
 * 请求会把「即将作废」的额度整段拖过期——FEFO 的意图被粘性静默作废。
 *
 * 语义（只在「绑定账号无临期 + 同池存在临期账号」这一确定更优的场景让位）：
 * - 绑定账号自带窗口内临期包 → 继续复用（它本来就是最该用的人）；
 * - 同池无任何临期账号 → 继续复用（让位没有收益，保持会话缓存命中）；
 * - 其余情况 → 让位给 pick()，由 FEFO 选临期账号；绑定关系由调用方
 *   bindIfAbsent 重新落在新选中的账号上。
 *
 * @returns {boolean} true=允许复用绑定账号，false=让位给池内 FEFO
 */
function stickyAllowed(sticky, edition) {
  const now = Date.now();
  if (!sticky) return false;
  const sig = poolSignals(edition || sticky.edition);
  // 池级信号不是「临期档」时，谁都没有临期权益，让位无收益
  if (!sig || sig.tier !== 1) return true;
  // 池内确有人临期：再看绑定账号自己有没有窗口内未用尽权益包
  const windowDays = config.poolAccountPriorityWindowDays || 7;
  const horizonMs = now + windowDays * 86400000;
  for (const p of packsOf(sticky)) {
    if (!p || p.remaining == null || p.unlimited === true) continue;
    if (!(p.remaining > 0)) continue;
    if (typeof p.expireTime !== 'number' || p.expireTime <= 0) continue;
    if (p.expireTime * 1000 <= horizonMs) return true; // 绑定账号自己也临期
  }
  return false; // 让位
}

/**
 * 包装一次上游调用：选号 → 租约 → 调用 → 释放。
 * @param {Function} fn async (accountId) => result
 * @param {{maxSwitches?:number, stickyKey?:string, stickyAccountId?:string, edition?:'trae'|'workbuddy', probe?:boolean}} opts
 *   probe=true 时结果不写入账号健康度（不冷却、不计 errorCount），并且失败立即上抛不换号。
 *   探活链路必须用它：探测单个模型的结论不等于账号状态。
 */
async function run(fn, opts = {}) {
  const maxSwitches = opts.maxSwitches ?? 3;
  const attempted = new Set();
  let lastErr = null;

  // 粘性：优先复用绑定账号（同样受出站节流/窗口约束，避免短期连打同一账号触发 3004）
  if (opts.stickyAccountId) {
    const sticky = store.get(opts.stickyAccountId);
    const now = Date.now();
    if (sticky && sticky.enabled && !inCooldown(sticky) && !modelCooling(sticky, opts.model)
      && balanceOk(sticky) && hasCapacity(sticky)
      && editionOk(sticky, opts.edition)
      && now - (sticky.lastPickedAt || 0) >= minPickGapMs()
      && recentCount(sticky.id) < rateWindowMax()
      && stickyAllowed(sticky, opts.edition)) {
      attempted.add(sticky.id);
      store.update(sticky.id, { lastPickedAt: Date.now() });
      markStart(sticky.id);
      acquire(sticky.id);
      try {
        const result = await fn(sticky.id);
        record(sticky.id, 'ok');
        return { result, accountId: sticky.id };
      } catch (err) {
        const kind = classifyError(err);
        record(sticky.id, kind, { model: opts.model, message: err.message, retryAfterMs: err.retryAfterMs });
        lastErr = err;
        // rate_limit 同样切换：账号已进入短冷却，继续重试只会重复 3004
        if (kind !== 'auth' && kind !== 'quota' && kind !== 'rate_limit') throw err;
        console.log(`[pool] sticky ${kind} on ${sticky.id}, switching`);
      } finally {
        release(sticky.id);
      }
    } else if (sticky && opts.stickyKey) {
      // 因权益让位/节流未过：解绑本次会话的旧绑定，让下面 pick() 重新选号。
      // 新账号的绑定由 routes 层的 bindIfAbsent 完成（不会覆盖别处的既有绑定）。
      const { unbind } = require('../session/sticky');
      unbind(opts.stickyKey);
    }
  }

  // 池满载或节流时进入 FIFO 等待队列，由 release() 事件或精确定时唤醒；
  // 队列有上限，超出直接 429，避免连接无限堆积。
  let switches = 0;
  const deadline = Date.now() + waitTimeoutMs();
  while (Date.now() < deadline) {
    const acct = pick(null, { exclude: Array.from(attempted), edition: opts.edition, model: opts.model });
    if (!acct) {
      // 无任何账号可救（禁用/冷却/余额不足）才判池空；仅节流则继续排队
      const hasHope = nextAvailableIn({ exclude: Array.from(attempted), edition: opts.edition, model: opts.model });
      if (hasHope === null) {
        alertIfPoolEmpty();
        break;
      }
      const wait = await enqueueWaiter({ exclude: Array.from(attempted), edition: opts.edition, model: opts.model });
      if (wait.reason === 'timeout') break;
      continue;
    }

    const accountId = acct.id;
    attempted.add(accountId);
    acquire(accountId);

    try {
      const result = await fn(accountId);
      record(accountId, 'ok');
      return { result, accountId };
    } catch (err) {
      const kind = classifyError(err);
      // 探测模式（opts.probe）：结论只代表「这个模型此刻能不能用」，
      // 不能写成账号级冷却。1005 PlanLimit 在探测单个高配模型时必然出现，
      // 而该账号其余模型完好——2026-12-02 实测 7 个 Trae 账号因此被整号冷到
      // 次日 04:00，上游其实全部健康。
      if (!opts.probe) record(accountId, kind, { model: opts.model, message: err.message, retryAfterMs: err.retryAfterMs });
      lastErr = err;
      // 探测时不换号：换号只会给整池都盖上同样的结论，且掩盖真实原因。
      if (opts.probe) throw err;
      // rate_limit 同样切换：账号已进入短冷却，继续重试只会重复 3004
      if (kind !== 'auth' && kind !== 'quota' && kind !== 'rate_limit') throw err;
      switches++;
      console.log(`[pool] ${kind} on ${accountId}, switching (${switches}/${maxSwitches})`);
      if (switches >= maxSwitches) break;
    } finally {
      release(accountId);
    }
  }

  // 池耗尽属于暂时无可用账号，对客户端是可重试语义（429），
  // 而非服务内部错误（500）；避免客户端把背压误判为故障。
  if (lastErr) throw lastErr;
  const e = new Error('No account available in pool (all accounts throttled or cooling)');
  e.code = 'POOL_UNAVAILABLE';
  e.status = 429;
  throw e;
}

/**
 * 逐账号解释为何能或不能被 pick，无副作用（Route Check 用）。
 *
 * 过滤条件与 pickCandidate 同源：在此只写一份，避免解释口径与实际调度分叉。
 * 此前该函数放在 upstream/errors.js，导致 pool ⇄ errors 循环依赖，
 * 且与 pick 的条件各写一遍。
 *
 * @param {string[]} excludeIds 视为已被本次请求尝试过的账号
 * @returns {{id:string,label:string,balance:number|null,priority:number,errorCount:number,coolUntil:string|null,inFlight:number,usable:boolean,reasons:string[]}[]}
 */
function explainCandidates(excludeIds = []) {
  const exclude = new Set(excludeIds);
  const now = Date.now();
  const min = Number(config.minBalanceToUse) || 0;
  const maxIn = maxInFlight();

  return store.list().map((a) => {
    const reasons = [];
    if (!a.enabled) reasons.push('disabled');
    if (a.coolUntil && new Date(a.coolUntil).getTime() > now) reasons.push('cooling');
    if (modelCooling(a, a._explainModel)) reasons.push('model_cooling');
    if (typeof a.balance === 'number' && a.balance < min) reasons.push('low_balance');
    if (getInFlight(a.id) >= maxIn) reasons.push('full_inflight');
    if (exclude.has(a.id)) reasons.push('excluded');
    // 只读函数不写数据库：过期条目在内存视图里过滤，写入数据库由 sweepModelCooldowns 负责
    const modelCooldowns = pruneModelCooldowns(a) || modelCooldownMap(a);
    return {
      id: a.id,
      label: a.label,
      balance: a.balance,
      priority: a.priority || 0,
      errorCount: a.errorCount || 0,
      coolUntil: a.coolUntil || null,
      modelCooldowns: Object.keys(modelCooldowns).length ? modelCooldowns : null,
      inFlight: getInFlight(a.id),
      usable: reasons.length === 0,
      reasons,
    };
  });
}

function snapshot() {
  const list = store.list();
  return {
    strategy: strategy(),
    maxInFlight: maxInFlight(),
    waiters: waiterSnapshot(),
    accounts: list.map((a) => {
      // 只读函数不写数据库（同上）：过滤后的视图直接返回，不写库
      const modelCooldowns = pruneModelCooldowns(a) || modelCooldownMap(a);
      return {
        id: a.id,
        label: a.label,
        balance: a.balance,
        // FEFO 排序信号：暴露给管理面，便于核对先到期先用是否按预期生效
        fefo: summarizeFefo(packsOf(a)),
        errorCount: a.errorCount,
        coolUntil: a.coolUntil,
        modelCooldowns: Object.keys(modelCooldowns).length ? modelCooldowns : null,
        priority: a.priority || 0,
        inFlight: getInFlight(a.id),
        usable: a.enabled && !inCooldown(a) && balanceOk(a) && hasCapacity(a),
      };
    }),
  };
}

module.exports = {
  pick,
  record,
  run,
  inCooldown,
  modelCooling,
  snapshot,
  unfreezeIfHealthy,
  getInFlight,
  maxInFlight,
  alertIfPoolEmpty,
  waiterCount,
  waiterSnapshot,
  explainCandidates,
  sweepModelCooldowns,
  poolSignals,
  stickyAllowed,
  invalidateSignalCache,
  COOL_AUTH_MS,
  // 仅供测试：editionOk 的平台过滤口径（Qoder 分池红线）。
  // 不导出内部函数本身——它在模块内有多个调用点，导出真身会让测试能改它。
  _editionOkForTest: (a, wanted) => editionOk(a, wanted),
};
