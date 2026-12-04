'use strict';
/**
 * scripts/probes/wb-asar-read.js — 从任意 app.asar 读版本与渠道校验相关模块。
 *
 * 用途：客户端升级后核对头集/版本形状是否变化（版本号脚本只盯 appVersion/cliVersion，
 * 抓不到头集变化）。用法：
 *   node scripts/probes/wb-asar-read.js <asar路径> version
 *   node scripts/probes/wb-asar-read.js <asar路径> headers
 */
const fs = require('fs');

const ASAR = process.argv[2];
const MODE = process.argv[3] || 'version';
if (!ASAR || !fs.existsSync(ASAR)) { console.error('asar 不存在:', ASAR); process.exit(1); }

const buf = fs.readFileSync(ASAR);
const jsonLen = buf.readUInt32LE(12);
const hdr = JSON.parse(buf.slice(16, 16 + jsonLen).toString('utf8'));
const DATA = 8 + buf.readUInt32LE(4);

function readFile(rel) {
  let node = hdr;
  for (const s of rel.split('/')) { node = node && node.files ? node.files[s] : undefined; if (!node) return null; }
  if (!node || node.files || node.size == null) return null;
  if (node.unpacked) {
    const p = ASAR + '.unpacked/' + rel;
    return fs.existsSync(p) ? fs.readFileSync(p) : null;
  }
  return Buffer.from(buf.slice(DATA + Number(node.offset), DATA + Number(node.offset) + Number(node.size)));
}
function* walk(node, prefix = '') {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = prefix ? prefix + '/' + name : name;
    if (child.files) yield* walk(child, p);
    else if (child.size != null) yield { path: p, node: child };
  }
}

if (MODE === 'version') {
  const app = JSON.parse(readFile('package.json').toString('utf8'));
  const cli = JSON.parse(readFile('cli/package.json').toString('utf8'));
  const cliVer = cli && cli.publishConfig && cli.publishConfig.customPackage && cli.publishConfig.customPackage.version
    ? cli.publishConfig.customPackage.version
    : (cli && cli.version);
  console.log('appVersion:', app.version);
  console.log('cliVersion:', cliVer);
  process.exit(0);
}

// headers 模式：抓 applyGatewayHeaders / buildConversationHeaders 段
const WANT = /(main\/server\.js$|codebuddy-lite)/i;
let n = 0;
for (const f of walk(hdr)) {
  if (!/\.(js|mjs)$/.test(f.path) || !WANT.test(f.path)) continue;
  const raw = readFile(f.path);
  if (!raw) continue;
  const text = raw.toString('utf8');
  if (!/acp-connection-id|applyGatewayHeaders|buildConversationHeaders|X-Agent-Runtime/i.test(text)) continue;
  console.log(`\n===== ${f.path} (${(text.length / 1024).toFixed(0)}KB)`);
  for (const key of ['function applyGatewayHeaders', 'function buildConversationHeaders', 'function applyTraceHeaders', 'function buildVlmGatewayHeaders']) {
    const i = text.indexOf(key);
    if (i < 0) continue;
    console.log(`--- ${key}`);
    console.log(text.slice(i, i + 1600));
  }
  // 头名常量清单
  const names = [...new Set((text.match(/X-[A-Za-z-]{3,40}/g) || []))].sort();
  console.log('--- 头名常量:', names.join(' '));
  n++;
  if (n >= 3) break;
}
if (!n) console.log('没有命中头集关键字的模块');
