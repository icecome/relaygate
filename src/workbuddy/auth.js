'use strict';
/**
 * workbuddy/auth.js — WorkBuddy（腾讯 CodeBuddy 系）认证与账号接入。
 *
 * 凭据来源（对标 trae 的 storage.json 抓取）：桌面客户端登录态为 JSON 文件。
 * 两代布局并存，路径统一由 platform/variant#clientAuthDirs 给出：
 *   - ≤ 5.12.x：%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info
 *   - ≥ 5.13.x：~/.workbuddy/auth/workbuddy-desktop.info（首次启动时自动迁移旧文件）
 * 结构为 { account:{uid,nickname,phoneNumber,...}, auth:{accessToken, refreshToken,
 * expiresIn(60d), refreshExpiresIn(90d), expiresAt(ms), domain} }。
 *
 * 上游（规格见 TraeWorkAssistant workbuddy-product-design.md）：
 *   - chat:        POST {chatHost}/v2/chat/completions（OpenAI 兼容 SSE）
 *   - 刷新:        POST https://www.codebuddy.cn/v2/plugin/auth/token/refresh（X-Refresh-Token 头，空体 {}）
 *   - 余额/验证:   POST {billingBase}/billing/meter/get-user-resource-summary
 *   统一认证头：Authorization Bearer + 桌面端身份（UA "WorkBuddy/<桌面版本> … CLI/<CLI 版本>"、
 *   X-IDE-Type/Name/Version、X-Private-Data、x-codebuddy-request、acp-connection-id、
 *   X-Agent-Runtime/X-Agent-Type/X-Agent-Core）+ X-User-Id + X-Domain + X-Product: SaaS
 *   红线：chat 请求绝不携带 X-Refresh-Token。
 *
 * 2026-10-21 渠道校验事故（HTTP 400 code=11128「Illegal API invocation from an
 * unapproved channel」）后，chat 面不再用 `CLI/… CodeBuddy/…` + `X-Client-Platform: web`
 * 这套「插件」身份，改为桌面端身份 + 会话/追踪头。取证与逐项验证见
 * docs/05-incidents/workbuddy-channel-detection-2026-10-21.md 与 scripts/probes/probe-wb-*.js。
 *
 * SSRF 防御：所有上游 URL 由「区域枚举（cn|global）→ 常量映射」生成，
 * 用户输入最多选择区域，永不直接参与 URL 拼接。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const variant = require('../platform/variant');

const WB_HOSTS = variant.variantOf(variant.WORKBUDDY).hosts;
const WB_IDENTITY = variant.variantOf(variant.WORKBUDDY).identity;
const WB_ERR = variant.variantOf(variant.WORKBUDDY).errors;

// 凭据目录与文件名都取自 platform/variant：客户端两代布局（≤ 5.12.x 的
// %LOCALAPPDATA%\CodeBuddyExtension\... 与 ≥ 5.13.x 的 ~/.workbuddy/auth）
// 由 clientAuthDirs 统一给出，本文件不再各写一份路径。
const AUTH_FILE_NAME = variant.variantOf(variant.WORKBUDDY).clientAuth.fileName;
const UA = process.env.WB_UA || WB_IDENTITY.userAgent;
const APP_VERSION = process.env.WB_APP_VERSION || WB_IDENTITY.appVersion;
const CLI_VERSION = process.env.WB_CLI_VERSION || WB_IDENTITY.cliVersion;
const REFRESH_URL = WB_HOSTS.tokenRefresh;

// 常量映射表（全部字面量；region 仅允许 'cn' | 'global'）
const CHAT_HOSTS = WB_HOSTS.chat;
const BILLING_BASES = WB_HOSTS.billing;
const DOMAINS = WB_HOSTS.domain;

/** 由 domain/host 字符串推导区域枚举（无法识别时归为 cn）。
 *  region 判定与规范化取自 platform/variant（平台差异单一事实源），
 *  本地不再各写一份，避免与 Trae 侧的判定口径分叉。 */
const regionOf = variant.regionOf;
const validRegion = variant.validRegion;

/**
 * 定位桌面端 auth 文件：两代布局的主文件优先（新版 ~/.workbuddy/auth 在前），
 * 其次取最新的轮转备份。
 *
 * 按目录逐个判定而不是只看单一目录：5.13.x 刚迁移完的机器上，
 * 新版目录有主文件、旧目录只剩备份；反过来 5.12.x 机器上新版目录不存在。
 * 两代都看才能覆盖「升级中」「未升级」「降级回滚」三种状态。
 */
function locateAuthFile() {
  const dirs = variant.clientAuthDirs(variant.WORKBUDDY);
  const mainName = AUTH_FILE_NAME;
  for (const dir of dirs) {
    const main = path.join(dir, mainName);
    if (fs.existsSync(main)) return main;
  }
  const candidates = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith('workbuddy-desktop.') || !f.endsWith('.info')) continue;
      const full = path.join(dir, f);
      try { candidates.push({ full, mtime: fs.statSync(full).mtimeMs }); } catch { /* 跳过不可读 */ }
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates.length ? candidates[0].full : null;
}

/** 读取并归一化 auth 文件（region 为枚举）。
 *  新版桌面客户端将 accessToken/refreshToken 存为 {$wbEncrypted:1, envelope} 加密对象，
 *  本项目无法解密——这类字段归一化为 null，避免无效值流进请求头或账号库。 */
function plainToken(v) {
  return (typeof v === 'string' && v && !v.startsWith('[object')) ? v : null;
}

/**
 * 从 JWT 里取 exp（毫秒）。WorkBuddy 的 accessToken / refreshToken 都是标准 JWT，
 * payload.exp 是**上游签发时写死的绝对时刻**，不受「什么时候读到它」影响，
 * 因此是唯一可离线推导的权威到期时间。
 *
 * 为什么必须靠它：续期响应（POST /v2/plugin/auth/token/refresh）实测只返回
 * {accessToken, refreshToken, expiresAt}，**不返回 refreshExpiresAt / refreshExpiresIn**；
 * 而桌面端 .info 文件里的 refreshExpiresIn 是「相对写入那一刻的剩余秒数」，
 * 文件放旧了再拿它加 now 会把到期时间算到未来去。
 */
function jwtExpMs(token) {
  try {
    const seg = String(token || '').split('.')[1];
    if (!seg) return null;
    const payload = JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
    return payload && payload.exp ? payload.exp * 1000 : null;
  } catch { return null; }
}

function readAuthFile(filePath) {
  const file = filePath || locateAuthFile();
  if (!file || !fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const acc = raw.account || {};
  const auth = raw.auth || {};
  const accessToken = plainToken(auth.accessToken);
  const refreshToken = plainToken(auth.refreshToken);
  if (!accessToken && !refreshToken) return null;
  /*
   * 到期时间的取值优先级（2026-11-25 修正）：
   *   1) 文件里的**绝对**时间戳 expiresAt / refreshExpiresAt（客户端自己算好的）；
   *   2) JWT 的 exp（上游签发时刻，同样绝对）；
   *   3) 最后才用 refreshExpiresIn / expiresIn 相对秒数兜底。
   *
   * 之前只看 (1) 的 expiresAt 和 (3) 的 refreshExpiresIn：
   *   - 客户端其实一直写着 refreshExpiresAt（绝对毫秒），代码却只读 refreshExpiresIn，
   *     于是「10 月 26 日写下的文件」被当成「从现在起还有 716 小时」，
   *     到期时间被算到 2027 年去；反过来，账号库里存的那份又因为只在导入时写一次，
   *     导入满 30 天后就永远显示「已过期」。两边都是同一个病根：不认绝对时间。
   */
  const absAccess = Number(auth.expiresAt) > 0 ? Number(auth.expiresAt) : null;
  const absRefresh = Number(auth.refreshExpiresAt) > 0 ? Number(auth.refreshExpiresAt) : null;
  return {
    file,
    uid: acc.uid || null,
    nickname: plainToken(acc.nickname) || null,
    phoneNumber: acc.phoneNumber || null,
    uin: acc.uin || null,
    accessToken,
    refreshToken,
    expiresAtMs: absAccess
      || jwtExpMs(accessToken)
      || (auth.expiresIn ? Date.now() + Number(auth.expiresIn) * 1000 : null),
    refreshExpiresAtMs: absRefresh
      || jwtExpMs(refreshToken)
      || (auth.refreshExpiresIn ? Date.now() + Number(auth.refreshExpiresIn) * 1000 : null),
    region: regionOf(auth.domain),
  };
}

/** chat 上游 base（存入账号 host 字段）。 */
function chatHost(region) {
  return variant.hostFor(CHAT_HOSTS, validRegion(region));
}

/** 计费/验证 base。 */
function billingBase(region) {
  return variant.hostFor(BILLING_BASES, validRegion(region));
}

/** 32 位十六进制随机串（追踪 id）。 */
function traceHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * 追踪头组：桌面端每次请求都带 W3C traceparent + B3 多段。
 * 缺失这些头不影响鉴权，但它们是「官方客户端发出的请求」的形状特征之一，
 * 渠道校验恢复后仍应保持（见 app.asar main/server.js#applyTraceHeaders）。
 */
function traceHeaders() {
  const traceId = traceHex(16);
  const spanId = traceHex(8);
  const parentId = traceHex(8);
  return {
    'traceparent': `00-${traceId}-${spanId}-01`,
    'b3': `${traceId}-${spanId}-1-${parentId}`,
    'X-B3-TraceId': traceId,
    'X-B3-SpanId': spanId,
    'X-B3-ParentSpanId': parentId,
    'X-B3-Sampled': '1',
    'X-Trace-ID': traceId,
  };
}

/**
 * 计费/签到面的认证头（web 身份）。
 *
 * billing/checkin/catalog 这些是**网页端**接口，上游按 web 端校验；
 * 把它们改成桌面端身份反而会掉进另一套校验，故保持原样。
 * extra 用于追加（如 X-Refresh-Token）。
 */
function authHeaders(info, extra) {
  const r = validRegion(info.region);
  const domain = variant.hostFor(DOMAINS, r);
  const base = variant.hostFor(BILLING_BASES, r);
  return Object.assign({
    'Content-Type': 'application/json',
    'Authorization': 'Bearer ' + String(info.accessToken || '').slice(0, 4096),
    'User-Agent': UA,
    'X-Requested-With': 'XMLHttpRequest',
    'X-User-Id': String(info.uid || '').slice(0, 64),
    'X-Enterprise-Id': '',
    'X-Domain': domain,
    'X-Product': 'SaaS',
    'X-Client-Platform': 'web',
    'Origin': base,
    'Referer': base + '/',
  }, extra || {});
}

/**
 * chat 面的认证头（桌面端身份）—— 这是 11128 的核心修复点。
 *
 * 与 authHeaders 的差异（逐项都有取证，见 docs/05-incidents/workbuddy-channel-detection-2026-10-21.md）：
 *   1. UA 以 `WorkBuddy/<appVersion>` 开头（原来只有 CLI/CodeBuddy，属插件身份）；
 *   2. 带 X-IDE-Type/Name/Version（桌面端写死 WorkBuddy + 桌面版本）；
 *   3. 带 X-Private-Data: true（关闭隐私数据通道，桌面端默认值）；
 *   4. 带 x-codebuddy-request: 1（桌面端对自家后端的请求标记）；
 *   5. 带 X-Conversation-（ID / Request-ID / Message-ID）与 X-Request-ID、X-Agent-Intent、
 *      X-Agent-Purpose（会话级幂等键，上游按它做去重与链路归因；缺失时部分通道会
 *      判为非客户端直连）；
 *   6. 带 traceparent/B3 追踪头；
 *   7. **不带** X-Client-Platform: web —— 那是插件/网页身份，与桌面端互斥；
 *   8. **不带** Origin/Referer 指向 codebuddy.cn —— 桌面端 chat 不走浏览器同源策略，
 *      带网页 Origin 反而暴露「非桌面端」。
 *
 * 红线不变：绝不携带 X-Refresh-Token。
 *
 * @param {object} info {accessToken, uid, region}
 * @param {{conversationId?:string, requestId?:string, intent?:string, purpose?:string, extra?:object}} [opts]
 */
function chatHeaders(info, opts = {}) {
  const r = validRegion(info.region);
  const domain = variant.hostFor(DOMAINS, r);
  const conversationId = String(opts.conversationId || crypto.randomUUID());
  const conversationRequestId = String(opts.requestId || crypto.randomUUID());
  // 客户端 5.9.3（cli 2.165.0）实测形状（app.asar main/server.js#applyGatewayHeaders +
  // cli/dist/codebuddy-lite-wb.mjs#buildConversationHeaders）：
  //   - 多出 acp-connection-id（会话级 UUID，同会话稳定）、X-Agent-Runtime、X-Agent-Type；
  //   - X-Request-ID 与 X-Conversation-Message-ID 是同一个「去连字符 UUID」（messageId），
  //     不再是 conversationRequestId；X-Conversation-Request-ID 才是会话请求键。
  // 5.13.0（cli 2.185.0）追加 X-Agent-Core: agent-cli，buildConversationHeaders 与
  // applyGatewayHeaders 两条路径都无条件写入；同批的 X-Feature-Module 只在
  // ideType/ideName 均为 cli 时才写（桌面端不写），故此处也不带。
  const messageId = crypto.randomUUID().replace(/-/g, '');
  const base = {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'Authorization': 'Bearer ' + String(info.accessToken || '').slice(0, 4096),
    'User-Agent': UA,
    'x-requested-with': 'XMLHttpRequest',
    'X-User-Id': String(info.uid || '').slice(0, 64),
    'X-Domain': domain,
    'X-Product': WB_IDENTITY.product || 'SaaS',
    'X-IDE-Type': WB_IDENTITY.ideType,
    'X-IDE-Name': WB_IDENTITY.ideName,
    'X-IDE-Version': APP_VERSION,
    'X-Private-Data': WB_IDENTITY.privateData,
    'x-codebuddy-request': '1',
    'acp-connection-id': String(opts.acpConnectionId || crypto.randomUUID()),
    'X-Conversation-ID': conversationId,
    'X-Conversation-Request-ID': conversationRequestId,
    'X-Conversation-Message-ID': messageId,
    'X-Request-ID': messageId,
    'X-Agent-Intent': opts.intent || 'craft',
    'X-Agent-Runtime': opts.runtime || 'local-agent',
    'X-Agent-Type': opts.agentType || 'main',
    'X-Agent-Purpose': opts.purpose || 'conversation',
    'X-Agent-Core': opts.agentCore || WB_IDENTITY.agentCore,
  };
  return Object.assign(base, traceHeaders(), opts.extra || {});
}

/** 底层请求（仅 https），返回 {status, json, text}。 */
function request(url, options) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, Object.assign({ method: 'POST' }, options), (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(d); } catch (e) { /* 非 JSON 保留原文 */ }
        resolve({ status: res.statusCode, json, text: d.slice(0, 500) });
      });
    });
    req.on('error', reject);
    if (options && options.body) req.write(options.body);
    req.end();
  });
}

/**
 * 验证账号有效性并返回余额摘要（登录验证 + 余额一体）。
 * 端点：POST {billingBase}/billing/meter/get-user-resource-summary。
 */
async function verify(info) {
  const url = billingBase(validRegion(info.region)) + '/billing/meter/get-user-resource-summary';
  const r = await request(url, {
    headers: authHeaders(info, { 'X-Client-Platform': 'web' }),
    body: JSON.stringify({}),
  });
  if (r.status === 401 || r.status === 403) {
    return { valid: false, reason: 'token 无效或已过期（HTTP ' + r.status + '）' };
  }
  if (r.status !== 200 || !r.json) {
    return { valid: false, reason: '上游异常 HTTP ' + r.status + ' ' + (r.text || '').slice(0, 120) };
  }
  // 宽容解析：余额 = 各资源包剩余求和
  // 兼容形态：data.Packages[]（实测主形态，CycleRemainCapacity/CycleTotalCapacity）
  //           data.Accounts[].resources[].remaining（TWA 文档形态）
  const data = (r.json.data || r.json.Data || r.json) || {};
  const packagesRaw = data.Packages || data.packages || [];
  const accountsRaw = data.Accounts || (data.data && data.data.Accounts) || (data.Response && data.Response.Data && data.Response.Data.Accounts) || [];
  let remaining = 0;
  const resources = [];
  const num = (v) => { const n = v != null ? Number(v) : NaN; return Number.isFinite(n) ? n : null; };
  for (const p of Array.isArray(packagesRaw) ? packagesRaw : []) {
    const rem = num(p.CycleRemainCapacity) != null ? num(p.CycleRemainCapacity) : num(p.remaining);
    const total = num(p.CycleTotalCapacity) != null ? num(p.CycleTotalCapacity) : num(p.CycleCapacitySizePrecise);
    if (rem != null) { remaining += rem; resources.push({ code: p.PackageCode || '', remaining: rem, total: total || null, unit: p.CapacityUnit || 'credits' }); }
  }
  for (const a of Array.isArray(accountsRaw) ? accountsRaw : []) {
    for (const p of Array.isArray(a.resources || a.Resources) ? (a.resources || a.Resources) : []) {
      const rem = num(p.remaining) != null ? num(p.remaining) : num(p.Remaining);
      if (rem != null) { remaining += rem; resources.push({ name: p.name || p.Name || '', remaining: rem }); }
    }
  }
  return { valid: true, balance: Math.round(remaining * 100) / 100, resources, region: validRegion(info.region), raw: r.json };
}

/**
 * 刷新 token：POST /v2/plugin/auth/token/refresh（X-Refresh-Token 头，空体 {}）。
 * 返回 {accessToken, refreshToken, expiresAt(ISO)}。
 *
 * ## 为什么必须单飞（single-flight）
 *
 * 上游 refreshToken 是**单次使用**的：每换一次就作废旧值，且旧值被再次提交会被
 * 判定为「token 重用」，触发 `invalid_grant: refresh token revoked` 并**整族连坐**
 * ——同一登录会话（JWT 的 sid）下所有世代一起作废（2026-12-05 实测：4 个账号
 * 的全部历史世代 refreshToken 均回 12153）。
 *
 * 而本项目有多条链路会同时续期同一账号：转发前 ensureAuth、成长中心、签到、
 * 余额刷新、每日保活、15 分钟一次的 token sweep、轮换前的 verifyRefresh。
 * 两路同时读到同一份账号记录就会 POST 同一个 rt，第二个请求即是「重用」。
 *
 * 因此按 refreshToken 指纹合并并发请求：同一 rt 在同一时刻只发出一次，
 * 所有调用方共享同一个 Promise 结果。指纹只用于内存 Map 的键，不落盘、不打印。
 */
const _refreshInflight = new Map();

/** rt 的短指纹（仅作内存去重键，不可逆、不入日志）。 */
function refreshKey(refreshToken) {
  const s = String(refreshToken || '');
  if (!s) return '';
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

async function refreshOnce(refreshToken) {
  const headers = authHeaders({ region: 'cn' }, { 'X-Refresh-Token': String(refreshToken || '').slice(0, 4096) });
  delete headers.Authorization; // 刷新端点用 X-Refresh-Token，不带旧 Bearer
  const r = await request(REFRESH_URL, { headers, body: JSON.stringify({}) });
  const data = (r.json && r.json.data) || null;
  if (r.status !== 200 || !data || !(data.accessToken || data.access_token)) {
    const meta = (r.json && r.json.ResponseMetadata) || {};
    /*
     * 上游失败回包是 {code, msg}（如 12153 / "…refresh token revoked"），
     * 而旧代码只读 message / ResponseMetadata.Message —— 两者都不存在，
     * 于是错误信息退化成光秃秃的「刷新失败 HTTP 401」，看不出是「被吊销」
     * 还是「网络问题」，用户只能去猜要不要重新登录。
     */
    const bizCode = r.json && r.json.code != null ? Number(r.json.code) : null;
    const msg = (r.json && (r.json.msg || r.json.message)) || meta.Message || '';
    const err = new Error(`刷新失败 HTTP ${r.status}${bizCode != null ? ` code=${bizCode}` : ''}${msg ? ` ${msg}` : ''}`.trim());
    err.code = bizCode;
    err.http = r.status;
    err.revoked = /revoked|invalid_grant/i.test(String(msg));
    throw err;
  }
  const accessToken = data.accessToken || data.access_token;
  const nextRefreshToken = data.refreshToken || data.refresh_token || refreshToken;
  const expiresIn = Number(data.expiresIn) || 5184000;
  /*
   * 续期响应实测字段：{accessToken, refreshToken, expiresAt}——**没有**
   * refreshExpiresAt / refreshExpiresIn（2026-11-25 对本机账号实测，见
   * output/_diag_wb_refresh_probe.js）。而 refreshToken 每次续期都换发新的
   * 30 天有效期，所以「新的 refreshToken 何时过期」只能从它自己的 JWT exp 取。
   *
   * 这也是「7 个账号需重新登录」的直接病根：调用方此前不写 refreshExpiredAt，
   * 库里那一列永远停在导入时的那一刻，导入满 30 天后就永久判为已过期。
   */
  const refreshExpiresAtMs = jwtExpMs(nextRefreshToken)
    || (data.refreshExpiresAt ? Number(data.refreshExpiresAt) : null);
  return {
    accessToken,
    refreshToken: nextRefreshToken,
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    refreshExpiresAt: refreshExpiresAtMs ? new Date(refreshExpiresAtMs).toISOString() : null,
  };
}

function refresh(refreshToken) {
  const key = refreshKey(refreshToken);
  if (!key) return refreshOnce(refreshToken);
  const hit = _refreshInflight.get(key);
  if (hit) return hit;
  const p = refreshOnce(refreshToken).finally(() => {
    // 只在仍是自己时才删：期间可能有新的同 key 请求挂上来（理论上不会，
    // 因为 key 就是 rt 指纹，但保留这层判断可避免误删后来者）
    if (_refreshInflight.get(key) === p) _refreshInflight.delete(key);
  });
  _refreshInflight.set(key, p);
  return p;
}

/** 上游业务码：今日已签到（实测 HTTP 200 / code=10001）。 */
const CHECKIN_CODE_ALREADY = WB_ERR.alreadyCheckedIn[0];

/**
 * 每日签到状态（只读，不消耗签到次数）。
 * 端点：POST {billingBase}/v2/billing/meter/checkin-activity-status（体 {}）。
 * 客户端 buildHeaders 只需 accessToken/uid/domain；Turing 设备 token（X-Device-Token）
 * 为可选增强，缺失时后端按默认走（实测无该头同样 200）。
 * 返回 {checkedIn, streakDays, dailyCredit, todayCredit, totalCredits, dates, raw}。
 */
async function checkinStatus(info) {
  const url = billingBase(validRegion(info.region)) + '/v2/billing/meter/checkin-activity-status';
  const r = await request(url, { headers: authHeaders(info), body: '{}' });
  if (r.status === 401 || r.status === 403) {
    return { ok: false, reason: 'token 无效或已过期（HTTP ' + r.status + '）' };
  }
  if (r.status !== 200 || !r.json) {
    return { ok: false, reason: '上游异常 HTTP ' + r.status + ' ' + (r.text || '').slice(0, 120) };
  }
  if (r.json.code !== 0) {
    return { ok: false, reason: r.json.msg || ('上游返回 code ' + r.json.code), code: Number(r.json.code) || 0, raw: r.json };
  }
  const d = r.json.data || {};
  return {
    ok: true,
    active: !!d.active,
    checkedIn: !!d.today_checked_in,
    streakDays: d.streak_days ?? null,
    dailyCredit: d.daily_credit ?? null,
    todayCredit: d.today_credit ?? null,
    totalCredits: d.total_credits ?? null,
    dates: Array.isArray(d.checkin_dates) ? d.checkin_dates : [],
    themeName: d.theme_name || null,
    activityName: d.activity_name || null,
    season: d.season ?? null,
    endTime: d.end_time || null,
    raw: r.json,
  };
}

/**
 * 每日签到（真实领取）。端点：POST {billingBase}/v2/billing/meter/daily-checkin（体 {}）。
 * 成功判定：HTTP 200 且 code===0。code=10001 视为已签到（alreadyCheckedIn）。
 * 返回 {ok, credited, alreadyCheckedIn, code, reason, ...}。
 */
async function checkin(info) {
  const url = billingBase(validRegion(info.region)) + '/v2/billing/meter/daily-checkin';
  const r = await request(url, { headers: authHeaders(info), body: '{}' });
  if (r.status === 401 || r.status === 403) {
    return { ok: false, reason: 'token 无效或已过期（HTTP ' + r.status + '）', code: 0 };
  }
  if (r.status !== 200 && r.status !== 400 && !r.json) {
    return { ok: false, reason: '上游异常 HTTP ' + r.status + ' ' + (r.text || '').slice(0, 120), code: 0 };
  }
  const code = r.json && r.json.code != null ? Number(r.json.code) : 0;
  const msg = (r.json && (r.json.msg || r.json.message)) || '';
  if (code === CHECKIN_CODE_ALREADY || msg.includes('已签到')) {
    return {
      ok: false,
      alreadyCheckedIn: true,
      code,
      reason: msg || 'already checked in',
      raw: r.json,
    };
  }
  if (r.status !== 200 || !r.json || code !== 0) {
    return {
      ok: false,
      code,
      reason: msg || ('上游返回 code ' + code + ' / HTTP ' + r.status),
      raw: r.json,
    };
  }
  const d = r.json.data || {};
  return {
    ok: true,
    code,
    credited: d.today_credit ?? d.daily_credit ?? d.credit ?? null,
    streakDays: d.streak_days ?? null,
    totalCredits: d.total_credits ?? null,
    alreadyCheckedIn: d.today_checked_in === true,
    raw: r.json,
  };
}

/** 解析资源包到期时间（毫秒时间戳或 "YYYY-MM-DD HH:MM:SS"）。 */
function parseCycleTime(ts) {
  if (ts == null || ts === '') return null;
  const n = Number(ts);
  if (Number.isFinite(n) && n > 1e12) return n; // ms
  if (Number.isFinite(n) && n > 1e9) return n * 1000; // s
  const parsed = Date.parse(String(ts).replace(' ', 'T') + (/[zZ+]|\d{2}:\d{2}$/.test(String(ts)) ? '' : '+08:00'));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 包的到期时刻（ms）：取「周期边界」与「扣费截止」中**较晚**者。
 *
 * 上游同时给 `CycleEndTime`（计量周期边界）与 `DeductionEndTime`（额度真正作废时刻）。
 * 用脚本 `scripts/probes/probe-wb-pack-fields.js` 实测某个真实账号的 70 条包：
 *   - 69 条两者**完全相等**（单周期包，积分确实在周期边界失效）；
 *   - 唯一不同的是「CodeBuddy个人体验版」：`CycleEndTime=2026-10-31`（17 天后）
 *     而 `DeductionEndTime=2034-12-12`（8.1 年后），且该包 `CycleCapacityRemain=500`
 *     —— 真有 500 可用积分。
 *
 * 若取 `CycleEndTime`，FEFO 会把这 500 个「2034 年才作废」的积分当成「17 天后作废」，
 * 于是排到别的账号真正临期的积分前面被优先烧掉；参照项目在 Trae 上实测到的是同一形态
 * （其结论原文：「取 CycleEndTime 会把每月刷新的套餐判成'马上作废'」）。
 *
 * 取较晚者对单周期包**行为不变**（两者相等），只在对真有长期积分的包上改变排序，
 * 因此改动面极小。不加这个 max 反而有风险：取 `DeductionEndTime` 单值会让某些
 * 上游只填了周期边界的包失去到期信息。
 */
function packExpireMs(cycleRaw, deductRaw) {
  const c = parseCycleTime(cycleRaw);
  const d = parseCycleTime(deductRaw);
  if (c != null && d != null) return Math.max(c, d);
  if (d != null) return d;
  return c;
}

/**
 * 查询资源包明细（含到期时间），供余额/临期展示。
 * 与网页端 plans-usage 一致：summary 取 PackageCodes，free/paid 取包容量与到期时刻
 * （到期时刻的取法见 packExpireMs：周期边界与扣费截止取较晚者）。
 * 失败不抛错，返回空列表（不影响签到主流程）。
 */
async function fetchResourcePacks(info) {
  const base = billingBase(validRegion(info.region));
  const post = async (path, payload) => {
    const headers = authHeaders(info, {
      'Origin': base,
      'Referer': base + '/profile/plans-usage',
    });
    return request(base + path, { headers, body: JSON.stringify(payload || {}) });
  };

  const out = { packs: [], totalRemaining: 0 };
  try {
    const summary = await post('/billing/meter/get-user-resource-summary', {});
    if (summary.status !== 200 || !summary.json) return out;
    const data = summary.json.data || summary.json.Data || {};
    const codes = (data.Packages || data.packages || [])
      .map((p) => p && (p.PackageCode || p.packageCode))
      .filter(Boolean);
    if (!codes.length) return out;

    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date();
    dayEnd.setHours(23, 59, 59, 999);
    const fmt = (d) => d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0') + ' ' +
      String(d.getHours()).padStart(2, '0') + ':' +
      String(d.getMinutes()).padStart(2, '0') + ':' +
      String(d.getSeconds()).padStart(2, '0');

    const slices = [
      ['/billing/meter/get-user-resource-free-packages', {
        PageNumber: 1, PageSize: 200, PackageCodes: codes, Status: [0, 3],
        SlicePeriodStartTime: fmt(dayStart), SlicePeriodEndTime: fmt(dayEnd),
      }],
      ['/billing/meter/get-user-resource-paid-packages', {
        PageNumber: 1, PageSize: 200, PackageCodes: codes, Status: [0, 3], NeedRenewInfo: true,
      }],
    ];

    const seen = new Set();
    for (const [path, payload] of slices) {
      try {
        const r = await post(path, payload);
        if (r.status !== 200 || !r.json) continue;
        const accounts = (r.json.data || r.json.Data || {}).Accounts || [];
        for (const a of accounts) {
          const id = a.AccountId || a.accountId;
          if (id != null && seen.has(id)) continue;
          if (id != null) seen.add(id);
          const cycleMs = parseCycleTime(a.CycleEndTime || a.cycleEndTime);
          const deductMs = parseCycleTime(a.DeductionEndTime || a.deductionEndTime);
          const expireMs = packExpireMs(a.CycleEndTime || a.cycleEndTime, a.DeductionEndTime || a.deductionEndTime);
          const remaining = a.CycleCapacityRemain != null
            ? Number(a.CycleCapacityRemain)
            : (a.remaining != null ? Number(a.remaining) : null);
          if (!Number.isFinite(remaining) || remaining <= 0) continue;
          const limit = a.CycleCapacitySize != null
            ? Number(a.CycleCapacitySize)
            : (a.CycleCapacitySizePrecise != null ? Number(a.CycleCapacitySizePrecise) : null);
          const pack = {
            name: a.PackageName || a.PackageCode || a.packageName || null,
            packId: id != null ? String(id) : null,
            expireTime: expireMs != null ? Math.floor(expireMs / 1000) : null,
            limit: Number.isFinite(limit) ? limit : null,
            used: Number.isFinite(limit) ? Math.max(limit - remaining, 0) : 0,
            remaining,
            unlimited: false,
          };
          // 长期积分是可观测事实，不该只体现在排序里：把「扣费截止远晚于周期边界」
          // 这件事打出来，用户与排查者才知道 FEFO 为什么这样排。
          if (cycleMs != null && deductMs != null && deductMs - cycleMs > 86400000) {
            console.log(`[wb-packs] ${pack.name || pack.packId} 额度扣费截止 `
              + `${new Date(deductMs).toISOString().slice(0, 10)} 晚于周期边界 `
              + `${new Date(cycleMs).toISOString().slice(0, 10)}，FEFO 按前者排序（剩 ${remaining}）`);
          }
          out.packs.push(pack);
          out.totalRemaining += remaining;
        }
      } catch (e) {
        // 单包列表失败不阻断
      }
    }
  } catch (e) {
    // 资源查询失败不影响主流程
  }
  return out;
}

module.exports = {
  locateAuthFile,
  readAuthFile,
  regionOf,
  validRegion,
  authHeaders,
  chatHeaders,
  traceHeaders,
  chatHost,
  billingBase,
  verify,
  refresh,
  checkinStatus,
  checkin,
  fetchResourcePacks,
  parseCycleTime,
  packExpireMs,
  CHECKIN_CODE_ALREADY,
  UA,
  APP_VERSION,
  CLI_VERSION,
};
