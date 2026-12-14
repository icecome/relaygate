'use strict';
/**
 * test/rotate-seed-coverage.test.js —— 新增账号能否进轮换 + 续期单飞 + 401 可读化。
 *
 * ## 背景（2026-12-05 两个同时暴露的问题）
 *
 * **问题一：面板显示 `Unexpected token '<', "<html> <h"... is not valid JSON`**
 * 账号轮换页的 `checkStatus()` 用裸 `fetch` 打 heatmap，然后直接 `r.json()`。
 * token 被上游吊销时返回的是 APISIX 的 **HTML** 401 页，JSON.parse 抛
 * SyntaxError，原文被塞进「说明」列。用户看到的是解析器报错，而不是
 * 「登录态失效」。根因是绕过了 `cat-trip.doReq` 里已有的状态码语义。
 *
 * **问题二：本项目新增的 WorkBuddy 账号进不了轮换**
 * 轮换只认客户端 auth 目录里的备份，而播种只在「目录里一个备份都没有」时触发。
 * 已有其他备份的机器上，新加的号永远播不进去，轮换列表里也就永远看不到它。
 *
 * ## 本文件钉住的不变量
 *
 * 1. `listUnseededAccounts()` 只报「已启用 + 有 uid + 目录无备份」的号；
 *    缺 uid 的号也要报（uid 为 null），否则用户只看到「少了个号」无从下手。
 * 2. 播种后该号从「未播种」列表消失，且能被 `discoverAccounts()` 发现。
 * 3. `rotateAllInner` 的播种判据不再是「目录为空」，而是「有账号缺备份」。
 * 4. 同一 refreshToken 的并发续期只打一次上游（单飞），否则第二个请求就是
 *    上游眼中的「token 重用」→ `invalid_grant: refresh token revoked` → 整族连坐。
 * 5. 续期失败的错误信息带业务码与「revoked」语义，不再是光秃秃的 HTTP 401。
 * 6. heatmap 401 时 `checkStatus()` 的 error 是「token 无效或已过期（HTTP 401）」，
 *    不含 `Unexpected token` / `<html`。
 */
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.WORKSPACE_DIR = path.join(os.tmpdir(), `rg-rotate-seed-${Date.now()}`);
process.env.TRAE_API_ENCRYPT_KEY = 'a'.repeat(64);
process.env.LOGS_DIR = path.join(process.env.WORKSPACE_DIR, 'logs');
// auth 目录必须在 require 之前指到临时位置：rotate-auth-dir 在加载期解析一次
process.env.WB_AUTH_DIR = path.join(process.env.WORKSPACE_DIR, 'auth');
process.env.SCHEDULER_ENABLED = 'false';
require('./isolation-guard')('rotate-seed-coverage');

const assert = require('assert');

let pass = 0;
let fail = 0;
const queue = [];
function t(name, fn) { queue.push({ name, fn }); }

const store = require('../credentials/store');
const seed = require('../jobs/rotate-seed');
const { discoverAccounts, authDir } = require('../jobs/rotate-auth-dir');
const AUTH_DIR = authDir();

fs.mkdirSync(AUTH_DIR, { recursive: true });

/** 造一个已启用的 WB 账号（token 为假值，本文件不打上游）。
 *
 *  expiredAt / lastRefreshAt 必须给成「远未到期 + 刚刷新过」：否则
 *  `ensureAuth` 会判定需要续期，真的向 codebuddy.cn 发一次 refresh 请求
 *  —— 测试会变成真实网络出站（假 token 还会在上游留下 12153 记录）。
 */
function addWb(label, userId, extra = {}) {
  return store.add({
    label,
    edition: 'workbuddy',
    token: `fake-at-${label}`,
    refreshToken: `fake-rt-${label}`,
    userId,
    host: 'https://copilot.tencent.com',
    userRegion: 'cn',
    enabled: true,
    source: 'test',
    expiredAt: new Date(Date.now() + 30 * 86400000).toISOString(),
    lastRefreshAt: new Date().toISOString(),
    ...extra,
  }, 'test');
}

t('listUnseededAccounts：新增账号在播种前被报出', () => {
  addWb('wb-new-1', 'uid-new-1');
  const missing = seed.listUnseededAccounts();
  const hit = missing.find((m) => m.uid === 'uid-new-1');
  assert.ok(hit, `应报出未播种账号，实际：${JSON.stringify(missing)}`);
  assert.strictEqual(hit.label, 'wb-new-1');
});

t('listUnseededAccounts：缺 uid 的号也报出（uid 为 null，无法播种）', () => {
  addWb('wb-no-uid', null);
  const missing = seed.listUnseededAccounts();
  const hit = missing.find((m) => m.label === 'wb-no-uid');
  assert.ok(hit, '缺 uid 的号必须报出，否则用户只看到「少了个号」');
  assert.strictEqual(hit.uid, null);
});

t('listUnseededAccounts：未启用的号不计入', () => {
  addWb('wb-disabled', 'uid-disabled', { enabled: false });
  const missing = seed.listUnseededAccounts();
  assert.ok(!missing.some((m) => m.uid === 'uid-disabled'), '未启用账号不参与轮换，不该催播种');
});

t('播种后该号从未播种列表消失，且能被 discoverAccounts 发现', () => {
  const before = seed.listUnseededAccounts().filter((m) => m.uid === 'uid-new-1');
  assert.strictEqual(before.length, 1, '播种前应有 1 条');
  const r = seed.seedAll();
  assert.ok(r.ok.length >= 1, `应至少播种 1 个，实际 ${JSON.stringify(r)}`);
  const after = seed.listUnseededAccounts().filter((m) => m.uid === 'uid-new-1');
  assert.strictEqual(after.length, 0, '播种后不该再报未播种');
  assert.ok(discoverAccounts().some((a) => a.uid === 'uid-new-1'), '轮换应能发现该账号');
});

t('已有备份的号重复播种走 skip（不覆盖客户端最新登录态）', () => {
  const r = seed.seedAll();
  assert.strictEqual(r.ok.length, 0, `不该重复写种子，实际 ${JSON.stringify(r.ok)}`);
  assert.ok(r.skipped.length >= 1, '应记为 skipped');
  assert.ok(r.skipped.every((s) => /已有该账号备份/.test(s.reason || '')), 'skip 原因应说明已有备份');
});

t('listAccountsWithoutSkeleton：无客户端骨架的号被报出（种子只是最小骨架）', () => {
  // 本测试的 auth 目录里没有任何客户端备份，只有自己写的种子，
  // 因此 pickSkeleton 必然返回 null —— 正是「新号没在客户端登录过」的形态。
  const noSkel = seed.listAccountsWithoutSkeleton();
  const hit = noSkel.find((m) => m.uid === 'uid-new-1');
  assert.ok(hit, `应报出无骨架账号，实际：${JSON.stringify(noSkel)}`);
  assert.strictEqual(hit.label, 'wb-new-1');
});

t('listAccountsWithoutSkeleton：未播种的号不重复报（由「未播种」那条负责）', () => {
  // 再建一个号但不播种：它只该出现在 unseeded，不该同时出现在 noSkeleton
  addWb('wb-unseeded-2', 'uid-unseeded-2');
  const noSkel = seed.listAccountsWithoutSkeleton();
  assert.ok(!noSkel.some((m) => m.uid === 'uid-unseeded-2'), '未播种的号不该同时报无骨架');
  const unseeded = seed.listUnseededAccounts();
  assert.ok(unseeded.some((m) => m.uid === 'uid-unseeded-2'), '应出现在未播种列表');
});

t('listAccountsWithoutSkeleton：有客户端骨架（带 uin）的号不报', () => {
  // 造一份「客户端写的」完整备份：带 uin、非 .seed. 命名
  const file = path.join(AUTH_DIR, 'workbuddy-desktop.2026-12-01T00-00-00-000Z.1234.abc.info');
  fs.writeFileSync(file, JSON.stringify({
    account: { uid: 'uid-with-skel', uin: 330124240844, nickname: 'n' },
    auth: { accessToken: 'client-at', refreshToken: 'client-rt', expiresAt: Date.now() + 86400000 },
  }));
  addWb('wb-with-skel', 'uid-with-skel');
  const noSkel = seed.listAccountsWithoutSkeleton();
  assert.ok(!noSkel.some((m) => m.uid === 'uid-with-skel'), '有骨架的号不该报缺骨架');
});

t('rotateAllInner 的播种判据不再是「目录为空」（静态断言）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'jobs', 'rotate-accounts.js'), 'utf-8');
  assert.ok(
    !/discoverAccounts\(\)\.length === 0/.test(src),
    '旧判据（目录为空才播种）必须移除',
  );
  assert.ok(/listUnseededAccounts\(\)/.test(src), '应按「有账号缺备份」判定播种');
  // ensureSeedBackups 同口径
  const fn = src.match(/function ensureSeedBackups\(\)[\s\S]*?\n\}/);
  assert.ok(fn, '应能定位 ensureSeedBackups');
  assert.ok(/listUnseededAccounts/.test(fn[0]), 'ensureSeedBackups 也应基于未播种列表');
});

t('checkStatus 走 cat-trip 封装：heatmap 401 的 error 可读，不是 JSON 解析报错', async () => {
  const rotate = require('../jobs/rotate-accounts');
  const orig = global.fetch;
  // 上游真实行为：token 失效时返回 APISIX 的 HTML 401 页
  global.fetch = async () => new Response(
    '<html>\r\n<head><title>401 Authorization Required</title></head>\r\n</html>',
    { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } },
  );
  try {
    const rows = await rotate.checkStatus();
    const row = rows.find((r) => r.uid === 'uid-new-1');
    assert.ok(row, '应产出该账号的行');
    assert.ok(row.error, '401 应记为行级错误');
    assert.ok(/401/.test(row.error), `error 应含状态码，实际：${row.error}`);
    assert.ok(!/Unexpected token/.test(row.error), `不该出现 JSON 解析报错，实际：${row.error}`);
    assert.ok(!/<html/i.test(row.error), `不该把 HTML 原文塞进面板，实际：${row.error}`);
  } finally {
    global.fetch = orig;
  }
});

t('checkStatus：heatmap 成功时透传 score/isActive/statusText', async () => {
  const rotate = require('../jobs/rotate-accounts');
  const orig = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/heatmap')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { cells: [], today: { date: '2026-12-05', score: 12, is_active: true, status_text: '轻轻路过' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      code: 0,
      data: { streak: { days: 5, next_tier: '7d', next_tier_remaining: 2 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const rows = await rotate.checkStatus();
    const row = rows.find((r) => r.uid === 'uid-new-1');
    assert.ok(row);
    assert.strictEqual(row.error, undefined, `不该有行级错误，实际：${row.error}`);
    assert.strictEqual(row.score, 12);
    assert.strictEqual(row.isActive, true);
    assert.strictEqual(row.statusText, '轻轻路过', 'statusText 必须透传（上游 status_text）');
    assert.strictEqual(row.level, '持续输出');
    assert.strictEqual(row.streakDays, 5);
  } finally {
    global.fetch = orig;
  }
});

/* ---------- 续期单飞：拦 https.request 计数 ---------- */

/** 拦截 https.request，返回一个可控的假请求；handler 决定响应体与状态码。 */
function stubHttps(handler) {
  const https = require('https');
  const { EventEmitter } = require('events');
  const orig = https.request;
  const calls = [];
  https.request = (url, options, cb) => {
    calls.push({ url: String(url), options });
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {
      const res = new EventEmitter();
      const { status, body } = handler(calls.length);
      res.statusCode = status;
      res.headers = {};
      setImmediate(() => {
        cb(res);
        res.emit('data', body);
        res.emit('end');
      });
    };
    return req;
  };
  return { calls, restore: () => { https.request = orig; } };
}

t('并发续期同一 refreshToken 只打一次上游（单飞）', async () => {
  const wbAuth = require('../workbuddy/auth');
  const body = JSON.stringify({
    code: 0,
    msg: 'OK',
    data: { accessToken: 'new-at', refreshToken: 'new-rt', expiresIn: 3600 },
  });
  const stub = stubHttps(() => ({ status: 200, body }));
  try {
    const results = await Promise.all([
      wbAuth.refresh('rt-shared'),
      wbAuth.refresh('rt-shared'),
      wbAuth.refresh('rt-shared'),
    ]);
    assert.strictEqual(stub.calls.length, 1, `并发 3 次应只发 1 次上游，实际 ${stub.calls.length} 次`);
    assert.strictEqual(results[0], results[1], '并发调用应共享同一个结果对象');
    assert.strictEqual(results[0].accessToken, 'new-at');
  } finally {
    stub.restore();
  }
});

t('单飞不跨 token：不同 refreshToken 各自发请求', async () => {
  const wbAuth = require('../workbuddy/auth');
  const body = JSON.stringify({ code: 0, data: { accessToken: 'a', refreshToken: 'b', expiresIn: 3600 } });
  const stub = stubHttps(() => ({ status: 200, body }));
  try {
    await Promise.all([wbAuth.refresh('rt-A'), wbAuth.refresh('rt-B')]);
    assert.strictEqual(stub.calls.length, 2, '不同 rt 必须各发一次');
  } finally {
    stub.restore();
  }
});

t('续期失败后清空在途：下一次调用会重试（不会永久缓存失败）', async () => {
  const wbAuth = require('../workbuddy/auth');
  const body = JSON.stringify({ code: 12153, msg: '12153:refresh token failed: invalid_grant: refresh token revoked (http 401)' });
  const stub = stubHttps(() => ({ status: 401, body }));
  try {
    await assert.rejects(() => wbAuth.refresh('rt-fail'), /revoked/);
    await assert.rejects(() => wbAuth.refresh('rt-fail'), /revoked/);
    assert.strictEqual(stub.calls.length, 2, '失败不该被单飞缓存住，第二次仍应打上游');
  } finally {
    stub.restore();
  }
});

t('续期错误信息带业务码与 revoked 语义（不再是光秃秃的 HTTP 401）', async () => {
  const wbAuth = require('../workbuddy/auth');
  const body = JSON.stringify({ code: 12153, msg: '12153:refresh token failed: idsvc token: invalid_grant: refresh token revoked (http 401)' });
  const stub = stubHttps(() => ({ status: 401, body }));
  try {
    await wbAuth.refresh('rt-msg').then(
      () => assert.fail('应抛错'),
      (e) => {
        assert.ok(/code=12153/.test(e.message), `应带业务码，实际：${e.message}`);
        assert.strictEqual(e.code, 12153);
        assert.strictEqual(e.http, 401);
        assert.strictEqual(e.revoked, true, '应能判定为「被吊销」而非网络抖动');
      },
    );
  } finally {
    stub.restore();
  }
});

t('续期错误信息：非 revoked 的 401 不误判为吊销', async () => {
  const wbAuth = require('../workbuddy/auth');
  const body = JSON.stringify({ code: 12100, msg: '12100:refresh token failed: bad request' });
  const stub = stubHttps(() => ({ status: 400, body }));
  try {
    await wbAuth.refresh('rt-other').then(
      () => assert.fail('应抛错'),
      (e) => {
        assert.strictEqual(e.code, 12100);
        assert.strictEqual(e.http, 400);
        assert.notStrictEqual(e.revoked, true, '非 revoked 文案不该判为吊销');
      },
    );
  } finally {
    stub.restore();
  }
});

/*
 * 2026-12-14：客户端升级 5.13.x 后账号轮换静默失效。
 *
 * 迁移发生在客户端首次启动（写 ${AUTH_DIR}/workbuddy-desktop.info.migrated），
 * 而网关通常先于客户端启动。修复前 rotate-auth-dir 在模块加载期把 AUTH_DIR /
 * AUTH_FILE 固化成常量，于是进程生命周期内一直指着迁移前的旧目录：种子写进
 * 客户端不读的位置、auth-sync 盯着不再变化的快照，面板却仍显示「已切换」。
 *
 * 这里把「加载时旧布局 → 运行期完成迁移」这个时序做成用例，钉住两个不变量：
 *   1. authDir() 每次现算，迁移后立即指向新目录；
 *   2. seedAll 写入的种子落在新目录，旧目录一份不多。
 */
t('运行期完成迁移后，authDir 与播种立即跟到新目录（加载期不得固化）', () => {
  const variant = require('../platform/variant');
  const dir = require('../jobs/rotate-auth-dir');
  const seedMod = require('../jobs/rotate-seed');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-migrate-'));
  const oldDir = path.join(root, 'old-auth');
  const newDir = path.join(root, 'new-auth');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.mkdirSync(newDir, { recursive: true });
  const payload = (uid) => JSON.stringify({
    account: { uid, nickname: `n-${uid.slice(0, 4)}`, uin: 330109315551 },
    auth: { accessToken: `at-${uid}`, refreshToken: `rt-${uid}` },
    accounts: [{ uid, uin: 330109315551 }],
    allAccounts: [{ uid, uin: 330109315551 }],
  });

  // 阶段一：客户端还在旧布局，网关此刻启动
  fs.writeFileSync(path.join(oldDir, 'workbuddy-desktop.info'), payload('uid-old-layout'));
  const saved = {
    authDir: dir.authDir,
    authFile: dir.authFile,
    dirs: variant.clientAuthDirs,
    inUse: variant.clientAuthDirInUse,
    wbAuthDir: process.env.WB_AUTH_DIR,
  };
  try {
    // 显式 WB_AUTH_DIR 优先于目录探测（这是有意的覆盖语义），本用例要考探测，先摘掉
    delete process.env.WB_AUTH_DIR;
    variant.clientAuthDirs = () => [newDir, oldDir];
    variant.clientAuthDirInUse = () => (fs.existsSync(path.join(newDir, 'workbuddy-desktop.info.migrated')) ? newDir : oldDir);
    assert.strictEqual(dir.authDir(), oldDir, '阶段一应指向旧布局');

    // 阶段二：客户端升级完成迁移（主文件复制 + .migrated）
    fs.writeFileSync(path.join(newDir, 'workbuddy-desktop.info'), payload('uid-old-layout'));
    fs.writeFileSync(path.join(newDir, 'workbuddy-desktop.info.migrated'), JSON.stringify({ version: 1, result: 'copied' }));
    assert.strictEqual(dir.authDir(), newDir, '迁移后必须立即指向新目录');
    assert.strictEqual(dir.authFile(), path.join(newDir, 'workbuddy-desktop.info'));

    // 阶段三：播种必须落在新目录
    const r = seedMod.seedAll({ force: true });
    const written = r.ok.map((x) => x.file);
    assert.ok(written.length > 0, '应至少写出一份种子');
    assert.ok(written.every((f) => f.startsWith(newDir)), `种子必须写进新目录，实际：${written.join(',')}`);
    assert.strictEqual(
      fs.readdirSync(oldDir).filter((f) => f.includes('.seed.')).length,
      0,
      '旧目录不得新增种子（客户端不读，等于丢号）',
    );
  } finally {
    variant.clientAuthDirs = saved.dirs;
    variant.clientAuthDirInUse = saved.inUse;
    if (saved.wbAuthDir !== undefined) process.env.WB_AUTH_DIR = saved.wbAuthDir;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 清理失败不影响判据 */ }
  }
});

(async () => {
  for (const { name, fn } of queue) {
    try {
      await fn();
      pass += 1;
      console.log(`  ok  ${name}`);
    } catch (e) {
      fail += 1;
      console.error(`FAIL  ${name}\n      ${e && e.message}`);
    }
  }
  console.log(`\nrotate-seed-coverage: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
