'use strict';
// 版本码指纹对照实验：同一账号同一请求体，只改版本码头与 body 的 ide_version_code。
// 不改 store、不走 pool，直接调 auth.headersFor + buildBody 后 fetch。
const auth = require('../../src/auth');
const store = require('../../src/credentials/store');
const { buildBody } = require('../../src/upstream/client');
const config = require('../../src/config');

(async () => {
  const id = process.argv[2] || 'acct_mtyjr9ucf4ep';
  const acct = store.get(id);
  if (!acct) { console.log('no account', id); return; }
  const authInfo = await auth.ensureAuth(id);
  const variants = [
    { name: 'aha app_version 20261217', code: '20261217' },
    { name: 'traeVersionCode 20250325', code: '20250325' },
    { name: 'extVersionCode 20260212', code: '20260212' },
    { name: 'buildVersion 2.3.122315', code: '2.3.122315' },
  ];
  const host = auth.getApiHost(authInfo);
  for (const v of variants) {
    const headers = auth.headersFor(authInfo, 'exp-' + Date.now() + '-' + v.code, undefined);
    headers['x-ide-version-code'] = v.code;
    headers['x-app-version-code'] = v.code;
    const body = buildBody(
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      'deepseek-v4.1-flash-1214', false, { accountId: id, requestId: 'exp-' + v.code }, authInfo,
    );
    body.ide_version_code = Number(v.code);
    try {
      const resp = await fetch(host + config.upstreamChatPath, {
        method: 'POST', headers, body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
      const text = await resp.text();
      console.log(v.name, '=>', resp.status, text.slice(0, 200).replace(/\n/g, ' '));
    } catch (e) {
      console.log(v.name, '=> ERR', e.message.slice(0, 160));
    }
  }
})();
