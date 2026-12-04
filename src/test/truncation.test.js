'use strict';
/**
 * test/truncation.test.js — 输出触顶截断兜底判据。
 * 运行：node src/test/truncation.test.js
 *
 * 背景：Trae dev 档在输出触顶时上报 finish_reason=stop 而非 length，
 * 网关的 AUTO_CONTINUE 因此不触发，客户端把半截回答当自然结束。
 * 本测试锁定兜底判据的边界：只有「无工具调用 + 输出触顶 + 上游未报截断」才改写。
 */
const assert = require('assert');
const {
  completionTokensOf,
  outputCapOf,
  looksTruncatedByUsage,
  maybeTruncatedFinish,
  DEFAULT_RATIO,
} = require('../transform/truncation');

let pass = 0;
let fail = 0;
const queue = [];
function t(name, fn) { queue.push({ name, fn }); }

async function runAll() {
  for (const { name, fn } of queue) {
    try {
      await fn();
      pass++;
      console.log(`  ok  ${name}`);
    } catch (e) {
      fail++;
      console.error(`FAIL  ${name}: ${e.message}`);
      process.exitCode = 1;
    }
  }
}

const usage = (n, extra = {}) => ({ completion_tokens: n, prompt_tokens: 100, ...extra });

console.log('completionTokensOf — usage 形态兼容');

t('读取 completion_tokens', () => {
  assert.strictEqual(completionTokensOf(usage(16000)), 16000);
});

t('读取 outputTokens 别名', () => {
  assert.strictEqual(completionTokensOf({ outputTokens: 16000 }), 16000);
});

t('空值与非数字返回 0', () => {
  assert.strictEqual(completionTokensOf(null), 0);
  assert.strictEqual(completionTokensOf({}), 0);
  assert.strictEqual(completionTokensOf({ completion_tokens: 'abc' }), 0);
  assert.strictEqual(completionTokensOf({ completion_tokens: -1 }), 0);
});

console.log('outputCapOf — 档位识别');

const catalogEntry = {
  maxOutputTokens: 16000,
  maxTier: { maxOutputTokens: 64000 },
};

t('默认 dev 档取 16000', () => {
  assert.strictEqual(outputCapOf(catalogEntry, 'deepseek-v4.1-flash'), 16000);
});

t('@max 后缀取 64000', () => {
  assert.strictEqual(outputCapOf(catalogEntry, 'deepseek-v4.1-flash@max'), 64000);
});

t('无 maxTier 时 @max 回退 dev 上限', () => {
  assert.strictEqual(outputCapOf({ maxOutputTokens: 16000 }, 'x@max'), 16000);
});

t('无目录条目返回 0', () => {
  assert.strictEqual(outputCapOf(null, 'x'), 0);
  assert.strictEqual(outputCapOf({ maxOutputTokens: null }, 'x'), 0);
});

console.log('looksTruncatedByUsage — 触发条件');

t('stop + 触顶 + 无工具 = 截断', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'stop', toolCalls: [], usage: usage(16000), maxOutputTokens: 16000,
  }), true);
});

t('阈值边界：恰好 98% 即触发', () => {
  const exact = 16000 * DEFAULT_RATIO;
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'stop', toolCalls: [], usage: usage(exact), maxOutputTokens: 16000,
  }), true);
});

t('低于阈值（97%）不触发', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'stop', toolCalls: [], usage: usage(16000 * 0.97), maxOutputTokens: 16000,
  }), false);
});

t('有工具调用不触发（即使触顶）', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'stop', toolCalls: [{ id: 'call_1' }], usage: usage(16000), maxOutputTokens: 16000,
  }), false);
});

t('finish=tool_calls 不触发', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'tool_calls', toolCalls: [], usage: usage(16000), maxOutputTokens: 16000,
  }), false);
});

t('上游已报 length 不重复触发', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'length', toolCalls: [], usage: usage(16000), maxOutputTokens: 16000,
  }), false);
});

t('content_filter 不被改写', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'content_filter', toolCalls: [], usage: usage(16000), maxOutputTokens: 16000,
  }), false);
});

t('无 usage 不触发', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'stop', toolCalls: [], usage: null, maxOutputTokens: 16000,
  }), false);
});

t('无输出上限数据不触发（安全降级）', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'stop', toolCalls: [], usage: usage(16000), maxOutputTokens: 0,
  }), false);
});

t('@max 档 16000 不触发（上限 64000）', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'stop', toolCalls: [],
    usage: usage(16000), maxOutputTokens: outputCapOf(catalogEntry, 'deepseek-v4.1-flash@max'),
  }), false);
});

t('@max 档 63000 触发', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'stop', toolCalls: [],
    usage: usage(63000), maxOutputTokens: outputCapOf(catalogEntry, 'deepseek-v4.1-flash@max'),
  }), true);
});

t('自定义比例 0.5 生效', () => {
  assert.strictEqual(looksTruncatedByUsage({
    finishReason: 'stop', toolCalls: [], usage: usage(8000),
    maxOutputTokens: 16000, ratio: 0.5,
  }), true);
});

console.log('maybeTruncatedFinish — 改写结果');

t('命中时改写为 length', () => {
  assert.strictEqual(maybeTruncatedFinish({
    finishReason: 'stop', toolCalls: [], usage: usage(16000), maxOutputTokens: 16000,
  }), 'length');
});

t('未命中时原样透传', () => {
  assert.strictEqual(maybeTruncatedFinish({
    finishReason: 'stop', toolCalls: [], usage: usage(100), maxOutputTokens: 16000,
  }), 'stop');
});

t('无 finish 时返回 null', () => {
  assert.strictEqual(maybeTruncatedFinish({
    finishReason: null, toolCalls: [], usage: null, maxOutputTokens: 0,
  }), null);
});

async function main() {
  await runAll();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (process.exitCode) process.exit(process.exitCode);
}

main();
