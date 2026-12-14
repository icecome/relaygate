'use strict';
/**
 * jobs/rotate-auth-dir.js — WorkBuddy 客户端 auth 目录的定位与账号发现。
 *
 * 从 rotate-accounts.js 抽出：该能力被 rotate-accounts（切换、轮换）与
 * rotate-seed（写入种子备份）共同依赖，留在 rotate-accounts 里会形成两者的
 * 循环依赖（互相 require）。抽到这一层后依赖方向变为单向：
 * rotate-accounts → 本模块 ← rotate-seed。
 *
 * 默认目录取自 platform/variant.js（平台差异单一事实源）。
 */
const fs = require('fs');
const path = require('path');
const variant = require('../platform/variant');

/**
 * auth 目录：rotate-settings.json 的 authDir → env WB_AUTH_DIR → 客户端当前实际
 * 读写的布局（≥ 5.13.x 的 ~/.workbuddy/auth 优先，旧 %LOCALAPPDATA% 兜底）。
 *
 * 不直接取 clientAuthDir()：那个函数返回「首个候选」= 新版目录，而 5.12.x
 * 及更早的机器上没有该目录，轮换会把种子写进一个客户端不读的路径。
 * clientAuthDirInUse() 按「哪个候选真含 auth 文件」判定，两边都对。
 */
function resolveAuthDir() {
  try {
    const rs = require('./rotate-settings').getEffective();
    if (rs.authDir && String(rs.authDir).trim()) {
      const d = path.resolve(String(rs.authDir).trim());
      if (fs.existsSync(d)) return d;
      console.warn(`[rotate] configured authDir not found: ${d}, fallback to default`);
    }
  } catch { /* 配置读取失败用默认 */ }
  if (process.env.WB_AUTH_DIR) return process.env.WB_AUTH_DIR;
  return variant.clientAuthDirInUse(variant.WORKBUDDY);
}

/**
 * 目录与文件路径必须每次现算，不能在模块加载期固化。
 *
 * 5.13.x 迁移发生在客户端首次启动时（实测 2026-12-14T05:44 才写出
 * ~/.workbuddy/auth/.migrated），而网关通常先于客户端启动：模块加载期算出的
 * 结果会定格在迁移前的旧目录，之后整条轮换链写/盯的都是客户端不读的快照，
 * 表现为「客户端更新后轮换静默失效、面板仍显示已切换」。
 *
 * 显式 WB_AUTH_DIR 与 rotate-settings.authDir 仍是最高优先，这两个来源本身
 * 就是人的显式选择，不需要跟随客户端迁移漂移。
 */
function authDir() { return resolveAuthDir(); }
function authFile() {
  return path.join(authDir(), variant.variantOf(variant.WORKBUDDY).clientAuth.fileName);
}

/** 当前 auth 文件对应的 uid。 */
function readUid(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file || authFile(), 'utf8'));
    return j.account && j.account.uid;
  } catch { return null; }
}

/**
 * 发现 auth 目录下所有可用的账号备份（按 uid 去重，同一 uid 保留最新一份）。
 *
 * 扫描范围 = AUTH_DIR（实际生效的布局）加上客户端另外一代布局的候选目录：
 * 5.13.x 升级会把旧目录的 .info 复制到 ~/.workbuddy/auth，但旧的 bak 与 seed
 * 备份留在原地；只扫一个目录会让升级后的第一次轮换「一个备份都发现不了」，
 * 进而重播种、把库里已有账号当成新增。两个目录都扫、按 uid 取 mtime 最新者。
 */
function discoverAccounts() {
  const found = [];
  const dirs = [];
  const primary = authDir();
  const primaryFile = authFile();
  for (const d of [primary, ...variant.clientAuthDirs(variant.WORKBUDDY)]) {
    if (d && !dirs.includes(d)) dirs.push(d);
  }
  for (const dir of dirs) {
    try {
      for (const f of fs.readdirSync(dir)) {
        // 匹配 .info 备份、.bak-* 备份与 .seed.* 备份（本机写入的种子）
        const isBackup = (f.startsWith('workbuddy-desktop.') && f.endsWith('.info'))
          || (f.startsWith('workbuddy-desktop.info.bak-'))
          || (f.startsWith('workbuddy-desktop.') && f.includes('.seed.'));
        if (!isBackup || f === 'workbuddy-desktop.info') continue;
        const full = path.join(dir, f);
        try {
          const j = JSON.parse(fs.readFileSync(full, 'utf8'));
          const uid = j.account && j.account.uid;
          if (!uid) continue;
          const existing = found.find((a) => a.uid === uid);
          const rawNick = j.account.nickname;
          const label = typeof rawNick === 'string' && rawNick ? rawNick : uid.slice(0, 8) + '…';
          const mtime = fs.statSync(full).mtimeMs;
          if (!existing) {
            found.push({ uid, label, backup: f, dir, path: full, mtime });
          } else if (mtime > existing.mtime) {
            existing.backup = f;
            existing.dir = dir;
            existing.path = full;
            existing.mtime = mtime;
            existing.label = label;
          }
        } catch { /* 跳过损坏文件 */ }
      }
    } catch { /* 目录不存在 */ }
  }
  // 当前 auth 文件也是账号。mtime 取真实值：旧实现写死 0，只要同一 uid 在任意
  // 备份目录里还有一份「迁移快照」，快照就会盖掉当前条目，切回起始账号时把陈旧
  // token 写回正在使用的文件。用真实 mtime 后当前文件天然是该 uid 最新的一份。
  const cur = readUid(primaryFile);
  if (cur) {
    const existing = found.find((a) => a.uid === cur);
    let mtime = 0;
    try { mtime = fs.statSync(primaryFile).mtimeMs; } catch { /* 读不到就保持最小 */ }
    if (!existing) {
      found.push({ uid: cur, label: 'current', backup: path.basename(primaryFile), dir: primary, path: primaryFile, mtime });
    } else if (mtime > existing.mtime) {
      existing.backup = path.basename(primaryFile);
      existing.dir = primary;
      existing.path = primaryFile;
      existing.mtime = mtime;
    }
  }
  return found;
}

module.exports = { authDir, authFile, resolveAuthDir, readUid, discoverAccounts };