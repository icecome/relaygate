'use strict';
/**
 * src/test/agent-v3.test.js — Trae CN agent-v3 加密主对话通道测试（无真实网络、无真实账号库）。
 *
 * 覆盖：
 *   1. masticate 加密信封（AES-256-GCM，key = baseKey 前8字节 XOR salt，AAD = requestedAt）往返一致
 *   2. 与 logs/trae-capture.jsonl 官方 3.4.42 抓包格式对齐（若本机抓包存在则解一条真实样本）
 *   3. 请求体：function/agent_type=solo_agent、config_name 剥 @max、system 提取、工具 schema 与 run_mcp 声明
 *   4. 消息扁平化：普通 user 轮、工具结果后续轮（Transcript 继续指令）、图片当前轮抛错 / 历史轮占位
 *   5. SSE 翻译：thought → output(reasoning/content)、run_mcp / client_ 前缀解包、分片参数合并、usage 与 done
 *   6. 接入层 llmUtilsChat：CN 默认打 create_agent_task（加密 body + pin 头），非 CN / 显式 llm_utils_chat 走旧通道
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

process.env.WORKSPACE_DIR = path.join(os.tmpdir(), `relaygate-agentv3-${Date.now()}`);
process.env.TRAE_API_ENCRYPT_KEY = 'b'.repeat(64);
process.env.API_KEY = 'test-api-key';
process.env.ADMIN_KEY = 'test-admin-key';
require('./isolation-guard')('agent-v3');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok  ${name}`); }
  catch (e) { failed += 1; console.log(`  FAIL ${name}\n      ${e.stack || e.message}`); }
}

const agentV3 = require('../upstream/agent-v3');
const client = require('../upstream/client');
const authStub = require('../auth/index');
const { createStreamHandler } = require('../transform/sse');

function sseChunked(text, chunkSize = 37) {
  const buf = Buffer.from(text, 'utf8');
  const parts = [];
  for (let i = 0; i < buf.length; i += chunkSize) parts.push(buf.subarray(i, i + chunkSize));
  return new ReadableStream({
    start(c) { for (const p of parts) c.enqueue(p); c.close(); },
  });
}

function collectLegacyEvents(sseText) {
  const events = [];
  const h = createStreamHandler((ev) => events.push(ev));
  for (const line of sseText.split('\n')) h.feedLine(line);
  h.flushToolAccum();
  return { events, terminalError: h.terminalError() };
}

async function readAll(stream) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

(async () => {
  await t('masticate 加解密往返：base64(nonce||ct||tag)，pin=8字节hex', () => {
    const plain = JSON.stringify({ hello: '世界', n: 123 });
    const enc = agentV3.encryptAgentV3Body(plain);
    assert.match(enc.pin, /^[0-9a-f]{16}$/);
    assert.match(enc.requestedAt, /^\d{10}$/);
    assert.ok(!enc.body.startsWith('{'));
    const back = agentV3.decryptAgentV3Body(enc.body, enc.pin, enc.requestedAt);
    assert.strictEqual(back, plain);
    // 错 AAD 解不开
    assert.throws(() => agentV3.decryptAgentV3Body(enc.body, enc.pin, '1'), /authenticate/);
  });

  await t('本机官方抓包若存在，解密结果含 masticate 协议体（格式一致性旁证）', () => {
    const capture = path.join(__dirname, '..', '..', 'logs', 'trae-capture.jsonl');
    if (!fs.existsSync(capture)) return;
    const lines = fs.readFileSync(capture, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let row; try { row = JSON.parse(line); } catch { continue; }
      const h = row.req_headers || {};
      const pin = h['x-request-pin']; const at = h['x-requested-at'];
      if (!pin || !at || !row.req_body || row.req_body.startsWith('{')) continue;
      try {
        const pt = agentV3.decryptAgentV3Body(row.req_body, pin, at);
        assert.doesNotThrow(() => JSON.parse(pt));
        return;
      } catch { /* 非默认 key 的行跳过 */ }
    }
  });

  await t('buildAgentV3TaskBody：solo_agent 协议字段、@max 剥离、system 入 raw_rules', () => {
    const authInfo = { userId: 'u-123', token: 'tok', devices: { deviceId: 'dev-1', osVersion: 'Windows 11' } };
    const { body, allowedNames } = agentV3.buildAgentV3TaskBody([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'hi' },
    ], 'deepseek-v4.1-flash-1214@max', {
      config_name: 'deepseek-v4.1-flash-1214@max',
      tools: [{ type: 'function', function: { name: 'echo', description: 'd', parameters: { type: 'object', properties: { text: { type: 'string', required: true } } } } }],
    }, authInfo);
    assert.strictEqual(body.function, 'solo_agent');
    assert.strictEqual(body.agent_type, 'solo_agent');
    assert.strictEqual(body.config_name, 'deepseek-v4.1-flash-1214');
    assert.strictEqual(body.model_name, 'deepseek-v4.1-flash-1214');
    assert.strictEqual(body.user_id, 'u-123');
    assert.strictEqual(body.device_id, 'dev-1');
    assert.strictEqual(body.extra.auth_token, 'tok');
    assert.strictEqual(body.raw_rules[0].content, 'Be brief.');
    assert.strictEqual(allowedNames.has('echo'), true);
    assert.strictEqual(body.mcp_tool_list[0].tools[0].full_label, 'client_echo');
    // 草稿3 required:true 归一为父级 required 数组
    const schema = JSON.parse(body.mcp_tool_list[0].tools[0].input_schema);
    assert.deepStrictEqual(schema.required, ['text']);
    assert.strictEqual(schema.properties.text.required, undefined);
  });

  await t('扁平化：normalizeTraeMessages 后的 function_call 工具历史与 tool 结果完整保留', () => {
    const { flattenForAgentV3 } = agentV3;
    const out = flattenForAgentV3([
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      { role: 'user', content: [{ type: 'text', text: 'call echo' }] },
      { role: 'assistant', content: [], tool_calls: [{ id: 'call_1', function_call: { name: 'echo', arguments: '{"text":"a"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'a' }] },
    ]);
    assert.strictEqual(out.systemPrompt, 'sys');
    assert.ok(out.prompt.includes('Assistant [tool_call') || out.prompt.includes('echo'));
    assert.ok(out.prompt.includes('Tool result (call_id=call_1, name=echo):\na'));
    assert.ok(out.prompt.includes('Continue directly from the latest tool outputs'));
  });

  await t('当前轮图片抛 AgentV3UnsupportedImageError，历史轮图片占位不抛', () => {
    assert.throws(
      () => agentV3.flattenForAgentV3([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }]),
      agentV3.AgentV3UnsupportedImageError,
    );
    const out = agentV3.flattenForAgentV3([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
      { role: 'assistant', content: '看过图了' },
      { role: 'user', content: '再说一遍' },
    ]);
    assert.ok(out.prompt.includes('历史图片'));
  });

  await t('uploadImages：申请地址 → PUT（CRC32/Authorization/X-Storage-U）→ commit，返回 override_resource_id', async () => {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(2, 16);
    png.writeUInt32BE(3, 20);
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/ide/v1/get_resource_upload_url')) {
        return new Response(JSON.stringify({
          data: {
            upload_hosts: ['upload.example'],
            store_infos: [{ store_uri: 'tos/abc', override_resource_id: 'img_override', auth: 'UPLOAD-AUTH' }],
            session_key: 'sess-1',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://upload.example/')) return new Response('', { status: 200 });
      if (url.endsWith('/api/ide/v1/commit_resource_upload_result')) return new Response('{"code":0}', { status: 200 });
      throw new Error('unexpected ' + url);
    };
    const ids = await agentV3.uploadImages([dataUrl], { userId: 'u-1', token: 't' }, {
      fetch: fakeFetch, apiHost: 'https://mock.invalid', headers: { Authorization: 'Cloud-IDE-JWT t' },
    });
    assert.deepStrictEqual(ids, ['img_override']);
    const prep = JSON.parse(calls[0].init.body);
    assert.strictEqual(prep.biz_type, 'image');
    assert.match(prep.targets[0], /^[0-9a-f]{32}_2x3\.trae$/);
    assert.deepStrictEqual(prep.scale_param, { width: 2, height: 3 });
    assert.strictEqual(calls[1].url, 'https://upload.example/tos/abc');
    assert.strictEqual(calls[1].init.method, 'PUT');
    assert.match(calls[1].init.headers['Content-CRC32'], /^[0-9a-f]{8}$/);
    assert.strictEqual(calls[1].init.headers.Authorization, 'UPLOAD-AUTH');
    assert.strictEqual(calls[1].init.headers['X-Storage-U'], 'u-1');
    const commit = JSON.parse(calls[2].init.body);
    assert.deepStrictEqual(commit.oids, ['tos/abc']);
    assert.deepStrictEqual(commit.success_oids, ['tos/abc']);
    assert.strictEqual(commit.session_key, 'sess-1');
    assert.strictEqual(commit.biz_type, 'image');
  });

  await t('buildAgentV3TaskBody：imageIds 进入 query 与 user_input.messages，prompt 不再抛图片错', () => {
    const authInfo = { userId: 'u-1', token: 'tok', devices: { deviceId: 'dev-1' } };
    const { body } = agentV3.buildAgentV3TaskBody([
      { role: 'user', content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,BB' } },
      ] },
    ], 'glm-5.3-flash', { imageIds: ['img_1', 'img_2'] }, authInfo);
    const items = JSON.parse(body.query);
    assert.strictEqual(items[0].type, 'text');
    assert.ok(items[0].data.content.includes('看图'));
    assert.deepStrictEqual(items.slice(1), [
      { type: 'image', data: { image_id: 'img_1' } },
      { type: 'image', data: { image_id: 'img_2' } },
    ]);
    assert.deepStrictEqual(body.user_input.messages.slice(1), [
      { type: 'image', image_id: 'img_1' },
      { type: 'image', image_id: 'img_2' },
    ]);
    // imageIds 与图片数量错位会破坏 [图片 #N] 与实际上行 image_id 的对齐
    assert.throws(
      () => agentV3.buildAgentV3TaskBody([
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
      ], 'glm-5.3-flash', { imageIds: ['img_1', 'img_2'] }, authInfo),
      agentV3.AgentV3ImageError,
    );
  });

  await t('llmUtilsChat：当前轮图片先上传再随 query 下发 image_id', async () => {
    const origEnsure = authStub.ensureAuth;
    const origHeaders = authStub.headersFor;
    const origHost = authStub.getApiHost;
    const origFetch = global.fetch;
    const calls = [];
    authStub.ensureAuth = async () => ({ id: 'a1', token: 'tok', userId: 'u1', edition: 'cn', _edition: 'cn', devices: { deviceId: 'd1' } });
    authStub.headersFor = () => ({ 'Content-Type': 'application/json', Authorization: 'Cloud-IDE-JWT tok' });
    authStub.getApiHost = () => 'https://mock.invalid';
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(2, 16);
    png.writeUInt32BE(3, 20);
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
    global.fetch = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/ide/v1/get_resource_upload_url')) {
        return new Response(JSON.stringify({
          data: {
            upload_hosts: ['upload.example'],
            store_infos: [{ store_uri: 'tos/abc', override_resource_id: 'img_override', auth: 'UPLOAD-AUTH' }],
            session_key: 'sess-1',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://upload.example/')) return new Response('', { status: 200 });
      if (url.endsWith('/api/ide/v1/commit_resource_upload_result')) return new Response('{"code":0}', { status: 200 });
      if (url.endsWith('/api/agent/v3/create_agent_task')) {
        return new Response('event: thought\ndata: {"thought":"OK"}\n\nevent: turn_completion\ndata: {"task_completion":true}\n\n', {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        });
      }
      throw new Error('unexpected ' + url);
    };
    try {
      const r = await client.llmUtilsChat([
        { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: dataUrl } }] },
      ], 'glm-5.3-flash', false, { maxRetries: 0 });
      assert.strictEqual(r.data.choices[0].message.content, 'OK');
      const taskCall = calls.find((c) => c.url.endsWith('/api/agent/v3/create_agent_task'));
      assert.ok(taskCall, '应请求 create_agent_task');
      const pt = JSON.parse(agentV3.decryptAgentV3Body(
        taskCall.init.body, taskCall.init.headers['x-request-pin'], taskCall.init.headers['x-requested-at'],
      ));
      const items = JSON.parse(pt.query);
      assert.deepStrictEqual(items[1], { type: 'image', data: { image_id: 'img_override' } });
      assert.ok(items[0].data.content.includes('看图'));
    } finally {
      authStub.ensureAuth = origEnsure;
      authStub.headersFor = origHeaders;
      authStub.getApiHost = origHost;
      global.fetch = origFetch;
    }
  });

  await t('flattenForAgentV3：多轮图片按上传顺序编号，未上传的历史图退回占位', () => {
    const img = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } };
    const msgs = [
      { role: 'user', content: [{ type: 'text', text: '第一张' }, img] },
      { role: 'assistant', content: '看到了' },
      { role: 'user', content: [{ type: 'text', text: '第二张' }, img] },
    ];
    const out = agentV3.flattenForAgentV3(msgs, { imageIds: ['img_1', 'img_2'] });
    assert.ok(out.prompt.includes('第一张\n[图片 #1]'), out.prompt);
    assert.ok(out.prompt.includes('第二张\n[图片 #2]'), out.prompt);
    assert.ok(!out.prompt.includes('历史图片'), '全部上传时不应出现占位');

    // 超出上限的早前图片 slots 为 null：文本退回占位，序号只数已上传的
    const partial = agentV3.flattenForAgentV3(msgs, { imageIds: [null, 'img_2'] });
    assert.ok(partial.prompt.includes('第一张\n[历史图片'), partial.prompt);
    assert.ok(partial.prompt.includes('第二张\n[图片 #1]'), partial.prompt);
  });

  await t('collectImages：按出现顺序收集所有 user 轮与 tool 轮图片（历史轮也重传）', () => {
    const img = (u) => ({ type: 'image_url', image_url: { url: u } });
    const urls = agentV3.collectImages([
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'a' }, img('u1'), img('u2')] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [img('u3')] },
      { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: '工具输出' }, img('u4')] },
    ]);
    assert.deepStrictEqual(urls, ['u1', 'u2', 'u3', 'u4']);
    // tool_result 里的图片同样进入 prompt 的 [图片 #N] 编号，顺序与 query 一致
    const flat = agentV3.flattenForAgentV3([
      { role: 'user', content: [img('u1')] },
      { role: 'tool', tool_call_id: 'c1', content: [img('u2')] },
    ], { imageIds: ['img_1', 'img_2'] });
    assert.ok(flat.prompt.includes('[图片 #1]'));
    assert.ok(flat.prompt.includes('[图片 #2]'));
  });

  await t('图片上传安全：拒绝内网 SSRF、非图片魔数、超限与畸形 commit', async () => {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(2, 16); png.writeUInt32BE(3, 20);
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
    const opts = { fetch: async () => { throw new Error('should not fetch'); }, apiHost: 'https://mock.invalid', headers: {} };
    await assert.rejects(() => agentV3.uploadImages(['http://127.0.0.1:8080/a.png'], { userId: 'u' }, opts), agentV3.AgentV3ImageError);
    await assert.rejects(() => agentV3.uploadImages(['http://localhost/a.png'], { userId: 'u' }, opts), agentV3.AgentV3ImageError);
    await assert.rejects(() => agentV3.uploadImages(['file:///etc/passwd'], { userId: 'u' }, opts), agentV3.AgentV3ImageError);
    // 魔数伪装成 PNG，实际是 SVG/HTML
    const fake = `data:image/png;base64,${Buffer.from('<svg onload=alert(1)>').toString('base64')}`;
    await assert.rejects(() => agentV3.uploadImages([fake], { userId: 'u' }, opts), /不支持的图片格式/);
    // 带参数的 data URL（n-02）
    const paramUrl = `data:image/png;charset=utf-8;base64,${png.toString('base64')}`;
    const calls = [];
    const okFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/ide/v1/get_resource_upload_url')) {
        return new Response(JSON.stringify({ data: { upload_hosts: ['upload.example'], store_infos: [{ store_uri: 'tos/x' }], session_key: 's' } }), { status: 200 });
      }
      if (url.startsWith('https://upload.example/')) return new Response('', { status: 200 });
      if (url.endsWith('/api/ide/v1/commit_resource_upload_result')) return new Response('{"code":5001,"message":"commit denied"}', { status: 200 });
      throw new Error('unexpected ' + url);
    };
    await assert.rejects(
      () => agentV3.uploadImages([paramUrl], { userId: 'u' }, { ...opts, fetch: okFetch }),
      /提交图片上传结果失败：code=5001/,
    );
    assert.strictEqual(calls.length, 3, '带参数 data URL 应完成 prep → PUT → commit 三步');
    // 远程图片响应体超限时立即中断（M-S2）
    const huge = Buffer.alloc(agentV3.IMAGE_MAX_BYTES + 1, 1);
    const hugeFetch = async (url, init) => {
      if (init && init.method === 'GET') {
        return new Response(huge, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      throw new Error('should not upload oversized image');
    };
    await assert.rejects(
      () => agentV3.uploadImages(['https://93.184.216.34/huge.png'], { userId: 'u' }, { ...opts, fetch: hugeFetch }),
      /超过 2MB 上限/,
    );
  });

  await t('llmUtilsChat：超过 5 张时只上传最近 5 张，早前图片退回占位', async () => {
    const origEnsure = authStub.ensureAuth;
    const origHeaders = authStub.headersFor;
    const origHost = authStub.getApiHost;
    const origFetch = global.fetch;
    const calls = [];
    let prepSeq = 0;
    authStub.ensureAuth = async () => ({ id: 'a1', token: 'tok', userId: 'u1', edition: 'cn', _edition: 'cn', devices: { deviceId: 'd1' } });
    authStub.headersFor = () => ({ 'Content-Type': 'application/json', Authorization: 'Cloud-IDE-JWT tok' });
    authStub.getApiHost = () => 'https://mock.invalid';
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(2, 16);
    png.writeUInt32BE(3, 20);
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
    global.fetch = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/ide/v1/get_resource_upload_url')) {
        prepSeq += 1;
        return new Response(JSON.stringify({
          data: {
            upload_hosts: ['upload.example'],
            store_infos: [{ store_uri: `tos/${prepSeq}`, override_resource_id: `img_${prepSeq}`, auth: 'UPLOAD-AUTH' }],
            session_key: 'sess-1',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://upload.example/')) return new Response('', { status: 200 });
      if (url.endsWith('/api/ide/v1/commit_resource_upload_result')) return new Response('{"code":0}', { status: 200 });
      if (url.endsWith('/api/agent/v3/create_agent_task')) {
        return new Response('event: thought\ndata: {"thought":"OK"}\n\nevent: turn_completion\ndata: {"task_completion":true}\n\n', {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        });
      }
      throw new Error('unexpected ' + url);
    };
    try {
      const images = Array.from({ length: 6 }, () => ({ type: 'image_url', image_url: { url: dataUrl } }));
      await client.llmUtilsChat([
        { role: 'user', content: [{ type: 'text', text: '六张图' }, ...images] },
      ], 'glm-5.3-flash', false, { maxRetries: 0 });
      const preps = calls.filter((c) => c.url.endsWith('/api/ide/v1/get_resource_upload_url'));
      assert.strictEqual(preps.length, 5, '只应上传 5 张（单次上限）');
      const taskCall = calls.find((c) => c.url.endsWith('/api/agent/v3/create_agent_task'));
      const pt = JSON.parse(agentV3.decryptAgentV3Body(
        taskCall.init.body, taskCall.init.headers['x-request-pin'], taskCall.init.headers['x-requested-at'],
      ));
      const items = JSON.parse(pt.query);
      assert.strictEqual(items.filter((it) => it.type === 'image').length, 5);
      assert.ok(items[0].data.content.includes('[历史图片'), items[0].data.content);
      assert.ok(items[0].data.content.includes('[图片 #5]'), items[0].data.content);
    } finally {
      authStub.ensureAuth = origEnsure;
      authStub.headersFor = origHeaders;
      authStub.getApiHost = origHost;
      global.fetch = origFetch;
    }
  });

  await t('SSE 翻译：thought 转 output、run_mcp 解包、client_ 前缀剥离、跨 chunk 分片与 done', async () => {
    const fixedSse = [
      'event: thought\ndata: {"thought":"回复","reasoning_content":"reason1"}\n',
      'event: tool_call\ndata: {"toolcall_id":"t1","tool_name":"run_mcp","arguments":{"args":{"text":"hel"},"tool_name":"client_echo"}}\n',
      'event: tool_call\ndata: {"toolcall_id":"t1","tool_name":"run_mcp","arguments":{"args":{"text":"hello"},"server_name":"client","tool_name":"client_echo"}}\n',
      'event: token_usage\ndata: {"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}\n',
      'event: turn_completion\ndata: {"finish_reason":"tool_use","task_completion":false}\n',
    ].join('\n\n');
    const translated = agentV3.translateAgentV3Stream(sseChunked(fixedSse, 23), new Set(['echo']));
    const out = await readAll(translated);
    assert.ok(out.includes('event: output'));
    const { events, terminalError } = collectLegacyEvents(out);
    assert.strictEqual(terminalError, null);
    // transform/sse.js 把同帧的 content 与 reasoning 拆成两条 text 事件下发
    assert.ok(events.some((e) => e.type === 'text' && e.content === '回复'));
    assert.ok(events.some((e) => e.type === 'text' && e.reasoning === 'reason1'));
    const toolEv = events.find((e) => e.type === 'tool_call');
    assert.ok(toolEv, '应产生 tool_call 事件');
    assert.strictEqual(toolEv.call.name, 'echo');
    assert.deepStrictEqual(JSON.parse(toolEv.call.arguments), { text: 'hello' });
    const doneEv = events.find((e) => e.type === 'done');
    assert.strictEqual(doneEv.finish_reason, 'tool_calls');
  });

  await t('SSE 翻译：上游 error 事件不补 done；空内容正常结束显式报错', async () => {
    const errStream = agentV3.translateAgentV3Stream(sseChunked('event: error\ndata: {"code":4011,"message":"access_rejected"}\n\n'), new Set());
    const errOut = await readAll(errStream);
    assert.ok(errOut.includes('event: error'));
    assert.ok(!errOut.includes('event: done'));

    const emptyStream = agentV3.translateAgentV3Stream(sseChunked('event: turn_completion\ndata: {"task_completion":true}\n\n'), new Set());
    const emptyOut = await readAll(emptyStream);
    assert.ok(emptyOut.includes('event: error'));
    assert.ok(!emptyOut.includes('event: done'));
  });

  await t('llmUtilsChat 通道分流：CN 加密打 create_agent_task，非 CN 与回退模式走 llm_utils_chat', async () => {
    const origEnsure = authStub.ensureAuth;
    const origHeaders = authStub.headersFor;
    const origHost = authStub.getApiHost;
    const origFetch = global.fetch;
    const origEnvTransport = process.env.TRAE_CHAT_TRANSPORT;
    const origCustomPath = process.env.TRAE_UPSTREAM_CHAT_PATH;
    delete process.env.TRAE_CHAT_TRANSPORT;
    delete process.env.TRAE_UPSTREAM_CHAT_PATH;

    const calls = [];
    let nextEdition = 'cn';
    authStub.ensureAuth = async () => ({ id: 'a1', token: 'tok', userId: 'u1', edition: nextEdition, _edition: nextEdition, devices: { deviceId: 'd1' } });
    authStub.headersFor = () => ({ 'Content-Type': 'application/json', Authorization: 'Cloud-IDE-JWT tok' });
    authStub.getApiHost = () => 'https://mock.invalid';
    global.fetch = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/agent/v3/create_agent_task')) {
        return new Response('event: thought\ndata: {"thought":"OK"}\n\nevent: turn_completion\ndata: {"task_completion":true}\n\n', {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response('event: output\ndata: {"response":"LEGACY"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    };
    try {
      const r1 = await client.llmUtilsChat([{ role: 'user', content: 'hi' }], 'glm-5.3-flash', false, { maxRetries: 0 });
      assert.strictEqual(r1.data.choices[0].message.content, 'OK');
      assert.ok(calls[0].url.endsWith('/api/agent/v3/create_agent_task'));
      assert.match(calls[0].init.headers['x-request-pin'], /^[0-9a-f]{16}$/);
      assert.ok(calls[0].init.headers['x-requested-at']);
      const pt = JSON.parse(agentV3.decryptAgentV3Body(
        calls[0].init.body, calls[0].init.headers['x-request-pin'], calls[0].init.headers['x-requested-at'],
      ));
      assert.strictEqual(pt.function, 'solo_agent');
      assert.strictEqual(pt.config_name, 'glm-5.3-flash');

      nextEdition = 'sg';
      const r2 = await client.llmUtilsChat([{ role: 'user', content: 'hi' }], 'glm-5.3-flash', false, { maxRetries: 0 });
      assert.strictEqual(r2.data.choices[0].message.content, 'LEGACY');
      assert.ok(calls[1].url.endsWith('/api/agent/v3/llm_utils_chat'));

      nextEdition = 'cn';
      process.env.TRAE_CHAT_TRANSPORT = 'llm_utils_chat';
      await client.llmUtilsChat([{ role: 'user', content: 'hi' }], 'glm-5.3-flash', false, { maxRetries: 0 });
      assert.ok(calls[2].url.endsWith('/api/agent/v3/llm_utils_chat'));
    } finally {
      authStub.ensureAuth = origEnsure;
      authStub.headersFor = origHeaders;
      authStub.getApiHost = origHost;
      global.fetch = origFetch;
      if (origEnvTransport === undefined) delete process.env.TRAE_CHAT_TRANSPORT; else process.env.TRAE_CHAT_TRANSPORT = origEnvTransport;
      if (origCustomPath === undefined) delete process.env.TRAE_UPSTREAM_CHAT_PATH; else process.env.TRAE_UPSTREAM_CHAT_PATH = origCustomPath;
    }
  });

  await t('buildAgentV3TaskBody：auto 映射到默认物理 config_name，显式 config_name 优先', () => {
    const authInfo = { userId: 'u-1', token: 'tok', devices: { deviceId: 'dev-1' } };
    const origEnv = process.env.TRAE_AGENT_V3_AUTO_MODEL;
    delete process.env.TRAE_AGENT_V3_AUTO_MODEL;
    try {
      const a = agentV3.buildAgentV3TaskBody([{ role: 'user', content: 'hi' }], 'auto', {}, authInfo).body;
      // 默认回退走 resolveModelOptions 规范化：小写别名映射到物理 config_name
      assert.strictEqual(a.config_name, 'DeepSeek-V4-Flash');
      assert.strictEqual(a.model_name, 'DeepSeek-V4-Flash');
      const vars = JSON.parse(a.render_context.variables);
      assert.strictEqual(vars.powered_by, 'DeepSeek-V4-Flash');

      process.env.TRAE_AGENT_V3_AUTO_MODEL = 'glm-5.3-flash';
      const b = agentV3.buildAgentV3TaskBody([{ role: 'user', content: 'hi' }], 'AUTO', {}, authInfo).body;
      assert.strictEqual(b.config_name, 'glm-5.3-flash');

      const c = agentV3.buildAgentV3TaskBody([{ role: 'user', content: 'hi' }], 'auto', { config_name: 'kimi-k3' }, authInfo).body;
      assert.strictEqual(c.config_name, 'kimi-k3');
    } finally {
      if (origEnv === undefined) delete process.env.TRAE_AGENT_V3_AUTO_MODEL; else process.env.TRAE_AGENT_V3_AUTO_MODEL = origEnv;
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
