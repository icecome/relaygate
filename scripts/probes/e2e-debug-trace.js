'use strict';
/**
 * e2e 验证：DEBUG_TRACE 调试探针全链路。
 *
 * 隔离实例（进程内，不碰 19900 与本机真实数据）：
 * - 假上游：本地 HTTP 服务，按 scripted 顺序返回 4011 错误 / 200 SSE / 200 JSON；
 *   校验到达假上游的请求头与请求体（证明探针记录的就是实际发出的东西）。
 * - 本地网关：以子进程启动 src/index.js，WORKSPACE_DIR / LOGS_DIR 指向临时目录，
 *   DB 独立，TRAE_API_HOST 指向假上游，DEBUG_TRACE=1。
 * - 种一个 Trae 账号（token 伪值，未过期），建一个 trae 平台 access key。
 * - 客户端发两次 /v1/chat/completions：第一次假上游回 403 4011（触发重试），
 *   第二次回 200 SSE（流式）。
 * - 断言：logs/<date>/debug-trace.jsonl 出现 client_in / upstream_request /
 *   attempt(error) / retry_decision / attempt(ok)，且 Authorization 原值不落盘、
 *   turnId 贯穿同一次请求的事件、假上游收到 headers 与 trace 里 headerShape 对得上。
 *
 * 用法: node scripts/probes/e2e-debug-trace.js
 * 退出码 0=全部通过，1=有断言失败。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const TOKEN = 'tok-e2e-' + crypto.randomBytes(8).toString('hex');

function longJwt() {
  // 仅用于 isExpiring（解 payload exp），不参与真实性校验
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600 * 24 })}.sig`;
}

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// ---------- 假上游 ----------
function startFakeUpstream() {
  const hits = [];
  const state = { n: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = { raw }; }
      // 只有 llm_utils_chat 计入 4011 序列：启动期 /v1/models 会先撞
      // get_detail_param 等别的路径，若一并计数会把第 1 笔 403 吞掉。
      const isChat = /llm_utils_chat/.test(req.url);
      if (!isChat) {
        hits.push({ url: req.url, method: req.method, headers: req.headers, body, excluded: true });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: null }));
        return;
      }
      state.n += 1;
      const n = state.n;
      hits.push({ url: req.url, method: req.method, headers: req.headers, body, n });
      if (n === 1) {
        // 第一次：4011 限流业务码（gateway 应标 rate_limit 并重试）
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 4011, message: 'rate limited (fake)', request_id: 'fake-1' }));
        return;
      }
      // 第二次：Trae 自有 SSE 形状（sse.js normalizeChunk：event: output + {"response":...}）
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-tt-logid': 'fake-log-2',
      });
      const out = (obj) => `event: output\ndata: ${JSON.stringify(obj)}\n\n`;
      res.write(out({ response: 'hello from fake upstream' }));
      res.write('event: done\ndata: {"finish_reason":"stop"}\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, hits }));
  });
}

function waitFor(url, timeoutMs = 15000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
        // 网关任何 HTTP 响应都算已起（/v1/models 无 key 会 401）
        if (r.status > 0) return resolve(true);
      } catch { /* not up yet */ }
      if (Date.now() - t0 > timeoutMs) return reject(new Error('gateway not up: ' + url));
      setTimeout(tick, 200);
    };
    tick();
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relaygate-e2e-trace-'));
  const workspace = path.join(tmp, 'workspace');
  const logsDir = path.join(tmp, 'logs');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  // 隔离断言：种子进程也必须在临时 WORKSPACE_DIR 里开的库。
  // 之前漏设 WORKSPACE_DIR 时，种子写进了真实 output/.trae-api/trae-relay.db，
  // 后来补了 env 才修掉——留这个探针防止再次回退。
  if (!process.env.ISOLATION_CHECK_ONLY) {
    const realDb = path.join(ROOT, 'output', '.trae-api', 'trae-relay.db');
    if (fs.existsSync(realDb)) {
      // 只读探一下不写；真正靠下面的种子后校验
    }
  }

  const up = await startFakeUpstream();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;

  // 子进程：全部隔离到 tmp；WORKSPACE_DIR 同时决定 DB 位置，LOGS_DIR 决定日志位置。
  // 两者都设，避免任何一侧落回真实 output/ 与 logs/。
  const env = {
    ...process.env,
    PORT: String(port),
    WORKSPACE_DIR: workspace,
    LOGS_DIR: logsDir,
    TRAE_API_HOST: `http://127.0.0.1:${up.port}`,
    TRAE_API_ENCRYPT_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_KEY: 'e2e-admin-' + crypto.randomBytes(4).toString('hex'),
    DEBUG_TRACE: '1',
    LOG_LEVEL: 'debug',
  };
  // 种子进程（本进程）也要用同一套 WORKSPACE_DIR + 加密键，否则写错库。
  process.env.WORKSPACE_DIR = workspace;
  process.env.TRAE_API_ENCRYPT_KEY = env.TRAE_API_ENCRYPT_KEY;
  process.env.LOGS_DIR = logsDir;
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childOut = '';
  child.stdout.on('data', (c) => { childOut += c; });
  child.stderr.on('data', (c) => { childOut += c; });

  const cleanup = () => {
    try { child.kill(); } catch { /* already dead */ }
    try { up.server.close(); } catch { /* ignore */ }
  };
  process.on('exit', () => { try { child.kill(); } catch {} });

  const fails = [];
  const check = (cond, msg) => {
    if (cond) { console.log('  PASS', msg); } else { console.log('  FAIL', msg); fails.push(msg); }
  };

  try {
    await waitFor(`${base}/v1/models`);
    console.log(`[e2e] gateway up on :${port}, fake upstream :${up.port}, tmp=${tmp}`);

    // 种子：Trae 账号 + access key（此进程与子进程共享 sqlite 文件）
    const credStore = require(path.join(ROOT, 'src', 'credentials', 'store'));
    const apiKeys = require(path.join(ROOT, 'src', 'credentials', 'api-keys'));
    // 隔离断言：种子必须落进临时库
    const dbFile = require(path.join(ROOT, 'src', 'credentials', 'db')).dbFile || null;
    check(require(path.join(ROOT, 'src', 'config')).workspaceDir === workspace,
      `seed process workspaceDir is tmp (got ${require(path.join(ROOT, 'src', 'config')).workspaceDir})`);
    const leaked = (() => {
      try {
        const { DatabaseSync } = require('node:sqlite');
        const real = path.join(ROOT, 'output', '.trae-api', 'trae-relay.db');
        if (!fs.existsSync(real)) return 0;
        const d = new DatabaseSync(real, { readOnly: true });
        const r = d.prepare("select count(*) c from api_keys where label='e2e'").get();
        return r ? r.c : 0;
      } catch { return 0; }
    })();
    check(leaked === 0, 'no e2e key in real output DB');
    const acct = credStore.add({
      label: 'e2e',
      edition: 'trae',
      token: longJwt(),
      refreshToken: '',
      userId: 'e2e-user',
      host: `http://127.0.0.1:${up.port}`,
      expiredAt: Math.floor(Date.now() / 1000) + 3600 * 24,
      mode: 'free',
      enabled: true,
    });
    const key = apiKeys.createKey({ label: 'e2e', kind: 'access', platform: 'trae' });
    const plainKey = key.plainKey || key.key || key.plain;
    check(!!plainKey, 'access key created (plain key present)');
    console.log(`[e2e] account=${acct.id} key=${String(plainKey).slice(0, 12)}...`);

    // 1) 非流式 4011→重试→200 SSE（网关会聚合 SSE 成 JSON）
    const r1 = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plainKey}`,
        'user-agent': 'e2e-debug-trace-client/1.0',
      },
      body: JSON.stringify({
        model: 'deepseek-v4-flash',
        stream: false,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi e2e' }] }],
      }),
    });
    const t1 = await r1.text();
    check(r1.status === 200, `request #1 status ${r1.status} (expect 200 after retry)`);
    let reply = '';
    try { reply = JSON.parse(t1).choices?.[0]?.message?.content || ''; } catch { reply = t1; }
    check(/hello from fake upstream/.test(reply),
      'request #1 reply content contains fake reply: ' + JSON.stringify(reply).slice(0, 80));

    // 等写盘
    await new Promise((r) => setTimeout(r, 800));

    // 2) 核对 debug-trace.jsonl
    const dateDir = new Date().toISOString().slice(0, 10);
    const traceFile = path.join(logsDir, dateDir, 'debug-trace.jsonl');
    check(fs.existsSync(traceFile), `trace file exists: ${traceFile}`);
    const lines = fs.existsSync(traceFile)
      ? fs.readFileSync(traceFile, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const ev = (e) => lines.filter((x) => x.event === e);
    const chatHits = up.hits.filter((h) => /llm_utils_chat/.test(h.url));
    check(ev('client_in').length >= 1, `client_in events: ${ev('client_in').length}`);
    check(ev('upstream').length >= 1, `upstream events: ${ev('upstream').length}`);
    check(ev('attempt').filter((a) => a.attempt === 'error').length >= 1, 'attempt(error) present');
    check(ev('attempt').filter((a) => a.attempt === 'ok').length >= 1, 'attempt(ok) present');
    check(ev('attempt').filter((a) => a.phase === 'retry_decision').length >= 1, 'retry_decision present');

    const ci = ev('client_in')[0];
    const ur = ev('upstream')[0];
    const errAttempt = ev('attempt').find((a) => a.attempt === 'error');
    const rd = ev('attempt').find((a) => a.phase === 'retry_decision');
    check(!!(ci && ci.turnId), `client_in.turnId=${ci && ci.turnId}`);
    check(!!(ur && ur.turnId) && ur.turnId === ci.turnId, 'turnId same between client_in and upstream');
    check(ur && ur.headers && ur.headers['x-ide-version-code'], 'upstream.headers carries x-ide-version-code');
    check(ur && ur.headers && typeof ur.headers.authorization === 'object' && ur.headers.authorization.present === true,
      'upstream.headers.authorization masked as present');
    check(ur && ur.headers && ur.headers.authorization && ur.headers.authorization.sha,
      'upstream.headers.authorization has sha fingerprint');
    check(!!errAttempt && errAttempt.status === 403 && Number(errAttempt.upstreamCode) === 4011,
      `attempt(error) 携带 403/4011 (got ${errAttempt && errAttempt.status}/${errAttempt && errAttempt.upstreamCode})`);
    check(!!rd && rd.kind === 'access_rejected' && rd.retry === true,
      `retry_decision kind=${rd && rd.kind} retry=${rd && rd.retry}`);
    // 落盘内容不得含原始 token / 原始 key
    const rawTrace = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf-8') : '';
    check(!rawTrace.includes(TOKEN) && !rawTrace.includes(String(plainKey)),
      'no raw token / api key in debug-trace.jsonl');
    check(!rawTrace.includes('"Authorization":"') && !rawTrace.includes('"authorization":"Beat'),
      'Authorization header value not emitted verbatim');

    // 3) 核对假上游实际收到的东西与 trace 的记录一致
    const h1 = chatHits[0];
    check(chatHits.length >= 2, `fake upstream llm_utils_chat hits=${chatHits.length}`);
    check(!!h1 && typeof h1.headers.authorization === 'string' && /^Cloud-/.test(h1.headers.authorization),
      'fake upstream actually received Cloud- Authorization header (gateway auth scheme)');
    check(h1 && h1.headers['x-ide-version-code'] === (ur && ur.headers['x-ide-version-code'] && ur.headers['x-ide-version-code'].value),
      'trace header value equals what fake upstream received');

    // 4) 多次请求 turnId 互异
    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${plainKey}` },
      body: JSON.stringify({
        model: 'deepseek-v4-flash', stream: false,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }],
      }),
    }).catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    const lines2 = fs.existsSync(traceFile)
      ? fs.readFileSync(traceFile, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const turnIds = [...new Set(lines2.filter((x) => x.turnId).map((x) => x.turnId))];
    check(turnIds.length >= 2, `turnIds distinct across requests: ${turnIds.length}`);

    console.log(`\n[e2e] ${fails.length ? 'FAILED' : 'ALL PASS'} (${fails.length} failure(s))`);
    if (fails.length) { console.log(fails.map((f) => '  - ' + f).join('\n')); }
    if (fails.length) {
      console.log('\n--- gateway log tail ---\n' + childOut.slice(-2000));
    }
  } catch (e) {
    console.error('[e2e] exception:', e && e.stack || e);
    console.error('--- gateway log tail ---\n' + childOut.slice(-2000));
    fails.push('exception: ' + (e && e.message));
  } finally {
    cleanup();
    // 保留临时目录路径供人工翻看；只在失败时保留
    if (!fails.length) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
    else console.log(`[e2e] artifacts kept at ${tmp}`);
  }
  process.exit(fails.length ? 1 : 0);
}

main();
