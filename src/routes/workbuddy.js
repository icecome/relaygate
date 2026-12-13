'use strict';
/**
 * routes/workbuddy.js —— WorkBuddy 账号接入端点（抓取 / 导入 / 登录验证）。
 * 挂载前缀：/v1/workbuddy（见 index.js），管理鉴权按路由注入。
 *
 * 导入的账号默认 enabled=false：上游为 OpenAI 兼容原样转发通道
 * （copilot.tencent.com/v2/chat/completions），与 Trae 转换层不同；待上游对接
 * （里程碑 2）后再启用，避免污染 Trae 账号池调度。
 *
 * 安全：凭据只来自本机桌面客户端 auth 文件与账号库，不接受请求体传入的
 * token（切断用户输入进入上游请求的路径）；上游 URL 由 workbuddy/auth.js
 * 的常量映射按区域枚举生成。
 */
const { Router } = require('express');
const store = require('../credentials/store');
const wbAuth = require('../workbuddy/auth');
const wbOauth = require('../workbuddy/oauth');
const variant = require('../platform/variant');
const { wbCheckinAccount, wbCheckinAllEnabled } = require('../upstream/wb-checkin');
const { authenticateAdmin } = require('../middleware/auth');
const { maskSecret: maskToken } = require('../lib/mask');
const { replyUpstreamError } = require('../lib/upstream-error');

const router = Router();
const admin = (req, res, next) => authenticateAdmin(req, res, next);

/** 读取本机桌面客户端登录态（脱敏）。 */
router.get('/local', admin, (req, res) => {
  try {
    const info = wbAuth.readAuthFile();
    if (!info) {
      // 2026-09-24 起客户端把 token 写成 {$wbEncrypted, envelope}；readAuthFile 的
      // plainToken() 只认明文字符串，因此这类文件同样走到这里。一句笼统的「未找到」
      // 会让用户反复登录反复撞墙，必须把两种情况分开讲。
      const fs = require('fs');
      const path = require('path');
      const dirs = variant.clientAuthDirs(variant.WORKBUDDY);
      const name = variant.variantOf(variant.WORKBUDDY).clientAuth.fileName;
      let encrypted = false;
      try {
        for (const dir of dirs) {
          if (!dir || !fs.existsSync(dir)) continue;
          for (const f of fs.readdirSync(dir)) {
            if (!f.startsWith('workbuddy-desktop') || !f.endsWith('.info')) continue;
            const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
            if (j && j.auth && j.auth.accessToken && typeof j.auth.accessToken === 'object') { encrypted = true; break; }
          }
          if (encrypted) break;
        }
      } catch { /* 探测失败按未登录处理 */ }
      return res.json({
        found: false,
        code: encrypted ? 'WB_TOKEN_ENCRYPTED' : 'WB_LOCAL_NOT_FOUND',
        hint: encrypted
          ? '客户端已登录，但凭据已被客户端加密（2026-09-24 起，token 为 $wbEncrypted 对象，'
            + '密钥由客户端进程持有、离线无法解密）。请改用「粘贴凭据导入」，'
            + '并按 docs/02-technical/workbuddy-at-rest-crypto.md 先解出明文 JWT。'
          : `未找到 WorkBuddy 桌面端登录态（${dirs.map((d) => path.join(d, name)).join(' 或 ')}）`,
      });
    }
    res.json({
      found: true,
      file: info.file,
      uid: info.uid,
      nickname: info.nickname,
      phoneNumber: info.phoneNumber,
      region: info.region,
      expiresAt: info.expiresAtMs ? new Date(info.expiresAtMs).toISOString() : null,
      accessToken: maskToken(info.accessToken),
      refreshToken: maskToken(info.refreshToken),
    });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

/** 将 WorkBuddy 登录态导入账号库（默认 enabled=false，同 userId 去重更新）。
 *  凭据来源二选一：本机桌面客户端 auth 文件（默认，带在线验证）；
 *  或 body.infoJsonText —— 粘贴的 workbuddy-desktop.info 文件内容（跨机导入，
 *  不做在线验证、始终 enabled=false，导入后可用 /verify 补验）。 */
router.post('/import', admin, async (req, res) => {
  try {
    const labelOverride = (req.body && req.body.label) || null;
    let info;
    let verified = false;
    let check = null;

    const infoJsonText = (req.body && req.body.infoJsonText) || null;
    if (infoJsonText) {
      // 跨机导入：解析粘贴的 .info 文件内容（不做在线验证，凭据不回显）
      let raw;
      try { raw = JSON.parse(String(infoJsonText)); } catch (e) {
        return res.status(400).json({ error: { message: 'infoJsonText 不是合法 JSON', type: 'invalid_request_error' } });
      }
      const acc = raw.account || {};
      const auth = raw.auth || {};
      // 新版客户端把 token 存为 {$wbEncrypted,envelope} 加密对象（无法离线解密），
      // 复用 plainToken 归一化为 null，避免被 String() 成 "[object Object]" 污染账号库
      if (auth.accessToken && typeof auth.accessToken === 'object' && auth.accessToken.$wbEncrypted) {
        return res.status(400).json({
          error: {
            message: '新版客户端的 .info 文件中 token 已加密（$wbEncrypted 对象），无法直接导入。请在本机登录该账号后使用「方式一：抓取本机客户端登录态」导入。',
            type: 'invalid_request_error',
            code: 'WB_TOKEN_ENCRYPTED',
          },
        });
      }
      if (!auth.accessToken && !auth.refreshToken) {
        return res.status(400).json({ error: { message: '文件内容缺少 auth.accessToken/refreshToken', type: 'invalid_request_error' } });
      }
      info = {
        uid: acc.uid || null, nickname: acc.nickname || null, phoneNumber: acc.phoneNumber || null,
        accessToken: auth.accessToken || null, refreshToken: auth.refreshToken || null,
        expiresAtMs: auth.expiresAt || null, region: wbAuth.regionOf(auth.domain),
      };
    } else {
      info = wbAuth.readAuthFile();
      if (!info) return res.status(404).json({ error: { message: '未找到可导入的 WorkBuddy 登录态', type: 'not_found' } });
    }
    if (!info.accessToken && !info.refreshToken) {
      return res.status(400).json({ error: { message: '登录态缺少 accessToken/refreshToken', type: 'invalid_request_error' } });
    }

    const userId = info.uid || info.phoneNumber || null;
    let account;
    // 与 workbuddy/oauth.js 同源：去重限定在 WorkBuddy 账号内，避免 uid 碰撞
    // 时把其他平台账号改写成 WB 账号并覆盖其 token。
    const existing = userId && store.list().find(
      (a) => a.edition === 'workbuddy' && String(a.userId) === String(userId),
    );
    const patch = {
      label: labelOverride || info.nickname || info.phoneNumber || (userId ? 'wb-' + String(userId).slice(-6) : 'workbuddy'),
      edition: 'workbuddy',
      source: 'workbuddy',
      token: info.accessToken || null,
      refreshToken: info.refreshToken || null,
      expiredAt: info.expiresAtMs ? new Date(info.expiresAtMs).toISOString() : null,
      /*
       * refreshToken 自己的到期时间（2026-11-25 补）。
       *
       * 此前这条导入路径只写 expiredAt，refresh_expired_at 保持 null 或旧值。
       * 前端 keepaliveOf() 判「需重新登录」读的正是这一列：null 时尚且只显示
       * 「到期未知」，一旦某次导入把它写成一个固定时刻（旧脚本 / 旧版本写过），
       * 之后就再没有任何链路更新它 —— 导入满 30 天即永久误报。
       * 这里按 readAuthFile() 归一化后的绝对值写入，与真实凭据同源。
       */
      ...(info.refreshExpiresAtMs
        ? { refreshExpiredAt: new Date(info.refreshExpiresAtMs).toISOString() }
        : {}),
      userId,
      host: wbAuth.chatHost(info.region),
    };

    if (infoJsonText) {
      // 跨机粘贴导入：未在线验证，一律禁用，待 /verify 补验
      patch.enabled = false;
      account = existing && !forceFlag(req) ? store.update(existing.id, patch) : store.add(patch, 'workbuddy');
      account.action = existing && !forceFlag(req) ? 'updated' : 'created';
      account.verified = false;
    } else {
      // 本机抓取：在线验证（无效凭据不入库）
      check = await wbAuth.verify(info);
      if (!check.valid) {
        return res.status(400).json({ error: { message: '登录验证失败：' + check.reason, type: 'invalid_request_error' } });
      }
      patch.balance = check.balance != null ? check.balance : null;
      if (existing && !forceFlag(req)) {
        if (!existing.enabled) patch.enabled = false;
        account = store.update(existing.id, patch);
        account.action = 'updated';
      } else {
        patch.enabled = false; // 默认禁用，待 chat 上游对接后启用
        account = store.add(patch, 'workbuddy');
        account.action = 'created';
      }
      account.verifiedBalance = check.balance;
    }
    res.json(account);
  } catch (err) {
    res.status(500).json({ error: { message: err.message, type: 'internal_error' } });
  }
});

function forceFlag(req) { return !!(req.body && req.body.force); }

/** 无感登录新账号（免退出 OAuth）：POST /v1/workbuddy/oauth/start。 */
router.post('/oauth/start', admin, async (req, res) => {
  try {
    // 必须用 validRegion 而不是 regionOf：
    //   regionOf 是「由域名/主机串推导区域」（按 hosts.regionPattern 正则匹配，
    //   如 www.workbuddy.ai → global）；而这里收到的是前端下拉给出的**枚举** 'cn' | 'global'。
    //   把枚举喂给推导函数时 'global' 不含 "workbuddy.ai" 子串 → 被判成 'cn'，
    //   国际版授权链接/token/account 全部走国内 host（实测 regionOf('global') === 'cn'）。
    const region = wbAuth.validRegion(((req.body || {}).region) || 'cn');
    const r = await wbOauth.startLogin(region);
    res.json({ object: 'wb_oauth_start', ...r, region, pollUrl: '/v1/workbuddy/oauth/poll' });
  } catch (err) {
    if (!err.status) err.status = 502;
    replyUpstreamError(res, err, { tag: 'wb-oauth' });
  }
});

/** 无感登录轮询：GET /v1/workbuddy/oauth/poll?loginId=…。 */
router.get('/oauth/poll', admin, async (req, res) => {
  const loginId = String(req.query.loginId || '').trim();
  const status = req.query.status === '1' ? '1' : null;
  if (!loginId) return res.status(400).json({ error: { message: 'loginId required', type: 'invalid_request_error' } });
  try {
    const r = await wbOauth.poll(loginId);
    const payload = { object: 'wb_oauth_poll', ...r };
    if (status) payload.pending = wbOauth.pendingCount();
    res.json(payload);
  } catch (err) {
    if (!err.status) err.status = 502;
    replyUpstreamError(res, err, { tag: 'wb-oauth' });
  }
});

/** 取消一次未完成的无感登录（用户关闭弹窗 / 超时收尾）。 */
router.post('/oauth/cancel', admin, (req, res) => {
  const loginId = String((req.body || {}).loginId || '').trim();
  res.json({ ok: !!loginId && wbOauth.cancel(loginId) });
});

// 登录验证 + 余额查询（body {accountId}；缺省时验证本机登录态）。
router.post('/verify', admin, async (req, res) => {
  try {
    let info;
    let accountId = null;
    if (req.body && req.body.accountId) {
      accountId = String(req.body.accountId);
      const a = store.get(accountId);
      if (!a) return res.status(404).json({ error: { message: 'account not found', type: 'not_found' } });
      info = { accessToken: a.token, refreshToken: a.refreshToken, uid: a.userId, region: wbAuth.regionOf(a.host) };
    } else {
      info = wbAuth.readAuthFile();
    }
    if (!info || (!info.accessToken && !info.refreshToken)) {
      return res.status(404).json({ error: { message: '无可用 WorkBuddy 凭据', type: 'not_found' } });
    }
    const check = await wbAuth.verify(info);
    if (check.valid && accountId) {
      store.update(accountId, { balance: check.balance != null ? check.balance : null, errorCount: 0, coolUntil: null });
    }
    res.json(check);
  } catch (err) {
    res.status(500).json({ error: { message: err.message, type: 'internal_error' } });
  }
});

/** 手动触发 token 刷新（body {accountId}）。 */
router.post('/refresh', admin, async (req, res) => {
  try {
    const a = req.body && req.body.accountId && store.get(req.body.accountId);
    if (!a || !a.refreshToken) return res.status(404).json({ error: { message: '账号不存在或无 refreshToken', type: 'not_found' } });
    const r = await wbAuth.refresh(a.refreshToken);
    /*
     * 这是面板「刷新 Token」菜单的落点，也是用户手动自救的唯一入口。
     * 必须连 refreshExpiredAt 一起滚：否则用户点了刷新、token 确实换新了，
     * 「需重新登录」的红标却纹丝不动 —— 正是本次被报的「重新登录后提示不消失」。
     */
    store.update(a.id, {
      token: r.accessToken,
      refreshToken: r.refreshToken,
      expiredAt: r.expiresAt,
      ...(r.refreshExpiresAt ? { refreshExpiredAt: r.refreshExpiresAt } : {}),
      lastRefreshAt: new Date().toISOString(),
      lastKeepaliveAt: new Date().toISOString(),
      lastKeepaliveResult: 'ok（手动刷新）',
      errorCount: 0,
      coolUntil: 0,
    });
    res.json({ ok: true, expiredAt: r.expiresAt, refreshExpiredAt: r.refreshExpiresAt, accessToken: maskToken(r.accessToken) });
  } catch (err) {
    res.status(502).json({ error: { message: err.message, type: 'upstream_error' } });
  }
});

/** 解析签到用凭据：优先 body.accountId，缺省回退本机登录态。 */
function checkinInfo(req) {
  if (req.body && req.body.accountId) {
    const a = store.get(String(req.body.accountId));
    if (!a) return { error: { status: 404, message: 'account not found' } };
    return {
      info: { accessToken: a.token, refreshToken: a.refreshToken, uid: a.userId, region: wbAuth.regionOf(a.host) },
      accountId: a.id,
    };
  }
  const info = wbAuth.readAuthFile();
  if (!info) return { error: { status: 404, message: '无本机 WorkBuddy 登录态' } };
  return { info, accountId: null };
}

/**
 * 签到状态查询（只读，不消耗）。body {accountId} 可选，缺省查本机登录态。
 *
 * 顺带回写连登天数：这是**唯一一个不消耗积分**就能拿到 streak_days 的入口，
 * 面板「连登」列刷新时走这里最划算（对比 growth/daily-progress 一轮 = 每账号 7 次上游）。
 * 只在拿到数字时写，null 不覆盖旧值（与 upstream/wb-checkin.js 同口径）。
 */
router.post('/checkin-status', admin, async (req, res) => {
  try {
    const { error, info } = checkinInfo(req);
    if (error) return res.status(error.status).json({ error: { message: error.message, type: 'not_found' } });
    const st = await wbAuth.checkinStatus(info);
    try {
      const accountId = req.body && req.body.accountId ? String(req.body.accountId) : null;
      if (accountId && st && st.ok && st.streakDays != null) {
        require('../credentials/store').update(accountId, { checkinStreakDays: st.streakDays });
      }
    } catch { /* 回写失败不影响查询结果 */ }
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: { message: err.message, type: 'internal_error' } });
  }
});

/** 单账号每日签到（status → claim，写 lastCheckinResult）。body {accountId} */
router.post('/checkin', admin, async (req, res) => {
  try {
    if (req.body && req.body.accountId) {
      let r = null;
      try {
        r = await wbCheckinAccount(String(req.body.accountId));
      } catch (err) {
        // 失败也要推送（2026-10-18）：此前 notify 只在成功路径上，账号过期
        // （HTTP 401）时用户只看到前端 toast，收不到远程提醒，也无从判断
        // 是凭据失效还是上游故障。
        try {
          const { notify } = require('../notify');
          notify('checkin_fail', {
            accountId: String(req.body.accountId),
            label: String(req.body.accountId),
            message: err.message,
          }, '签到失败').catch(() => {});
        } catch { /* 通知失败不影响签到结果 */ }
        throw err;
      }
      // 手动单账号签到也要推送提醒（m-39）：此前 WorkBuddy 签到从不通知，
      // 用户点了没有任何反馈，也看不出上游是否真的发分。
      //
      // 分级推送（2026-10-18）：与 Trae 侧同口径。此前一律 checkin_ok，
      // claimed=false 时也报「签到完成」，与面板显示的结果自相矛盾。
      try {
        const { notify } = require('../notify');
        const label = r.label || String(req.body.accountId);
        if (r.claimed) {
          notify('checkin_ok', {
            accountId: r.accountId,
            label,
            claimed: 1,
            message: `签到成功，+${r.checkinCredits ?? '?'} 分（连续 ${r.streakDays ?? '-'} 天）`,
          }, `签到完成：${label}`).catch(() => {});
        } else if (r.result === 'already') {
          notify('checkin_ok', {
            accountId: r.accountId,
            label,
            claimed: 0,
            message: `今日已签到（连续 ${r.streakDays ?? '-'} 天）`,
          }, `今日已签到：${label}`).catch(() => {});
        } else {
          const reason = r.result === 'disabled'
            ? '签到功能未对该账号开启'
            : (r.note || '上游未返回签到结果，积分未到账');
          notify('checkin_warn', {
            accountId: r.accountId,
            label,
            claimed: 0,
            message: reason,
          }, `签到未到账：${label}`).catch(() => {});
        }
      } catch { /* 通知失败不影响签到结果 */ }
      return res.json(r);
    }
    // 无 accountId：本机登录态（无库记录，不写 store）
    const { error, info } = checkinInfo(req);
    if (error) return res.status(error.status).json({ error: { message: error.message, type: 'not_found' } });
    const st = await wbAuth.checkinStatus(info);
    if (!st.ok) return res.json(st);
    if (st.checkedIn) {
      return res.json({ ok: true, alreadyCheckedIn: true, checkedIn: true, result: 'already', streakDays: st.streakDays });
    }
    const ck = await wbAuth.checkin(info);
    res.json(ck);
  } catch (err) {
    const status = err.message && /not found/i.test(err.message) ? 404
      : err.message && /disabled/i.test(err.message) ? 400
      : 500;
    res.status(status).json({ error: { message: err.message, type: 'internal_error' } });
  }
});

/** 批量签到：全部 enabled 的 WorkBuddy 账号。手动触发不参与错峰。 */
router.post('/checkin-all', admin, async (req, res) => {
  try {
    // 与 Trae / 跨平台批量入口共用轮级互斥锁：并发跑同一批 WB 账号会让
    // 通知把「今日已签满」报成「领取 N · 已签 M」，看起来像失败。
    const { withCheckinRound } = require('../upstream/checkin-lock');
    const r = await withCheckinRound(() => wbCheckinAllEnabled({ spreadMinutes: 0 }), { label: 'route:/workbuddy/checkin-all' });
    if (r && r.skipped) {
      return res.status(409).json({
        object: 'wb_checkin.batch',
        skipped: true,
        error: { message: '另一轮签到正在进行，本次未重复请求上游', type: 'conflict' },
      });
    }
    res.json({ ...r, object: 'wb_checkin.batch' });
  } catch (err) {
    res.status(500).json({ error: { message: err.message, type: 'internal_error' } });
  }
});

module.exports = router;
