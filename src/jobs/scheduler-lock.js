'use strict';
/**
 * jobs/scheduler-lock.js — 调度器的跨进程单实例锁。
 *
 * 为什么需要：进程在 CHECKIN_HOUR 前后重启，或手动 `node src/index.js` 与
 * start.bat 同时运行，会出现两个调度器并行（start.bat 的注释承认过这种情况）。
 * 签到是幂等的，但备份与账号轮换不是：重复执行有真实副作用。
 * scheduler.js 的 scheduleEpoch 只能解决进程内重排，跨进程要靠文件锁。
 *
 * 锁文件记录 pid 与启动时刻。获取时若已有锁，用 process.kill(pid, 0) 探活：
 *   - 进程存活 → 拒绝获取（返回 { acquired:false, holderPid }）
 *   - 进程已死 → 视为陈旧锁，接管
 * 探活本身有误判空间（pid 复用），校验进程启动时间又缺少跨平台稳定 API，
 * 因此采用「pid 存活 + 锁文件 mtime 新鲜度」双条件降低误判。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');

/** 锁文件路径（与其他运行态文件同目录，便于整体备份/清理）。 */
function lockFile() {
  return path.join(config.workspaceDir, '.trae-api', 'scheduler.lock');
}

/**
 * 具名锁文件路径。
 *
 * 轮换锁与调度锁必须分文件：两者作用对象不同（「本进程是否排程」vs
 * 「是否有进程正在动客户端进程与 auth 文件」）。共用一个文件会让
 * 「调度器已持锁」把轮换永久挡在门外，而轮换本来只在调度器内部被调用。
 */
function lockFileNamed(name) {
  return path.join(config.workspaceDir, '.trae-api', `${name}.lock`);
}

/** 锁被视为陈旧的最长时间：超过则不再信任其中记录的 PID。 */
const STALE_MS = 12 * 60 * 60 * 1000; // 12h

function readLock(file) {
  try {
    const raw = fs.readFileSync(file || lockFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** PID 是否存活（不发送真实信号，仅做存在性探测）。 */
function pidAlive(pid) {
  if (!pid || !Number.isFinite(Number(pid))) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    // EPERM 表示进程存在但无权限发信号（Windows 上常见）→ 视为存活
    return e && e.code === 'EPERM';
  }
}

/**
 * 尝试获取指定文件上的锁。
 * @param {string} file 锁文件绝对路径
 * @returns {{acquired:boolean, holderPid?:number, reason?:string}}
 */
function acquireAt(file) {
  const existing = readLock(file);
  if (existing && Number(existing.pid) !== process.pid) {
    const fresh = Date.now() - (Number(existing.startedAt) || 0) < STALE_MS;
    if (fresh && pidAlive(existing.pid)) {
      return { acquired: false, holderPid: Number(existing.pid), reason: 'held' };
    }
    // 陈旧锁（进程已死或太久未更新）→ 接管
    try {
      fs.unlinkSync(file);
    } catch {
      /* 已被别的进程清掉也无妨 */
    }
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), host: config.host, port: config.port }),
      'utf8',
    );
    return { acquired: true };
  } catch (e) {
    return { acquired: false, reason: `write_failed:${e.message}` };
  }
}

/** 释放指定文件上的锁（仅当锁属于本进程时删除，避免误删其他进程刚拿到的锁）。 */
function releaseAt(file) {
  const existing = readLock(file);
  if (existing && Number(existing.pid) !== process.pid) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 尝试获取调度锁。 */
function acquire() {
  return acquireAt(lockFile());
}

/** 释放调度锁。 */
function release() {
  return releaseAt(lockFile());
}

/** 获取具名锁（如 'rotate-accounts'）。语义与 acquire 完全一致，只是落在不同文件。 */
function acquireNamed(name) {
  return acquireAt(lockFileNamed(name));
}

/** 释放具名锁；仅当锁属于本进程时删除。 */
function releaseNamed(name) {
  return releaseAt(lockFileNamed(name));
}

module.exports = {
  acquire, release, lockFile, readLock, pidAlive, STALE_MS,
  acquireNamed, releaseNamed, lockFileNamed,
};