'use strict';
/**
 * jobs/rotate-accounts.js — WorkBuddy 多账号活跃度维护（账号轮换）。
 *
 * 原理：替换客户端 auth 文件触发热加载，客户端自动发 API 调用，计入每日活跃分。
 * 与 growth-auto（成长中心任务）、wb-checkin（签到）并列，属于活跃度维护的其中一步。
 */
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { writeJsonAtomic, writeFileAtomic } = require('../lib/atomic-write');
const { stateFile } = require('../lib/paths');
const { sleep } = require('../lib/util');
const { authDir, authFile, resolveAuthDir, readUid, discoverAccounts } = require('./rotate-auth-dir');

// auth 主文件名（客户端两代布局同名，只在 platform/variant 声明一次）
// 目录会在客户端升级迁移时改变，文件名不变：不能由 AUTH_FILE 现算，否则进入
// 模块时就把命名钉死在一代布局上。
const AUTH_NAME = 'workbuddy-desktop.info';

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

/** 客户端进程名集合。
 *
 *  5.12.x 起改为版本化布局：安装根下的 WorkBuddy.exe 只是启动器/更新器（实测 545 KB），
 *  真正的主进程是 `versions/<ver>/WorkBuddy-app.exe`（实测 204 MB），进程名 **WorkBuddy-app**。
 *  只查 `WorkBuddy` 会得到 0 —— 于是 stopClient 谎报已停止、startClient 必然 no_process。
 *  两个名字都要查，且 launcher 与主进程都算「客户端在场」。
 */
const WB_PROCESS_NAMES = ['WorkBuddy', 'WorkBuddy-app'];

/** PowerShell 里表示「上述进程集合」的表达式片段（Get-Process 用通配，避免 -Name 数组的引号嵌套）。 */
const PS_WB_SELECTOR = "Get-Process -Name 'WorkBuddy*' -ErrorAction SilentlyContinue";

/** Win32_Process 的 -Filter 值（OR 表达式必须整体在双引号里，否则被拆成位置参数）。 */
const PS_WB_CIM_FILTER = WB_PROCESS_NAMES.map((n) => `Name='${n}.exe'`).join(' OR ');

/** 停止客户端进程的 PowerShell 片段（launcher 与主进程都要停）。 */
const PS_WB_STOP = `${PS_WB_SELECTOR} | Stop-Process -Force -ErrorAction SilentlyContinue`;

/** 客户端可执行文件：env WB_EXE > 运行中进程路径 > 版本化安装目录 > 常见安装位置。 */
function resolveWbExe() {
  if (process.env.WB_EXE) return process.env.WB_EXE;
  try {
    const found = require('child_process').execSync(
      `powershell -NoProfile -Command "${PS_WB_SELECTOR} | Sort-Object StartTime -Descending | Select-Object -First 1 -ExpandProperty Path"`,
      { encoding: 'utf8', timeout: 10000 },
    ).trim();
    if (found && fs.existsSync(found)) return found;
  } catch { /* 探测失败走默认 */ }
  const roots = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Tencent', 'WorkBuddy') : null,
    path.join('C:', 'opt', 'software', 'Tencent', 'WorkBuddy'),
  ].filter(Boolean);
  // 版本化布局优先：versions/<ver>/WorkBuddy-app.exe，取版本号最大者
  const versioned = [];
  for (const root of roots) {
    const versionsDir = path.join(root, 'versions');
    let entries = [];
    try { entries = fs.readdirSync(versionsDir); } catch { continue; }
    for (const ver of entries) {
      const exe = path.join(versionsDir, ver, 'WorkBuddy-app.exe');
      if (fs.existsSync(exe)) versioned.push({ ver, exe });
    }
  }
  versioned.sort((a, b) => compareVersion(b.ver, a.ver));
  if (versioned.length) return versioned[0].exe;
  // 平铺布局（<= 5.11.x）：安装根下的 WorkBuddy.exe 就是主进程
  for (const root of roots) {
    const flat = path.join(root, 'WorkBuddy.exe');
    if (fs.existsSync(flat)) return flat;
  }
  return 'WorkBuddy'; // 最后手段：交给 PATH 解析
}

/** 版本号比较：按数值段逐段比，非数字段退化为字符串比较。 */
function compareVersion(a, b) {
  const pa = String(a).split(/[.\-+]/);
  const pb = String(b).split(/[.\-+]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] === undefined ? 0 : pa[i];
    const y = pb[i] === undefined ? 0 : pb[i];
    const nx = Number(x);
    const ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      if (nx !== ny) return nx - ny;
      continue;
    }
    if (String(x) !== String(y)) return String(x) < String(y) ? -1 : 1;
  }
  return 0;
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
    ? `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"${PS_WB_CIM_FILTER}\\" | Measure-Object).Count"`
    : `powershell -NoProfile -Command "(${PS_WB_SELECTOR} | Measure-Object).Count"`;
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
      execFile('powershell', ['-NoProfile', '-Command', PS_WB_STOP], { timeout: 15000 }, () => resolve());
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
        `$p = Start-Process powershell -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList '-NoProfile','-Command','${PS_WB_STOP}'; $p.WaitForExit()`],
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
  const cmd = `powershell -NoProfile -Command "${PS_WB_STOP}"`;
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
  const r = execSyncQuiet(`powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"${PS_WB_CIM_FILTER}\\" | Sort-Object CreationDate -Descending | Select-Object -First 1 -ExpandProperty SessionId)"`);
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
    ? `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"${PS_WB_CIM_FILTER}\\" | Measure-Object).Count"`
    : `powershell -NoProfile -Command "(${PS_WB_SELECTOR} | Measure-Object).Count"`;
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
    execFileSync('schtasks', args, { encoding: 'utf8', timeout: 20000 });
    return true;
  } catch {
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

/** 客户端登出标记的绝对路径（与客户端 `getLogoutMarkerPath` 同构：auth 文件路径 + `.logged-out`）。 */
function logoutMarkerPath() {
  return path.join(authDir(), AUTH_NAME + '.logged-out');
}

/**
 * 校验一份 auth 载荷能否安全写进客户端。
 *
 * 为什么必须在写之前校验：客户端 `restore()` 的 catch 分支会直接
 * `setSessionAndEmit(undefined, 'file_auth.restore_read_failed')` —— 读到
 * 半截/结构不全的 JSON 就等于把客户端登出。而 `accounts`/`allAccounts`
 * 为空时续期会抛 `Failed to refresh session: account list is empty`
 * （2026-10-26 实测 uid=925172d2：restore 成功 3 秒后被清空）。
 *
 * @param {string} raw 文件原始文本
 * @param {string} expectUid 期望的 account.uid
 * @returns {{ok:boolean, reason?:string}}
 */
function validateAuthPayload(raw, expectUid) {
  let j;
  try {
    j = JSON.parse(raw);
  } catch (e) {
    return { ok: false, reason: `JSON 解析失败（写入会导致客户端登出）：${e.message}` };
  }
  if (!j || typeof j !== 'object') return { ok: false, reason: '载荷不是对象' };
  const uid = j.account && j.account.uid;
  if (!uid) return { ok: false, reason: '载荷缺少 account.uid' };
  if (expectUid && uid !== expectUid) return { ok: false, reason: `载荷 uid ${uid.slice(0, 8)} 与目标 ${expectUid.slice(0, 8)} 不一致` };
  if (!j.auth || (j.auth.accessToken == null && j.auth.refreshToken == null)) {
    return { ok: false, reason: '载荷缺少 auth token' };
  }
  if (!Array.isArray(j.accounts) || !j.accounts.length) return { ok: false, reason: '载荷 accounts 为空（客户端会判登录过期并自清）' };
  if (!Array.isArray(j.allAccounts) || !j.allAccounts.length) return { ok: false, reason: '载荷 allAccounts 为空（续期会因账号列表为空直接失败）' };
  return { ok: true };
}

/**
 * 把 src 的内容原子写入 auth 主文件，并回读校验。
 *
 * 三条不变式：
 *   1. 原子替换。`copyFileSync` 是 truncate + 逐块写，客户端 `fs.watch` 会在
 *      中间态触发 reconcile；读到半截 JSON 就登出（实测同一轮写入会引发
 *      9 次 watcher 回调，207ms 内）。改用同目录临时文件 + rename，
 *      客户端只会看到「旧文件」或「新文件」。
 *   2. 先删登出标记再写。客户端 `reconcileExternalState()` 先判 marker 再判
 *      文件存在；marker 在时即便文件已是新号也会被清成未登录。
 *   3. 写后回读。文件系统报成功不等于内容正确（杀软回滚、磁盘缓存），
 *      回读比对 uid 才能确认「切过去了」。
 *
 * @returns {{ok:boolean, msg?:string}}
 */
function writeAuthFileAtomicFrom(src, expectUid) {
  let raw;
  try {
    raw = fs.readFileSync(src, 'utf8');
  } catch (e) {
    return { ok: false, msg: '读取备份失败: ' + e.message };
  }
  const v = validateAuthPayload(raw, expectUid);
  if (!v.ok) return { ok: false, msg: '备份不可用：' + v.reason };

  const marker = logoutMarkerPath();
  try {
    if (fs.existsSync(marker)) fs.unlinkSync(marker);
  } catch (e) {
    return { ok: false, msg: '清除登出标记失败: ' + e.message };
  }
  // writeFileAtomic 失败返回 false（不抛），必须显式判断
  if (!writeFileAtomic(authFile(), raw, { encoding: 'utf-8' })) {
    return { ok: false, msg: '写入 auth 文件失败（临时文件或 rename 失败）' };
  }
  // 回读校验：确认落盘内容就是目标账号
  const after = readAuthIdentity();
  if (!after.exists) return { ok: false, msg: '写入后 auth 文件不存在' };
  if (after.uid !== expectUid) {
    return { ok: false, msg: `写入后 uid 为 ${after.uid ? after.uid.slice(0, 8) : 'null'}，与目标 ${expectUid.slice(0, 8)} 不一致` };
  }
  if (after.loggedOut) return { ok: false, msg: '写入后仍存在登出标记' };
  return { ok: true };
}

/**
 * 切换 auth 主文件（原子替换 + 回读校验）。返回 {ok, msg}。
 *
 * @param {string} src 源备份路径
 * @param {string} [expectUid] 期望写入的 account.uid。**调用方知道目标账号时必须传**：
 *   不传就只能从 src 自己读 uid，此时「备份内容被换过」检测不出来 ——
 *   文件自洽但 uid 不是目标号，客户端照样会热加载成错误账号。
 */
function replaceAuthFile(src, expectUid) {
  if (!fs.existsSync(src)) return { ok: false, msg: '备份不存在: ' + src };
  // src 可能就是当前 auth 主文件本身（切回当前号）：此时无需校验目标 uid
  const isSelf = path.resolve(src) === path.resolve(authFile());
  const want = expectUid || (isSelf ? null : (() => {
    try { return JSON.parse(fs.readFileSync(src, 'utf8')).account.uid || null; } catch { return null; }
  })());
  const r = writeAuthFileAtomicFrom(src, want);
  return r.ok ? { ok: true } : { ok: false, msg: '切换失败: ' + r.msg };
}

function switchTo(account) {
  // account.path 由 discoverAccounts 给出（可能落在另一代布局目录里，见 rotate-auth-dir）；
  // 缺失时按文件名兜底。
  const mainFile = authFile();
  const src = account.backup === AUTH_NAME
    ? mainFile
    : (account.path || path.join(account.dir || authDir(), account.backup));
  if (!fs.existsSync(src)) return { ok: false, msg: '备份不存在: ' + account.backup };
  if (path.resolve(src) === path.resolve(mainFile)) {
    // 目标就是当前文件：只清标记，不重写（避免自拷贝与无谓的 watcher 抖动）
    try {
      const marker = logoutMarkerPath();
      if (fs.existsSync(marker)) fs.unlinkSync(marker);
      return { ok: true, msg: '已在 ' + (account.label || account.uid.slice(0, 8)) };
    } catch (e) {
      return { ok: false, msg: '清除登出标记失败: ' + e.message };
    }
  }

  // 备份当前 auth：切换失败时用于回滚，因此必须是「可用的完整副本」而非尽力而为
  const cur = readUid();
  let backupPath = null;
  if (cur && cur !== account.uid) {
    backupPath = path.join(authDir(), AUTH_NAME + '.bak-' + cur.slice(0, 8));
    try {
      fs.copyFileSync(mainFile, backupPath);
    } catch (e) {
      // 备份失败不再静默：没有回滚点就不该继续覆盖
      return { ok: false, msg: '备份当前 auth 失败，放弃切换: ' + e.message };
    }
  }

  const r = writeAuthFileAtomicFrom(src, account.uid);
  if (r.ok) return { ok: true, msg: '已切换到 ' + (account.label || account.uid.slice(0, 8)) };

  // 失败即回滚：把刚覆盖掉的当前账号写回去，避免客户端停在半切换状态
  if (backupPath && fs.existsSync(backupPath)) {
    const rb = writeAuthFileAtomicFrom(backupPath, cur);
    return {
      ok: false,
      msg: '切换失败: ' + r.msg + (rb.ok ? `（已回滚到 ${cur.slice(0, 8)}）` : `（回滚也失败: ${rb.msg}）`),
    };
  }
  return { ok: false, msg: '切换失败: ' + r.msg };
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
const ROTATE_LOCK_NAME = 'rotate-accounts';
let rotateRunning = false;
/** 持锁期间的心跳 stop 函数；null 表示未持锁或已停。 */
let rotateHeartbeat = null;

/**
 * 取轮换互斥：进程内布尔 + 跨进程具名锁。
 *
 * 为什么不能只靠模块内布尔：定时轮换跑在调度进程里，手动「切换账号」走 HTTP
 * 路由。同进程时布尔够用；但本项目支持多实例部署，两个进程同时轮换会互相
 * 覆盖 auth 文件 —— 一个进程写 A 号、另一个写 B 号，最后文件是谁的全看时序，
 * 而两边都以为自己切换成功了（布尔锁在各自进程里都是 false）。
 *
 * 锁文件与调度锁分文件（scheduler-lock.lockFileNamed），否则调度器持锁期间
 * 轮换会被自己的调度锁永久挡在门外。
 *
 * @returns {{ok:true} | {ok:false, msg:string, holderPid?:number}}
 */
function acquireRotateLock() {
  if (rotateRunning) return { ok: false, msg: '轮换已在进行中（本进程）' };
  const lock = require('./scheduler-lock');
  const got = lock.acquireNamed(ROTATE_LOCK_NAME);
  if (!got.acquired) {
    return { ok: false, msg: `另一个实例正在执行轮换（pid=${got.holderPid || '?'}），本次跳过`, holderPid: got.holderPid };
  }
  rotateRunning = true;
  // 一轮轮换按账号数 × 停留时长运行，长于锁的陈旧窗口；崩溃时若锁里只有
  // 「获取时刻」，pid 被复用就会让锁一直判为持有，后续触发全部被跳过，
  // 且没有任何收尾行可查。心跳让 startedAt 反映真实存活。
  try { rotateHeartbeat = lock.startHeartbeat(ROTATE_LOCK_NAME); } catch { rotateHeartbeat = null; }
  return { ok: true };
}

function releaseRotateLock() {
  rotateRunning = false;
  try { if (rotateHeartbeat) rotateHeartbeat(); } catch { /* 心跳已停 */ }
  rotateHeartbeat = null;
  try { require('./scheduler-lock').releaseNamed(ROTATE_LOCK_NAME); } catch { /* 释放失败不影响结果 */ }
}

async function rotateAll() {
  const gate = acquireRotateLock();
  if (!gate.ok) {
    return { ok: 0, failed: 0, busy: true, results: [{ msg: gate.msg }] };
  }
  try {
    return await rotateAllInner();
  } finally {
    releaseRotateLock();
  }
}

/** 单账号切换与整遍轮换共用互斥（同一把锁：两者都会改写同一个 auth 文件）。 */
async function switchAccount(uid) {
  const gate = acquireRotateLock();
  if (!gate.ok) {
    return { ok: false, busy: true, msg: gate.msg };
  }
  try {
    return await switchAccountInner(uid);
  } finally {
    releaseRotateLock();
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
  /*
   * 客户端在场与否，走两条完全不同的切换路径（2026-12-11 修）：
   *
   *   A. 客户端在跑（5.12.x 常态）：**不退出客户端**，只原子改写 auth 文件。
   *      客户端 FileAuthenticationStorage 用 fs.watch 监听 auth 目录，
   *      改名后的 rename 事件触发 reconcileExternalState → restore → 热加载新会话，
   *      日志特征 `Auth storage changed externally; reconciling` +
   *      `Restored auth session from file, userId: <新 uid>`。
   *      这条路径下 auth 文件是唯一输入，必须原子写（临时文件 + rename），
   *      否则 copyFileSync 的 truncate→write 窗口里客户端可能读到半截 JSON，
   *      走 restore 的 catch 分支 setSessionAndEmit(undefined,'file_auth.restore_read_failed')
   *      直接把用户登出。
   *
   *   B. 客户端没在跑（服务会话 / 用户手动关闭）：写盘后由我们拉起，
   *      与旧流程一致，只是启动失败不再中止整遍。
   *
   * 旧实现无条件 stopClient()，在 5.12.3 下因为进程名不匹配（真正的主进程叫
   * WorkBuddy-app.exe）恒返回 true 却一个进程都没杀 —— 谎报已停止，然后在
   * 客户端仍在跑的情况下用 copyFileSync 覆盖 auth 文件，把 A 路径的竞态
   * 全部暴露出来，同时 startClient() 因进程数探测恒 0 而必然失败。
   */
  const clientWasRunning = await isClientRunning();
  if (clientWasRunning) {
    console.log('[rotate] 客户端在场，走热切换（不退出客户端，原子改写 auth 文件）');
  } else {
    console.log('[rotate] 客户端未运行，走冷切换（写盘后拉起客户端）');
  }
  await sleep(clientWasRunning ? 0 : 1000);

  for (const acct of accounts) {
    // 每号切换前验续期：失效的号跳过并如实计失败，避免客户端被强制续期踢下线。
    const storeMod = require('../credentials/store');
    const poolAcct = storeMod.list().find((a) => a.edition === 'workbuddy' && a.userId === acct.uid);
    if (poolAcct) {
      const full = storeMod.get(poolAcct.id) || poolAcct;
      const chk = full.refreshToken ? await verifyRefresh(full) : { ok: false, reason: '账号无 refreshToken' };
      if (!chk.ok) {
        results.push({ label: acct.label, uid: acct.uid, ok: false, msg: `refreshToken 已失效（${chk.reason}），跳过以免客户端被强制登出；请重新登录该账号` });
        failed++;
        continue;
      }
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
    // 切换后确认登录态落到该账号，停留观察。
    //
    // 两条路径的「确认」不同：
    //   - 热切换（客户端在跑）：写完文件就等客户端 reconcile。必须等到
    //     auth 文件里 uid 稳定为目标 uid 且带 token，因为客户端可能立刻续期
    //     并重写文件（refreshToken 单次使用），也可能续期 401 后自清 → 登出。
    //   - 冷切换（客户端没跑）：先拉起客户端，再等同一判据。
    //
    // 停留下限 stayMs 与「确认」是两件事：stayMs 的语义是「让该账号在客户端
    // 待够多久」以把启动期 API 调用发完、把活跃记上；确认只是判定切换是否成立。
    // 此前把确认当停留，登录一成功（约 15～25s）就切下一个，配置的 90s 形同虚设。
    if (!clientWasRunning) {
      const s = await startClient();
      if (!s.ok) {
        results.push({ label: acct.label, uid: acct.uid, ok: false, msg: `auth 已切换但客户端启动失败（${s.reason || 'unknown'}），活跃度待客户端在场时生效` });
        failed++;
        // 客户端没起来：无需（也无法）为下一个账号执行「停止客户端」步骤，直接继续
        continue;
      }
    }
    const dwellStart = Date.now();
    const identified = await waitForIdentity(acct.uid, Math.max(stayMs, 30000));
    if (!identified.ok) {
      const why = identified.reason === 'logged_out'
        ? '客户端已登出（写了 .logged-out 标记，通常是 refreshToken 失效被上游拒绝）'
        : identified.reason === 'auth_file_missing'
          ? 'auth 文件已不存在（客户端登出时清掉了）'
          : `auth 文件里的 uid 仍是 ${String(identified.lastUid || '空').slice(0, 8)}`;
      results.push({ label: acct.label, uid: acct.uid, ok: false, msg: `切换未生效：${why}` });
      failed++;
    } else {
      const confirmMs = Date.now() - dwellStart;
      const remaining = stayMs - confirmMs;
      if (remaining > 0) await sleep(remaining);
      console.log(`[rotate] ${acct.label || acct.uid.slice(0, 8)} 状态确认 ${confirmMs}ms，`
        + `停留合计 ${Date.now() - dwellStart}ms（配置 ${stayMs}ms）`);
    }
    /*
     * 下一个账号前不再 stopClient。
     *
     * 旧流程在这里停止客户端，理由是「当前进程已在跑，直接覆盖可能被写回」。
     * 这条理由只在 copyFileSync 覆盖式写入时成立：客户端同时写盘会把我们写的
     * 内容盖掉。现在写入是「临时文件 + rename」原子替换，客户端要么看到旧文件
     * 要么看到新文件，不存在写回覆盖；而客户端自己的 store() 走
     * withCredentialFileLock + writeCredentialFileAtomicallySync，也不会写坏。
     * 因此热切换路径下每号之间只 sleep 让 watcher 事件排空，不杀进程。
     */
    await sleep(clientWasRunning ? 1500 : 1000);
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
      await sleep(clientWasRunning ? 1500 : 1000);
      if (!isClientRunning()) await startClient();
      // 切回同样按登录态收尾，失败只记结果不打断
      const backOk = await waitForIdentity(back.uid, 45000);
      if (!backOk.ok) {
        results.push({ label: back.label, uid: back.uid, ok: false, msg: `切回起始账号后登录态未恢复（${backOk.reason || 'unknown'}）` });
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
  if (cur && cur !== acct.uid && acct.backup !== AUTH_NAME) {
    try {
      fs.copyFileSync(authFile(), path.join(authDir(), AUTH_NAME + '.bak-' + cur.slice(0, 8)));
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
  /*
   * 与整遍轮换同构：客户端在跑就热切换（不退出客户端），没跑才拉起。
   * 手动「切换账号」过去无条件 stopClient，在 5.12.3 下等于空转（进程名不匹配，
   * 探针恒 false），却在客户端仍在跑时用 copyFileSync 覆盖 auth 文件。
   */
  const clientWasRunning = await isClientRunning();
  if (!clientWasRunning) {
    await sleep(1000);
  }
  const r = replaceAuthFile(acct.backup === AUTH_NAME ? authFile() : (acct.path || path.join(acct.dir || authDir(), acct.backup)), acct.uid);
  if (!r.ok) {
    if (!clientWasRunning) await startClient();
    return { ok: false, msg: r.msg };
  }
  if (!clientWasRunning) {
    const s = await startClient();
    if (!s.ok) {
      return { ok: false, msg: r.msg + `，但客户端启动失败（${s.reason || 'unknown'}）`, uid: acct.uid, label: acct.label };
    }
  }
  /*
   * 关键：写入成功只代表「文件里是目标账号」，不代表「客户端已接受」。
   * 客户端可能续期 401 后自清 auth 文件并写 .logged-out 标记 —— 此时文件里
   * 已经没有目标账号了。所以必须回读确认，且判据是 auth 文件本身
   * （observation.json 不是每次 restore 都刷新，实测陈旧 165 小时）。
   */
  const verified = await waitForIdentity(acct.uid, 60000);
  if (!verified.ok) {
    const why = verified.reason === 'logged_out'
      ? '客户端已登出（写了 .logged-out 标记，通常是 refreshToken 失效被上游拒绝）'
      : verified.reason === 'auth_file_missing'
        ? 'auth 文件已不存在（客户端登出时清掉了）'
        : `auth 文件里的 uid 仍是 ${String(verified.lastUid || '空').slice(0, 8)}`;
    return {
      ok: false,
      msg: `已写入 auth 文件到 ${acct.label || acct.uid.slice(0, 8)}，但客户端未接受：${why}`,
      uid: acct.uid,
      label: acct.label,
      unverified: true,
      reason: verified.reason,
    };
  }
  return {
    ok: true,
    msg: `已切换到 ${acct.label || acct.uid.slice(0, 8)}（${clientWasRunning ? '客户端热加载，未重启' : '客户端已重启加载'}）`,
    uid: acct.uid,
    label: acct.label,
    hot: clientWasRunning,
  };
}

/**
 * 读 auth 主文件的当前登录身份（切换后的权威判据）。
 *
 * 为什么不用 observation.json：该文件由客户端在 establish/logout 时写，
 * **不是每次 restore 都刷新**。实测本机唯一的 observation 文件 updatedAt 停在
 * 2026-12-04，而 auth 文件 mtime 是 2026-12-11 —— 拿它判身份会得到两种错误：
 * 对历史 uid 恒假阳性（立刻通过，根本没切）、对其余 uid 恒假阴性（必然超时）。
 * auth 文件本身是客户端热加载的输入，写完立刻可读，才是真实来源。
 *
 * @returns {{exists:boolean, uid:string|null, hasToken:boolean, loggedOut:boolean, mtimeMs:number|null}}
 */
function readAuthIdentity() {
  const marker = path.join(authDir(), AUTH_NAME + '.logged-out');
  const loggedOut = fs.existsSync(marker);
  let st = null;
  try { st = fs.statSync(authFile()); } catch { /* 文件不存在 */ }
  if (!st) return { exists: false, uid: null, hasToken: false, loggedOut, mtimeMs: null };
  try {
    const j = JSON.parse(fs.readFileSync(authFile(), 'utf8'));
    const uid = j && j.account && typeof j.account.uid === 'string' ? j.account.uid : null;
    const hasToken = !!(j && j.auth && (j.auth.accessToken != null || j.auth.refreshToken != null));
    return { exists: true, uid, hasToken, loggedOut, mtimeMs: st.mtimeMs };
  } catch {
    // 读到半截/损坏 JSON：不能当成「切换成功」，也不能立刻判失败（可能正在替换）
    return { exists: true, uid: null, hasToken: false, loggedOut, mtimeMs: st.mtimeMs };
  }
}

/**
 * 轮询确认客户端登录态落到期望 uid。
 *
 * 判据（按优先级）：
 *   1. 出现 `.logged-out` 标记 → 客户端已登出，立即判失败（不傻等满超时）
 *   2. auth 文件里 account.uid === 目标 uid 且带 token → 连续 stableMs 稳定即成功
 *   3. observation.json 里 identity.userId === 目标 uid 且 active === true → 作为佐证
 *      只在「文件判据也同意」时才采信，避免陈旧文件造成假阳性
 *
 * 为什么要「连续稳定」：客户端热加载后可能立刻续期并重写文件（refreshToken 单次使用），
 * 单次采样撞在写入中间会读到空 uid，误判为失败。
 *
 * @returns {Promise<{ok:boolean, reason?:string, lastUid?:string|null, elapsedMs:number}>}
 */
async function waitForIdentity(uid, timeoutMs) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const POLL_MS = 1000;
  const STABLE_MS = 2000;
  let stableSince = null;
  let last = null;
  while (Date.now() < deadline) {
    last = readAuthIdentity();
    if (last.loggedOut) {
      return { ok: false, reason: 'logged_out', lastUid: last.uid, elapsedMs: Date.now() - startedAt };
    }
    if (last.exists && last.uid === uid && last.hasToken) {
      if (stableSince === null) stableSince = Date.now();
      else if (Date.now() - stableSince >= STABLE_MS) {
        return { ok: true, elapsedMs: Date.now() - startedAt };
      }
    } else {
      stableSince = null;
    }
    await sleep(POLL_MS);
  }
  return {
    ok: false,
    reason: last && last.loggedOut ? 'logged_out' : (last && last.exists ? 'uid_mismatch' : 'auth_file_missing'),
    lastUid: last ? last.uid : null,
    elapsedMs: Date.now() - startedAt,
  };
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
  authDir,
  authFile,
  isClientRunning,
  probeClientRunning,
  stopClient,
  startClient,
  resolveWbExe,
  readAuthIdentity,
  waitForIdentity,
  replaceAuthFile,
};

