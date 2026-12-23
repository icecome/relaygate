'use strict';
// 4011 复现：同账号连续发 N 次，观察是否出现 403 4011；记录间隔与命中率。
const auth = require('../../src/auth');
const store = require('../../src/credentials/store');
const { buildBody } = require('../../src/upstream/client');
const config = require('../../src/config');

(async () => {
  const id = process.argv[2] || 'acct_mtyjr9ucf4ep';
  const n = Number(process.argv[3] || 6);
  const acct = store.get(id);
  if (!acct) { console.log('no account', id); return; }
  const authInfo = await auth.ensureAuth(id);
  const host = auth.getApiHost(authInfo);
  let ok = 0, e4011 = 0, other = 0;
  for (let i = 0; i < n; i++) {
    const headers = auth.headersFor(authInfo, 'reprobe-' + Date.now() + '-' + i, undefined);
    const body = buildBody(
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      'deepseek-v4.1-flash-1214', false, { accountId: id, requestId: 'reprobe-' + i }, authInfo,
    );
    try {
      const resp = await fetch(host + config.upstreamChatPath, {
        method: 'POST', headers, body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
      const text = await resp.text();
      if (resp.status === 200) ok++;
      else if (/4011/.test(text)) { e4011++; console.log('  4011 at', i); }
      else { other++; console.log('  other', resp.status, text.slice(0, 80).replace(/\n/g, ' ')); }
    } catch (e) { other++; console.log('  err', e.message.slice(0, 60)); }
    if (i < n - 1) await new Promise(r => setTimeout(r, 1500));
  }
  console.log(`account=${id} n=${n} ok=${ok} 4011=${e4011} other=${other}`);
})();
