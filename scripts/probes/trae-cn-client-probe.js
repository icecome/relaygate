'use strict';
/**
 * scripts/probes/trae-cn-client-probe.js
 * 官方 Trae CN 客户端指纹核验：读取本机安装目录的 manifest.json + product.json，
 * 对比 RelayGate 当前 buildBody/buildCommonHeaders 的版本头与字段，输出差异 JSON。
 * 用法：node scripts/probes/trae-cn-client-probe.js [--dir "C:/opt/workstations/agents/Trae CN"]
 */
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const oi = argv.indexOf('--dir');
const dir = oi >= 0 ? argv[oi + 1] : (process.env.TRAE_CLIENT_DIR || 'C:/opt/workstations/agents/Trae CN');
process.env.TRAE_CLIENT_DIR = dir;

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf-8')); }
const manifest = readJson(path.join(dir, 'manifest.json'));
const product = readJson(path.join(dir, 'resources', 'app', 'product.json'));
// 真机 x-ide-version-code 来源（2026-12-23 抓包实测，llm_utils_chat，x-bridge-transport=aha）：
// AHA 层上报 app_version=20261217，官方请求头 x-ide-version-code / x-app-version-code 均为 20261217。
// 20260212 是 IDE/补全层（api/ide/v1/*）domain config 的值，不是 agent 对话层真值；
// manifest.buildVersion=2.3.122315 是 tronBuildVersion，也不是该头的值。
const REAL_CLIENT_VERSION_CODE = '20261217';
const official = {
  dir,
  manifest: {
    appId: manifest.appId,
    appVersion: manifest.appVersion,
    buildVersion: manifest.buildVersion,
    channel: manifest.channel,
    packageType: manifest.packageType,
    region: manifest.region,
    ttnetVersionCode: manifest?.ahaNet?.ttnet_params?.version_code,
  },
  product: {
    version: product.version,
    appVersion: product.appVersion,
    tronBuildVersion: product.tronBuildVersion,
    traeVersionCode: product.traeVersionCode,
    commit: product.commit,
    date: product.date,
    quality: product.quality,
    buildId: product.buildId,
    buildBranch: product.buildBranch,
  },
  expectedHeaders: {
    'x-app-version': manifest.appVersion,
    'x-app-version-code': REAL_CLIENT_VERSION_CODE,
    'x-ide-version': manifest.appVersion,
    'x-ide-version-code': REAL_CLIENT_VERSION_CODE,
    'app-version': manifest.appVersion,
    'user-agent': 'TraeClient/TTNet',
    'x-app-id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
    'package-type': manifest.packageType,
  },
};

const headersLib = require('../../src/lib/headers');
const client = require('../../src/upstream/client');
const hd = headersLib.buildStreamHeaders({ token: 't', userId: 'u', _edition: 'cn' }, null, 'probe-req', '');
const hkeys = ['x-app-version', 'x-app-version-code', 'x-ide-version', 'x-ide-version-code', 'app-version', 'user-agent', 'x-app-id', 'x-ide-version-type', 'package-type', 'request-traffic-type', 'x-lgw-req-sdk-type', 'x-lscbd-aid', 'x-lscbd-platform', 'x-ss-dp'];
const relayHeaders = Object.fromEntries(hkeys.map((k) => [k, hd[k]]));

const body = client.buildBody(
  [{ role: 'user', content: 'hi' }],
  'deepseek-v4-flash',
  true,
  { config_name: 'deepseek-v4-flash' },
  { userId: 'u', devices: { deviceId: 'd', machineId: 'm' } },
);
const bkeys = ['function', 'stream', 'model', 'model_name', 'config_name', 'mode', 'ide_version', 'ide_version_code', 'app_id', 'package_type', 'prompt_max_tokens', 'user_id', 'device_id', 'machine_id', 'conversation_id', 'session_id', 'project_id'];
const relayBody = Object.fromEntries(bkeys.map((k) => [k, body[k]]));

const diffs = [];
for (const [k, v] of Object.entries(official.expectedHeaders)) {
  if (String(relayHeaders[k]) !== String(v)) diffs.push({ where: 'header', key: k, official: v, relay: relayHeaders[k] });
}
for (const [k, v] of [['ide_version', manifest.appVersion], ['ide_version_code', REAL_CLIENT_VERSION_CODE], ['app_id', '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8']]) {
  if (String(relayBody[k]) !== String(v)) diffs.push({ where: 'body', key: k, official: v, relay: relayBody[k] });
}

console.log(JSON.stringify({ official, relayHeaders, relayBody, diffs, status: diffs.length ? 'DRIFT' : 'MATCH', note: 'status=MATCH 表示 RelayGate 当前已将发往 llm_utils_chat 的版本头/体字段对齐官方 Trae CN manifest' }, null, 2));
process.exit(diffs.length ? 2 : 0);
