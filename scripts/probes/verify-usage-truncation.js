'use strict';
/**
 * scripts/probes/verify-usage-truncation.js —— 验证「输出触顶但上游报 stop」时仍续写。
 *
 * 背景（2026-12-01）：Trae dev 档输出触顶 16000 token 时，上游 finish_reason
 * 上报 stop 而非 length。旧实现因此不续写，客户端把半截回答当自然结束，
 * agent 会话作废。修复后用 usage 的 completion_tokens + 目录里的输出上限
 * 独立判定触顶（transform/truncation.js）。
 *
 * 判据：
 *   1. 第一轮报 stop + completion_tokens=16000（目录上限 16000）时，发生续写；
 *   2. 续写轮报正常 stop，最终只下发一个 finish_reason=stop；
 *   3. 若目录里没有该模型（上限未知），不续写——安全降级为原行为。
 *
 * 运行：node scripts/probes/verify-usage-truncation.js
 */
const os = require('os');
const path = require('path');

const TMP = path.join(os.tmpdir(), `rg-usage-trunc-${Date.now()}`);
process.env.WORKSPACE_DIR = TMP;
process.env.LOGS_DIR = path.join(TMP, 'logs');
process.env.TRAE_API_ENCRYPT_KEY = 'a'.repeat(64);
process.env.API_KEY = 'probe-api-key';
process.env.ADMIN_KEY = 'probe-admin-key';
process.env.AUTO_CONTINUE = 'true';
process.env.MAX_CONTINUES = '5';
process.env.SSE_HEARTBEAT_MS = '0';
process.env.SCHEDULER_ENABLED = 'false';

const express = require('express');
const http = require('http');
const clientMod = require('../../src/upstream/client');
const poolMod = require('../../src/credentials/pool');
const trafficMod = require('../../src/log/traffic');
const catalogMod = require('../../src/models/catalog');

const CAPPED_MODEL = 'hy4free';
const UNKNOWN_MODEL = 'not-in-catalog-model';

/** 伪造目录：目标模型 dev 档上限 16000，maxTier 64000。 */
const fakeCatalog = {
  source: 'stub',
  at: Date.now(),
  models: [{
    id: CAPPED_MODEL,
    maxOutputTokens: 16000,
    maxTier: { maxOutputTokens: 64000 },
  }],
};
catalogMod.loadCatalog = async () => fakeCatalog;

let round = 0;
let usageEventSent = false;
clientMod.llmUtilsChat = async () => {
  round += 1;
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(c) {
      c.enqueue(enc.encode(`data: {"response":"PART${round}"}\n\n`));
      // 触发场景：第一轮报 stop，但 usage 显示输出触顶
      if (!usageEventSent) {
        usageEventSent = true;
        c.enqueue(enc.encode(`event: token_usage\ndata:{"completion_tokens":16000,"prompt_tokens":100,"total_tokens":16100}\n\n`));
      }
      c.enqueue(enc.encode('event:done\ndata:{"finish_reason":"stop"}\n\n'));
      c.close();
    },
  });
  return { data: null, body, function: 'chat_v3' };
};
poolMod.run = async (fn) => ({ result: await fn('acct_stub'), accountId: 'acct_stub' });
trafficMod.logRequest = () => {};

const openai = require('../../src/routes/openai');

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.platform = 'trae'; req.authKey = null; next(); });
app.use(openai);

const server = http.createServer(app);

async function call(model) {
  round = 0;
  usageEventSent = false;
  const r = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  const frames = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (const line of dec.decode(value, { stream: true }).split('\n')) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') { frames.push({ kind: 'done' }); continue; }
      let ev;
      try { ev = JSON.parse(payload); } catch { continue; }
      const ch = (ev.choices && ev.choices[0]) || {};
      if (typeof (ch.delta || {}).content === 'string' && ch.delta.content) {
        frames.push({ kind: 'text', content: ch.delta.content });
      }
      if (ch.finish_reason) frames.push({ kind: 'finish', value: ch.finish_reason });
    }
  }
  return { round, frames };
}

server.listen(0, '127.0.0.1', async () => {
  let fail = 0;
  const check = (name, ok, detail) => {
    if (ok) console.log(`  ok  ${name}`);
    else { fail++; console.error(`FAIL  ${name}: ${detail}`); }
  };

  const capped = await call(CAPPED_MODEL);
  console.log(`\n  触顶场景：上游调用 ${capped.round} 次，帧=${JSON.stringify(capped.frames)}`);
  check('输出触顶 + stop 触发续写（上游调用 2 次）', capped.round === 2, `实际 ${capped.round}`);
  check('两轮正文按序到达',
    capped.frames.filter((f) => f.kind === 'text').map((f) => f.content).join('') === 'PART1PART2',
    JSON.stringify(capped.frames.filter((f) => f.kind === 'text')));
  const finishes = capped.frames.filter((f) => f.kind === 'finish');
  check('只有一个 finish_reason 且为 stop', finishes.length === 1 && finishes[0].value === 'stop',
    JSON.stringify(finishes));
  check('finish 在最后一帧正文之后',
    capped.frames.findIndex((f) => f.kind === 'finish') === capped.frames.length - 2,
    JSON.stringify(capped.frames.map((f) => f.kind)));

  const unknown = await call(UNKNOWN_MODEL);
  console.log(`\n  未知模型场景：上游调用 ${unknown.round} 次，帧=${JSON.stringify(unknown.frames)}`);
  check('目录未知时不续写（安全降级）', unknown.round === 1, `实际 ${unknown.round}`);

  server.close();
  console.log(`\n${fail === 0 ? '全部通过' : `${fail} 项失败`}`);
  process.exit(fail === 0 ? 0 : 1);
});
