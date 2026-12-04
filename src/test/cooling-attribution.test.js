'use strict';
/**
 * src/test/cooling-attribution.test.js —— 冷却归因回归测试。
 *
 * ## 背景（2026-12-02 线上故障）
 *
 * 7 个 Trae 账号在同一时刻被冷到「次日 04:00」（`errorCount=1`、`rateStreak=0`）。
 * 直接打上游实测，7 个账号**全部 HTTP 200**——不是限流，是本项目自己判错的。
 *
 * 责任链：
 *   1. `scheduler.modelProbe` 用 `pool.run(...)` 探测 `glm-5.4` / `kimi-k3.1-pro`
 *      / `qwen4-max` 这类高配模型；
 *   2. 这些模型不在账号套餐内，上游回 `{"code":1005,"msg":"PlanLimit: 套餐额度不足"}`；
 *   3. `classifyError` 把 1005 一律判成 `'quota'`；
 *   4. `pool.record('quota')` 把**整个账号**冷到次日 04:00。
 *
 * 于是「一次探测某个模型不在套餐」被放大成「整个账号当天不可用」。
 *
 * ## 三个不变量
 *
 * 1. 1005 + `modelScoped` → `'model'`（换模型有效，不冷整号）
 * 2. 1005 无标记 → `'quota'`（保持原语义：账号套餐整体失效时换号才有效）
 * 3. `pool.run({probe:true})` 失败**不写账号冷却**，且不换号
 * 4. `Retry-After` 头优先于本地退避基数
 */
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');

// 隔离状态目录与密钥（与其余测试同款）
process.env.WORKSPACE_DIR = path.join(os.tmpdir(), `relaygate-cooling-${Date.now()}`);
process.env.TRAE_API_ENCRYPT_KEY = 'c'.repeat(64);
process.env.SCHEDULER_ENABLED = 'false';
// 出站节流的滚动窗口是**进程内**状态（pool.js 的 recentStart），store.update 清不掉。
// 测试里同一账号要在多个用例间反复被 pick 选中，必须把窗口上限放到足够大，
// 否则后面的用例会因「窗口内请求数已达上限」而 pick 不到账号，fn 一次都不执行。
process.env.RATE_WINDOW_MAX = '1000';
process.env.RATE_PACE_MS = '0';
process.env.MAX_IN_FLIGHT_PER_ACCOUNT = '8';

const { classifyError, isPlanLimitError } = require('../upstream/errors');
const store = require('../credentials/store');
const pool = require('../credentials/pool');

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass += 1;
  } catch (e) {
    fail += 1;
    failures.push({ name, error: e });
    console.error(`FAIL ${name}\n  ${e && e.message}`);
  }
}

async function ta(name, fn) {
  try {
    await fn();
    pass += 1;
  } catch (e) {
    fail += 1;
    failures.push({ name, error: e });
    console.error(`FAIL ${name}\n  ${e && e.message}`);
  }
}

/* ---------- 1. 分类：1005 的两种语义 ---------- */

t('1005 无 modelScoped → quota（账号套餐整体失效，换号有效）', () => {
  const err = new Error('PlanLimit: 套餐额度不足 (1005)');
  err.upstreamCode = 1005;
  assert.strictEqual(classifyError(err), 'quota');
});

t('1005 + modelScoped → model（该模型不在套餐，换号无效、换模型有效）', () => {
  const err = new Error('PlanLimit: 套餐额度不足 (1005)');
  err.upstreamCode = 1005;
  err.modelScoped = true;
  assert.strictEqual(classifyError(err), 'model');
});

t('isPlanLimitError 不因 modelScoped 改变（它只回答「是不是 1005」）', () => {
  const err = new Error('PlanLimit: 套餐额度不足 (1005)');
  err.upstreamCode = 1005;
  err.modelScoped = true;
  assert.strictEqual(isPlanLimitError(err), true);
});

t('402 仍判 quota（HTTP 状态兜底路径未被影响）', () => {
  const err = new Error('payment required');
  err.status = 402;
  assert.strictEqual(classifyError(err), 'quota');
});

/* ---------- 2. pool.run 的 probe 模式 ---------- */

const ACCT = 'acct_cooling_attr_test';

function seedAccount() {
  // store.add(cred, source)：见 credentials/store.js:290
  const existing = store.list().find((a) => a.label === ACCT);
  if (existing) return existing;
  return store.add({
    label: ACCT,
    edition: 'cn',
    token: 'tok-test-cooling-attribution',
    userId: 'u1',
    enabled: true,
    mode: 'manual',
  }, 'test');
}

(async () => {
  const acct = seedAccount();

  /**
   * 每个用例前把账号复位到「可被 pick 选中」的状态。
   * 上一个用例留下的 coolUntil / lastPickedAt 会让 pick() 直接过滤掉该账号，
   * 表现为「fn 一次都没被调用」——那是测试串扰，不是被测行为。
   */
  function resetAcct(patch = {}) {
    store.update(acct.id, {
      coolUntil: null,
      errorCount: 0,
      rateStreak: 0,
      modelCoolStreak: 0,
      modelCooldowns: {},
      lastPickedAt: 0,
      inFlight: 0,
      ...patch,
    });
  }

  await ta('probe:true 时 1005 失败不写账号级冷却', async () => {
    resetAcct();
    const err = new Error('PlanLimit: 套餐额度不足 (1005)');
    err.upstreamCode = 1005;
    err.modelScoped = true;
    let threw = null;
    try {
      await pool.run(async () => { throw err; }, { probe: true, edition: 'cn' });
    } catch (e) {
      threw = e;
    }
    assert.ok(threw, 'probe 模式必须把错误上抛给调用方');
    const after = store.get(acct.id);
    assert.strictEqual(after.coolUntil, null, `探活失败不得写 coolUntil，实际 ${after.coolUntil}`);
    assert.ok(!after.errorCount, `探活失败不得累加 errorCount，实际 ${after.errorCount}`);
  });

  await ta('probe:true 失败不换号（只打一次）', async () => {
    resetAcct();
    let calls = 0;
    const err = new Error('PlanLimit: 套餐额度不足 (1005)');
    err.upstreamCode = 1005;
    err.modelScoped = true;
    try {
      await pool.run(async () => { calls += 1; throw err; }, { probe: true, edition: 'cn', maxSwitches: 3 });
    } catch { /* 预期抛出 */ }
    assert.strictEqual(calls, 1, `探活不该换号重试，实际调用了 ${calls} 次`);
  });

  await ta('非 probe 时 quota 仍写账号级冷却（原行为不被削弱）', async () => {
    resetAcct();
    const err = new Error('PlanLimit: 套餐额度不足 (1005)');
    err.upstreamCode = 1005;
    try {
      await pool.run(async () => { throw err; }, { edition: 'cn', maxSwitches: 1 });
    } catch { /* 预期抛出 */ }
    const after = store.get(acct.id);
    assert.ok(after.coolUntil, '正常转发路径的 quota 仍须写冷却');
    assert.ok(new Date(after.coolUntil).getTime() > Date.now(), 'coolUntil 须在未来');
  });

  /* ---------- 3. Retry-After 头 ---------- */

  await ta('rate_limit 且有 retryAfterMs：冷却按上游真值而非本地 20s 基数', async () => {
    resetAcct();
    const err = new Error('rate limited');
    err.status = 429;
    err.retryAfterMs = 30 * 60 * 1000; // 上游说 30 分钟
    try {
      await pool.run(async () => { throw err; }, { edition: 'cn', maxSwitches: 1 });
    } catch { /* 预期抛出 */ }
    const after = store.get(acct.id);
    assert.ok(after.coolUntil, '限流须写冷却');
    const remain = new Date(after.coolUntil).getTime() - Date.now();
    assert.ok(remain > 20 * 60 * 1000, `应按上游 30min 冷，实际剩余 ${Math.round(remain / 1000)}s`);
  });

  await ta('rate_limit 的 retryAfterMs 超过封顶时按 RATE_COOLDOWN_MAX_MS 截断', async () => {
    resetAcct();
    const err = new Error('rate limited');
    err.status = 429;
    err.retryAfterMs = 48 * 3600 * 1000; // 上游给 48h 的异常值
    try {
      await pool.run(async () => { throw err; }, { edition: 'cn', maxSwitches: 1 });
    } catch { /* 预期抛出 */ }
    const after = store.get(acct.id);
    const remain = new Date(after.coolUntil).getTime() - Date.now();
    const cap = Number(process.env.RATE_COOLDOWN_MAX_MS) || 30 * 60 * 1000;
    assert.ok(remain <= cap + 5000, `不得超过封顶 ${cap}ms，实际 ${remain}ms`);
  });

  console.log(`\n冷却归因测试: pass=${pass} fail=${fail}`);
  if (fail) process.exitCode = 1;
})();
