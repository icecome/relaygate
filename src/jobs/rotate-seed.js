'use strict';
/**
 * jobs/rotate-seed.js — 从账号库把 WorkBuddy 账号登录态写入客户端 auth 目录（备份种子）。
 *
 * 账号轮换依赖 auth 目录中的 .info 备份（客户端登录后自动写出）。若 auth 目录尚无备份，
 * 本模块把 credentials 库中 edition=workbuddy 的账号（含 token/refreshToken/uid/region）
 * 按 workbuddy-desktop.info 的 {account:{...}, auth:{...}} 结构写入 auth 目录，文件名与客户端
 * 轮转命名一致，之后 rotate-accounts.discoverAccounts() 即可发现并参与轮换。
 *
 * 仅当该 uid 在 auth 目录尚无可用备份时才生成，避免覆盖客户端最新登录态。
 * 明文 accessToken 仅落在本机 auth 目录（与客户端一致），不写入日志，也不返回前端。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('../credentials/store');
const variant = require('../platform/variant');
const { writeJsonAtomic } = require('../lib/atomic-write');
// auth 目录定位与账号发现与 rotate-accounts 共用同一实现（单向依赖，无循环）
const { authDir, authFile, discoverAccounts } = require('./rotate-auth-dir');

// 客户端两代布局的 auth 主文件名相同，与目录无关：常量而非从路径派生。
const WORKBUDDY_INFO_NAME = 'workbuddy-desktop.info';

function regionOfHost(host) {
  return variant.regionOf(host, variant.WORKBUDDY);
}

function chatDomain(region) {
  return variant.hostFor(variant.variantOf(variant.WORKBUDDY).hosts.domain, variant.validRegion(region));
}

/** 该 uid 在 auth 目录是否已有可用备份（或为当前 auth 文件）。 */
function hasBackupFor(uid) {
  if (!uid) return false;
  const mainFile = authFile();
  if (fs.existsSync(mainFile)) {
    try {
      const j = JSON.parse(fs.readFileSync(mainFile, 'utf8'));
      if (j.account && j.account.uid === uid) return true;
    } catch { /* 损坏视为无备份 */ }
  }
  return discoverAccounts().some((a) => a.uid === uid);
}

/**
 * 写入一个账号的 auth 备份文件。
 * 返回 {ok, file, uid, reason?}；已有备份时跳过并说明。
 *
 * @param {object} acct 账号（含 token/refreshToken/uid/host/expiredAt）
 * @param {{force?:boolean}} [opts]
 *   force=true 时无视「已有备份」检查，强制用账号库里的**当前 token** 重写种子。
 *   场景：客户端备份里的 token 已被上游吊销（换号登录/风控回收），旧备份
 *   会让轮换切过去后是未登录态；此时必须用库里校验过的 token 重新播种——
 *   种子文件名带时间戳，discoverAccounts 按 uid 去重取最新，旧备份自动让位。
 */
function seedAccount(acct, opts = {}) {
  const uid = String(acct.userId || '');
  if (!uid) return { ok: false, reason: '账号缺少 userId' };
  if (!acct.token && !acct.refreshToken) return { ok: false, reason: '账号缺少 token/refreshToken' };
  if (!opts.force && hasBackupFor(uid)) return { ok: false, skip: true, reason: 'auth 目录已有该账号备份，跳过' };

  const dir = authDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const region = regionOfHost(acct.host);
  const expiresAtMs = acct.expiredAt ? new Date(acct.expiredAt).getTime() : Date.now() + 60 * 86400000;
  const refreshExpiresAtMs = acct.refreshExpiredAt ? new Date(acct.refreshExpiredAt).getTime() : Date.now() + 90 * 86400000;

  // 骨架优先取样自该 uid 的**现有备份**：客户端备份里的 account 段带 uin、
  // 以及加密的 nickname/phoneNumber 等字段。只把 auth 的 token 换成库内当前值，
  // 其余原样保留——客户端本来就能解开自己写出的加密字段。
  // 实测踩过：早先只写 {uid,nickname,phoneNumber:null,uin:null} 的最小骨架，
  // 客户端拉起后不认登录态（observation 无 identity），而带 uin 的完整骨架可以。
  const skeleton = pickSkeleton(uid);
  const payload = {
    account: {
      ...(skeleton && skeleton.account ? skeleton.account : {}),
      uid,
      ...(skeleton && skeleton.account && skeleton.account.uin != null ? {} : { uin: null }),
      region,
    },
    auth: {
      ...(skeleton && skeleton.auth ? skeleton.auth : {}),
      accessToken: acct.token || null,
      refreshToken: acct.refreshToken || null,
      expiresIn: Math.max(1, Math.round((expiresAtMs - Date.now()) / 1000)),
      refreshExpiresIn: Math.max(1, Math.round((refreshExpiresAtMs - Date.now()) / 1000)),
      expiresAt: expiresAtMs,
      refreshExpiresAt: refreshExpiresAtMs,
      domain: (skeleton && skeleton.auth && skeleton.auth.domain) || chatDomain(region),
    },
  };
  // 多账号注册表（客户端 5.9.x 起必需）：renderer 启动按 accounts/allAccounts
  // 校验当前会话是否在册；缺失时弹「登录已过期」→ auth:logout → 删除 auth 文件。
  // 2026-10-26 实测：restore 成功 uid=925172d2，3 秒后被此路径清空。
  // 取骨架注册表原样保留（含其他账号条目），仅确保本账号在列。
  if (skeleton && Array.isArray(skeleton.accounts) && skeleton.accounts.length) {
    payload.accounts = skeleton.accounts.some((x) => x && x.uid === uid)
      ? skeleton.accounts
      : [...skeleton.accounts, payload.account];
  } else {
    payload.accounts = [payload.account];
  }
  payload.allAccounts = payload.accounts;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `workbuddy-desktop.${stamp}.seed.${crypto.randomBytes(6).toString('hex')}.info`);
  writeJsonAtomic(file, payload, { newline: false });
  return { ok: true, file, uid, label: acct.label };
}

/** 取该 uid 最新的**权威骨架**。
 *
 *  唯一来源：客户端备份（排除 .seed. 与已被轮换污染的 bak-<uid8>）
 *        → null（回落到最小骨架）。
 *
 *  安全口径（H-04）：绝不再读 logs/_wb-plain/ 下的运维脚本明文缓存。
 *  那份缓存含真实 accessToken/refreshToken 明文，生产代码反向依赖它既造成
 *  凭据长期驻留磁盘，又让行为随"是否跑过某个脚本"而变。权威骨架应从
 *  credentials 加密库派生或直接用客户端备份；此处保留客户端备份源。
 *
 *  踩过的坑：
 *   1) 把 .seed. 当骨架 → 字段越滚越少，客户端 hasAccessToken=false；
 *   2) 轮换时把当前 AUTH_FILE（可能正是种子）回写成 bak-<uid8>，污染了原始备份。
 *  所以骨架必须来自未经轮换写过的源。
 */
function pickSkeleton(uid) {
  const authName = WORKBUDDY_INFO_NAME;
  // 两代布局都扫：5.13.x 迁移后权威骨架可能只留在旧目录（迁移只复制主文件，
  // .bak-* 与更早的完整备份原地不动），只看 AUTH_DIR 会让骨架退化到最小形态。
  const dirs = [];
  for (const d of [authDir(), ...variant.clientAuthDirs(variant.WORKBUDDY)]) {
    if (d && !dirs.includes(d)) dirs.push(d);
  }
  try {
    const candidates = [];
    for (const dir of dirs) {
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch { continue; }
      for (const f of entries) {
        if (!f.startsWith('workbuddy-desktop.')) continue;
        if (f === authName) continue;
        if (f.includes('.seed.')) continue;
        if (!f.endsWith('.info') && !f.includes('.bak-')) continue;
        const p = path.join(dir, f);
        let j;
        try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
        if (!j.account || j.account.uid !== uid) continue;
        // 只接受字段足够完整的骨架（缺 uin 的多半是被污染的种子回写）
        if (j.account.uin == null) continue;
        candidates.push({ p, mtime: fs.statSync(p).mtimeMs, j });
      }
    }
    candidates.sort((a, b) => b.mtime - a.mtime);
    return candidates.length ? candidates[0].j : null;
  } catch { return null; }
}

/**
 * 为 auth 目录尚无备份的全部启用 WorkBuddy 账号生成备份种子。
 * force=true 时对已有备份的账号也用库内当前 token 重写（见 seedAccount 注释）。
 * @returns {{ok:{accountId:string,uid:string,file:string,label?:string}[], skipped:{accountId:string,uid:string|null,reason:string}[], failed:Array<{accountId:string,reason:string}>, total:number}}
 *          ok 与 skipped 是对象数组而非数量计数。
 */
function seedAll(opts = {}) {
  const accounts = store.list().filter((a) => a.edition === 'workbuddy' && a.enabled);
  const ok = [];
  const skipped = [];
  const failed = [];
  for (const a of accounts) {
    const full = store.get(a.id) || a;
    try {
      const r = seedAccount(full, opts);
      if (r.ok) ok.push({ accountId: a.id, uid: r.uid, file: r.file, label: r.label });
      else if (r.skip) skipped.push({ accountId: a.id, uid: r.uid, reason: r.reason });
      else failed.push({ accountId: a.id, reason: r.reason });
    } catch (e) {
      failed.push({ accountId: a.id, reason: e.message });
    }
  }
  return { ok, skipped, failed, total: accounts.length };
}

/**
 * 库里已启用、但 auth 目录**没有**备份的 WorkBuddy 账号（即「新增账号尚未播种」）。
 *
 * 为什么需要这个判定：轮换只认 auth 目录里的备份（discoverAccounts），
 * 而播种此前只在「目录里一个备份都没有」时触发。于是「本项目新增一个 WB 账号」
 * 在已有其他备份的机器上永远不会被播种，轮换列表里也就永远看不到它——
 * 用户加了号、点了启用，却只能在面板上看到旧的几个。
 *
 * 判定口径与 seedAccount 的 hasBackupFor 保持一致（含当前 auth 主文件）。
 * @returns {{accountId:string,label:string,uid:string|null}[]}
 */
function listUnseededAccounts() {
  const accounts = store.list().filter((a) => a.edition === 'workbuddy' && a.enabled);
  const missing = [];
  for (const a of accounts) {
    const full = store.get(a.id) || a;
    const uid = String(full.userId || '');
    if (!uid) {
      // 缺 userId 的号无法播种，也要报出来（否则用户在轮换页只看到「少了几个号」）
      missing.push({ accountId: a.id, label: a.label, uid: null });
      continue;
    }
    if (!hasBackupFor(uid)) missing.push({ accountId: a.id, label: a.label, uid });
  }
  return missing;
}

/**
 * 库里已启用、但**没有客户端骨架**可借的 WorkBuddy 账号。
 *
 * 为什么要单独报：种子能写出来，不代表客户端认。
 * `pickSkeleton` 只接受「同 uid + 带 uin」的客户端备份；本机从未登录过的号
 * 只能落到最小骨架（uid/uin:null/region 三个字段），而项目实测记录过
 * 「最小骨架 → 客户端拉起后 observation 无 identity，不认登录态」
 * （见 seedAccount 注释与 docs/workbuddy-risk-control-2026-10-22.md）。
 *
 * 也就是说：这类号能进轮换列表、能切换 auth 文件，但切过去客户端可能停在
 * 未登录页。这个结论必须让用户在点「切换」之前就看到，而不是等切换后
 * 从「登录态未变为该账号」的失败信息里反推。
 *
 * 处置建议只有一个：先在客户端真实登录一次该账号，让它写出完整 .info
 * （auth-sync 会自动同步回库），之后轮换就稳了。
 * @returns {{accountId:string,label:string,uid:string}[]}
 */
function listAccountsWithoutSkeleton() {
  const accounts = store.list().filter((a) => a.edition === 'workbuddy' && a.enabled);
  const out = [];
  for (const a of accounts) {
    const full = store.get(a.id) || a;
    const uid = String(full.userId || '');
    // 缺 uid 的号已在 listUnseededAccounts 里报过，这里不重复
    if (!uid) continue;
    // 还没播种的号由「未播种」那条提示负责，两条提示不该指向同一个号
    if (!hasBackupFor(uid)) continue;
    if (!pickSkeleton(uid)) out.push({ accountId: a.id, label: a.label, uid });
  }
  return out;
}

module.exports = {
  seedAll,
  seedAccount,
  hasBackupFor,
  listUnseededAccounts,
  listAccountsWithoutSkeleton,
  authDir,
  authFile,
};
