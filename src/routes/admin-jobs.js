'use strict';
/**
 * routes/admin-jobs.js —— 定时任务、余额刷新、备份与账号轮换端点。
 * 挂载前缀：/v1/admin（见 index.js）。
 */
const { Router } = require('express');
const config = require('../config');
const scheduler = require('../jobs/scheduler');
const { authenticateAdmin } = require('../middleware/auth');

const router = Router();
const admin = (req, res, next) => authenticateAdmin(req, res, next);

/**
 * 手动触发定时任务（立即签到、保活、模型探测）。
 * action=balance 已删除：它与 POST /v1/credentials/balance、
 * POST /balance-refresh/run 同义，是重复的「立刻刷一遍」入口，前端从未调用。
 */
router.post('/scheduler/:action', admin, async (req, res) => {
  const action = req.params.action;
  try {
    if (action === 'checkin') {
      // trigger='manual'：面板按钮走的是整条签到链，与调度器自动轮区分开，
      // 任务日志与 daily-runs.json 才看得出这次是谁起的。
      const r = await scheduler.runDailyCheckin({ trigger: 'manual' });
      if (r && r.skipped) {
        return res.status(409).json({
          action,
          skipped: true,
          error: { message: '另一轮签到正在进行，本次未重复请求上游', type: 'conflict' },
        });
      }
      return res.json({ action, ...r });
    }
    if (action === 'keepalive') {
      await scheduler.runKeepalive();
      return res.json({ action, ok: true, ...scheduler.snapshot() });
    }
    if (action === 'probe') {
      const r = await scheduler.runModelProbe();
      return res.json({ action, ...r });
    }
    return res.status(400).json({ error: { message: 'unknown action', type: 'invalid_request_error' } });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

/** 定时任务可调配置（签到/保活/扫描/探活/成长中心轮询）。 */
router.get('/scheduler-settings', admin, (req, res) => {
  const ss = require('../jobs/scheduler-settings');
  res.json({ object: 'scheduler_settings', ...ss.getEffective(), schedulerEnabled: config.schedulerEnabled });
});

router.post('/scheduler-settings', admin, (req, res) => {
  try {
    const ss = require('../jobs/scheduler-settings');
    const effective = ss.save(req.body || {});
    const snap = scheduler.restart();
    res.json({ object: 'scheduler_settings', ...effective, schedulerEnabled: config.schedulerEnabled, scheduler: snap });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

/** 读取任务执行日志（可按 task 过滤）。 */
router.get('/task-log', admin, (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit || '100', 10) || 100, 1), 500);
  const task = req.query.task ? String(req.query.task) : null;
  res.json({ object: 'task_log', data: require('../jobs/task-log').readTaskLog(limit, task) });
});

router.post('/task-log/clear', admin, (req, res) => {
  const ok = require('../jobs/task-log').clearTaskLog();
  res.json({ ok });
});

/**
 * 余额自动刷新（可配间隔），只保留配置读写与状态查询。
 * 原先的 POST /balance-refresh/run 与 POST /scheduler/balance 是与
 * POST /v1/credentials/balance 同义的重复入口，前端从未调用，已删除；
 * 需要手动刷新时由账号页对单个账号触发。
 */
router.get('/balance-refresh', admin, (req, res) => {
  res.json({ object: 'balance_refresh', ...require('../jobs/balance-refresh').snapshot() });
});

router.post('/balance-refresh', admin, (req, res) => {
  try {
    const br = require('../jobs/balance-refresh');
    const eff = br.save(req.body || {});
    br.restart();
    res.json({ object: 'balance_refresh', ...eff, ...br.snapshot() });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

/** 全量备份。 */
router.get('/backup', admin, (req, res) => {
  const bk = require('../jobs/backup');
  res.json({ object: 'backup', ...bk.snapshot(), list: bk.listBackups() });
});

router.post('/backup', admin, (req, res) => {
  try {
    const bk = require('../jobs/backup');
    const eff = bk.save(req.body || {});
    bk.restart();
    res.json({ object: 'backup', ...eff, ...bk.snapshot(), list: bk.listBackups() });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

/** 立即执行备份（可选 onProgress 逐阶段回调经 SSE 推送；此处返回完成结果）。 */
router.post('/backup/run', admin, async (req, res) => {
  try {
    const bk = require('../jobs/backup');
    const r = await bk.runBackup({ trigger: 'manual' });
    res.json({ object: 'backup_run', ...r, list: bk.listBackups() });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

router.post('/backup/verify', admin, (req, res) => {
  try {
    const p = String((req.body && req.body.path) || (req.query && req.query.path) || '');
    if (!p) return res.status(400).json({ error: { message: 'path required', type: 'invalid_request_error' } });
    res.json({ ok: true, ...require('../jobs/backup').verifyBackup(p) });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

/** 备份内容预览（解密后只回摘要，不回明文凭据）。 */
router.get('/backup/inspect', admin, (req, res) => {
  try {
    const p = String((req.query && req.query.path) || '');
    res.json({ object: 'backup_inspect', ...require('../jobs/backup').inspectBackup(p) });
  } catch (e) {
    res.status(400).json({ error: { message: e.message, type: 'invalid_request_error' } });
  }
});

/**
 * 从备份恢复。会覆盖同 id 的账号、密钥与配置文件，
 * 因此默认先对当前状态做一次快照备份。
 */
router.post('/backup/restore', admin, async (req, res) => {
  try {
    const body = req.body || {};
    const p = String(body.path || '');
    if (!p) return res.status(400).json({ error: { message: 'path required', type: 'invalid_request_error' } });
    const r = await require('../jobs/backup').restoreBackup(p, { safetyBackup: body.safetyBackup !== false });
    // 恢复后配置可能已变，重载定时器使新配置生效
    try {
      require('../jobs/backup').restart();
      require('../jobs/scheduler').restart();
    } catch { /* 重载失败不否定恢复结果 */ }
    res.json({ object: 'backup_restore', ...r, list: require('../jobs/backup').listBackups() });
  } catch (e) {
    res.status(400).json({ error: { message: e.message, type: 'invalid_request_error' } });
  }
});

/** 多账号活跃度维护（账号轮换）。 */
router.get('/rotate/status', admin, async (req, res) => {
  try {
    const rotate = require('../jobs/rotate-accounts');
    const [status, accounts, st] = await Promise.all([
      rotate.checkStatus(),
      Promise.resolve(rotate.discoverAccounts()),
      Promise.resolve(rotate.readState()),
    ]);
    res.json({
      object: 'rotate_status',
      currentUid: rotate.currentUid(),
      authDir: rotate.resolveAuthDir(),
      accounts: accounts.map((a) => {
        // auth 备份里只有 uid（新版客户端 nickname/phoneNumber 已加密不可读），
        // 身份信息取账号库：按 userId=uid 关联，label 即导入时的手机号/用户名
        let identity = null;
        try {
          const acct = require('../credentials/store')
            .list()
            .find((x) => String(x.userId || '') === String(a.uid));
          if (acct && acct.label) identity = acct.label;
        } catch { /* 账号库不可用时退化为 uid 展示 */ }
        return { uid: a.uid, label: a.label, backup: a.backup, identity };
      }),
      heatmap: status,
      /*
       * 库里已启用、但 auth 目录还没有备份的账号（即「新增了但还没播种」）。
       *
       * 为什么必须下发：轮换只认 auth 目录里的备份，未播种的号在下面 accounts
       * 里根本不出现。此前面板只会显示「共 N 个账号」，用户加了号却看不到它，
       * 也拿不到任何解释——只能猜是不是没生效。
       */
      unseeded: (() => {
        try { return rotate.listUnseededAccounts(); } catch { return []; }
      })(),
      /*
       * 已播种但**没有客户端骨架**的账号：种子是最小骨架（uid/uin:null/region），
       * 客户端拉起后可能不认登录态（项目实测记录过，见 rotate-seed 注释）。
       * 这类号能进轮换、能切换 auth 文件，但切过去可能停在未登录页 ——
       * 必须在用户点「切换」之前就说清楚，而不是让他从失败信息里反推。
       */
      noSkeleton: (() => {
        try { return rotate.listAccountsWithoutSkeleton(); } catch { return []; }
      })(),
      lastRotateAt: st.lastRotateAt || null,
      lastRotateOk: st.lastRotateOk ?? null,
      lastRotateFailed: st.lastRotateFailed ?? null,
      scheduler: scheduler.snapshot(),
      settings: require('../jobs/rotate-settings').getEffective(),
    });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

router.post('/rotate/run', admin, async (req, res) => {
  try {
    const rotate = require('../jobs/rotate-accounts');
    // 无备份时先种入账号库备份，再执行轮换（一键免手动登录）。
    // force：库内 token 可能在账号恢复后被 import/refresh 更新过，旧种子会让
    // 轮换切过去后是未登录态——每次手动轮换都用库内当前 token 重播种子。
    const seed = rotate.seedAll({ force: true });
    // manual:true —— 用户点「立即轮换一遍」不受自动调度开关限制
    const r = await scheduler.runRotateAccounts({ manual: true });
    res.json({ object: 'rotate_run', ...r, seeded: seed });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

/** 从账号库生成 auth 备份种子（免手动登录客户端）。body.force=true 重播全部种子。 */
router.post('/rotate/seed', admin, (req, res) => {
  try {
    const rotate = require('../jobs/rotate-accounts');
    const force = !!(req.body && req.body.force);
    const seed = rotate.seedAll({ force });
    res.json({ object: 'rotate_seed', ...seed });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

router.post('/rotate/switch', admin, async (req, res) => {
  try {
    const rotate = require('../jobs/rotate-accounts');
    const uid = String((req.body && req.body.uid) || '').trim();
    if (!uid) return res.status(400).json({ error: { message: 'uid required', type: 'invalid_request_error' } });
    // 切换前强制重播该路径上的种子：switchAccount 走 discoverAccounts 的备份清单，
    // 旧种子里的 token 若已被上游吊销，切过去就是未登录态（实测踩过）。
    const seed = rotate.seedAll({ force: true });
    const r = await rotate.switchAccount(uid);
    if (!r.ok && r.msg && /未找到/i.test(r.msg)) return res.status(404).json({ error: { message: r.msg, type: 'not_found' } });
    res.json({ object: 'rotate_switch', ok: r.ok, uid: r.uid || uid, label: r.label || uid, msg: r.msg, seeded: seed.ok.length });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

/** 账号自动切换配置（读写 + 热重载重排轮换定时器）。 */
router.get('/rotate/settings', admin, (req, res) => {
  res.json({ object: 'rotate_settings', ...require('../jobs/rotate-settings').getEffective() });
});

router.post('/rotate/settings', admin, (req, res) => {
  try {
    const rs = require('../jobs/rotate-settings');
    const eff = rs.save(req.body || {});
    const snap = scheduler.restartRotate();
    res.json({ object: 'rotate_settings', ...eff, scheduler: snap });
  } catch (e) {
    res.status(500).json({ error: { message: e.message, type: 'internal_error' } });
  }
});

module.exports = router;