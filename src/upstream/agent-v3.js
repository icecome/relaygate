'use strict';
/**
 * upstream/agent-v3.js — Trae CN agent-v3 加密对话通道适配器。
 *
 * 背景：Trae CN 3.4.42+ 官方主对话从明文 llm_utils_chat 切到
 * POST /api/agent/v3/create_agent_task（function=solo_agent + masticate AES-256-GCM
 * 加密 body + x-request-pin / x-requested-at 头）。明文打 llm_utils_chat 会被
 * 网关前置拒绝：403 {"code":4011,"message":"access_rejected [U002]"}。
 *
 * 输出：把上游 agent-v3 SSE 翻译成旧 llm_utils_chat 的命名事件
 * （output / token_usage / done / error），从而复用 transform/sse.js、
 * 非流式聚合和全部路由层解析逻辑，不改动下游接口。
 */
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const { getAppVersion, getIdeVersion } = require('../lib/version-defaults');

const AGENT_V3_PATH = '/api/agent/v3/create_agent_task';
const UPLOAD_PATH = '/api/ide/v1/get_resource_upload_url';
const COMMIT_PATH = '/api/ide/v1/commit_resource_upload_result';
const DEFAULT_BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955';
const HISTORICAL_IMAGE_PLACEHOLDER = '[历史图片（本轮未随请求附上）]';
const SYSTEM_ROLES = new Set(['system', 'developer']);
const IMAGE_PART_TYPES = new Set(['image_url', 'image', 'input_image']);
// 官方客户端（ai-modules-chat / solo-lite）单轮最多 5 张；图片上传前会压到 ≤ 1MB，
// 校验上限 20MB。网关不做压缩，单张取 2MB 保守上限：5 张 base64 后约 13.4MB，
// 仍落在默认 16MiB 请求体上限内（5MB/张会到 33MB，入口先被 413 拒收）。
const IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const IMAGE_MAX_COUNT = 5;
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

class AgentV3UnsupportedImageError extends Error {
  constructor() {
    super('agent-v3 本轮图片缺少上传结果（需先经 uploadImages 上传并传 imageIds）');
    this.name = 'AgentV3UnsupportedImageError';
    this.status = 400;
  }
}

class AgentV3ImageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AgentV3ImageError';
    this.status = 400;
  }
}

function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(v) {
  return v == null ? '' : String(v);
}

function textValue(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    if (typeof v.content === 'string') return v.content;
  }
  return str(v);
}

function baseKey() {
  const hex = process.env.TRAE_AGENT_V3_BASE_KEY || process.env.TRAE_BASE_KEY || DEFAULT_BASE_KEY_HEX;
  const buf = Buffer.from(hex, 'hex');
  if (buf.length !== 32) throw new Error('TRAE_AGENT_V3_BASE_KEY must be 32-byte hex');
  return buf;
}

/**
 * masticate 加密：key = baseKey 前 8 字节 XOR salt；AES-256-GCM(nonce, AAD=requestedAt)；
 * 密文载体 = base64(nonce || ciphertext || tag16)，pin = salt 的 16 位 hex。
 */
function encryptAgentV3Body(plaintext) {
  const salt = crypto.randomBytes(8);
  const nonce = crypto.randomBytes(12);
  const requestedAt = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(baseKey());
  for (let i = 0; i < 8; i++) key[i] ^= salt[i];
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(requestedAt, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    body: Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64'),
    pin: salt.toString('hex'),
    requestedAt,
    requestedAtMs: String(Date.now()),
  };
}

function decryptAgentV3Body(bodyBase64, pin, requestedAt) {
  const salt = Buffer.from(String(pin || ''), 'hex');
  const key = Buffer.from(baseKey());
  for (let i = 0; i < 8 && i < salt.length; i++) key[i] ^= salt[i];
  const blob = Buffer.from(String(bodyBase64 || ''), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
  decipher.setAAD(Buffer.from(String(requestedAt), 'utf8'));
  decipher.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([decipher.update(blob.subarray(12, blob.length - 16)), decipher.final()]).toString('utf8');
}

let _crc32Table = null;
function crc32Hex(buf) {
  if (!_crc32Table) {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    _crc32Table = t;
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = _crc32Table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ((c ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

function parseDataUrl(url) {
  // 兼容 data:image/png;charset=utf-8;base64,... 这类带参数的 data URL。
  const m = /^data:([^,]*),(.*)$/s.exec(url);
  if (!m) return null;
  const meta = m[1].split(';');
  const mime = (meta[0] || 'image/png').trim().toLowerCase() || 'image/png';
  const isBase64 = meta.slice(1).some((x) => x.trim().toLowerCase() === 'base64');
  let data;
  try {
    data = isBase64 ? Buffer.from(m[2], 'base64') : Buffer.from(decodeURIComponent(m[2]), 'utf8');
  } catch {
    throw new AgentV3ImageError('data URL 编码非法');
  }
  return { mime, data };
}

/** 按魔数识别图片类型；只接受官方客户端白名单内的格式。 */
function sniffImageMime(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6) {
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

/** 拒绝回环/私网/链路本地/未指定地址，防 SSRF。 */
function isPrivateIp(addr) {
  const ip = String(addr || '').toLowerCase();
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    if (p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const v = ip.replace(/^\[|\]$/g, '');
    if (v === '::' || v === '::1') return true;
    if (v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (m) return isPrivateIp(m[1]);
    return false;
  }
  return true;
}

function isPrivateHostname(host) {
  const h = String(host || '').toLowerCase();
  return !h || h === 'localhost' || h.endsWith('.localhost') || h === 'ip6-localhost';
}

async function assertSafeImageUrl(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { throw new AgentV3ImageError('图片地址不是合法 URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new AgentV3ImageError('图片只支持 data URL 或 http(s) 链接');
  }
  if (u.username || u.password) throw new AgentV3ImageError('图片地址不允许携带凭据');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isPrivateHostname(host)) throw new AgentV3ImageError('图片地址不允许指向本机或内网');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new AgentV3ImageError('图片地址不允许指向本机或内网');
    return;
  }
  let addrs;
  try { addrs = await dns.promises.lookup(host, { all: true }); } catch {
    throw new AgentV3ImageError(`图片域名解析失败：${host}`);
  }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
    throw new AgentV3ImageError('图片地址解析到内网或保留地址');
  }
}

/** 读取响应体并在超限时立即中断，避免远程大图把内存打满。 */
async function readLimitedBody(resp, maxBytes) {
  const cl = resp.headers.get('content-length');
  if (cl != null && Number.isFinite(Number(cl)) && Number(cl) > maxBytes) {
    throw new AgentV3ImageError(`图片超过 ${maxBytes / 1024 / 1024}MB 上限`);
  }
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > maxBytes) throw new AgentV3ImageError(`图片超过 ${maxBytes / 1024 / 1024}MB 上限`);
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new AgentV3ImageError(`图片超过 ${maxBytes / 1024 / 1024}MB 上限`);
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
  }
  return Buffer.concat(chunks);
}

async function fetchOrImageError(fetchImpl, url, init, label) {
  try {
    return await fetchImpl(url, init);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    throw new AgentV3ImageError(`${label}：${msg}`);
  }
}

/** 只读 PNG / JPEG 的宽高；其余格式返回 null（上游允许不带 scale_param）。 */
function imageSizeOf(buf) {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
  }
  if (buf.length >= 10) {
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
  }
  if (buf.length >= 30 && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    const fourcc = buf.subarray(12, 16).toString('ascii');
    if (fourcc === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (fourcc === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (fourcc === 'VP8L' && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

async function loadImageBytes(url, fetchImpl) {
  const s = str(url).trim();
  if (!s) throw new AgentV3ImageError('图片地址为空');
  const dataUrl = parseDataUrl(s);
  if (dataUrl) return dataUrl;
  if (!/^https?:\/\//i.test(s)) throw new AgentV3ImageError('图片只支持 data URL 或 http(s) 链接');
  await assertSafeImageUrl(s);
  const resp = await fetchOrImageError(fetchImpl, s, {
    method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(60000),
  }, '图片下载失败');
  if (resp.status >= 300 && resp.status < 400) {
    throw new AgentV3ImageError(`图片下载失败：HTTP ${resp.status}（不允许重定向）`);
  }
  if (!resp.ok) throw new AgentV3ImageError(`图片下载失败：HTTP ${resp.status}`);
  let data;
  try {
    data = await readLimitedBody(resp, IMAGE_MAX_BYTES);
  } catch (e) {
    if (e instanceof AgentV3ImageError) throw e;
    throw new AgentV3ImageError(`图片读取失败：${e && e.message ? e.message : e}`);
  }
  const mime = str(resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  return { mime, data };
}

/**
 * 把图片上传到 Trae 资源服务，返回上游可引用的 image_id 列表。
 * 官方链路：POST /api/ide/v1/get_resource_upload_url → PUT 到上传主机（Authorization +
 * Content-CRC32 + X-Storage-U）→ POST /api/ide/v1/commit_resource_upload_result。
 */
async function uploadImages(imageUrls, authInfo, opts = {}) {
  const urls = (Array.isArray(imageUrls) ? imageUrls : []).map((u) => str(u).trim()).filter(Boolean);
  if (!urls.length) return [];
  if (urls.length > IMAGE_MAX_COUNT) throw new AgentV3ImageError(`单次最多上传 ${IMAGE_MAX_COUNT} 张图片`);
  const auth = require('../auth');
  const fetchImpl = opts.fetch || global.fetch;
  const apiHost = str(opts.apiHost || auth.getApiHost(authInfo));
  const baseHeaders = opts.headers || auth.headersFor(authInfo);
  const jsonHeaders = { ...baseHeaders, 'Content-Type': 'application/json' };
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 60000;

  const uploaded = [];
  // 逐张处理（最多 5 张）：先完成全部校验与 PUT，再统一 commit，避免部分失败时
  // 已 commit 的图片成为上游孤儿，也避免 5 张图同时打 15 个请求。
  for (const url of urls) {
    const loaded = await loadImageBytes(url, fetchImpl);
    if (loaded.data.length > IMAGE_MAX_BYTES) {
      throw new AgentV3ImageError(`单张图片超过 ${IMAGE_MAX_BYTES / 1024 / 1024}MB 上限`);
    }
    // 类型以魔数为准：data URL / Content-Type 都可伪造（svg/html 不能被当图片上行）。
    const sniffed = sniffImageMime(loaded.data);
    if (!sniffed || !ALLOWED_IMAGE_MIMES.has(sniffed)) {
      throw new AgentV3ImageError('不支持的图片格式（仅支持 jpeg/png/gif/webp）');
    }
    const declared = loaded.mime || sniffed;
    if (declared && declared !== 'application/octet-stream' && !ALLOWED_IMAGE_MIMES.has(declared)) {
      throw new AgentV3ImageError(`不支持的图片类型：${declared}`);
    }
    const size = imageSizeOf(loaded.data) || { width: 0, height: 0 };
    const target = `${crypto.randomUUID().replace(/-/g, '')}_${size.width}x${size.height}.trae`;
    const prepBody = { targets: [target], biz_type: 'image' };
    if (size.width > 0 && size.height > 0) prepBody.scale_param = { width: size.width, height: size.height };
    const prepResp = await fetchOrImageError(fetchImpl, `${apiHost}${UPLOAD_PATH}`, {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify(prepBody), signal: AbortSignal.timeout(timeoutMs),
    }, '申请图片上传地址失败');
    const prepText = await prepResp.text().catch(() => '');
    if (!prepResp.ok) throw new AgentV3ImageError(`申请图片上传地址失败：HTTP ${prepResp.status} ${prepText.slice(0, 200)}`);
    let prep;
    try { prep = JSON.parse(prepText); } catch { throw new AgentV3ImageError('申请图片上传地址返回非 JSON'); }
    if (prep && prep.code != null && Number(prep.code) !== 0) {
      throw new AgentV3ImageError(`申请图片上传地址失败：code=${prep.code} ${str(prep.message).slice(0, 200)}`);
    }
    const info = (prep && prep.data) || prep || {};
    const uploadHost = Array.isArray(info.upload_hosts) ? info.upload_hosts[0] : '';
    const storeInfo = Array.isArray(info.store_infos) ? info.store_infos[0] : null;
    const storeUri = storeInfo && str(storeInfo.store_uri);
    if (!uploadHost || !storeUri) throw new AgentV3ImageError('申请图片上传地址返回缺少 upload_hosts/store_infos');
    const putUrl = `https://${uploadHost}/${storeUri.replace(/^\//, '')}`;
    const putHeaders = {
      'Content-Type': sniffed,
      'Content-CRC32': crc32Hex(loaded.data),
    };
    if (storeInfo.auth) putHeaders.Authorization = str(storeInfo.auth);
    const uid = str(authInfo && authInfo.userId);
    if (uid) putHeaders['X-Storage-U'] = encodeURIComponent(uid);
    const putResp = await fetchOrImageError(fetchImpl, putUrl, {
      method: 'PUT', headers: putHeaders, body: loaded.data, signal: AbortSignal.timeout(timeoutMs),
    }, '上传图片失败');
    if (!putResp.ok) {
      const t = await putResp.text().catch(() => '');
      throw new AgentV3ImageError(`上传图片失败：HTTP ${putResp.status} ${t.slice(0, 200)}`);
    }
    uploaded.push({
      storeUri,
      overrideId: str(storeInfo.override_resource_id || storeUri),
      sessionKey: info.session_key || '',
    });
  }

  for (const item of uploaded) {
    if (!item.sessionKey) continue;
    const commitResp = await fetchOrImageError(fetchImpl, `${apiHost}${COMMIT_PATH}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ oids: [item.storeUri], success_oids: [item.storeUri], session_key: item.sessionKey, biz_type: 'image' }),
      signal: AbortSignal.timeout(timeoutMs),
    }, '提交图片上传结果失败');
    const commitText = await commitResp.text().catch(() => '');
    if (!commitResp.ok) {
      throw new AgentV3ImageError(`提交图片上传结果失败：HTTP ${commitResp.status} ${commitText.slice(0, 200)}`);
    }
    if (commitText) {
      try {
        const j = JSON.parse(commitText);
        if (j && j.code != null && Number(j.code) !== 0) {
          throw new AgentV3ImageError(`提交图片上传结果失败：code=${j.code} ${str(j.message).slice(0, 200)}`);
        }
      } catch (e) {
        if (e instanceof AgentV3ImageError) throw e;
        // 非 JSON 成功响应（例如空正文/纯文本）不阻断；HTTP 层已成功。
      }
    }
  }

  return uploaded.map((item) => item.overrideId);
}

/**
 * 草稿 3 风格 required: true/false 归一为父级 required 数组（参考 raw-chat.ts）。
 */
function normalizeToolSchema(value) {
  return normalizeSchemaNode(value, true);
}

function normalizeSchemaNode(value) {
  if (Array.isArray(value)) return value.map((v) => normalizeSchemaNode(v, false));
  if (!isRecord(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'required' && typeof v === 'boolean') continue;
    out[k] = normalizeSchemaNode(v, k === 'parameters');
  }
  const props = value.properties;
  if (isRecord(props)) {
    const req = Array.isArray(value.required) ? value.required.filter((n) => typeof n === 'string') : [];
    for (const [name, prop] of Object.entries(props)) {
      if (isRecord(prop) && prop.required === true && !req.includes(name)) req.push(name);
    }
    if (req.length) out.required = Array.from(new Set(req));
  }
  return out;
}

function contentParts(content) {
  if (content == null) return [];
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  if (isRecord(content)) return [content];
  return [{ type: 'text', text: String(content) }];
}

function imageRefOfPart(part) {
  if (!isRecord(part)) return null;
  if (typeof part.image_url === 'string' && part.image_url) return { url: part.image_url };
  if (isRecord(part.image_url) && typeof part.image_url.url === 'string' && part.image_url.url) {
    return { url: part.image_url.url };
  }
  const type = str(part.type).toLowerCase();
  // Anthropic 图片块：{ type:'image', source:{ type:'base64', media_type, data } }
  if (type === 'image' && isRecord(part.source)) {
    const src = part.source;
    if (src.type === 'base64' && typeof src.data === 'string' && src.data) {
      const mime = str(src.media_type || src.mediaType || 'image/png');
      return { url: `data:${mime};base64,${src.data}` };
    }
    if (typeof src.url === 'string' && src.url) return { url: src.url };
  }
  if (IMAGE_PART_TYPES.has(type) || 'image_url' in part) {
    for (const k of ['url', 'image', 'data']) {
      if (typeof part[k] === 'string' && part[k]) return { url: part[k] };
      if (isRecord(part[k]) && typeof part[k].url === 'string' && part[k].url) return { url: part[k].url };
    }
  }
  return null;
}

/**
 * 渲染文本内容。imageMode:
 * - 'number'：按 collectImages 的顺序消费 imageSlots，已上传的图片留下 `[图片 #N]`
 *   序号（N 为已上传图片里的序号，与 query 图片项顺序一致），未上传的（超出上限的
 *   早前图片）退回占位说明；
 * - 'throw'：当前轮图片缺少上传结果，显式抛错避免静默丢图；
 * - 'placeholder'：历史/系统消息里的图片，替换为占位说明。
 */
function renderContent(content, imageMode, counter, imageSlots) {
  const pieces = [];
  for (const part of contentParts(content)) {
    if (imageRefOfPart(part)) {
      if (imageMode === 'throw') throw new AgentV3UnsupportedImageError();
      if (imageMode === 'number' && counter) {
        counter.n += 1;
        const slot = Array.isArray(imageSlots) ? imageSlots[counter.n - 1] : null;
        if (typeof slot === 'string' && slot) {
          counter.uploaded += 1;
          pieces.push(`[图片 #${counter.uploaded}]`);
        } else {
          pieces.push(HISTORICAL_IMAGE_PLACEHOLDER);
        }
      } else {
        pieces.push(HISTORICAL_IMAGE_PLACEHOLDER);
      }
      continue;
    }
    if (isRecord(part) && part.type === 'tool_result') {
      const inner = part.content;
      pieces.push(typeof inner === 'string' ? inner : renderContent(inner, 'placeholder'));
      continue;
    }
    if (typeof part === 'string') { pieces.push(part); continue; }
    if (isRecord(part)) {
      if (part.text != null) pieces.push(str(part.text));
      else if (typeof part.content === 'string') pieces.push(part.content);
    }
  }
  return pieces.join('\n').trim();
}

function callEntriesOf(m) {
  if (!m || typeof m !== 'object') return [];
  const list = [];
  if (Array.isArray(m.tool_calls)) list.push(...m.tool_calls);
  if (isRecord(m.function_call)) list.push(m.function_call);
  return list;
}

function callFnOf(call) {
  if (!isRecord(call)) return {};
  if (isRecord(call.function)) return call.function;
  if (isRecord(call.function_call)) return call.function_call;
  return call;
}

function callIdOf(call) {
  if (!isRecord(call)) return '';
  return str(call.id || call.tool_call_id || call.call_id);
}

function callNameMap(messages) {
  const map = new Map();
  for (const m of messages) {
    if (!m) continue;
    for (const c of callEntriesOf(m)) {
      const id = callIdOf(c);
      const name = str(callFnOf(c).name).trim();
      if (id && name) map.set(id, name);
    }
  }
  return map;
}

function nonSystemTurns(messages) {
  const turns = [];
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue;
    const role = str(m.role).trim().toLowerCase();
    if (!SYSTEM_ROLES.has(role)) turns.push({ ...m, _role: role || 'user' });
  }
  return turns;
}

function currentTurnStart(turns) {
  const last = turns[turns.length - 1];
  if (!last || last._role !== 'user') return turns.length;
  let start = turns.length - 1;
  while (start > 0 && turns[start - 1]._role === 'user') start -= 1;
  return start;
}

/**
 * 收集所有 user 轮与 tool 轮里的图片引用（按出现顺序）。
 * 网关每次请求都是无状态任务（不带上游 history_id），多轮追问要看到早前图片，
 * 必须把历史轮图片一并上传并随 query 下发；flatten 里的 `[图片 #N]` 序号与此顺序一致。
 */
function collectImages(messages) {
  const urls = [];
  for (const m of nonSystemTurns(messages)) {
    if (m._role !== 'user' && m._role !== 'tool' && m._role !== 'function') continue;
    for (const part of contentParts(m.content)) {
      const ref = imageRefOfPart(part);
      if (ref) urls.push(ref.url);
    }
  }
  return urls;
}

/**
 * 把 OpenAI / normalizeTraeMessages / Anthropic 转换后的消息压成 prompt + systemPrompt。
 * opts.imageIds 为已上传的图片 ID 数组（对应 collectImages 的顺序）：提供时所有 user 轮
 * 图片在文本里替换为 `[图片 #N]` 序号、随 query 下发；未提供时遇到当前轮图片抛
 * AgentV3UnsupportedImageError，历史图片替换为占位说明，避免静默丢图。
 */
function flattenForAgentV3(messages, opts = {}) {
  const systemTexts = [];
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue;
    const role = str(m.role).trim().toLowerCase();
    if (SYSTEM_ROLES.has(role)) {
      const t = renderContent(m.content, 'placeholder');
      if (t) systemTexts.push(t);
    }
  }
  const turns = nonSystemTurns(messages);
  if (!turns.length) throw new Error('messages must contain a non-system message');

  const hasImageIds = Array.isArray(opts.imageIds) && opts.imageIds.some((id) => typeof id === 'string' && id);
  const counter = { n: 0, uploaded: 0 };
  const turnStart = currentTurnStart(turns);
  const names = callNameMap(turns);
  const blocks = [];
  for (let i = 0; i < turns.length; i++) {
    const m = turns[i];
    const role = m._role;
    if (role === 'user') {
      const mode = hasImageIds ? 'number' : (i >= turnStart ? 'throw' : 'placeholder');
      blocks.push(`User: ${renderContent(m.content, mode, counter, opts.imageIds)}`);
    } else if (role === 'assistant') {
      let block = `Assistant: ${renderContent(m.content, 'placeholder')}`;
      for (const c of callEntriesOf(m)) {
        const fn = callFnOf(c);
        const name = str(fn.name).trim();
        const rawArgs = fn.arguments;
        const args = rawArgs == null ? '' : typeof rawArgs === 'object' ? JSON.stringify(rawArgs) : String(rawArgs);
        block += `\n[Assistant called tool ${name} (call_id=${callIdOf(c)}) with arguments: ${args}]`;
      }
      blocks.push(block);
    } else if (role === 'tool' || role === 'function') {
      const id = str(m.tool_call_id || m.call_id);
      const name = str(m.name || names.get(id)).trim();
      blocks.push(`Tool result (call_id=${id}${name ? `, name=${name}` : ''}):\n`
        + renderContent(m.content, hasImageIds ? 'number' : 'placeholder', counter, opts.imageIds));
    } else {
      blocks.push(`${role}: ${renderContent(m.content, 'placeholder')}`);
    }
  }

  const prompt = turns[turns.length - 1]._role === 'user'
    ? blocks.join('\n\n')
    : '## Conversation Transcript\n\n' + blocks.join('\n\n')
      + '\n\nContinue directly from the latest tool outputs above. Do NOT re-read files already shown in the transcript unless they changed.';
  return { prompt, systemPrompt: systemTexts.join('\n\n') };
}

function toolSpecsOf(options) {
  const empty = () => ({ servers: [], names: {}, allowed: new Set() });
  const tools = options && options.tools;
  const choice = options && options.tool_choice;
  let choiceName;
  if (typeof choice === 'string') {
    const lower = choice.trim().toLowerCase();
    if (lower === 'none') return empty();
    if (!['', 'auto', 'required', 'any'].includes(lower)) choiceName = choice.trim();
  } else if (isRecord(choice)) {
    const fn = isRecord(choice.function) ? choice.function : choice;
    if (typeof fn.name === 'string' && fn.name.trim()) choiceName = fn.name.trim();
  }

  const specs = [];
  const names = [];
  const seen = new Set();
  if (Array.isArray(tools)) {
    for (const raw of tools) {
      if (!isRecord(raw)) continue;
      const fn = isRecord(raw.function) ? raw.function : raw;
      const name = str(fn.name).trim();
      if (!name || seen.has(name) || (choiceName !== undefined && name !== choiceName)) continue;
      let schemaObj = { type: 'object', properties: {} };
      let schema = JSON.stringify(schemaObj);
      const rawParams = fn.parameters || fn.input_schema;
      if (typeof rawParams === 'string') {
        try { schema = JSON.stringify(normalizeToolSchema(JSON.parse(rawParams))); } catch { /* keep default */ }
      } else if (isRecord(rawParams)) {
        schemaObj = rawParams;
        schema = JSON.stringify(normalizeToolSchema(schemaObj));
      }
      specs.push({ name, label: name, full_label: 'client_' + name, description: str(fn.description), input_schema: schema });
      names.push(name);
      seen.add(name);
    }
  }
  if (!specs.length) return empty();
  return {
    servers: [{
      server_name: 'client',
      server_label: 'client',
      defer_loading: false,
      defer_loading_server_name: 'client',
      tools: specs,
    }],
    names: { client: names },
    allowed: new Set(names),
  };
}

function deriveConversationId(messages, scope) {
  let first = '';
  for (const m of messages || []) {
    if (m && str(m.role).toLowerCase() === 'user') {
      first = renderContent(m.content, 'placeholder');
      if (first) break;
    }
  }
  if (!first) first = JSON.stringify((messages || []).slice(0, 1));
  const raw = crypto.createHash('sha256').update(`agent-v3-first|${scope}|${first}`, 'utf8').digest().subarray(0, 16);
  raw[6] = (raw[6] & 0x0f) | 0x40;
  raw[8] = (raw[8] & 0x3f) | 0x80;
  const hex = raw.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function renderVariables(deviceId, uid, modelKey, prompt, systemPrompt, osVersion, shell) {
  const now = new Date();
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'long' }).format(now);
  return {
    agent_name: 'Agent',
    agent_type: 'solo_agent',
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: 'finish',
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: modelKey,
    date,
    current_time: date.replace(/-/g, '') + ' 00:00:00, ' + weekday,
    user_timezone: 'Asia/Shanghai',
    workspace_folder: '',
    workspace_folders: '',
    workspace_rule: '',
    global_rule: '',
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    user_auto_run_prompt: null,
    custom_agent_prompt: systemPrompt || null,
    system_type: process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
    locale: 'zh-cn',
    language_settings: 'zh-cn',
    environment_context: '',
    os_version: osVersion,
    available_commands: null,
    actived_environments: '',
    supported_environments: '',
    init_env_enabled: 'true',
    has_terminal_info: true,
    max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: '',
    terminal_shell_type: shell,
    memory_info: null,
    project_chat_memory_folder: '',
    chat_memory_folder: '',
    project_id_for_chat_memory: '',
    enable_chat_memory_with_history: false,
    enable_todo_list: false,
    empty_todo_list: true,
    current_filename: '',
    brand: 'Trae',
    hash_workspace: false,
    hash_code: 0,
    hash_file: 0,
    hash_folder: 0,
    is_command: false,
    identifier: '',
    is_inline_chat: false,
    badge_clickable: true,
    workspace_path: '',
    file_path: null,
    is_workspace_folder_changed: false,
    is_worktree: false,
    home_dir: '',
    unique_user_id: deviceId || uid,
    workspace_id: '',
    user_data_dir: '',
    skills_dir: null,
    vm_session_base_dir: null,
    work_dir: null,
    upload_dir: null,
    design_libraries_dir: null,
    enable_terminal_tool: null,
    enable_plan_mode: null,
    language: '',
    raw_input: prompt,
    input: prompt,
    user_input: prompt,
    doc_type: '',
    sandbox_mode_enabled: 'true',
    sandbox_filesystem_config: '',
    sandbox_network_config: null,
    ralph_loop_context: null,
    is_scheduled_task: null,
  };
}

/**
 * 构造 create_agent_task 请求体。
 * model_name 与 config_name 均传基础 config_name（不带 __dev/@max）——上游
 * model_config 会自行解析到真实检查点（实测返回 model_name 带 __max）。
 */
function buildAgentV3TaskBody(messages, model, options, authInfo) {
  const opts = options || {};
  const modelOpts = require('../config').resolveModelOptions(model, opts.config_name);
  const rawModel = String(model || '').trim();
  // 上游 solo_agent 名册没有字面量 'auto' 这个 config_name（实测 4001
  // "config item is empty for config opt"），显式未指定 config_name 时映射到默认物理模型。
  // auto 回退名也要走上游 config_name 规范化：本地登记的小写别名（deepseek-v4-flash）
  // 对应物理 config_name 'DeepSeek-V4-Flash'，直接发小写会被上游 4001 拒单。
  const autoFallbackRaw = process.env.TRAE_AGENT_V3_AUTO_MODEL || 'deepseek-v4-flash';
  const autoFallback = require('../config').resolveModelOptions(autoFallbackRaw, null).config_name || autoFallbackRaw;
  const resolvedModel = (!rawModel || rawModel.toLowerCase() === 'auto') && !opts.config_name && !(modelOpts && modelOpts.config_name)
    ? autoFallback
    : rawModel;
  const cfgName = String(opts.config_name || (modelOpts && modelOpts.config_name) || resolvedModel || '').replace(/@max$/i, '');
  if (!cfgName) throw new Error('agent-v3 请求缺少模型 config_name');

  // opts.imageIds 与 collectImages(messages) 一一对齐：字符串=已上传的 image_id，
  // null/空=该图未随本轮下发（超出上限的早前图片，文本里退回占位说明）。
  const imageSlots = Array.isArray(opts.imageIds) ? opts.imageIds : null;
  if (imageSlots) {
    // slots 必须与 collectImages 一一对齐：错位会让 [图片 #N] 与实际上行的
    // image_id 指向不同图片，模型看到的图与文本说明不符。
    const collected = collectImages(messages);
    if (imageSlots.length !== collected.length) {
      throw new AgentV3ImageError(`imageIds 数量（${imageSlots.length}）与消息图片数量（${collected.length}）不一致`);
    }
  }
  const imageIds = imageSlots ? imageSlots.filter((id) => typeof id === 'string' && id) : [];
  const { prompt, systemPrompt } = flattenForAgentV3(messages, imageSlots ? { imageIds: imageSlots } : {});
  const uid = str(authInfo && authInfo.userId);
  const devices = (authInfo && authInfo.devices) || {};
  const deviceId = str(devices.deviceId);
  if (!uid) throw new Error('agent-v3 账号缺少 userId');

  // 官方客户端 query 结构：文本项 + 图片项（图片先经 uploadImages 上传拿 image_id）。
  const queryItems = [{ type: 'text', data: { content: prompt } }];
  for (const id of imageIds) queryItems.push({ type: 'image', data: { image_id: id } });
  const query = JSON.stringify(queryItems);
  const userInputMessages = [{ type: 'text', text_content: prompt }];
  for (const id of imageIds) userInputMessages.push({ type: 'image', image_id: id });
  const osVersion = devices.osVersion || process.env.TRAE_OS_VERSION || (process.platform === 'darwin' ? 'macOS' : 'Windows 11 Pro');
  const shell = process.platform === 'darwin' ? 'zsh' : process.platform === 'win32' ? 'powershell7+' : 'bash';
  const ideVersion = getAppVersion('cn');
  const toolInfo = toolSpecsOf(opts);

  const body = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: deriveConversationId(messages, uid),
    session_id: crypto.randomBytes(12).toString('hex'),
    user_id: uid,
    device_id: deviceId,
    ide_version: ideVersion,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: cfgName,
    model_name: cfgName,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: authInfo.token, user_scope: 'marscode' },
    query,
    user_input: {
      id: crypto.randomBytes(12).toString('hex'),
      messages: userInputMessages,
      query,
    },
    history_id_list: [],
    missing_history: null,
    available_tool_list: [],
    mcp_tool_list: toolInfo.servers,
    mcp_tool_name: toolInfo.names,
    render_context: {
      variables: JSON.stringify(renderVariables(deviceId, uid, cfgName, prompt, systemPrompt, osVersion, shell)),
      references: {},
    },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: false,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: systemPrompt
      ? [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: systemPrompt, rule_type: 'always_apply' }]
      : [],
  };
  const effort = opts.reasoning_effort || (modelOpts && modelOpts.reasoning_effort);
  if (typeof effort === 'string' && effort) body.reasoning_effort_level = effort;
  return { body, allowedNames: toolInfo.allowed };
}

function buildAgentV3Headers(baseHeaders, endpoint, enc) {
  const headers = {
    ...baseHeaders,
    'Accept': 'text/event-stream',
    'x-plugin-channel': 'stable_cn',
    'package-type': 'stable_cn',
    'app-version': baseHeaders['app-version'] || getIdeVersion('cn'),
    'x-agent-host-type': '0',
    'x-lgw-req-sdk-type': '3',
    'x-request-pin': enc.pin,
    'x-requested-at': enc.requestedAt,
    'x-requested-at-ms': enc.requestedAtMs,
    'referer': endpoint,
  };
  return headers;
}

function mergeToolArguments(fragments) {
  const acc = new Map();
  const order = [];
  for (const frag of fragments) {
    let obj = frag;
    if (typeof frag === 'string') {
      try { obj = JSON.parse(frag); } catch { continue; }
    }
    if (!isRecord(obj)) continue;
    for (const [k, v] of Object.entries(obj)) {
      if (!acc.has(k)) {
        acc.set(k, { string: '', raw: null, isString: false });
        order.push(k);
      }
      const slot = acc.get(k);
      if (typeof v === 'string') {
        if (v === '') continue;
        slot.isString = true;
        if (slot.string !== '' && v.startsWith(slot.string)) slot.string = v;
        else slot.string += v;
      } else {
        slot.raw = v;
      }
    }
  }
  if (!order.length) {
    for (let i = fragments.length - 1; i >= 0; i--) {
      try {
        const obj = typeof fragments[i] === 'string' ? JSON.parse(fragments[i]) : fragments[i];
        if (isRecord(obj)) return obj;
      } catch { /* try earlier fragment */ }
    }
    return {};
  }
  const out = {};
  for (const k of order) {
    const slot = acc.get(k);
    out[k] = slot.isString ? slot.string : slot.raw;
  }
  return out;
}

function unwrapToolCall(toolName, args, allowedNames) {
  let name = str(toolName).trim();
  const strip = (n) => (!allowedNames.has(n) && n.startsWith('client_') && allowedNames.has(n.slice(7))) ? n.slice(7) : n;
  name = strip(name);
  if (name === 'run_mcp') {
    const innerRaw = args.tool_name || args.name;
    if (typeof innerRaw === 'string' && innerRaw.trim()) {
      const innerName = strip(innerRaw.trim());
      let innerArgs = args.args !== undefined ? args.args : args.arguments;
      if (typeof innerArgs === 'string') {
        try { innerArgs = JSON.parse(innerArgs); } catch { innerArgs = { arguments: innerArgs }; }
      }
      return { name: innerName, args: isRecord(innerArgs) ? innerArgs : {} };
    }
  }
  return { name, args };
}

function mergeUsage(target, data) {
  if (!isRecord(data)) return;
  const src = isRecord(data.usage) ? data.usage : data;
  const numKeys = [
    'prompt_tokens', 'completion_tokens', 'total_tokens', 'reasoning_tokens',
    'cache_creation_input_tokens', 'cache_read_input_tokens', 'cached_tokens',
    'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens',
  ];
  for (const k of numKeys) {
    if (typeof src[k] === 'number' && Number.isFinite(src[k]) && src[k] >= 0) target[k] = src[k];
    else if (typeof src[k] === 'string' && /^\d+$/.test(src[k])) target[k] = Number(src[k]);
  }
  if (target.prompt_tokens === undefined && typeof src.input_tokens === 'number') {
    target.prompt_tokens = Math.max(0, src.input_tokens);
  }
  if (target.completion_tokens === undefined && typeof src.output_tokens === 'number') {
    target.completion_tokens = Math.max(0, src.output_tokens);
  }
  if (target.total_tokens === undefined) {
    target.total_tokens = (Number(target.prompt_tokens) || 0) + (Number(target.completion_tokens) || 0);
  }
}

function mapFinishReason(reason) {
  const v = str(reason).trim().toLowerCase();
  if (v === 'end_turn') return 'stop';
  if (v === 'tool_use') return 'tool_calls';
  if (v === 'max_tokens') return 'length';
  if (['stop', 'length', 'tool_calls', 'content_filter', 'network_error'].includes(v)) return v;
  return 'stop';
}

/**
 * 把 agent-v3 原始 SSE Web ReadableStream 翻译成旧 llm_utils_chat 命名事件流。
 * 同时兼容纯 Node 环境测试：输入支持 getReader() 的流或异步可迭代对象。
 */
function translateAgentV3Stream(sourceBody, allowedNames) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const reader = typeof sourceBody.getReader === 'function' ? sourceBody.getReader() : null;

  async function* iterateBytes() {
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          yield value;
        }
      } finally {
        try { await reader.cancel(); } catch { /* already closed */ }
      }
    } else {
      for await (const chunk of sourceBody) {
        yield typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
      }
    }
  }

  return new ReadableStream({
    async start(controller) {
      let buffer = '';
      let eventName = '';
      let dataLines = [];
      let sawText = false;
      let sawTerminal = false;
      let taskCompletion;
      let finishReason = 'stop';
      let failed = false;
      let finalized = false;
      let closed = false;
      const toolCalls = new Map();
      const toolOrder = [];
      const usage = {};

      const emitRaw = (text) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(text)); } catch { closed = true; }
      };
      const emitOutput = (text, reasoning) => {
        const delta = {};
        if (text !== '') { delta.response = text; sawText = true; }
        if (reasoning !== '') delta.reasoning_content = reasoning;
        if (Object.keys(delta).length) emitRaw(`event: output\ndata: ${JSON.stringify(delta)}\n\n`);
      };
      const emitError = (errObj) => {
        const payload = isRecord(errObj) ? { ...errObj } : { message: String(errObj ?? '') };
        if (!payload.message) payload.message = payload.code != null ? `upstream error code ${payload.code}` : 'agent-v3 upstream error';
        emitRaw(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
        failed = true;
      };
      const buildToolCalls = () => {
        const calls = [];
        let idx = 0;
        for (const key of toolOrder) {
          const slot = toolCalls.get(key);
          if (!slot) continue;
          const unwrapped = unwrapToolCall(slot.name, mergeToolArguments(slot.fragments), allowedNames);
          if (!unwrapped.name) continue;
          calls.push({
            index: idx++,
            id: slot.id || 'call_' + crypto.randomBytes(12).toString('hex'),
            type: 'function',
            function: { name: unwrapped.name, arguments: JSON.stringify(unwrapped.args) },
          });
        }
        return calls;
      };
      const finalize = () => {
        if (finalized || failed) return;
        finalized = true;
        const calls = buildToolCalls();
        const hardStop = finishReason === 'length' || finishReason === 'content_filter' || finishReason === 'network_error';
        if (calls.length) {
          emitRaw(`event: output\ndata: ${JSON.stringify({ tool_calls: calls })}\n\n`);
          if (Object.keys(usage).length) emitRaw(`event: token_usage\ndata: ${JSON.stringify(usage)}\n\n`);
          emitRaw(`event: done\ndata: ${JSON.stringify({ finish_reason: hardStop ? finishReason : 'tool_calls' })}\n\n`);
          return;
        }
        if (sawText) {
          if (Object.keys(usage).length) emitRaw(`event: token_usage\ndata: ${JSON.stringify(usage)}\n\n`);
          emitRaw(`event: done\ndata: ${JSON.stringify({ finish_reason: hardStop ? finishReason : 'stop' })}\n\n`);
          return;
        }
        emitError({ message: taskCompletion === false ? 'agent-v3 结束 task_completion=false 且无内容' : 'agent-v3 未返回任何内容' });
      };
      const handleEvent = (name, dataText) => {
        if (failed || sawTerminal) return;
        let data;
        try { data = JSON.parse(dataText); } catch { data = dataText; }
        if (!name) {
          if (isRecord(data) && (data.code !== undefined || data.error !== undefined)) emitError(data);
          return;
        }
        if (name === 'metadata' || name === 'timing_cost') {
          emitRaw(`event: ${name}\ndata: ${dataText}\n\n`);
          return;
        }
        const rec = isRecord(data) ? data : null;
        if (name === 'thought') {
          if (rec) emitOutput(textValue(rec.thought), textValue(rec.reasoning_content));
          return;
        }
        if (name === 'output' || name === 'message') {
          if (rec) emitOutput(textValue(rec.response ?? rec.content ?? rec.message), textValue(rec.reasoning_content ?? rec.reasoning));
          return;
        }
        if (name === 'tool_call') {
          if (!rec) return;
          const id = str(rec.toolcall_id || rec.tool_call_id || rec.toolCallId).trim();
          const toolName = str(rec.tool_name || rec.name).trim();
          if (!id && !toolName) return;
          const key = id || 'name:' + toolName;
          let slot = toolCalls.get(key);
          if (!slot) {
            slot = { id: id || '', name: toolName, fragments: [] };
            toolCalls.set(key, slot);
            toolOrder.push(key);
          }
          if (toolName) slot.name = toolName;
          const args = rec.arguments !== undefined ? rec.arguments : rec.args;
          if (args !== undefined && args !== null && args !== '') slot.fragments.push(args);
          return;
        }
        if (name === 'token_usage') {
          mergeUsage(usage, rec);
          return;
        }
        if (name === 'turn_completion' || name === 'done' || name === 'chat_done') {
          sawTerminal = true;
          if (rec) {
            if (name === 'turn_completion' && 'task_completion' in rec) taskCompletion = Boolean(rec.task_completion);
            const r = rec.finish_reason || rec.stop_reason;
            if (typeof r === 'string' && r) finishReason = mapFinishReason(r);
          }
          return;
        }
        if (name === 'error') emitError(rec || { message: String(dataText || '') });
      };
      const dispatch = () => {
        if (!dataLines.length) { eventName = ''; return; }
        const data = dataLines.join('\n');
        const ev = eventName;
        eventName = '';
        dataLines = [];
        handleEvent(ev, data);
      };
      const push = (text) => {
        buffer += text;
        for (;;) {
          const nl = buffer.indexOf('\n');
          if (nl === -1) break;
          let line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line === '') { dispatch(); continue; }
          if (line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const field = colon === -1 ? line : line.slice(0, colon);
          let value = colon === -1 ? '' : line.slice(colon + 1);
          if (value.startsWith(' ')) value = value.slice(1);
          if (field === 'event') eventName = value;
          else if (field === 'data') dataLines.push(value);
          else if (field !== 'id' && field !== 'retry' && dataLines.length === 0 && !eventName && line.trim().startsWith('{')) {
            dataLines.push(line.trim());
          }
        }
      };

      try {
        for await (const chunk of iterateBytes()) {
          if (failed || closed || sawTerminal) break;
          push(decoder.decode(chunk, { stream: true }));
        }
        if (!failed && !closed) {
          push(decoder.decode());
          if (buffer !== '') push(buffer + '\n');
          dispatch();
          finalize();
        }
      } catch (err) {
        if (!failed) emitError({ message: `agent-v3 stream error: ${err && err.message ? err.message : String(err)}` });
      } finally {
        if (reader) { try { await reader.cancel(); } catch { /* ignore */ } }
        if (!closed) {
          closed = true;
          try { controller.close(); } catch { /* already closed */ }
        }
      }
    },
  });
}

module.exports = {
  AGENT_V3_PATH,
  UPLOAD_PATH,
  COMMIT_PATH,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_COUNT,
  AgentV3UnsupportedImageError,
  AgentV3ImageError,
  encryptAgentV3Body,
  decryptAgentV3Body,
  uploadImages,
  collectImages,
  buildAgentV3TaskBody,
  buildAgentV3Headers,
  translateAgentV3Stream,
  flattenForAgentV3,
};
