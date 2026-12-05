'use strict';
/**
 * jobs/rotate-accounts.js — WorkBuddy 多账号活跃度维护（账号轮换）。
 *
 * 原理：替换客户端 auth 文件触发热加载，客户端自动发 API 调用，计入每日活跃分。
 * 与 growth-auto（成长中心任务）、wb-checkin（签到）并列，属于活跃度维护的其中一步。
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { writeJsonAtomic } = require('../lib/atomic-write');
const { stateFile } = require('../lib/paths');
const { sleep } = require('../lib/util');
const { AUTH_DIR, AUTH_FILE, resolveAuthDir, readUid, discoverAccounts } = require('./rotate-auth-dir');

// auth 目录定位与账号发现已抽到 rotate-auth-dir.js：该能力与 rotate-seed 共用，
// 留在本文件会形成 rotate-accounts 与 rotate-seed 的循环依赖。
const SWITCH_WAIT_MS = 60000;

/**
 * 检查该账号的 refreshToken 是否还能续期（决定轮换是否安全）。
 *
 * 为什么必须查：客户端（5.9.x）启动后**无条件强制续期** `scheduleRefreshSession(true)`。
 * refreshToken 失效时续期 401 → renderer 弹「登录已过期」→ `auth:logout` →
 * 删除 auth 文件并写 logged-out 标记。表现为「切到某个号，客户端把它登出了」。
 * refreshToken 是单次使用的（每次续期换发新的），池里存的是导入时的旧值，
 * 一旦客户端在别处续期过，池里这份就死了——**必须切换前验证**，失效的直接跳过，
 * 不要拿它去启动客户端。
 *
 * 副作用：续期成功本身会轮换 refreshToken。因此成功后必须把新 token 回写账号池，
 * 否则下一次又会用到已作废的旧值。这里只做探测，真正回写由调用方用返回的新值完成。
 *
 * @returns {Promise<{ok:boolean, accessToken?:string, refreshToken?:string, expiresAt?:string, reason?:string}>}
 */
async function verifyRefresh(acct) {
  try {
    const wbAuth = require('../workbuddy/auth');
    const r = await wbAuth.refresh(acct.refreshToken);
    if (!r || !r.accessToken) return { ok: false, reason: '续期返回空 token' };
    return {
      ok: true,
      accessToken: r.accessToken,
      refreshToken: r.refreshToken,
      expiresAt: r.expiresAt,
      // 新的 refreshToken 自带新的到期时刻（wb.refresh 从 JWT exp 推出）。
      // 必须一路透传到 store.update，否则轮换一次就把库里那列留在旧值上。
      refreshExpiresAt: r.refreshExpiresAt || null,
    };
  } catch (e) {
    /*
     * 失败原因要能直接指导处置，而不是让人去猜。
     * 上游把「会话被吊销」表达成 401 + code=12153 + `invalid_grant: refresh token
     * revoked`，原始串约 110 字符；此前统一截 80 字符，正好把最有用的
     * `revoked` 截掉，面板只剩「刷新失败 HTTP 401」——与「网络抖动」无法区分。
     * 这里先按语义归一，再兜底截断。
     */
    const raw = String((e && e.message) || e || '');
    let reason;
    if (e && e.revoked) reason = `refreshToken 已被上游吊销（${raw}）`;
    else if (e && e.http === 401) reason = `续期被上游拒绝（${raw}）`;
    else reason = raw;
    return { ok: false, reason: reason.slice(0, 200), revoked: !!(e && e.revoked) };
  }
}

/** 客户端可执行文件：env WB_EXE > 进程路径探测 > 常见安装位置。 */
function resolveWbExe() {
  if (process.env.WB_EXE) return process.env.WB_EXE;
  try {
    const found = require('child_process').execSync(
      'powershell -NoProfile -Command "Get-Process WorkBuddy -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path"',
      { encoding: 'utf8', timeout: 10000 },
    ).trim();
    if (found && fs.existsSync(found)) return found;
  } catch { /* 探测失败走默认 */ }
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Tencent', 'WorkBuddy', 'WorkBuddy.exe') : null,
    path.join('C:', 'opt', 'software', 'Tencent', 'WorkBuddy', 'WorkBuddy.exe'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'WorkBuddy'; // 最后手段：交给 PATH 解析
}

/**
 * 判断客户端当前是否在运行（用户会话视角：服务会话 Session 0 不可见，故以计划任务查询用户会话）。
 * @returns {boolean|null} true/false；探测命令本身失败时返回 null（无法判定）
 */
function probeClientRunning() {
  // 交互会话（session>0）直接查
  const sess = execSyncQuiet('powershell -NoProfile -Command (Get-Process -Id $PID).SessionId');
  if (!sess.ok) {
    console.warn(`[rotate] 会话探测失败，无法判定客户端状态: ${sess.err}`);
    return null;
  }
  const cmd = sess.out === '0'
    // 服务会话（Session 0）看不到用户会话进程，改用 Win32_Process 全量查询。
    // -Filter 的值必须包在双引号里再转义：写成 -Filter 'Name='x'' 会被 PowerShell
    // 拆成位置参数并抛 PositionalParameterNotFound。
    ? 'powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"Name=\'WorkBuddy.exe\'\\" | Measure-Object).Count"'
    : 'powershell -NoProfile -Command "(Get-Process WorkBuddy -ErrorAction SilentlyContinue | Measure-Object).Count"';
  const r = execSyncQuiet(cmd);
  if (!r.ok) {
    console.warn(`[rotate] 进程探测失败，无法判定客户端状态: ${r.err}`);
    return null;
  }
  const n = Number(r.out);
  return Number.isFinite(n) ? n > 0 : null;
}

/** 客户端是否在运行；仅「确认在运行」时返回 true（探测失败不视为在运行）。 */
function isClientRunning() {
  return probeClientRunning() === true;
}

/** 静默执行：返回 {ok, out, err}，调用方据此区分「命令失败」与「空输出」。 */
function execSyncQuiet(cmd) {
  try {
    return { ok: true, out: require('child_process').execSync(cmd, { encoding: 'utf8', timeout: 12000 }).trim(), err: null };
  } catch (e) {
    return { ok: false, out: '', err: String((e && (e.stderr || e.message)) || 'unknown').split('\n')[0].trim() };
  }
}
/**
 * 停止客户端（普通权限 → 提权重试 → 计划任务式重启）。
 * 注意：relay-gate 以 LocalSystem 服务运行（Session 0），看不到也无法停止
 * 普通用户在 Session 1 启动的 WorkBuddy 进程（Access denied）。UAC RunAs 在服务
 * 会话中不弹窗。最终可靠方案：注册临时计划任务（schtasks），以交互用户身份执行
 * Stop-Process，再在用户会话启动客户端。
 * @returns {Promise<boolean>} 是否已全部停止
 */
async function stopClient() {
  // 1) 当前会话普通停止
  try {
    await new Promise((resolve) => {
      execFile('powershell', ['-NoProfile', '-Command', 'Get-Process WorkBuddy -ErrorAction SilentlyContinue | Stop-Process -Force'], { timeout: 15000 }, () => resolve());
    });
  } catch { /* 忽略 */ }
  await sleep(1500);
  const running = probeClientRunning();
  if (running === false) return true;
  if (running === null) console.warn('[rotate] stop client: 无法判定客户端状态，继续尝试停止流程');

  // 2) RunAs 提权（仅交互用户会话可用；服务会话下无弹窗则直接跳过）
  try {
    const out = require('child_process').execSync(
      'powershell -NoProfile -Command "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"',
      { encoding: 'utf8', timeout: 8000 },
    ).trim();
    if (out === 'False') {
      console.warn('[rotate] stop client: session-0 (service) cannot stop user-session processes; trying schtasks…');
      const task = await trySchtasksStop();
      if (task) return true;
    }
    // 交互管理员会话：RunAs 弹窗提权
    console.warn('[rotate] stop client needs elevation, prompting UAC…');
    await new Promise((resolve) => {
      execFile('powershell', ['-NoProfile', '-Command',
        '$p = Start-Process powershell -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList \'-NoProfile\',\'-Command\',\'Get-Process WorkBuddy -ErrorAction SilentlyContinue | Stop-Process -Force\'; $p.WaitForExit()'],
        { timeout: 120000 }, () => resolve());
    });
    await sleep(2000);
  } catch { /* 忽略 */ }
  // 仅在「确认已停止」时返回 true；探测失败不得当成已停止
  return probeClientRunning() === false;
}

/**
 * 注册临时计划任务，以当前登录交互用户身份停止 WorkBuddy 客户端。
 * 必须 /IT（交互式任务）：任务在登录用户会话运行，才能停止用户会话的客户端进程。
 * @returns {Promise<boolean>} 是否已成功停止
 */
async function trySchtasksStop() {
  const taskName = 'RelayGateStopWb_' + Date.now().toString(36);
  const cmd = 'powershell -NoProfile -Command "Get-Process WorkBuddy -ErrorAction SilentlyContinue | Stop-Process -Force"';
  try {
    // schtasks /create 会有 WARNING(ST 早于当前时间) 但任务创建成功——以退出码判断而非 stdout
    const createOk = await new Promise((resolve) => {
      execFile('schtasks', ['/create', '/tn', taskName, '/tr', cmd, '/sc', 'once', '/st', '00:00', '/IT', '/f'], { timeout: 20000 }, (err) => resolve(!err));
    });
    if (!createOk) {
      console.warn('[rotate] schtasks /IT create failed');
      return false;
    }
    await new Promise((resolve) => {
      execFile('schtasks', ['/run', '/tn', taskName], { timeout: 20000 }, () => resolve());
    });
    // 调度器侧从 /run 到实际执行有迟滞（实测 ~30s），轮询等待而非固定 sleep
    let stopOk = false;
    for (let i = 0; i < 12; i++) {
      await sleep(3500);
      if (probeClientRunning() === false) { stopOk = true; break; }
    }
    const ok = stopOk;
    await new Promise((resolve) => {
      execFile('schtasks', ['/delete', '/tn', taskName, '/f'], { timeout: 20000 }, () => resolve());
    });
    if (ok) {
      console.log('[rotate] stop client via schtasks /IT OK');
      return true;
    }
    console.warn('[rotate] schtasks /IT stop not confirmed');
  } catch { /* 忽略 */ }
  return false;
}

/** 本进程所在会话 ID；探测失败返回 null（未知）。结果缓存（进程不换会话）。 */
let ownSessionIdCache;
function probeOwnSessionId() {
  if (ownSessionIdCache !== undefined) return ownSessionIdCache;
  const sess = execSyncQuiet('powershell -NoProfile -Command (Get-Process -Id $PID).SessionId');
  ownSessionIdCache = sess.ok && /^\d+$/.test(sess.out) ? Number(sess.out) : null;
  return ownSessionIdCache;
}

/** 最新一个 WorkBuddy 进程所在会话；无进程或探测失败返回 null。
 *  取最新（CreationDate 降序）：残留旧进程在场时，新启动的进程才是判定对象；
 *  Electron 子进程继承主进程会话，会话归属不受影响。 */
function probeClientSession() {
  const r = execSyncQuiet('powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"Name=\'WorkBuddy.exe\'\\" | Sort-Object CreationDate -Descending | Select-Object -First 1 -ExpandProperty SessionId)"');
  if (!r.ok || !/^\d+$/.test(r.out)) return null;
  return Number(r.out);
}

/** 轮询等待客户端进程真实出现。
 *  基线 count0 之后的增量才算新进程；否则启动前残留的旧进程（如
 *  Session 0 隐形实例）会让验证误判成功。count0 为 null 时退化为存在性判断。 */
async function waitForClientStart(timeoutMs, count0) {
  const deadline = Date.now() + timeoutMs;
  const base = typeof count0 === 'number' ? count0 : null;
  while (Date.now() < deadline) {
    await sleep(1000);
    if (probeClientRunning() !== true) continue;
    if (base !== null) {
      const now = clientProcessCount();
      if (now !== null && now > base) return { started: true, session: probeClientSession() };
      continue;
    }
    return { started: true, session: probeClientSession() };
  }
  return { started: false, session: null };
}

/** WorkBuddy 进程数；探测失败返回 null。 */
function clientProcessCount() {
  const own = probeOwnSessionId();
  const cmd = own === 0
    ? 'powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"Name=\'WorkBuddy.exe\'\\" | Measure-Object).Count"'
    : 'powershell -NoProfile -Command "(Get-Process WorkBuddy -ErrorAction SilentlyContinue | Measure-Object).Count"';
  const r = execSyncQuiet(cmd);
  if (!r.ok) return null;
  const n = Number(r.out);
  return Number.isFinite(n) ? n : null;
}

/** 删除临时计划任务；延迟 2s 再试（任务刚 /run 完处于状态切换期，立即删除易失败）。
 *  早期实现的 10s 单次删除在服务下长期失败，累积数百个残留。 */
function deleteTaskQuiet(taskName) {
  setTimeout(() => {
    (async () => {
      for (let i = 0; i < 3; i++) {
        if (schtasksCmd(['/delete', '/tn', taskName, '/f'])) return;
        await sleep(3000 * (i + 1));
      }
      console.warn(`[rotate] 临时任务清理失败（残留，可手动删除）：schtasks /delete /tn ${taskName} /f`);
    })();
  }, 2000);
}

/** schtasks 子命令：execFileSync 数组传参（绕开 shell 与 GBK 输出编码层），以退出码判定成败。 */
function schtasksCmd(args) {
  try {
    require('child_process').execFileSync('schtasks', args, { encoding: 'utf8', timeout: 20000 });
    return true;
  } catch (e) {
    // WARNING 类输出（/ST 早于当前时间）退出码为 0，走成功分支；非 0 才算失败
    return false;
  }
}

/**
 * 启动客户端并验证进程真的出现（返回 ok=true 才算启动成功）。
 *
 * 首选 schtasks /IT 交互式任务：客户端必须在用户交互会话才有窗口；
 * 服务会话（Session 0）里 execFile 直接启动产生的正是无窗口的隐形后台
 * 进程，因此服务会话下禁止该方式。/IT 任务在服务上下文触发时可能静默
 * 不运行（历史实测 Last Result=267011），故必须轮询验证并向调用方如实
 * 报告失败原因，而非默认成功。
 *
 * @returns {Promise<{ok:boolean, via?:'schtasks'|'direct', session?:number|null,
 *                     reason?:'service_session'|'no_process'|'start_failed'|'session0'}>}
 */
async function startClient() {
  const exe = resolveWbExe();
  const ownSession = probeOwnSessionId();
  const taskName = 'RelayGateStartWb_' + Date.now().toString(36);
  const count0 = clientProcessCount();

  const created = schtasksCmd(['/create', '/tn', taskName, '/tr', `"${exe}"`, '/sc', 'once', '/st', '00:00', '/IT', '/f']);
  if (created) {
    try {
      schtasksCmd(['/run', '/tn', taskName]);
      // SYSTEM 上下文实测：/IT 任务从 /run 到进程出现有 ~30s 迟滞，等待过短会误判失败
      const w = await waitForClientStart(45000, count0);
      if (w.started) {
        // 交互会话发起却落在 Session 0：客户端不可见，视为失败
        if (ownSession !== 0 && w.session === 0) return { ok: false, reason: 'session0', session: w.session };
        return { ok: true, via: 'schtasks', session: w.session };
      }
      // /run 已下发但进程未出现：落到下方判断（服务会话下不再尝试直接启动）
    } finally {
      deleteTaskQuiet(taskName);
    }
  } else {
    console.warn(`[rotate] schtasks create failed (exit != 0): ${taskName}`);
  }

  if (ownSession === null) {
    // 会话未知时不得用 execFile 尝试：若落在 Session 0 会产生隐形后台进程
    console.error('[rotate] 无法判定本进程会话，拒绝 execFile 兜底以防隐形进程');
    return { ok: false, reason: 'service_session' };
  }
  if (ownSession === 0) {
    // 服务会话（Session 0）无法直接 execFile 拉起用户会话可见窗口；但
    // explorer.exe 本身活在用户会话，让它代为启动即可落在正确会话——
    // 实测这是会话 0 下唯一稳定可用的拉起方式（schtasks /IT 常静默不跑）。
    try {
      const child = execFile('explorer.exe', [exe], { detached: true, stdio: 'ignore' });
      child.unref();
    } catch (e) {
      console.error(`[rotate] explorer start failed: ${e.message}`);
      return { ok: false, reason: 'start_failed' };
    }
    const w3 = await waitForClientStart(30000, count0);
    if (!w3.started) return { ok: false, reason: 'no_process' };
    return { ok: true, via: 'explorer', session: w3.session };
  }
  try {
    const child = execFile(exe, [], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch (e) {
    console.error(`[rotate] start client failed: ${e.message}`);
    return { ok: false, reason: 'start_failed' };
  }
  const w2 = await waitForClientStart(20000, count0);
  if (!w2.started) return { ok: false, reason: 'no_process' };
  if (w2.session === 0) return { ok: false, reason: 'session0', session: w2.session };
  return { ok: true, via: 'direct', session: w2.session };
}

const STATE_FILE = stateFile('rotate-accounts-state.json');

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) || {}; } catch { return {}; }
}
function writeState(s) {
  writeJsonAtomic(STATE_FILE, s);
}

/** 播种缺失的账号备份（无需手动登录客户端）。
 *
 *  needed=true 表示「库里已启用、auth 目录无备份」的账号存在，即本次确有补播动作。
 *  判定口径已从「目录里一个备份都没有」放宽到「有账号缺备份」——前者会让
 *  新增账号在已有其他备份的机器上永远播不进去（见 rotateAllInner 同处注释）。
 */
function ensureSeedBackups() {
  const seedMod = require('./rotate-seed');
  const missing = seedMod.listUnseededAccounts();
  return { needed: missing.length > 0, missing, ...seedMod.seedAll() };
}

/** 切换 auth 主文件（覆盖式）。返回 {ok, msg}。
 *
 *  同时清除 `workbuddy-desktop.info.logged-out` 标记：客户端启动时若看到该
 *  标记会清空登录态（observation.json 无 identity），此时 auth 文件里即便有
 *  有效 token 也不会被采用——实测踩过，表现为「切了号但客户端仍是未登录」。
 */
function replaceAuthFile(src) {
  if (!fs.existsSync(src)) return { ok: false, msg: '备份不存在: ' + src };
  try {
    fs.copyFileSync(src, AUTH_FILE);
    const logoutMarker = path.join(AUTH_DIR, 'workbuddy-desktop.info.logged-out');
    try { if (fs.existsSync(logoutMarker)) fs.unlinkSync(logoutMarker); } catch { /* 忽略 */ }
    return { ok: true };
  } catch (e) {
    return { ok: false, msg: '切换失败: ' + e.message };
  }
}

function switchTo(account) {
  const src = account.backup === 'workbuddy-desktop.info'
    ? AUTH_FILE
    : path.join(AUTH_DIR, account.backup);
  if (!fs.existsSync(src)) return { ok: false, msg: '备份不存在: ' + account.backup };

  // 备份当前 auth
  const cur = readUid();
  if (cur && cur !== account.uid && account.backup !== 'workbuddy-desktop.info') {
    try {
      fs.copyFileSync(AUTH_FILE, path.join(AUTH_DIR, 'workbuddy-desktop.info.bak-' + cur.slice(0, 8)));
    } catch { /* 备份失败不阻断 */ }
  }
  try {
    fs.copyFileSync(src, AUTH_FILE);
    // 与 replaceAuthFile 同理：客户端见 `.logged-out` 标记会清空登录态，
    // 此时 auth 文件里即便有有效 token 也不采用。整遍轮换走的是本函数
    // （不经 replaceAuthFile），此前漏删标记 → 客户端停在未登录页。
    const logoutMarker = path.join(AUTH_DIR, 'workbuddy-desktop.info.logged-out');
    try { if (fs.existsSync(logoutMarker)) fs.unlinkSync(logoutMarker); } catch { /* 忽略 */ }
    return { ok: true, msg: '已切换到 ' + (account.label || account.uid.slice(0, 8)) };
  } catch (e) {
    return { ok: false, msg: '切换失败: ' + e.message };
  }
}

/**
 * 轮换所有账号一遍（每个账号停留 stayMs 让客户端完成初始化）。
 *
 * 失败隔离（m-39 根因修复）：此前循环里任一账号的 startClient/stopClient 失败
 * 都会 break 整遍。服务会话（Session 0）下 startClient 必然返回
 * reason='service_session'，于是整遍轮换在第一个账号就中断，剩余账号连 auth
 * 都不切换，表现为「轮换触发不了」。现在改为逐账号记录失败并 continue：
 * 单账号失败不影响其余账号，整遍的 ok/failed 如实反映每个账号的结果。
 *
 * 另外区分两种失败：（a）switchTo 失败 = 这个号没轮换到；（b）switchTo 成功但
 * 客户端未拉起 = auth 已改写、活跃度未必记上。两者分别记 failed，但都不再
 * 中止整遍：前者是账号自身问题，后者是运行环境（服务会话）问题。
 *
 * 互斥：定时轮与手动触发并发时会互杀进程，进行中的轮换直接拒绝新请求。
 * @returns {Promise<{ok:number, failed:number, results:Array, skippedUids?:Array, busy?:boolean}>}
 */
let rotateRunning = false;
async function rotateAll() {
  if (rotateRunning) {
    return { ok: 0, failed: 0, busy: true, results: [{ msg: '轮换已在进行中，本次触发被跳过' }] };
  }
  rotateRunning = true;
  try {
    return await rotateAllInner();
  } finally {
    rotateRunning = false;
  }
}

/** 单账号切换与整遍轮换共用互斥（同一把锁：两者都会停止或启动客户端进程）。 */
async function switchAccount(uid) {
  if (rotateRunning) {
    return { ok: false, busy: true, msg: '轮换已在进行中，请稍后再切换账号' };
  }
  rotateRunning = true;
  try {
    return await switchAccountInner(uid);
  } finally {
    rotateRunning = false;
  }
}

async function rotateAllInner() {
  const rs = require('./rotate-settings').getEffective();
  const stayMs = rs.stayMs > 0 ? rs.stayMs : SWITCH_WAIT_MS;
  /*
   * 播种时机（2026-12-05 修）：
   * 原来只在「auth 目录一个备份都没有」时播种，于是**本项目新增的账号**
   * 在已有其他备份的机器上永远不会被播种 —— 用户加了号、点了启用，
   * 轮换列表里却始终看不到它（轮换只认 auth 目录里的备份）。
   *
   * 现在改为：只要有「库里已启用、目录里没有备份」的账号就补播。
   * seedAll 自身对已有备份的号会 skip，所以这个判定不会重复写文件。
   */
  try {
    const { listUnseededAccounts } = require('./rotate-seed');
    const missing = listUnseededAccounts();
    if (missing.length) {
      const seeded = require('./rotate-seed').seedAll();
      console.log(`[rotate] seeded ${seeded.ok.length} backups for ${missing.length} unseeded account(s) (skipped ${seeded.skipped.length}, failed ${seeded.failed.length})`);
    }
  } catch (e) {
    console.error('[rotate] seed backups failed:', e.message);
  }
  let accounts = discoverAccounts();
  // 排除名单
  const exclude = new Set(String(rs.excludeUids || '').split(',').map((s) => s.trim()).filter(Boolean));
  let skippedUids = [];
  if (exclude.size) {
    const included = [];
    for (const a of accounts) {
      if (exclude.has(a.uid)) { skippedUids.push(a.uid); continue; }
      included.push(a);
    }
    accounts = included;
  }
  if (accounts.length === 0) {
    // 前置失败计入 failed：否则面板显示「成功 0 失败 0」，用户无法判断是否真的执行了
    return { ok: 0, failed: 1, results: [{ ok: false, msg: '未发现可用账号备份' + (skippedUids.length ? `（${skippedUids.length} 个被排除）` : '') }], skippedUids };
  }
  const results = [];
  let ok = 0, failed = 0;
  const startUid = readUid();
  // 确保客户端进程停止（覆盖式切换的唯一可靠时机）
  const stopped = await stopClient();
  if (!stopped) {
    return { ok: 0, failed: 1, results: [{ ok: false, msg: '无法停止 WorkBuddy 客户端（进程被保护，需以管理员运行或手动关闭客户端）' }], skippedUids };
  }
  await sleep(1000);

  for (const acct of accounts) {
    // 每号切换前验续期：失效的号跳过并如实计失败，避免客户端被强制续期踢下线。
    const storeMod = require('../credentials/store');
    const poolAcct = storeMod.list().find((a) => a.edition === 'workbuddy' && a.userId === acct.uid);
    let refreshed = null;
    if (poolAcct) {
      const full = storeMod.get(poolAcct.id) || poolAcct;
      const chk = full.refreshToken ? await verifyRefresh(full) : { ok: false, reason: '账号无 refreshToken' };
      if (!chk.ok) {
        results.push({ label: acct.label, uid: acct.uid, ok: false, msg: `refreshToken 已失效（${chk.reason}），跳过以免客户端被强制登出；请重新登录该账号` });
        failed++;
        continue;
      }
      refreshed = chk;
      try {
        storeMod.update(poolAcct.id, {
          token: chk.accessToken,
          refreshToken: chk.refreshToken,
          expiredAt: chk.expiresAt,
          // 续期即换发新的 refreshToken（30 天），到期列必须同步滚，否则
          // 导入满 30 天后前端会一直判「需重新登录」（见 auth/index.js 同处注释）。
          ...(chk.refreshExpiresAt ? { refreshExpiredAt: chk.refreshExpiresAt } : {}),
          lastRefreshAt: new Date().toISOString(),
          errorCount: 0,
          coolUntil: 0,
        });
      } catch { /* 忽略 */ }
      // 用续期后的新 token 重播种，保证客户端拿到的不是已作废的旧 refreshToken
      try {
        const { seedAccount } = require('./rotate-seed');
        const fresh = { ...storeMod.get(poolAcct.id), token: chk.accessToken, refreshToken: chk.refreshToken, expiredAt: chk.expiresAt };
        const seeded = seedAccount(fresh, { force: true });
        if (seeded && seeded.file) acct.backup = path.basename(seeded.file);
      } catch { /* 忽略，用原备份 */ }
    }
    const r = switchTo(acct);
    results.push({ label: acct.label, uid: acct.uid, ...r });
    if (r.ok) ok++; else failed++;
    if (!r.ok) {
      // 该账号备份缺失或复制失败：跳过它，继续轮换下一个（不再 break 中断）
      continue;
    }
    // 切换后启动客户端热加载该账号，停留观察；启动失败如实计失败。
    // 服务会话下 startClient 必失败（reason=service_session）：auth 已改写但
    // 客户端不在场，活跃度不会实时记上（下次用户打开客户端会以当前 auth 生效）。
    // 此前这里 break 导致整遍轮换中断，现在继续下一个账号。
    const s = await startClient();
    if (!s.ok) {
      results.push({ label: acct.label, uid: acct.uid, ok: false, msg: `auth 已切换但客户端启动失败（${s.reason || 'unknown'}），活跃度待客户端在场时生效` });
      failed++;
      // 客户端没起来：无需（也无法）为下一个账号执行「停止客户端」步骤，直接继续
      continue;
    }
    // 停留阶段 = 「等登录态真正落到目标 uid」+ 「补足剩余停留下限」。
    //
    // startClient 的 ok 只代表进程数增加，客户端可能还在登录页，所以要等
    // observation.json 的 identity 落到目标 uid（最多 stayMs）。但**不能**以
    // 「登录成功」作为停留结束——stayMs 的语义是「让该账号在客户端待够多久」，
    // 用于让客户端把启动期的 API 调用发完、把活跃记上。此前直接把 waitForIdentity
    // 当停留，登录一成功（约 15～25s）就切下一个，配置的 90s 形同虚设
    // （2026-10-27 实测反馈：每个号登录后立刻切走）。
    const dwellStart = Date.now();
    const identified = await waitForIdentity(acct.uid, Math.max(stayMs, 30000));
    if (!identified) {
      results.push({ label: acct.label, uid: acct.uid, ok: false, msg: '客户端已启动但登录态未落到该账号（可能被强制登出或 token 不被接受）' });
      failed++;
    } else {
      const confirmMs = Date.now() - dwellStart;
      const remaining = stayMs - confirmMs;
      if (remaining > 0) await sleep(remaining);
      console.log(`[rotate] ${acct.label || acct.uid.slice(0, 8)} 状态确认 ${confirmMs}ms，`
        + `停留合计 ${Date.now() - dwellStart}ms（配置 ${stayMs}ms）`);
    }
    // 下一个账号前再停止客户端（当前进程已在跑，直接覆盖可能被写回）
    const stopped2 = await stopClient();
    if (!stopped2) {
      results.push({ label: acct.label, uid: acct.uid, ok: false, msg: '后续账号停止客户端失败（需管理员权限）' });
      failed++;
      continue;
    }
    await sleep(1000);
  }

  // 切回起始账号（可配）
  if (rs.switchBack) {
    // 必须重新 discover：循环里每号都重播过种子（带续期后的新 token），
    // accounts 数组是轮换开始时的快照，其中的 backup 可能已过期，
    // 直接拿它切回会把客户端塞回旧 token → 续期 401 → 登出。
    const back = discoverAccounts().find((a) => a.uid === startUid)
      || accounts.find((a) => a.uid === startUid);
    if (back) {
      const rb = switchTo(back);
      if (!rb.ok) console.warn('[rotate] switchBack failed:', rb.msg);
      await sleep(1000);
      if (!isClientRunning()) await startClient();
      // 切回同样按登录态收尾，失败只记结果不打断
      const backOk = await waitForIdentity(back.uid, 45000);
      if (!backOk) {
        results.push({ label: back.label, uid: back.uid, ok: false, msg: '切回起始账号后登录态未恢复' });
        failed += 1;
      }
    }
  } else if (!isClientRunning()) {
    await startClient();
  }

  const st = readState();
  st.lastRotateAt = new Date().toISOString();
  st.lastRotateOk = ok;
  st.lastRotateFailed = failed;
  st.results = results;
  writeState(st);
  return { ok, failed, results, skippedUids };
}

/** 单账号切换实际逻辑（互斥包装见上方 switchAccount）。 */
async function switchAccountInner(uid) {
  const acct = discoverAccounts().find((a) => a.uid.startsWith(uid) || a.label === uid);
  if (!acct) return { ok: false, msg: '账号未找到: ' + uid };

  // 切换前验续期能力：refreshToken 失效的号，客户端启动强制续期会 401 →
  // 自动登出并删除 auth 文件（2026-10-26 实测）。宁可这条报错，也不要把客户端登出。
  const store = require('../credentials/store');
  const poolAcct = store.list().find((a) => a.edition === 'workbuddy' && a.userId === acct.uid);
  let refreshed = null;
  if (poolAcct) {
    const full = store.get(poolAcct.id) || poolAcct;
    const chk = full.refreshToken ? await verifyRefresh(full) : { ok: false, reason: '账号无 refreshToken' };
    if (!chk.ok) {
      return {
        ok: false,
        msg: `${acct.label || acct.uid.slice(0, 8)} 的 refreshToken 已失效（${chk.reason}），切过去客户端会强制续期失败并自动登出。请重新登录该账号后再轮换。`,
        uid: acct.uid,
        label: acct.label,
        refreshDead: true,
      };
    }
    refreshed = chk;
    // 续期会轮换 refreshToken，立刻回写，避免下次又用已作废的旧值。
    try {
      store.update(poolAcct.id, {
        token: chk.accessToken,
        refreshToken: chk.refreshToken,
        expiredAt: chk.expiresAt,
        // 同上：refreshToken 换了，它自己的到期时刻也换了。
        ...(chk.refreshExpiresAt ? { refreshExpiredAt: chk.refreshExpiresAt } : {}),
        lastRefreshAt: new Date().toISOString(),
        errorCount: 0,
        coolUntil: 0,
      });
    } catch { /* 回写失败不阻断切换 */ }
  }

  const cur = readUid();
  // 备份当前 auth（即使目标与当前相同也先备份当前）
  if (cur && cur !== acct.uid && acct.backup !== 'workbuddy-desktop.info') {
    try {
      fs.copyFileSync(AUTH_FILE, path.join(AUTH_DIR, 'workbuddy-desktop.info.bak-' + cur.slice(0, 8)));
    } catch { /* 备份失败不阻断 */ }
  }
  // 种子里的 token 必须是最新续期后的值（旧值客户端续期必失败）
  if (refreshed && poolAcct) {
    try {
      const { seedAccount } = require('./rotate-seed');
      const fresh = { ...store.get(poolAcct.id), token: refreshed.accessToken, refreshToken: refreshed.refreshToken, expiredAt: refreshed.expiresAt };
      const seeded = seedAccount(fresh, { force: true });
      if (seeded && seeded.file) acct.backup = path.basename(seeded.file);
    } catch { /* 重播种失败则用原备份 */ }
  }
  const stopped = await stopClient();
  if (!stopped) {
    return { ok: false, msg: '无法停止 WorkBuddy 客户端（进程被保护或跨会话权限不足）。请手动关闭客户端后重试。' };
  }
  await sleep(1000);
  const r = replaceAuthFile(acct.backup === 'workbuddy-desktop.info' ? AUTH_FILE : path.join(AUTH_DIR, acct.backup));
  if (!r.ok) {
    await startClient();
    return { ok: false, msg: r.msg };
  }
  const s = await startClient();
  if (!s.ok) {
    return { ok: false, msg: r.msg + `，但客户端启动失败（${s.reason || 'unknown'}）`, uid: acct.uid, label: acct.label };
  }
  // 关键：startClient 的 ok 只代表「进程数增加了」，不代表「登录态恢复成目标账号」。
  // 实测踩过：会话 0 下 schtasks /IT 拉起失败但进程数判断误报成功，切换实际未生效、
  // 客户端仍是上一个账号。这里以 observation.json 的 identity 为准做终态校验。
  const verified = await waitForIdentity(acct.uid, 60000);
  if (!verified) {
    return {
      ok: false,
      msg: `已切换 auth 文件到 ${acct.label || acct.uid.slice(0, 8)}，但客户端登录态未变为该账号（可能被安全软件拦截启动，或该账号 token 已被上游吊销）`,
      uid: acct.uid,
      label: acct.label,
      unverified: true,
    };
  }
  return { ok: true, msg: '已切换到 ' + (acct.label || acct.uid.slice(0, 8)) + '（客户端已重启热加载）', uid: acct.uid, label: acct.label };
}

/**
 * 轮询客户端 observation.json，确认登录态落到期望 uid。
 * 客户端冷启动约 15-25s；只认 identity.userId 匹配且 active === true。
 */
async function waitForIdentity(uid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const f = fs.readdirSync(AUTH_DIR).find((x) => /^workbuddy-desktop\.info\..*\.observation\.json$/.test(x));
      if (f) {
        const j = JSON.parse(fs.readFileSync(path.join(AUTH_DIR, f), 'utf8'));
        if (j.identity && j.identity.userId === uid && j.active === true) return true;
      }
    } catch { /* 文件可能正在写 */ }
    await sleep(2000);
  }
  return false;
}

/**
 * 查询各账号今日活跃状态 + 成长计划连登（只读，不切换）。
 *
 * ## 连登（streak）从哪来、为什么加在这里
 *
 * 2026-11-10：连登属于**成长计划**维度，正确落点是运维 → 账号轮换页，
 * 而不是凭据列表。本函数正是那个页面的数据源（`GET /v1/admin/rotate/status`
 * 的 `heatmap` 字段），每轮检查顺带取连登，用户打开轮换页就能看到。
 *
 * 两个上游接口，不能混：
 *   - `/activity/growth/heatmap` → 今日分数、是否活跃、档位（本函数原有）
 *   - `/activity/growth/streak`  → 连续活跃天数、月累计、下一档（本次新增）
 * heatmap **不返回** streak，所以必须单独调一次 `fetchStreak`
 * （`workbuddy/cat-trip.js` 已封装好解析）。
 *
 * ## 三条失败边界
 *
 * 1. `streakDays: null` = 没取到（上游报错/无权限），**不是 0**。
 *    0 的含义是「今天断了」，与「不知道」在面板上必须长得不一样。
 * 2. streak 失败不影响 heatmap 行：两件事独立，一个挂了另一个照常显示。
 * 3. 只在 heatmap 成功的账号上取 streak —— 连 heatmap 都失败的号，
 *    再打一次 streak 只会把失败时间翻倍（两次 15s 超时）。
 */
async function checkStatus() {
  const store = require('../credentials/store');
  const auth = require('../auth');
  const growth = require('../workbuddy/cat-trip');
  const accounts = store.list().filter((a) => a.edition === 'workbuddy');
  const out = [];
  for (const a of accounts) {
    let e = {};
    try { e = await auth.ensureAuth(a.id); } catch { /* 用库里的 token */ }
    const info = { accessToken: e.token || a.token, uid: e.userId || a.userId, region: 'cn' };
    try {
      /*
       * 走 cat-trip 的封装，而不是自己拼 fetch + r.json()（2026-12-05 修）。
       *
       * 此前这里是裸 `fetch(...)` 后直接 `await r.json()`：token 失效时上游
       * 回的是 APISIX 的 **HTML** 401 页（content-type: text/html），JSON.parse
       * 抛 `Unexpected token '<', "<html> <h"... is not valid JSON`，被外层 catch
       * 原样塞进 `error`，面板「说明」列就显示成这串 JSON 报错。
       *
       * 四种失败（401 失效 / 非 JSON / code≠0 / 网络异常）在 doReq 里已经被
       * 区分成不同 reason，这里只需如实透出，不再自己猜状态码。
       */
      const hm = await growth.fetchHeatmap(info);
      if (!hm.ok) throw new Error(hm.reason || '热力墙查询失败');
      const t = hm.today || {};
      const score = Number(t.score) || 0;
      const level = (s) => s <= 0 ? '尚未登场' : s <= 10 ? '轻轻路过' : s <= 30 ? '持续输出' : s <= 60 ? '效率拉满' : '卷王模式';

      /*
       * 连登：单独打 streak 接口。失败不抛 —— 这条链在「成长计划」面板
       * 每次打开都会跑，一次上游抖动不该让整行变红。
       * 用 null 表达「没取到」，与 0（今天断了）区分开。
       *
       * ⚠️ 失败原因必须带出来（`streakReason`）。
       * 第一版这里是 `catch { /* 保留 null *\/ }` + `if (s && s.ok)`，
       * 于是 401/403/code≠0 全部被吞成 null：面板上只看到一整列「—」，
       * 完全无法判断是「没权限」「登录态失效」还是「上游改了字段名」。
       * 实测踩到过——用户看到全空只能猜。现在把 reason/code 一并透出，
       * UI 悬停即可看到确切原因。
       */
      let streakDays = null;
      let streakNextTier = null;
      let streakNextTierRemaining = null;
      let streakReason = null;
      let streakCode = null;
      try {
        const s = await growth.fetchStreak(info);
        if (s && s.ok) {
          /*
           * days 可能是 0（今天断了），也可能上游压根没这个字段。
           * 用 `== null` 判空而不是 `!s.days`：后者会把 0 当成「没取到」，
           * 那正好把「连登断了」显示成「不知道」，是反的。
           */
          streakDays = s.days == null ? null : Number(s.days);
          streakNextTier = s.nextTier || null;
          streakNextTierRemaining = s.nextTierRemaining == null ? null : Number(s.nextTierRemaining);
          if (streakDays == null) {
            streakReason = '上游 streak 响应里没有 days 字段（可能改了字段名或该账号未开通成长中心）';
          }
        } else {
          streakReason = (s && (s.reason || s.msg)) || '上游未返回连登数据';
          streakCode = (s && s.code != null) ? s.code : null;
        }
      } catch (e) {
        streakReason = e && e.message ? e.message : '请求连登接口失败';
      }

      out.push({
        accountId: a.id, label: a.label, uid: a.userId,
        score, isActive: !!t.isActive,
        level: level(score), statusText: t.statusText || '',
        streakDays,
        streakNextTier,
        streakNextTierRemaining,
        // 失败原因：面板悬停展示。null 表示这次取到了值。
        streakReason,
        streakCode,
        checkedAt: new Date().toISOString(),
      });
    } catch (err) {
      /*
       * 失败行也必须保持**行形状一致**：带上 streakDays 等字段（值为 null）。
       *
       * 实测踩过的坑：此前这里只 push `{accountId, label, uid, error}`，
       * 前端用 `'streakDays' in row` 判断「后端是否支持连登」——错误行没有该键，
       * 于是同步失败时面板会误报「当前后端版本未下发连登字段」，
       * 把一个上游网络问题说成了版本问题。
       *
       * 形状一致后，前端只需按值判空，不必区分「字段缺失」与「取值为 null」。
       */
      out.push({
        accountId: a.id, label: a.label, uid: a.userId,
        score: null, isActive: null, level: null, statusText: '',
        streakDays: null, streakNextTier: null, streakNextTierRemaining: null,
        // 整行失败（连 heatmap 都没拿到）时，连登自然也拿不到，原因即行级错误
        streakReason: null,
        streakCode: null,
        checkedAt: new Date().toISOString(),
        error: err.message,
      });
    }
  }
  return out;
}

/** 当前 auth 文件对应的 uid。 */
function currentUid() { return readUid(); }

module.exports = {
  rotateAll,
  verifyRefresh,
  checkStatus,
  discoverAccounts,
  currentUid,
  switchTo,
  switchAccount,
  readState,
  ensureSeedBackups,
  seedAll: (opts) => require('./rotate-seed').seedAll(opts),
  listUnseededAccounts: () => require('./rotate-seed').listUnseededAccounts(),
  listAccountsWithoutSkeleton: () => require('./rotate-seed').listAccountsWithoutSkeleton(),
  resolveAuthDir,
  isClientRunning,
  probeClientRunning,
  stopClient,
  startClient,
  resolveWbExe,
  AUTH_DIR,
  AUTH_FILE,
};

