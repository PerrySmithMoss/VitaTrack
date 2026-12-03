import assert from 'node:assert/strict';
import test from 'node:test';

const origin = 'http://127.0.0.1:3000';
const request = (path) => fetch(new URL(path, origin), {
  redirect: 'manual',
  signal: AbortSignal.timeout(10000),
});

test('the built client serves login and signup and links back from signup', async () => {
  const login = await request('/');
  assert.equal(login.status, 200);
  assert.match(await login.text(), /<title\b[^>]*>VitaTrack<\/title>/);

  const signup = await request('/sign-up');
  assert.equal(signup.status, 200);
  const html = await signup.text();
  assert.match(html, /<title\b[^>]*>Sign up \| VitaTrack<\/title>/);
  assert.match(html, /<form\b/);
  assert.match(html, /<a\b[^>]+href="\/"/);
});

test('the built client proxies health to the fixture API revision', async () => {
  assert.match(process.env.APP_REVISION ?? '', /^[a-f0-9]{40}$/);
  const health = await request('/api/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-app-revision'), process.env.APP_REVISION);
  assert.deepEqual(await health.json(), { status: 'ok' });
});
