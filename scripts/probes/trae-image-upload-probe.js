'use strict';
/**
 * scripts/probes/trae-image-upload-probe.js
 * 真机验证 agent-v3 图片链路：上传 PNG 到 Trae 资源服务 → 带 image_id 发
 * create_agent_task → 读回复，确认模型确实看到了图片内容。
 *
 * 会打真实上游并消耗少量账号积分（一轮对话）。
 * 用法：node scripts/probes/trae-image-upload-probe.js [accountId] [model]
 */
const zlib = require('zlib');
const auth = require('../../src/auth');
const store = require('../../src/credentials/store');
const agentV3 = require('../../src/upstream/agent-v3');
const { consumeStream } = require('../../src/upstream/client');
const { createStreamHandler } = require('../../src/transform/sse');
const { createLineFeeder } = require('../../src/lib/sse-lines');

/** 生成纯色 PNG（RGB），不依赖外部图片库。 */
function makePng(w, h, rgb) {
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) { row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2]; }
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]);
}

(async () => {
  const list = store.list().filter((a) => (a.edition === 'cn' || a._edition === 'cn') && a.enabled !== false);
  const id = process.argv[2] || (list[0] && list[0].id);
  const model = process.argv[3] || 'glm-5.3-flash';
  if (!id) { console.log('no cn account'); process.exit(1); }
  const authInfo = await auth.ensureAuth(id);
  const apiHost = auth.getApiHost(authInfo);
  const headers = auth.headersFor(authInfo, 'imgprobe-' + Date.now(), undefined);

  const png = makePng(64, 64, [255, 0, 0]);
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
  console.log('account', id, 'host', apiHost, 'png bytes', png.length);

  let imageIds;
  try {
    imageIds = await agentV3.uploadImages([dataUrl], authInfo, { apiHost, headers });
  } catch (e) {
    console.log('UPLOAD FAIL', e.name, e.status, e.message);
    process.exit(1);
  }
  console.log('imageIds', imageIds);

  const prompt = '我发了一张纯色图片，请直接回答图片是什么颜色（只答颜色，不要解释）。';
  const { body, allowedNames } = agentV3.buildAgentV3TaskBody([
    { role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: dataUrl } }] },
  ], model, { imageIds }, authInfo);
  const enc = agentV3.encryptAgentV3Body(JSON.stringify(body));
  const endpoint = `${apiHost}${agentV3.AGENT_V3_PATH}`;
  const wireHeaders = agentV3.buildAgentV3Headers(headers, endpoint, enc);
  const resp = await fetch(endpoint, { method: 'POST', headers: wireHeaders, body: enc.body, signal: AbortSignal.timeout(120000) });
  console.log('task status', resp.status);
  if (!resp.ok) { console.log('BODY', (await resp.text()).slice(0, 500)); process.exit(1); }

  const out = agentV3.translateAgentV3Stream(resp.body, allowedNames);
  // 打印上游事件类型分布，便于排查 thought 正文 / reasoning_content / chat_done 语义。
  const eventTypes = [];
  const [toClient, forProbe] = out.tee();
  (async () => {
    const reader = forProbe.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (const line of buf.split('\n')) {
          if (line.startsWith('event: ')) eventTypes.push(line.slice(7).trim());
        }
        buf = buf.split('\n').pop();
      }
    } catch { /* 探针旁路失败不影响主判定 */ }
  })();

  let text = '';
  let reasoning = '';
  let errMsg = null;
  const handler = createStreamHandler((evt) => {
    // 正文（evt.content）与思考（evt.reasoning）分开统计：思考里出现「红」不算看到图片。
    if (evt.type === 'text' && evt.content) text += evt.content;
    else if (evt.type === 'text' && evt.reasoning) reasoning += evt.reasoning;
    else if (evt.type === 'error') errMsg = evt.message || 'stream error';
  });
  const feeder = createLineFeeder((line) => handler.feedLine(line));
  await consumeStream(toClient, (chunk) => feeder.feed(chunk));
  feeder.flush();
  handler.flushToolAccum();
  console.log('events:', [...new Set(eventTypes)].join(', '));
  console.log('reply:', text.slice(0, 300));
  console.log('reasoning:', reasoning.slice(0, 120));
  if (errMsg) console.log('stream error:', errMsg);
  console.log(text && /红|red/i.test(text) ? 'RESULT: OK（模型看到红色）' : 'RESULT: 未确认读到图片');
})().catch((e) => { console.log('ERR', e && e.stack || e); process.exit(1); });
