/**
 * 管理端领域接口（/v1/admin/*）。
 *
 * 全部 URL、请求方法与请求体字段与后端保持一致，未做任何改写。
 * 类型定义集中在 shared/api/types.ts，页面不再就地断言。
 */
import { api } from './http';

export { ApiError } from './http';

/* 流量日志 */

export interface TrafficRow {
  seq?: number;
  ts?: string;
  endpoint?: string;
  model?: string;
  account?: string;
  durationMs?: number;
  totalTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  /** 缓存读 token（标定费率按「未缓存输入/输出/缓存读」分别计价）。 */
  cacheReadTokens?: number;
  /** 上游未回传 usage、由 tiktoken 补算：token 值属估算，非账单精确值。 */
  tokensEstimated?: boolean;
  /** 计费模型（真实命中的上游模型名）；model 可能是虚拟 ID，费率表无条目。 */
  pricedModel?: string;
  platform?: string;
  routedTo?: string;
  estimatedCost?: number;
  error?: string | null;
  status?: number;
  toolCalls?: number;
}

export interface TrafficResponse {
  total: number;
  totalScan: number;
  page: number;
  /** 后端实际生效的每页条数（缺省 50）。序号列按它换算跨页连续编号。 */
  pageSize: number;
  totalPages: number;
  summary?: {
    byModel?: Record<string, number>;
    byAccount?: Record<string, number>;
    byStatus?: Record<string, number>;
    tokens?: number;
    /**
     * token 字段被历史脱敏破坏（值为 "***"）而无法还原的行数。
     * 2026-10-10 之前的日志全部如此——「总 Token」因此是下界而非全量。
     */
    tokensMasked?: number;
  };
  data: TrafficRow[];
}

export function getTraffic(
  params: { page?: number; pageSize?: number; days?: number; model?: string; account?: string } = {},
  key: string,
  signal?: AbortSignal,
) {
  const q = new URLSearchParams();
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('page_size', String(params.pageSize));
  if (params.days) q.set('days', String(params.days));
  if (params.model) q.set('model', params.model);
  if (params.account) q.set('account', params.account);
  const qs = q.toString();
  return api<TrafficResponse>(`/v1/admin/traffic${qs ? `?${qs}` : ''}`, { signal }, key);
}

/* SSE */

export interface SseDebugRow {
  ts?: string;
  seq?: number;
  requestId?: string | null;
  accountId?: string | null;
  model?: string | null;
  event?: { type?: string; chunk?: string };
}

export function getSseDebug(
  params: { days?: number; requestId?: string; limit?: number },
  key: string,
  signal?: AbortSignal,
) {
  const q = new URLSearchParams();
  if (params.days) q.set('days', String(params.days));
  if (params.requestId) q.set('request_id', params.requestId);
  if (params.limit) q.set('limit', String(params.limit));
  return api<{ object: string; enabled: boolean; total: number; data: SseDebugRow[]; hint?: string }>(
    `/v1/admin/debug/sse?${q.toString()}`,
    { signal },
    key,
  );
}

/* 安全审计 */

/**
 * 审计事件行（GET /v1/admin/audit）。后端 audit_log 表的原始列，
 * 只读；敏感操作（密钥 reveal / 凭据导出 / 目录 lifecycle）都会写入一条记录。
 */
export interface AuditRow {
  id?: number;
  ts?: string;
  request_id?: string | null;
  action?: string | null;
  actor_key_id?: string | null;
  resource?: string | null;
  result?: string | null;
  reason?: string | null;
  client_ip?: string | null;
  user_agent?: string | null;
  meta?: string | null;
}

export const getAuditLog = (
  params: { action?: string; result?: string; limit?: number } = {},
  key: string,
  signal?: AbortSignal,
) => {
  const q = new URLSearchParams();
  if (params.action) q.set('action', params.action);
  if (params.result) q.set('result', params.result);
  q.set('limit', String(params.limit ?? 200));
  return api<{ object: string; data: AuditRow[]; total: number }>(
    `/v1/admin/audit?${q.toString()}`,
    { signal },
    key,
  );
};

/* 测试请求 */

export function testChat(
  body: { model: string; message: string; stream?: boolean; max_tokens?: number },
  key: string,
) {
  return api<{
    ok: boolean;
    model: string;
    accountId?: string;
    durationMs?: number;
    content?: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    finishReason?: string;
    message?: string;
  }>('/v1/admin/test-chat', { method: 'POST', body }, key);
}

/* 运行状态 */

/** 账号池快照条目（对应 pool.snapshot().accounts[]）。 */
export interface PoolAccountSnapshot {
  id: string;
  label?: string | null;
  balance?: number | null;
  /** FEFO 排序信号，用于核对「先到期先用」是否生效 */
  fefo?: {
    soonest?: number | null;
    soonestDays?: number | null;
    soonestAmount?: number;
    expiringAmount?: number;
    hasExpiry?: boolean;
    never?: boolean;
  };
  errorCount?: number;
  coolUntil?: string | null;
  /** 模型级冷却：modelId -> 剩余毫秒 */
  modelCooldowns?: Record<string, number> | null;
  priority?: number;
  inFlight?: number;
  /** 启用且不在冷却、余额达标、有余量 */
  usable?: boolean;
}

export interface PoolSnapshot {
  strategy?: string;
  maxInFlight?: number;
  waiters?: { count?: number };
  accounts?: PoolAccountSnapshot[];
}

export interface SchedulerSnapshot {
  enabled?: boolean;
  checkinHour?: number;
  checkinMinute?: number;
  keepaliveHour?: number;
  keepaliveMinute?: number;
  tokenSweepMinutes?: number;
  modelProbeIntervalHours?: number;
  modelProbeMaxPerRun?: number;
  rotateEnabled?: number;
  rotateHour?: number;
  rotateMinute?: number;
  growthPollEnabled?: number;
  /** 成长中心每日执行时刻（墙钟） */
  growthHour?: number;
  growthMinute?: number;
  nextCheckinAt?: string | null;
  lastCheckinAt?: string | null;
  nextRotateAutoAt?: string | null;
  /** 下次成长中心执行 / 上次执行（墙钟排程） */
  nextGrowthAt?: string | null;
  lastGrowthAt?: string | null;
  /**
   * 保活轮的下次 / 上次执行时刻。
   *
   * 后端 `scheduler.snapshot()` 一直在下发（src/jobs/scheduler.js:59-60 初始化、
   * :730 每次排程后写 `nextKeepaliveAt`、`nextProbeAt` 同法），但这里此前没声明
   * —— 于是「账号保活不透明」在前端是**类型层丢字段**，不是样式没做。
   */
  nextKeepaliveAt?: string | null;
  lastKeepaliveAt?: string | null;
  /** 模型探活轮的下次 / 上次执行时刻 */
  nextProbeAt?: string | null;
  lastProbeAt?: string | null;
  lastProbeSummary?: string | null;
  /** 账号轮换的上次执行时刻（`nextRotateAutoAt` 只给下次） */
  lastRotateAt?: string | null;
  lastRefreshAt?: string | null;
  lastError?: string | null;
  /**
   * 本轮签到是否正在进行（`checkin-lock.isRoundRunning()`）。
   *
   * 与「今日已签到」是两个事实：前者是「这一轮还没跑完」，后者是「已经签过了」。
   * 缺了这个字段，面板无法解释「点了全部签到却 0 新签」是并发跳过还是真的都签过。
   */
  checkinRoundRunning?: boolean;
  /**
   * 今日各任务链的最后一次运行记录（daily-runs.json 的落盘值，重启不失忆）。
   * 字段取自 `jobs/daily-run-state.js#mark()`：date / at / trigger / ok / failed / note。
   */
  dailyRuns?: Record<
    string,
    {
      date?: string;
      at?: string;
      trigger?: string;
      ok?: number | null;
      failed?: number | null;
      note?: string | null;
    } | null
  >;
}

export interface RuntimeInfo {
  object?: string;
  status?: {
    scheduler?: { enabled?: boolean; nextCheckinAt?: string | null; lastCheckinAt?: string | null };
    sticky?: { entries?: number };
    models?: { unavailable?: number };
    node?: string;
    uptimeSec?: number;
    pool?: { strategy?: string };
    accounts?: { total?: number; enabled?: number; cooling?: number };
  };
  /** 粘性会话明细 */
  sticky?: {
    key?: string;
    accountId?: string;
    expiresAt?: string;
  }[];
  pool?: PoolSnapshot;
  scheduler?: SchedulerSnapshot;
  notify?: { enabled?: boolean };
  keys?: { adminSeparated?: boolean };
}

export const getRuntime = (key: string, signal?: AbortSignal) =>
  api<RuntimeInfo>('/v1/admin/runtime', { signal }, key);

export const getSticky = (key: string, signal?: AbortSignal) =>
  api<{ object: string; data: RuntimeInfo['sticky']; ttlMs: number }>(
    '/v1/admin/sticky',
    { signal },
    key,
  );

/** 调度预演：不发真实请求，解释当前会选哪个账号。 */
export interface RouteCheck {
  object: string;
  strategy?: string;
  maxInFlightPerAccount?: number;
  minBalanceToUse?: number;
  wouldPick?: {
    id: string;
    label?: string | null;
    balance?: number | null;
    priority?: number;
  } | null;
  usableCount?: number;
  generatedAt?: string;
}

export const getRouteCheck = (key: string, signal?: AbortSignal) =>
  api<RouteCheck>('/v1/admin/route-check', { signal }, key);

/**
 * 客户端接入配置。含 OpenAI / Anthropic / Codex 三种协议的环境变量与 curl 示例，
 * 以及部署注意事项；不含真实密钥明文。
 */
export interface ClientConfig {
  object: string;
  baseUrl: string;
  openai?: {
    OPENAI_BASE_URL?: string;
    OPENAI_API_KEY?: string;
    curl?: string;
  };
  anthropic?: {
    ANTHROPIC_BASE_URL?: string;
    ANTHROPIC_API_KEY?: string;
    curl?: string;
  };
  codex?: { base_url?: string; note?: string };
  notes?: string[];
}

export const getClientConfig = (key: string, signal?: AbortSignal) =>
  api<ClientConfig>('/v1/admin/client-config', { signal }, key);

/* 配置 */

export interface RuntimeConfig {
  object: string;
  port: number;
  host: string;
  poolStrategy: string;
  maxInFlightPerAccount: number;
  minBalanceToUse: number;
  ratePaceMs: number;
  rateWindowMs: number;
  rateWindowMax: number;
  rateCooldownMs: number;
  schedulerEnabled: boolean;
  checkinHour: number;
  checkinMinute: number;
  keepaliveHour: number;
  tokenRefreshLeadHours: number;
  modelProbeIntervalHours: number;
  upstreamFunction: string | null;
  upstreamChatPath: string;
  maxRetries: number;
  retryBaseDelay: number;
  requestTimeoutMs: number;
  statusPublic: boolean;
  adminSeparated: boolean;
}

export const getRuntimeConfig = (key: string, signal?: AbortSignal) =>
  api<RuntimeConfig>('/v1/admin/config', { signal }, key);

export const reloadConfig = (key: string) =>
  api<{
    ok: boolean;
    before: { modelCount: number; poolStrategy: string };
    after: { modelCount: number; poolStrategy: string };
    reloadedAt: string;
  }>('/v1/admin/config/reload', { method: 'POST' }, key);

/* 定时任务 */

/**
 * 调度设置。字段与后端 jobs/scheduler-settings.js 的 SPECS 完全一致。
 * 注意：这里没有 enabled 字段——调度器总开关的唯一来源是环境变量
 * SCHEDULER_ENABLED（config.schedulerEnabled），接口以 schedulerEnabled 回传。
 */
export interface SchedulerSettings {
  object?: string;
  /** 调度器总开关，来自 SCHEDULER_ENABLED，非配置文件可改 */
  schedulerEnabled?: boolean;
  checkinHour?: number;
  checkinMinute?: number;
  keepaliveHour?: number;
  keepaliveMinute?: number;
  /** 令牌扫描间隔（分钟） */
  tokenSweepMinutes?: number;
  modelProbeIntervalHours?: number;
  modelProbeMaxPerRun?: number;
  rotateHour?: number;
  rotateMinute?: number;
  /** 成长中心定时开关（0/1） */
  growthPollEnabled?: number;
  /** 成长中心每日执行时刻（墙钟，默认 8:00） */
  growthHour?: number;
  growthMinute?: number;
  /** 确定性错峰窗口（分钟） */
  checkinSpreadMinutes?: number;
  balanceSpreadMinutes?: number;
  /** 保存后回传的调度器快照 */
  scheduler?: SchedulerSnapshot;
}

export const getSchedulerSettings = (key: string, signal?: AbortSignal) =>
  api<SchedulerSettings>('/v1/admin/scheduler-settings', { signal }, key);

export const saveSchedulerSettings = (body: Partial<SchedulerSettings>, key: string) =>
  api<SchedulerSettings>('/v1/admin/scheduler-settings', { method: 'POST', body }, key);

/**
 * 手动触发一次定时任务（POST /v1/admin/scheduler/:action）。
 * 后端三种动作返回形状不同：checkin 给 ok/failed 计数、
 * keepalive 给 {ok:true}+快照、probe 给探测计数，故 ok 允许 number|boolean。
 */
export const triggerScheduler = (
  action: 'checkin' | 'keepalive' | 'probe',
  key: string,
) =>
  api<{ action: string; ok?: number | boolean; failed?: number; [k: string]: unknown }>(
    `/v1/admin/scheduler/${action}`,
    { method: 'POST' },
    key,
  );

/**
 * 任务日志。字段与后端 appendTaskLog 写入的一致：
 * 计数用 ok/failed/total（部分任务另有 acted），trigger 区分 scheduler/manual/timer。
 * 后端不记录 durationMs 与 message，故类型里不设这两个字段。
 */
export interface TaskLogRow {
  ts?: string;
  task?: string;
  trigger?: string;
  ok?: number;
  failed?: number;
  total?: number;
  /** growth-auto 等任务的实际动作数 */
  acted?: number;
  error?: string;
}

/**
 * 任务日志。后端一次返回全部（按时间倒序）并按 limit 截断，
 * 上限 500；不支持 offset，因此分页由前端切片实现。
 */
export const getTaskLog = (
  limit: number,
  key: string,
  task: string | undefined,
  signal?: AbortSignal,
) => {
  const q = new URLSearchParams();
  q.set('limit', String(limit));
  if (task) q.set('task', task);
  return api<{ object: string; data: TaskLogRow[] }>(
    `/v1/admin/task-log?${q.toString()}`,
    { signal },
    key,
  );
};

export const clearTaskLog = (key: string) =>
  api<{ ok: boolean }>('/v1/admin/task-log/clear', { method: 'POST' }, key);

/**
 * 余额自动刷新配置。字段与后端 jobs/balance-refresh.js 的 SPECS 一致：
 * 只有 enabled 与 intervalMinutes（分钟），没有 hour/minute。
 */
export interface BalanceRefreshSettings {
  enabled?: boolean;
  intervalMinutes?: number;
  /** 上次执行时间 */
  lastRunAt?: string | null;
  lastOk?: number | null;
  lastFailed?: number | null;
  lastSummary?: {
    ok: number;
    failed: number;
    total: number;
    ranAt: string;
    trigger: string;
    error?: string;
  } | null;
  running?: boolean;
  timer?: { intervalMinutes?: number; nextRunAt?: string } | null;
}

export const getBalanceRefresh = (key: string, signal?: AbortSignal) =>
  api<BalanceRefreshSettings & { object: string }>('/v1/admin/balance-refresh', { signal }, key);

/** 保存余额刷新配置；后端会重排定时器。 */
export const saveBalanceRefresh = (
  body: Partial<Pick<BalanceRefreshSettings, 'enabled' | 'intervalMinutes'>>,
  key: string,
) =>
  api<BalanceRefreshSettings & { object: string }>(
    '/v1/admin/balance-refresh',
    { method: 'POST', body },
    key,
  );

/* 账号轮换 */

/**
 * 轮换状态。字段与后端 routes/admin-jobs.js 的 /rotate/status 完全一致：
 *   - currentUid：当前 auth 文件对应的 uid（不是账号库 id）
 *   - accounts：本机 auth 目录里发现的账号备份
 *   - heatmap：各账号当日成长活跃度（仅 workbuddy 账号，逐个查上游）
 */
export interface RotateAccount {
  uid: string;
  label?: string;
  /** 账号库按 userId=uid 关联到的 label（手机号/用户名）；账号库无此账号时为 null */
  identity?: string | null;
  backup?: string;
}

/** 单账号活跃度条目；上游查询失败时只有 error。 */
export interface RotateHeatmapRow {
  accountId: string;
  label?: string | null;
  uid?: string | null;
  score?: number;
  isActive?: boolean;
  /** 活跃度档位文案（后端按分数分档） */
  level?: string;
  statusText?: string;
  /**
   * 连续活跃天数（成长计划的连登）。
   *
   * 三种取值语义不同，面板必须分开渲染：
   *   `undefined` → 后端版本较旧，字段不存在（整个连登列不该出现）
   *   `null`      → 本次没取到（上游 /streak 报错或无权限）—— 不是 0
   *   `0` / `n`   → 真实天数（0 表示今天断了）
   *
   * 数据来源：`checkStatus()` 每轮对每个 WorkBuddy 账号调一次
   * `/activity/growth/streak`。heatmap 接口不返回该字段，两者是不同的上游调用。
   */
  streakDays?: number | null;
  /** 下一档门槛（上游 next_tier，如 '14d'）；null 表示已满级或未取到 */
  streakNextTier?: string | null;
  /** 距下一档还差几天 */
  streakNextTierRemaining?: number | null;
  /**
   * 连登**没取到**时的确切原因；取到值为 null。
   *
   * 必须透出，否则整列短横线时无法区分这几种情况：
   *   登录态失效（401 无权限）／接口返回 code≠0／上游响应里没有 days 字段／网络超时
   * 它们对应完全不同的处置动作，界面只显示「—」等于让用户去猜。
   */
  streakReason?: string | null;
  /** 上游业务码（仅在失败时有值），配合 streakReason 排查 */
  streakCode?: number | null;
  /** 本次检查时刻（ISO）。连登是时点值，展示时必须带时刻 */
  checkedAt?: string;
  error?: string;
}

export interface RotateStatus {
  object: string;
  currentUid?: string | null;
  authDir?: string;
  accounts?: RotateAccount[];
  heatmap?: RotateHeatmapRow[];
  /**
   * 库里已启用、但 auth 目录还没有备份的账号（新增后尚未播种）。
   *
   * 轮换只认 auth 目录里的备份，未播种的号不会出现在 accounts 里。
   * 面板据此给出「有 N 个账号未播种」的显式提示，而不是让用户对着
   * 「共 N 个账号」自己数少了谁。
   */
  unseeded?: RotateUnseededAccount[];
  /**
   * 已播种但**没有客户端骨架**的账号。
   *
   * 这类号的种子是最小骨架（uid / uin:null / region），客户端拉起后可能
   * 不认登录态（项目实测记录过）。能进轮换、能切换 auth 文件，但切过去
   * 可能停在未登录页 —— 面板在用户点「切换」前就要说清楚。
   */
  noSkeleton?: RotateUnseededAccount[];
  lastRotateAt?: string | null;
  lastRotateOk?: boolean | null;
  lastRotateFailed?: number | null;
}

/** 未播种账号：uid 为 null 表示库里缺 userId，无法生成种子。 */
export interface RotateUnseededAccount {
  accountId: string;
  label?: string | null;
  uid?: string | null;
}

/**
 * 轮换配置。字段与后端 jobs/rotate-settings.js 的 SPECS 完全一致。
 * 注意：没有 intervalHours / keepCount —— 间隔轮换链已移除，
 * 时刻由 scheduler-settings 的 rotateHour:rotateMinute 决定。
 */
export interface RotateSettings {
  object?: string;
  /** 自动轮换总开关（每日 rotateHour:rotateMinute 定时执行） */
  enabled?: boolean;
  /** 每个账号停留时长（毫秒），默认 60000 */
  stayMs?: number;
  /** 不参与轮换的 uid 列表，逗号分隔 */
  excludeUids?: string;
  /** 轮换结束后是否切回起始账号 */
  switchBack?: boolean;
  /** 客户端 auth 目录，留空表示默认探测 */
  authDir?: string;
  /** 已废弃，保留仅为兼容旧配置文件 */
  intervalMinutes?: number;
  /** 保存后回传的调度器快照 */
  scheduler?: SchedulerSnapshot;
}

export const getRotateStatus = (key: string, signal?: AbortSignal) =>
  api<RotateStatus>('/v1/admin/rotate/status', { signal }, key);

export const getRotateSettings = (key: string, signal?: AbortSignal) =>
  api<RotateSettings>('/v1/admin/rotate/settings', { signal }, key);

/** 保存轮换配置；后端会重启轮换定时器使新配置生效。 */
export const saveRotateSettings = (body: Partial<RotateSettings>, key: string) =>
  api<RotateSettings>('/v1/admin/rotate/settings', { method: 'POST', body }, key);

/**
 * 轮换执行。注意：接口可能返回业务层失败（HTTP 200 但 ok 计数偏低或带 reason），
 * 调用方需用 isBusinessFailure 区分「请求异常」与「业务未成功」。
 */
export const runRotate = (key: string) =>
  api<{
    ok: number;
    failed: number;
    skipped?: number;
    reason?: string;
    busy?: boolean;
    results?: { label?: string; ok?: boolean; msg?: string }[];
  }>('/v1/admin/rotate/run', { method: 'POST' }, key);

export const seedRotate = (key: string) =>
  api<{
    ok?: { uid?: string; file?: string; label?: string }[];
    skipped?: { accountId?: string; reason?: string }[];
    failed?: { accountId?: string; reason?: string }[];
    total?: number;
  }>('/v1/admin/rotate/seed', { method: 'POST' }, key);

export const switchRotate = (uid: string, key: string) =>
  api<{ ok: boolean; uid: string; label: string; msg?: string }>(
    '/v1/admin/rotate/switch',
    { method: 'POST', body: { uid } },
    key,
  );

/* 通知与备份 */

/** 通知事件 id → 中文标签（与后端 notify/settings.js 的 EVENTS 一一对应）。 */
export const NOTIFY_EVENT_LABELS: Record<string, string> = {
  checkin_ok: '签到成功',
  checkin_fail: '签到失败',
  credits_expiring: '权益即将到期',
  balance_low: '余额不足',
  refresh_fail: '令牌刷新失败',
  pool_empty: '账号池为空',
  growth_claimed: '成长奖励已领取',
  growth_departed: '成长奖励已消耗',
  backup_done: '备份完成',
  backup_failed: '备份失败',
};

/** 渠道 id → 中文标签（对应 notify/index.js 的 activeChannels）。 */
export const NOTIFY_CHANNEL_LABELS: Record<string, string> = {
  webhook: 'Webhook',
  serverchan: 'Server 酱',
  pushplus: 'PushPlus',
  telegram: 'Telegram',
};

/**
 * 通知设置。字段与后端 notify/settings.js 的 FIELDS 完全一致：
 * 总开关 enabled + 四类渠道凭据；密钥类字段为明文存储，前端不回显时留空即可。
 */
export interface NotifySettings {
  enabled?: boolean;
  webhookUrl?: string;
  webhookMethod?: string;
  webhookHeaders?: string;
  webhookTitleKey?: string;
  webhookContentKey?: string;
  serverChanSendKey?: string;
  pushPlusToken?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  events?: Record<string, boolean>;
}

export interface NotifySettingsResponse extends NotifySettings {
  object: string;
  /** 总开关打开且凭据齐备的渠道 */
  activeChannels?: string[];
  /** 已配置但被总开关关掉的渠道 */
  configuredChannels?: string[];
  /** 是否真的会发送（activeChannels 非空） */
  running?: boolean;
}

export const getNotifySettings = (key: string, signal?: AbortSignal) =>
  api<NotifySettingsResponse>('/v1/admin/notify/settings', { signal }, key);

export const saveNotifySettings = (body: Partial<NotifySettings>, key: string) =>
  api<NotifySettingsResponse>('/v1/admin/notify/settings', { method: 'POST', body }, key);

/** 逐渠道发送测试，绕过去重可反复点。 */
export const testNotify = (key: string) =>
  api<{
    ok: boolean;
    enabled?: boolean;
    results?: { channel: string; ok: boolean; error?: string }[];
  }>('/v1/admin/notify/test', { method: 'POST' }, key);

/** 备份条目。path 用于后续校验 / 预览 / 恢复。 */
export interface BackupRow {
  file: string;
  path?: string;
  sizeBytes?: number;
  createdAt?: string;
  checksum?: string;
}

/** 备份任务配置。dir 为服务端路径，仅回显不接受前端写入。 */
export interface BackupSettings {
  enabled?: boolean;
  dir?: string;
  keep?: number;
  intervalHours?: number;
  lastBackupAt?: string | null;
  lastBackupFile?: string | null;
  lastBackupOk?: boolean | null;
  lastError?: string | null;
  running?: boolean;
  timer?: { intervalHours?: number; nextRunAt?: string } | null;
}

export interface BackupResponse extends BackupSettings {
  object: string;
  list?: BackupRow[];
}

export const getBackup = (key: string, signal?: AbortSignal) =>
  api<BackupResponse>('/v1/admin/backup', { signal }, key);

export const saveBackup = (body: Partial<BackupSettings>, key: string) =>
  api<BackupResponse>('/v1/admin/backup', { method: 'POST', body }, key);

export const runBackup = (key: string) =>
  api<{
    ok: boolean;
    file?: string;
    error?: string;
    skipped?: boolean;
    running?: boolean;
    sizeBytes?: number;
    accounts?: number;
    list?: BackupRow[];
  }>('/v1/admin/backup/run', { method: 'POST' }, key);

export const verifyBackup = (path: string, key: string) =>
  api<{ ok: boolean; reason?: string }>('/v1/admin/backup/verify', { method: 'POST', body: { path } }, key);

/** 备份内容预览：只回计数摘要，不回明文凭据。 */
export interface BackupInspect {
  object: string;
  file: string;
  path: string;
  createdAt?: string | null;
  checksumOk: boolean;
  checksumReason?: string;
  summary: {
    accounts: number;
    apiKeys: number;
    creditHistory: number;
    configKeys: number;
    hasNotifySettings: boolean;
    hasBalanceRefresh: boolean;
  };
}

export const inspectBackup = (path: string, key: string) =>
  api<BackupInspect>(`/v1/admin/backup/inspect?path=${encodeURIComponent(path)}`, {}, key);

/** 从备份恢复。safetyBackup 默认 true：恢复前先快照当前状态。 */
export const restoreBackup = (path: string, key: string, safetyBackup = true) =>
  api<{
    object: string;
    ok: boolean;
    file: string;
    createdAt?: string | null;
    accounts: number;
    apiKeys: number;
    creditHistory: number;
    configs: number;
    safetyBackupFile?: string | null;
    list?: BackupRow[];
  }>('/v1/admin/backup/restore', { method: 'POST', body: { path, safetyBackup } }, key);

/* 模型池 */

/**
 * 模型池条目（GET /v1/models/status）。
 * 字段与后端 routes/models.js 的 listModels 完全一致：
 *   - status: usable | unavailable | unknown（后端 availability 模块判定）；
 *   - rate/rateText：积分倍率，x 开头；两平台接口均未提供峰谷价格，故 peak 恒为 null；
 *   - contextWindow 仅虚拟模型有值，上游模型目录不提供窗口；
 *   - candidates/usableCandidates 仅虚拟模型有值。
 */
export interface ModelInfo {
  id: string;
  display_name?: string;
  /**
   * 可用性，取值与 models/availability.js 的三态一致：
   * usable（探测成功）| unavailable（探测失败，带 TTL）| unknown（尚无探测记录）。
   *
   * 第四个取值 media 来自 WorkBuddy 目录：图片/视频生成模型没有 chat 端点，
   * 不参与探活与转发，因此既不是可用也不是不可用，单独一档避免面板误显示成红点。
   */
  status?: 'usable' | 'unavailable' | 'unknown' | 'media';
  /** 是否可走 chat 端点（false = 媒体生成模型，不参与转发） */
  chat?: boolean;
  /** 媒体模型类型：image | video | other */
  mediaKind?: 'image' | 'video' | 'other' | null;
  /** 不可用原因，如「已禁用」「全部候选不可用」「无可用 WorkBuddy 账号」 */
  reason?: string | null;
  capability?: string | null;
  multimodal?: boolean;
  custom?: boolean;
  virtual?: boolean;
  source?: string;
  source_name?: string;
  rate?: number | null;
  rateText?: string | null;
  /** WorkBuddy 侧的最大输入 token */
  maxInputTokens?: number | null;
  /** 虚拟模型候选数 / 可用候选数 */
  candidates?: number;
  usableCandidates?: number;
  /** 虚拟模型对外声明的上下文窗口 */
  contextWindow?: number | null;
}

export const getModelsStatus = (key: string, signal?: AbortSignal) =>
  api<{
    object: string;
    strategy?: string;
    upstreamFunction?: string | null;
    upstreamChatPath?: string;
    source?: string;
    syncedAt?: string;
    endpoint?: string | null;
    hostNote?: string;
    data?: ModelInfo[];
  }>('/v1/models/status', { signal }, key);

/**
 * 强制刷新上游模型目录。
 *
 * 2026-11-25 起后端**同时**刷 Raccoon 并对账其候选池（此前只刷 Trae，
 * 于是「列表是新名字、派发还是旧名字」可以同时为真）。返回里的 `raccoon`
 * 字段是这次对账的结果，前端据此提示「改了几个 / 禁用了几个」。
 */
export const refreshModels = (key: string) =>
  api<{
    ok: boolean;
    source?: string;
    syncedAt?: string;
    count?: number;
    error?: string | null;
    raccoon?: {
      ok: boolean;
      source?: string;
      syncedAt?: string | null;
      count?: number;
      error?: string | null;
      applied?: boolean;
      totals?: { renamed: number; disabled: number; available: number };
      changes?: Array<{
        virtualId: string;
        renamed: Array<{ id: string; from: string; to: string }>;
        missing: Array<{ id: string; model: string; enabled: boolean }>;
        available: Array<{ model: string }>;
        applied: boolean;
      }>;
    } | null;
  }>(
    '/v1/models/refresh',
    { method: 'POST' },
    key,
  );

/** 清除可用性标记。缺省 model 时清全部。 */
export const clearModelsStatus = (model: string | undefined, key: string) =>
  api<{ cleared: string }>(
    `/v1/models/status${model ? `?model=${encodeURIComponent(model)}` : ''}`,
    { method: 'DELETE' },
    key,
  );

export const probeModel = (model: string, key: string) =>
  api<{ ok: boolean; message?: string }>('/v1/admin/models/probe', { method: 'POST', body: { model } }, key);

export const getCatalogStatus = (key: string, signal?: AbortSignal) =>
  api<{ object: string; syncedAt?: string; count?: number }>('/v1/admin/catalog/status', { signal }, key);

/** 模型画像：由 traffic 日志聚合，补充请求数与错误数。 */
export interface ModelUsageStat {
  model: string;
  requests: number;
  errors: number;
  tokens: number;
  metered: number;
  unmetered: number;
  promptTokens: number;
  completionTokens: number;
  estimatedCost: number;
  avgDurationMs: number | null;
  toolCalls: number;
}

/** days 范围 1-30（后端 clamp）。 */
export const getModelUsageStats = (days: number, key: string, signal?: AbortSignal) =>
  api<{ object: string; days: number; generatedAt: string; data: ModelUsageStat[] }>(
    `/v1/admin/models/stats?days=${days}`,
    { signal },
    key,
  );