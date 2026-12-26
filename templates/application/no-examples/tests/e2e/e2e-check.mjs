import assert from 'node:assert/strict';

const base = process.env.E2E_BASE_URL;
const configResponse = await fetch(base + '/config.js');
assert.equal(configResponse.status, 200, '/config.js');
const configMatch = /window\.__AINS_CONFIG__\s*=\s*(\{[\s\S]*?\});/.exec(await configResponse.text());
assert.ok(configMatch, 'config.js must expose window.__AINS_CONFIG__');
const authToken = JSON.parse(configMatch[1]).authToken;
assert.ok(authToken, 'config.js must include authToken');
for (const route of ['/api/health', '/api/context', '/api/service-nodes', '/api/workflows']) {
  const response = await fetch(base + route, {
    headers: route === '/api/health' ? {} : { authorization: `Bearer ${authToken}` },
  });
  assert.equal(response.status, 200, route);
  const body = await response.json();
  if (route === '/api/health') assert.equal(body.ok, true);
  else assert.equal(body.status, 0);
}
console.log('APP_API_PASS');
