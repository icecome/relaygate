'use strict';
/**
 * scripts/probes/wb-header-diff.js — 对比两个客户端版本的 chat 面头名集合。
 *
 * 版本号脚本只盯 appVersion/cliVersion，抓不到「头集增删」这类形状变化
 * （5.9.3 就新增过 acp-connection-id / X-Agent-Runtime / X-Agent-Type）。
 *
 * 参数可以是 app.asar，也可以是已解出的 .mjs 单文件（便于拿历史版本做对比）。
 * 用法：node scripts/probes/wb-header-diff.js <旧 asar|mjs> <新 asar|mjs>
 */
const fs = require('fs');
const path = require('path');

const RE = /X-[A-Za-z-]{3,40}/g;

/** 从 asar 里取 codebuddy-lite 模块文本。 */
function cliTextFromAsar(asarPath) {
  const buf = fs.readFileSync(asarPath);
  const jsonLen = buf.readUInt32LE(12);
  const hdr = JSON.parse(buf.slice(16, 16 + jsonLen).toString('utf8'));
  const DATA = 8 + buf.readUInt32LE(4);
  function readFile(rel) {
    let node = hdr;
    for (const s of rel.split('/')) { node = node && node.files ? node.files[s] : undefined; if (!node) return null; }
    if (!node || node.files || node.size == null) return null;
    if (node.unpacked) {
      const p = asarPath + '.unpacked/' + rel;
      return fs.existsSync(p) ? fs.readFileSync(p) : null;
    }
    return Buffer.from(buf.slice(DATA + Number(node.offset), DATA + Number(node.offset) + Number(node.size)));
  }
  function* walk(node, prefix = '') {
    for (const [name, child] of Object.entries(node.files || {})) {
      const p = prefix ? prefix + '/' + name : name;
      if (child.files) yield* walk(child, p);
      else if (child.size != null) yield { path: p };
    }
  }
  for (const f of walk(hdr)) {
    if (!/codebuddy-lite/.test(f.path) || !f.path.endsWith('.mjs')) continue;
    const raw = readFile(f.path);
    if (raw) return raw.toString('utf8');
  }
  return null;
}

function load(p) {
  if (!fs.existsSync(p)) throw new Error('路径不存在: ' + p);
  const text = /\.asar$/i.test(p) ? cliTextFromAsar(p) : fs.readFileSync(p, 'utf8');
  if (!text) throw new Error('未取到 codebuddy-lite 模块: ' + p);
  return {
    names: new Set(text.match(RE) || []),
    shape: {
      buildConversationHeaders: /buildConversationHeaders/.test(text),
      agentRuntime: /X-Agent-Runtime/.test(text),
      agentType: /X-Agent-Type/.test(text),
      acpConnectionId: /acp-connection-id/.test(text),
      rootRequestId: /X-Root-Request-ID/.test(text),
      parentConversationId: /X-Parent-Conversation-ID/.test(text),
    },
  };
}

const [oldArg, newArg] = process.argv.slice(2);
if (!oldArg || !newArg) {
  console.error('用法: node scripts/probes/wb-header-diff.js <旧 asar|mjs> <新 asar|mjs>');
  process.exit(1);
}
const a = load(path.resolve(oldArg));
const b = load(path.resolve(newArg));
const added = [...b.names].filter((n) => !a.names.has(n)).sort();
const removed = [...a.names].filter((n) => !b.names.has(n)).sort();
console.log(`旧 ${a.names.size} 个头名，新 ${b.names.size} 个头名`);
console.log('新增:', added.length ? added.join(' ') : '（无）');
console.log('移除:', removed.length ? removed.join(' ') : '（无）');
const shapeChanged = Object.keys(b.shape).filter((k) => a.shape[k] !== b.shape[k]);
console.log('形状位:', JSON.stringify(b.shape));
console.log('形状变化:', shapeChanged.length ? shapeChanged.join(' ') : '（无）');
process.exitCode = added.length || shapeChanged.length ? 1 : 0;
