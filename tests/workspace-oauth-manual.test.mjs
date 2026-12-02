import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createWorkspaceApp } from '../src/main/bridge/workspace-http.mjs';

test('manual Gemini credentials are local, bound to the callback, and retained across bridge restarts', async t => {
  const origin = 'https://example.ngrok-free.dev';
  const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-fixture';
  const legacyClient = { client_id: 'legacy-client', client_secret: 'fixture-legacy-secret',
    token_endpoint_auth_method: 'client_secret_post', response_types: ['code'], redirect_uris: [redirectUri] };
  let state = { clients: [[legacyClient.client_id, legacyClient]] }, controls;
  const storage = { load: () => state, save: value => { state = structuredClone(value); } };
  const configure = () => createWorkspaceApp({ origin, storage,
    onManualClient: client => { controls = client; } });
  let handler = configure();
  const server = createServer((req, res) => handler(req, res)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (route, init) => fetch(base + route, { ...init, redirect: 'manual', signal: AbortSignal.timeout(3000) });
  const json = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  assert.equal(controls.status(), undefined);
  for (const invalid of [
    'https://example.test/r/custom', redirectUri + '?code=invalid', redirectUri + '#fragment',
    'http://oauth-redirect.googleusercontent.com/r/custom',
  ]) await assert.rejects(controls.setup(invalid), /重定向 URI/);
  await Promise.all([controls.setup(redirectUri), controls.setup(redirectUri)]);
  assert.equal(state.clients.length, 2);
  assert.deepEqual(controls.status(), { redirectUri });
  const id = controls.credential('id'), secret = controls.credential('secret');
  assert.notEqual(id, legacyClient.client_id);
  assert.notEqual(secret, legacyClient.client_secret);
  assert.equal((await request('/manual-client')).status, 404);
  const unauthenticated = await request('/mcp', json({}));
  assert.equal(unauthenticated.status, 401);

  handler = configure();
  assert.deepEqual(controls.status(), { redirectUri });
  assert.equal(controls.credential('id'), id);
  assert.equal(controls.credential('secret'), secret);
  const verifier = 'V'.repeat(64);
  const params = new URLSearchParams({ client_id: id, redirect_uri: redirectUri, response_type: 'code',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: origin + '/mcp' });
  const consent = await request('/authorize?' + params);
  assert.equal(consent.status, 303);
  assert.ok(new URL(consent.headers.get('location')).searchParams.get('code'));
  params.set('client_id', legacyClient.client_id);
  const legacy = await request('/authorize?' + params);
  assert.equal(legacy.status, 302);
  const rejected = new URL(legacy.headers.get('location'));
  assert.equal(rejected.searchParams.get('code'), null);
  assert.equal(rejected.searchParams.get('error'), 'invalid_request');
});
