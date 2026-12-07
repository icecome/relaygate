'use strict';
/**
 * src/test/pool-wake.test.js —— 账号池等待队列的定时唤醒（2026-12-07 故障回归）。
 *
 * ## 钉住的故障
 *
 * 2026-12-07 10:26:54，客户端调 `wb/deepseek-v4.1-flash` 收到
 * `429 No account available in pool (all accounts throttled or cooling)`，
 * 两个请求各等了 **30.01 秒**才失败。
 *
 * 同一形态在 11-10 / 11-20 / 11-24 / 11-25 / 12-02 / 12-03 都出现过，
 * 时长全部是 30s 整 —— 这不是上游限流，是本项目自己的等待超时。
 *
 * ## 根因
 *
 * `pool.run()` 拿不到号时进 FIFO 队列（`enqueueWaiter`），而唤醒只有三条
 * **事件驱动**入口：`release()`（有请求完成）、`record('ok')`、`unfreezeIfHealthy()`。
 * 当整池被**滚动窗口**占满（`RATE_WINDOW_MAX` 打满）而此刻**没有任何在途请求**
 * 时，这三条一条都不会触发：池里没有回调可等，窗口到期也不产生事件。
 * 等待者于是睡满 `WAIT_TIMEOUT_MS`（30s）被判池空。
 *
 * 现场数据（`logs/2026-12-07/traffic.jsonl` seq 474/475）：
 *   - 入队时刻 02:26:24.879，8 个 WorkBuddy 账号全部 2/2 打满；
 *   - 同一时刻**在途请求 0 个**，最早槽位 0.55 秒后就释放；
 *   - 两个请求各等 30.01s / 30.00s 后 429。
 *
 * ## 修法
 *
 * 1. `enqueueWaiter()` 入队即 `scheduleWake()` —— 时间型阻塞必须有定时兜底；
 * 2. `wakeWaiters()` 的条件从 `woken === 0` 放宽到「队列非空就排一次唤醒」——
 *    唤醒一部分后，剩下等时间型约束的等待者同样需要兜底。
 *
 * 运行：node src/test/pool-wake.test.js
 */
const os = require('node:os');
const path = require('node:path');

process.env.WORKSPACE_DIR = path.join(os.tmpdir(), `relaygate-poolwake-${Date.now()}`);
process.env.TRAE_API_ENCRYPT_KEY = 'a'.repeat(64);
process.env.API_KEY = 'test-api-key';
process.env.ADMIN_KEY = 'test-admin-key';
process.env.SCHEDULER_ENABLED = 'false';
// 只留「冷却/窗口」这类时间型约束，把在途容量与出站节流放大到不构成干扰，
// 这样用例断言的就是定时唤醒本身，而不是容量或节流。
// 窗口取 1s：既保留「窗口打满后必须等释放」的语义，又让用例能在超时前观察到唤醒
// （默认窗口 30s 与 WAIT_TIMEOUT_MS 同长，窗口型阻塞永远等不到，那是配置边界不是本用例的对象）。
// 出站节流取 100ms（**不能写 0**：minPickGapMs() 对 0 会回落到默认 5000ms，
// 那时用例等的是节流而不是窗口，断言就测错了对象）。
process.env.RATE_PACE_MS = '100';
process.env.RATE_WINDOW_MS = '1000';
process.env.RATE_WINDOW_MAX = '1';
process.env.MAX_IN_FLIGHT_PER_ACCOUNT = '8';

require('./isolation-guard')('pool-wake');

const assert = require('node:assert');
const store = require('../credentials/store');
const pool = require('../credentials/pool');

let pass = 0;
let fail = 0;
const queue = [];
function t(name, fn) {
  queue.push({ name, fn });
}

/** 建一个 WorkBuddy 账号（edition 决定分池，必须显式给）。 */
function mk(label) {
  return store.add({ label, token: `tok-${label}`, edition: 'workbuddy' }, 'import');
}

/** 清空所有账号，避免用例之间互相污染滚动窗口（recentStart 是进程内状态）。 */
function reset() {
  for (const a of store.list()) store.remove(a.id);
}

console.log('credentials.pool — 等待队列的定时唤醒');

t('全池被冷却挡住、无在途请求时，按冷却到期时刻唤醒而不是睡满 30s', async () => {
  reset();
  const a = mk('wake-cool');
  // 时间型约束：没有在途请求，因此 release() 永远不会触发。
  store.update(a.id, { coolUntil: new Date(Date.now() + 400).toISOString() });

  const t0 = Date.now();
  const r = await pool.run(async () => 'ok', { edition: 'workbuddy' });
  const waited = Date.now() - t0;

  assert.strictEqual(r.result, 'ok', '冷却到期后应拿到账号并成功');
  assert.strictEqual(r.accountId, a.id);
  assert.ok(waited < 5000, `应在冷却到期后立即放行，实际等了 ${waited}ms（修复前是 30000ms）`);
});

t('滚动窗口占满、无在途请求时，同样按窗口释放时刻唤醒', async () => {
  reset();
  const a = mk('wake-window');
  // 先把窗口占满（RATE_WINDOW_MAX=1），再等它自然过期。
  // 窗口配成 1s（见文件头的 env 段）：默认 30s 与 WAIT_TIMEOUT_MS 同长，
  // 窗口型阻塞在默认配置下永远等不到释放——那是另一个话题（配置边界），
  // 本用例要钉的是「窗口到期这个时间点有没有人负责唤醒」。
  await pool.run(async () => 'first', { edition: 'workbuddy' });
  const t0 = Date.now();
  const r = await pool.run(async () => 'second', { edition: 'workbuddy' });
  const waited = Date.now() - t0;

  assert.strictEqual(r.result, 'second');
  assert.ok(waited > 0, '应确实等待了窗口释放');
  assert.ok(waited < 3000, `应在 1s 窗口释放后立即放行，实际等了 ${waited}ms（修复前直接 30s 后 429）`);
});

t('部分唤醒后，剩余等待者仍会拿到下一次定时唤醒', async () => {
  reset();
  const a = mk('wake-partial');
  // 两个等待者、一个账号：队首先被唤醒，队尾必须继续排定时器，
  // 否则队尾会睡满 30s（修复前的 `woken === 0` 条件就是漏了这一档）。
  store.update(a.id, { coolUntil: new Date(Date.now() + 300).toISOString() });

  const t0 = Date.now();
  const [r1, r2] = await Promise.all([
    pool.run(async () => 'r1', { edition: 'workbuddy' }),
    pool.run(async () => 'r2', { edition: 'workbuddy' }),
  ]);
  const waited = Date.now() - t0;

  assert.strictEqual(r1.result, 'r1');
  assert.strictEqual(r2.result, 'r2');
  assert.ok(waited < 10000, `两个等待者都应在秒级放行，实际共等 ${waited}ms`);
});

t('真·池空（无任何可用账号）仍然快速 429，不被定时器拖住', async () => {  reset();
  const a = mk('wake-dead');
  // 账号被禁用 ⇒ nextAvailableIn 返回 null ⇒ 走 alertIfPoolEmpty 分支直接 break。
  store.update(a.id, { enabled: false });

  const t0 = Date.now();
  await assert.rejects(
    () => pool.run(async () => 'never', { edition: 'workbuddy' }),
    (e) => {
      assert.strictEqual(e.status, 429, '池空对客户端是可重试语义');
      assert.strictEqual(e.code, 'POOL_UNAVAILABLE');
      return true;
    },
  );
  const waited = Date.now() - t0;
  assert.ok(waited < 2000, `池空应立刻返回，实际等了 ${waited}ms`);
});

async function main() {
  for (const { name, fn } of queue) {
    try {
      await fn();
      pass += 1;
      console.log(`  ok  ${name}`);
    } catch (e) {
      fail += 1;
      console.error(`FAIL  ${name}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  reset();
  console.log(`\n${pass} passed, ${fail} failed`);
  // 定时唤醒的 timer 不 unref，必须显式退出，否则进程会挂到下一个唤醒点。
  process.exit(process.exitCode || 0);
}

main();
