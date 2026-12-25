'use strict';
/**
 * test/security.test.js——安全边界回归测试（真实起服务 + HTTP 断言）。
 * 运行：node src/test/security.test.js
 *
 * 覆盖：
 *   M-S2  运维子路由（/v1/models/status|refresh|detail）只认管理鉴权，转发密钥被拒
 *   M-S1  首登 setup 端点拒绝跨源浏览器请求，同源与 CLI 调用仍可用
 *   M-S3  CSP 与安全响应头：面板文档带 CSP，/v1 转发响应不带
 *   M-S4  resources 资源 ACL 在 /v1/messages 与 /v1/responses 上生效
 *
 * 与 unit.test.js 一致，必须在 require 业务模块前隔离 WORKSPACE_DIR，
 * 否则会污染真实账号库。
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const assert = require('assert');

const WS = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-security-'));
process.env.WORKSPACE_DIR = WS;
process.env.TRAE_API_ENCRYPT_KEY = 'b'.repeat(64);
process.env.API_KEY = 'security-test-api-key';
process.env.ADMIN_KEY = 'security-test-admin-key';
process.env.PORT = String(19000 + (process.pid % 1000));
process.env.HOST = '127.0.0.1';
process.env.SCHEDULER_ENABLED = 'false';
// 请求体上限压到 1MB：M-S5 用 2MB 请求验证「本机拒收」的状态码与文案，
// 不必真的构造 10MB 载荷。上限本身由 MAX_REQUEST_BODY_MB 决定（可配）。
process.env.MAX_REQUEST_BODY_MB = '1';
require('./isolation-guard')('security');

const app = require('../index.js');
const apiKeys = require('../credentials/api-keys');
const { canUseModel } = require('../middleware/model-access');

const BASE = `http://127.0.0.1:${process.env.PORT}`;

let pass = 0;
let fail = 0;

function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}  ${detail || ''}`); }
}

function req(method, p, { token, origin, ctype, body, limit } = {}) {
  return new Promise((resolve) => {
    const data = body != null ? JSON.stringify(body) : null;
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (origin) headers.Origin = origin;
    if (ctype) headers['Content-Type'] = ctype;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const r = http.request(BASE + p, { method, headers }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf.slice(0, limit || 200) }));
    });
    r.on('error', (e) => resolve({ status: 0, headers: {}, body: e.message }));
    if (data) r.write(data);
    r.end();
  });
}

async function run() {
  const access = apiKeys.createKey({ label: 'sec-access', kind: 'access', platform: 'trae' });
  const login = apiKeys.createKey({ label: 'sec-login', kind: 'login' });

  // M-S2：运维子路由只认管理鉴权
  let r = await req('GET', '/v1/models/status', { token: access.key });
  check('M-S2 转发密钥 GET /v1/models/status 被拒', r.status === 401 || r.status === 403, `-> ${r.status}`);

  r = await req('POST', '/v1/models/refresh', { token: access.key });
  check('M-S2 转发密钥 POST /v1/models/refresh 被拒', r.status === 401 || r.status === 403, `-> ${r.status}`);

  r = await req('DELETE', '/v1/models/status?model=x', { token: access.key });
  check('M-S2 转发密钥 DELETE /v1/models/status 被拒', r.status === 401 || r.status === 403, `-> ${r.status}`);

  r = await req('GET', '/v1/models/detail', { token: access.key });
  check('M-S2 转发密钥 GET /v1/models/detail 被拒', r.status === 401 || r.status === 403, `-> ${r.status}`);

  r = await req('GET', '/v1/models/status', { token: login.key });
  check('M-S2 管理密钥仍可访问 /v1/models/status', r.status === 200, `-> ${r.status}`);

  r = await req('GET', '/v1/models', { token: access.key });
  check('M-S2 转发面 GET /v1/models 仍可用（双面语义保留）', r.status === 200, `-> ${r.status}`);

  // M-S1：首登端点跨源闸门
  for (const k of apiKeys.listKeys({ kind: 'login' })) apiKeys.deleteKey(k.id);
  check('前置：库内 login key 已清空', apiKeys.hasLoginKey() === false, '');

  r = await req('POST', '/v1/api-keys/setup/login-key', { origin: 'https://evil.example', ctype: 'text/plain', body: { label: 'evil' } });
  check('M-S1 跨源 setup 写入被拒', r.status === 403, `-> ${r.status} ${r.body.slice(0, 80)}`);

  r = await req('POST', '/v1/api-keys/setup/login-key', { origin: BASE, ctype: 'application/json', body: { label: 'ok' } });
  check('M-S1 同源 setup 仍可创建首把密钥', r.status === 201, `-> ${r.status}`);

  r = await req('POST', '/v1/api-keys/setup/login-key', { ctype: 'application/json', body: { label: 'cli' } });
  check('M-S1 无 Origin（CLI）在已有 key 时返回 403 而非 origin 拒绝', r.status === 403 && /登录密钥已存在/.test(r.body), `-> ${r.status}`);

  // CSP 与安全响应头
  r = await req('GET', '/health', {});
  check('M-S3 X-Content-Type-Options', r.headers['x-content-type-options'] === 'nosniff', r.headers['x-content-type-options']);
  check('M-S3 X-Frame-Options', r.headers['x-frame-options'] === 'DENY', r.headers['x-frame-options']);

  r = await req('GET', '/', {});
  check('M-S3 面板响应带 CSP', /default-src 'self'/.test(String(r.headers['content-security-policy'])), String(r.headers['content-security-policy']).slice(0, 60));

  r = await req('GET', '/v1/models/status', { token: login.key });
  check('M-S3 /v1 响应不带 CSP（避免干扰客户端）', r.headers['content-security-policy'] === undefined, String(r.headers['content-security-policy']));

  // M-S4：resources 资源 ACL
  const restricted = { platform: 'all', scopes: ['models:invoke'], resources: ['model:trae/glm-*'] };
  check('M-S4 通用密钥 resources 命中', canUseModel('all', 'glm-5', restricted).ok === true, JSON.stringify(canUseModel('all', 'glm-5', restricted)));
  check('M-S4 通用密钥 resources 拒绝', canUseModel('all', 'deepseek-v4-pro', restricted).ok === false, JSON.stringify(canUseModel('all', 'deepseek-v4-pro', restricted)));
  check('M-S4 不传 authKey 时 ACL 被跳过（对照，说明补参是必要前提）', canUseModel('all', 'deepseek-v4-pro').ok === true, '');

  const restrictedKey = apiKeys.createKey({ label: 'sec-restricted', kind: 'access', platform: 'all', resources: ['model:trae/glm-*'], scopes: ['models:invoke'] });
  r = await req('POST', '/v1/messages', { token: restrictedKey.key, ctype: 'application/json', body: { model: 'deepseek-v4-pro', messages: [{ role: 'user', content: 'hi' }] } });
  check('M-S4 /v1/messages 受限模型被 403', r.status === 403, `-> ${r.status} ${r.body.slice(0, 90)}`);

  r = await req('POST', '/v1/responses', { token: restrictedKey.key, ctype: 'application/json', body: { model: 'deepseek-v4-pro', input: 'hi', stream: false } });
  check('M-S4 /v1/responses 受限模型被 403', r.status === 403, `-> ${r.status} ${r.body.slice(0, 90)}`);

  // M-S5：平台密钥 resources ACL（此前 trae/workbuddy 分支不校验 resources）
  // 纯函数层：trae 密钥 + 受限 resources，命中放行，越界拒绝。
  // 选型说明：拒绝用例必须用 Trae 专属模型（在 model-config.json 内、且不在 WB_MODELS
  // 中），否则先被 isWorkBuddyOnlyModel 的 platform_mismatch 拒绝，测不到资源 ACL。
  const traeRestricted = { platform: 'trae', scopes: ['models:invoke'], resources: ['model:trae/glm-*'] };
  check('M-S5 trae 密钥 resources 命中', canUseModel('trae', 'glm-5', traeRestricted).ok === true, JSON.stringify(canUseModel('trae', 'glm-5', traeRestricted)));
  check('M-S5 trae 密钥 resources 拒绝（doubao-1-6 非 WB 专属）', canUseModel('trae', 'doubao-1-6', traeRestricted).ok === false, JSON.stringify(canUseModel('trae', 'doubao-1-6', traeRestricted)));
  // workbuddy 密钥调裸模型 ID：资源路径必须映射为 model:workbuddy/<id>（而非 model:trae/<id>）
  const wbRestricted = { platform: 'workbuddy', scopes: ['models:invoke'], resources: ['model:workbuddy/glm-5.3'] };
  check('M-S5 wb 密钥 resources 命中（裸 ID 映射 workbuddy 平台）', canUseModel('workbuddy', 'glm-5.3', wbRestricted).ok === true, JSON.stringify(canUseModel('workbuddy', 'glm-5.3', wbRestricted)));
  check('M-S5 wb 密钥 resources 拒绝', canUseModel('workbuddy', 'other-wb-model', wbRestricted).ok === false, JSON.stringify(canUseModel('workbuddy', 'other-wb-model', wbRestricted)));
  // 默认 resources（平台通配）不受影响：存量密钥行为不变
  const traeDefault = { platform: 'trae', scopes: ['models:invoke'], resources: ['model:trae/*'] };
  check('M-S5 trae 默认通配 resources 放行', canUseModel('trae', 'doubao-1-6', traeDefault).ok === true, JSON.stringify(canUseModel('trae', 'doubao-1-6', traeDefault)));
  // HTTP 层：创建受限 trae 密钥走真实端点验证 403（模型选型同上）
  const traeRestrictedKey = apiKeys.createKey({ label: 'sec-trae-restricted', kind: 'access', platform: 'trae', resources: ['model:trae/glm-*'], scopes: ['models:invoke'] });
  r = await req('POST', '/v1/chat/completions', { token: traeRestrictedKey.key, ctype: 'application/json', body: { model: 'doubao-1-6', messages: [{ role: 'user', content: 'hi' }] } });
  check('M-S5 /v1/chat/completions trae 受限模型被 403', r.status === 403, `-> ${r.status} ${r.body.slice(0, 90)}`);
  // 不传 authKey 的对照：说明 ACL 依赖路由层补参（与 M-S4 对照用例同口径）
  check('M-S5 不传 authKey 时平台 ACL 被跳过（对照）', canUseModel('trae', 'doubao-1-6').ok === true, '');

  // M-S6：本机拒收的请求体必须回 4xx + 可行动文案，不得渲染成 500「上游暂时不可用」
  //
  // 现场（2026-11-22 03:06）：客户端一轮带 5 张 2550×1243 截图，base64 后约 8.9MB，
  // 加 JSON 转义刚过 express.json 的 10MiB 上限。body-parser 抛 413，但全局错误
  // 处理器把状态强制改成 500，于是「本机拒收」被客户端读成「上游风控」，
  // 而 traffic.jsonl 里连一行记录都没有（handler 在路由之前就返回了）。
  const raw = (method, p, rawBody, ctype = 'application/json') => new Promise((resolve) => {
    const headers = { 'Content-Type': ctype, 'Content-Length': Buffer.byteLength(rawBody) };
    const r = http.request(BASE + p, { method, headers }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    r.on('error', (e) => resolve({ status: 0, headers: {}, body: e.message }));
    r.write(rawBody);
    r.end();
  });

  const oversize = JSON.stringify({ model: 'glm-5', messages: [{ role: 'user', content: 'a'.repeat(2 * 1024 * 1024) }] });
  r = await raw('POST', '/v1/chat/completions', oversize);
  check('M-S6 超上限请求体回 413（不再伪装成上游 500）', r.status === 413, `-> ${r.status} ${r.body.slice(0, 120)}`);
  {
    let j = null;
    try { j = JSON.parse(r.body); } catch { /* 保留原文 */ }
    check('M-S6 413 带可行动文案与结构化字段',
      j?.error?.code === 'REQUEST_BODY_TOO_LARGE'
      && /本机网关上限/.test(j?.error?.message || '')
      && typeof j?.error?.limitBytes === 'number',
      r.body.slice(0, 200));
    check('M-S6 413 文案明确「未发往上游」，避免被误判成风控', /未发往任何上游/.test(j?.error?.message || ''), r.body.slice(0, 200));
  }

  r = await raw('POST', '/v1/chat/completions', '{bad json');
  check('M-S6 非法 JSON 回 400 且带 INVALID_JSON_BODY', r.status === 400 && /INVALID_JSON_BODY/.test(r.body), `-> ${r.status} ${r.body.slice(0, 120)}`);

  r = await raw('POST', '/v1/chat/completions', JSON.stringify({ model: 'glm-5', messages: [] }), 'application/json; charset=gbk');
  check('M-S6 不支持的 charset 回 415（不再伪装成上游 500）', r.status === 415, `-> ${r.status} ${r.body.slice(0, 120)}`);

  // K-1：管理权限与转发权限分离
  // env API_KEY 在启动时已被 bootstrapFromEnv 写入库内 access key（引导种子的设计角色），
  // 因此转发面 /v1/models 返回 200 是正确行为；权限分离的判定点是管理面被拒。
  r = await req('GET', '/v1/models', { token: process.env.API_KEY });
  check('K-1 env API_KEY（已引导为 access key）转发面可用', r.status === 200, `-> ${r.status}`);

  r = await req('GET', '/v1/credentials', { token: process.env.API_KEY });
  check('K-1 env API_KEY 访问管理面被拒（不再跨界）', r.status === 401, `-> ${r.status}`);

  r = await req('GET', '/v1/credentials', { token: process.env.ADMIN_KEY });
  check('K-1 env ADMIN_KEY 管理面可用', r.status === 200, `-> ${r.status}`);

  r = await req('GET', '/v1/models', { token: process.env.ADMIN_KEY });
  check('K-1 env ADMIN_KEY 管理视图 /v1/models 可用', r.status === 200, `-> ${r.status}`);

  // K-2：/v1/models 对访问密钥强制 models:read scope
  // 库内密钥在启动迁移后均含 models:read；直接改库构造一个显式剔除该 scope 的密钥验证 403。
  const noRead = apiKeys.createKey({ label: 'sec-no-read', kind: 'access', platform: 'trae', scopes: ['models:invoke'] });
  const { db } = require('../credentials/db');
  db().prepare("UPDATE api_keys SET scopes = ? WHERE id = ?").run(JSON.stringify(['models:invoke']), noRead.id);
  r = await req('GET', '/v1/models', { token: noRead.key });
  check('K-2 缺 models:read 的访问密钥被 403', r.status === 403, `-> ${r.status} ${r.body.slice(0, 80)}`);

  // 迁移函数幂等补齐
  const patched = apiKeys.ensureModelsReadScope();
  check('K-2 ensureModelsReadScope 补齐缺失密钥', patched.includes(noRead.id), JSON.stringify(patched));
  r = await req('GET', '/v1/models', { token: noRead.key });
  check('K-2 迁移后同一密钥恢复 200', r.status === 200, `-> ${r.status}`);

  // K-4：reveal 高危操作写入审计（M-S1 已删除库内 login key，此处补建管理凭据）
  const loginK4 = apiKeys.createKey({ label: 'sec-login-k4', kind: 'login' });
  r = await req('GET', `/v1/api-keys/${noRead.id}/reveal`, { token: loginK4.key });
  check('K-4 reveal 返回明文', r.status === 200, `-> ${r.status}`);
  const auditRows = require('../log/audit').query({ action: 'key.reveal', limit: 5 });
  check('K-4 reveal 审计已记录', auditRows.some((x) => x.resource === `key:${noRead.id}`), '');
  apiKeys.deleteKey(loginK4.id);
  apiKeys.deleteKey(noRead.id);

  // E1：虚拟模型守门返回 400 且原样带出 error.code=context_length_exceeded
  // 端到端验证客户端可按 .env.example 承诺的结构化 code 识别超限，
  // 而非匹配错误文案（后端改文案即失效的脆弱契约）。
  // M-S1 段落已删除库内 login key，此处用 trae 平台 access key：
  // 虚拟模型对平台密钥不整单拒绝（model-access.js:48-59），守门在候选排序前触发。
  const mrStore = require('../model-router/store');
  mrStore.upsertVirtual('vm/sec-guard', {
    strategy: 'priority',
    contextWindow: 1000,
    candidates: [{ id: 'g', provider: 'trae', model: 'glm-5.3', priority: 1 }],
  });
  r = await req('POST', '/v1/chat/completions', {
    token: access.key,
    ctype: 'application/json',
    body: { model: 'vm/sec-guard', stream: false, messages: [{ role: 'user', content: 'x'.repeat(12000) }] },
    limit: 2000,
  });
  let guardCode = null;
  try { guardCode = JSON.parse(r.body).error.code; } catch { /* 非 JSON 忽略 */ }
  check('E1 守门超限返回 400', r.status === 400, `-> ${r.status} ${r.body.slice(0, 90)}`);
  check('E1 守门 400 带 error.code=context_length_exceeded', guardCode === 'context_length_exceeded', `-> ${guardCode}`);
  mrStore.removeVirtual('vm/sec-guard');

  // E3：候选开关端点不得因候选 id 含斜杠而落到转发面鉴权
  // 候选 id 形如 `workbuddy/wb/hy3`。若放进路径段，即便经 encodeURIComponent 编成
  // %2F，Express 解码后仍按分隔符切分，管理面路由未命中，落到转发面
  // authenticate，返回 401「Invalid access key」，面板会误判为登录失效并退出登录。
  // 这里锁定：走查询参数的端点对含斜杠 id 返回 2xx，旧形态返回可读 404（非 401）。
  // 复用本文件已注入的 env ADMIN_KEY（等同管理面登录密钥）。
  const adminToken = process.env.ADMIN_KEY;
  mrStore.upsertVirtual('vm/sec-slash', {
    auto: true,
    sort: 'rate',
    rotateTopN: 2,
    candidates: [
      { id: 'workbuddy/wb/hy3', provider: 'workbuddy', model: 'wb/hy3', priority: 1, rate: 0 },
      { id: 'trae/glm-5.3', provider: 'trae', model: 'glm-5.3', priority: 2, rate: 0.78 },
    ],
  });
  const vmSeg = encodeURIComponent('vm/sec-slash');
  const candQ = encodeURIComponent('workbuddy/wb/hy3');
  r = await req('PATCH', `/v1/admin/model-router/virtual/${vmSeg}/candidate?candidateId=${candQ}`, {
    token: adminToken,
    ctype: 'application/json',
    body: { enabled: false },
  });
  check('E3 含斜杠候选 id 的开关请求不返回 401', r.status !== 401, `-> ${r.status} ${r.body.slice(0, 90)}`);
  check('E3 含斜杠候选 id 的开关请求成功', r.status === 200, `-> ${r.status} ${r.body.slice(0, 90)}`);
  const afterSlash = mrStore.getVirtual('vm/sec-slash').candidates[0];
  check('E3 候选 enabled 已真实落库', afterSlash.enabled === false, `-> enabled=${afterSlash.enabled}`);

  // 旧路径形态：必须返回可读的 404，而不是掉进转发面变成 401
  r = await req('PATCH', `/v1/admin/model-router/virtual/${vmSeg}/candidates/${candQ}`, {
    token: adminToken,
    ctype: 'application/json',
    body: { enabled: true },
  });
  check('E3 旧候选路径返回 404 而非 401', r.status === 404, `-> ${r.status} ${r.body.slice(0, 90)}`);
  mrStore.removeVirtual('vm/sec-slash');

  // ── 2026-11-07 事故回归：密钥指向的单个物理模型全部 403，只剩聚合虚拟模型可用 ──
  // 两个叠加根因（修复分别落在 credentials/api-keys.js 与 models/platform-ownership.js）：
  //   R1. 旧 ensureModelsReadScope 把 scopes=NULL 的历史密钥写成 ["models:read"]，
  //       单模型调用缺 models:invoke → 403 scope_missing（type=auth_error，
  //       客户端显示成「API 密钥失效」）；虚拟分支不校验 scope，故聚合模型正常。
  //   R2. WB 独有判定只看静态 WB_MODELS 名单，glm-5.3 / minimax-m3 等两平台同名
  //       的模型被误判 platform_mismatch → 403（同样只剩虚拟模型能走通）。
  const { db: dbHandle } = require('../credentials/db');
  const legacy = apiKeys.createKey({ label: 'sec-legacy-null-scopes', kind: 'access', platform: 'trae' });
  dbHandle().prepare('UPDATE api_keys SET scopes = NULL WHERE id = ?').run(legacy.id);
  const rePatched = apiKeys.ensureModelsReadScope();
  check('R1 NULL scopes 迁移按平台默认物化（含 invoke）', rePatched.includes(legacy.id), JSON.stringify(rePatched));
  const legacyAfter = apiKeys.verifyAccessKey(legacy.key);
  check('R1 迁移后密钥具备 models:invoke', (legacyAfter.scopes || []).includes('models:invoke'), JSON.stringify(legacyAfter && legacyAfter.scopes));
  // 坏行形态（上一版迁移写出的 ["models:read"]）由 ensureInvokeScope 修复
  const broken = apiKeys.createKey({ label: 'sec-broken-read-only', kind: 'access', platform: 'workbuddy' });
  dbHandle().prepare('UPDATE api_keys SET scopes = ? WHERE id = ?').run(JSON.stringify(['models:read']), broken.id);
  const repaired = apiKeys.ensureInvokeScope();
  check('R1 只读 scope 坏行被修复为可用密钥', repaired.some((x) => x.id === broken.id), JSON.stringify(repaired.map((x) => x.id)));
  const brokenAfter = apiKeys.verifyAccessKey(broken.key);
  check('R1 修复后 wb 密钥可调用 wb/glm-5.3', canUseModel(brokenAfter.platform, 'wb/glm-5.3', brokenAfter).ok === true, JSON.stringify(canUseModel(brokenAfter.platform, 'wb/glm-5.3', brokenAfter)));
  apiKeys.deleteKey(legacy.id);
  apiKeys.deleteKey(broken.id);

  // R2：平台归属判定（platform-ownership 事实源）——两平台同名的模型不再被误判
  const ownership = require('../models/platform-ownership');
  ownership._resetForTest();
  // 写一份临时状态：目录快照 + 实测结论，模拟「修复脚本跑过一轮」后的现场
  const osMod = require('os');
  const WS_OWNERSHIP = path.join(WS, '.trae-api', 'model-ownership.json');
  fs.mkdirSync(path.dirname(WS_OWNERSHIP), { recursive: true });
  fs.writeFileSync(WS_OWNERSHIP, JSON.stringify({
    version: 2,
    trae: { at: Date.now(), ids: ['glm-5.3', 'minimax-m3', 'doubao-1-6', 'step-5-preview'], source: 'upstream-full-catalog' },
    workbuddy: { at: Date.now(), ids: ['glm-5.3', 'hy3', 'hunyuan-chat', 'kimi-k2.6'], source: 'test' },
    probes: {
      'glm-5.3': { at: Date.now(), ok: true, platform: 'trae' },
      hy3: { at: Date.now(), ok: false, platform: 'trae', note: "We're sorry, the param is invalid." },
    },
  }));
  ownership._resetForTest();
  check('R2 glm-5.3 两平台同名 → 非 WB 独有', ownership.isWorkBuddyExclusive('glm-5.3') === false, JSON.stringify(ownership.explain('glm-5.3')));
  check('R2 hy3 只有 WB（且 Trae 实测失败）→ WB 独有', ownership.isWorkBuddyExclusive('hy3') === true, JSON.stringify(ownership.explain('hy3')));
  check('R2 hunyuan-chat 只有 WB → WB 独有', ownership.isWorkBuddyExclusive('hunyuan-chat') === true, JSON.stringify(ownership.explain('hunyuan-chat')));
  const traeKeyForR2 = apiKeys.createKey({ label: 'sec-r2-trae', kind: 'access', platform: 'trae' });
  check('R2 trae 密钥调 glm-5.3 放行（此前被误判 403）', canUseModel('trae', 'glm-5.3', traeKeyForR2).ok === true, JSON.stringify(canUseModel('trae', 'glm-5.3', traeKeyForR2)));
  check('R2 trae 密钥调 hy3 仍拒绝（真 WB 独有）', canUseModel('trae', 'hy3', traeKeyForR2).ok === false, JSON.stringify(canUseModel('trae', 'hy3', traeKeyForR2)));
  check('R2 通用密钥 glm-5.3 分派给 trae（此前白占 WB 配额）', require('../middleware/model-access').platformOfModel('glm-5.3') === 'trae', '');
  check('R2 通用密钥 hy3 分派给 workbuddy', require('../middleware/model-access').platformOfModel('hy3') === 'workbuddy', '');
  check('R2 @max 档位后缀不改变归属', ownership.isWorkBuddyExclusive('glm-5.3@max') === false && ownership.ownerPlatformOf('step-5-preview@max') === 'trae', JSON.stringify(ownership.explain('glm-5.3@max')));
  apiKeys.deleteKey(traeKeyForR2.id);

  // ── /v1/models 平台隔离与 ?platform= 边界 ──
  const traePlatKey = apiKeys.createKey({ label: 'sec-plat-trae', kind: 'access', platform: 'trae' });
  const wbPlatKey = apiKeys.createKey({ label: 'sec-plat-wb', kind: 'access', platform: 'workbuddy' });
  const allPlatKey = apiKeys.createKey({ label: 'sec-plat-all', kind: 'access', platform: 'all' });
  try {
    const parseList = (r) => { try { return JSON.parse(r.body); } catch { return null; } };
    r = await req('GET', '/v1/models', { token: traePlatKey.key, limit: 500000 });
    let j = parseList(r);
    check('PLAT-1 trae 密钥 /v1/models 返回 platform=trae 且全为 Trae/自定义模型',
      r.status === 200 && j && j.platform === 'trae' && Array.isArray(j.data)
      && j.data.every((m) => m.virtual || m.owned_by === 'trae' || m.owned_by === 'user')
      && j.data.every((m) => !String(m.id).startsWith('wb/')),
      r.body.slice(0, 200));

    r = await req('GET', '/v1/models?platform=workbuddy', { token: traePlatKey.key, limit: 500000 });
    j = parseList(r);
    check('PLAT-2 trae 密钥带 ?platform=workbuddy 不得越界（仍只回 trae）',
      r.status === 200 && j && j.platform === 'trae'
      && j.data.every((m) => m.virtual || m.owned_by === 'trae' || m.owned_by === 'user'),
      r.body.slice(0, 200));

    r = await req('GET', '/v1/models?platform=garbage', { token: traePlatKey.key, limit: 500000 });
    j = parseList(r);
    check('PLAT-3 trae 密钥带非法 ?platform=garbage 不得回退成全量混合列表',
      r.status === 200 && j && j.platform === 'trae'
      && j.data.every((m) => m.virtual || m.owned_by === 'trae' || m.owned_by === 'user'),
      r.body.slice(0, 200));

    r = await req('GET', '/v1/models?platform=trae', { token: wbPlatKey.key, limit: 500000 });
    j = parseList(r);
    check('PLAT-4 wb 密钥带 ?platform=trae 仍只回 workbuddy 模型',
      r.status === 200 && j && j.platform === 'workbuddy'
      && j.data.every((m) => m.virtual || m.owned_by === 'workbuddy'),
      r.body.slice(0, 200));

    r = await req('GET', '/v1/models?platform=workbuddy', { token: allPlatKey.key, limit: 500000 });
    j = parseList(r);
    check('PLAT-5 通用密钥 ?platform=workbuddy 生效且虚拟模型不混入纯 Trae 虚拟模型',
      r.status === 200 && j && j.platform === 'workbuddy'
      && j.data.every((m) => m.virtual || m.owned_by === 'workbuddy'),
      r.body.slice(0, 200));

    // Qoder 端点显式准入：平台密钥不得用非 Qoder 名单模型（如 doubao-1-6）或 auto 绕过
    r = await req('POST', '/v1/qoder/chat/completions', {
      token: traePlatKey.key, ctype: 'application/json', limit: 2000,
      body: { model: 'doubao-1-6', messages: [{ role: 'user', content: 'hi' }] },
    });
    check('PLAT-6 trae 密钥调 Qoder 端点非 Qoder 模型仍 403 MODEL_ACCESS_DENIED',
      r.status === 403 && r.body.includes('MODEL_ACCESS_DENIED'), `-> ${r.status} ${r.body.slice(0, 120)}`);

    r = await req('POST', '/v1/qoder/chat/completions', {
      token: wbPlatKey.key, ctype: 'application/json', limit: 2000,
      body: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
    });
    check('PLAT-7 wb 密钥调 Qoder 端点 auto 仍 403 MODEL_ACCESS_DENIED',
      r.status === 403 && r.body.includes('MODEL_ACCESS_DENIED'), `-> ${r.status} ${r.body.slice(0, 120)}`);

    // /v1/chat/completions 的 auto 不再被当成 Qoder 模型整单 403
    r = await req('POST', '/v1/chat/completions', {
      token: traePlatKey.key, ctype: 'application/json', limit: 2000,
      body: { model: 'auto', messages: [{ role: 'user', content: 'hi' }], stream: false },
    });
    check('PLAT-8 /v1/chat/completions 的 model=auto 不再因 Qoder 误判返回 403',
      r.status !== 403, `-> ${r.status} ${r.body.slice(0, 120)}`);
  } finally {
    apiKeys.deleteKey(traePlatKey.id);
    apiKeys.deleteKey(wbPlatKey.id);
    apiKeys.deleteKey(allPlatKey.id);
  }
}

// app.listen 在 require 时已发起，等端口就绪后再断言
setTimeout(async () => {
  try {
    await run();
  } catch (e) {
    fail++;
    console.error(`FAIL  用例执行异常: ${e.stack || e.message}`);
  }
  console.log(`\n${pass} passed${fail ? `, ${fail} failed` : ''}`);
  process.exit(fail ? 1 : 0);
}, 1200);

module.exports = app;
