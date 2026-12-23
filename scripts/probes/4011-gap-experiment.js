'use strict';
// 4011 与发送间隔的关系：gap=0 连发 vs gap=12s。
const auth = require('../../src/auth');
const store = require('../../src/credentials/store');
const { buildBody } = require('../../src/upstream/client');
const config = require('../../src/config');

(async () => {
  const id = process.argv[2] || 'acct_mtyjtmwwyxh8';
  const acct = store.get(id);
  if (!acct) { console.log('no account', id); return; }
  const authInfo = await auth.ensureAuth(id);
  const host = auth.getApiHost(authInfo);
  const gapMs = Number(process.argv[3] || 12000);
  const n = Number(process.argv[4] || 5);
  let ok = 0, e4011 = 0;
  for (let i = 0; i < n; i++) {
    const headers = auth.headersFor(authInfo, 'gap-' + Date.now() + '-' + i, undefined);
    const body = buildBody([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], 'deepseek-v4.1-flash-1214', false, { accountId: id, requestId: 'gap-' + i }, authInfo);
    try {
      const resp = await fetch(host + config.upstreamChatPath, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
      const text = await resp.text();
      if (/"code":4011/.test(text)) { e4011++; console.log(`  i=${i} 4011`); }
      else if (resp.status === 200) ok++;
      else console.log('  other', resp.status, text.slice(0, 100).replace(/\n/g, ' '));
    } catch (e) { console.log('  err', e.message.slice(0, 60)); }
    if (i < n - 1) await new Promise(r => setTimeout(r, gapMs));
  }
  console.log(`account=${id} gap=${gapMs}ms n=${n} ok=${ok} 4011=${e4011}`);
})();
