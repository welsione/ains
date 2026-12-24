import assert from 'node:assert/strict';

const base = process.env.E2E_BASE_URL;
for (const route of ['/api/health', '/api/context', '/api/service-nodes', '/api/workflows']) {
  const response = await fetch(base + route);
  assert.equal(response.status, 200, route);
  const body = await response.json();
  if (route === '/api/health') assert.equal(body.ok, true);
  else assert.equal(body.status, 0);
}
console.log('APP_API_PASS');
