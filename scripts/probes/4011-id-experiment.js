'use strict';
// 4011 是否与 conversation_id/session_id/project_id 复用有关：同 uuid 复用 vs 每次新 uuid。
const auth = require('../../src/auth');
const store = require('../../src/credentials/store');
const { buildBody } = require('../../src/upstream/client');
const config = require('../../src/config');
const crypto = require('crypto');

(async () => {
  const id = process.argv[2] || 'acct_mtyjr9ucf4ep';
  const acct = store.get(id);
  if (!acct) { console.log('no account', id); return; }
  const authInfo = await auth.ensureAuth(id);
  const host = auth.getApiHost(authInfo);

  async function run(n, reuse) {
    let ok = 0, e4011 = 0, other = 0;
    const fixed = { conversation_id: crypto.randomUUID(), session_id: crypto.randomUUID(), project_id: crypto.randomUUID() };
    for (let i = 0; i < n; i++) {
      const headers = auth.headersFor(authInfo, 'idexp-' + Date.now() + '-' + i, undefined);
      const body = buildBody([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], 'deepseek-v4.1-flash-1214', false, { accountId: id, requestId: 'idexp-' + i }, authInfo);
      if (reuse) Object.assign(body, fixed);
      try {
        const resp = await fetch(host + config.upstreamChatPath, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
        const text = await resp.text();
        if (resp.status === 200 && !/"code":4011/.test(text)) ok++;
        else if (/"code":4011/.test(text)) e4011++;
        else { other++; console.log('  other', resp.status, text.slice(0, 100).replace(/\n/g, ' ')); }
      } catch (e) { other++; console.log('  err', e.message.slice(0, 60)); }
      await new Promise(r => setTimeout(r, 500));
    }
    return `reuse=${reuse} n=${n} ok=${ok} 4011=${e4011} other=${other}`;
  }
  console.log('A(每次新uuid):', await run(6, false));
  console.log('B(同uuid复用):', await run(6, true));
})();
