import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, link, symlink, writeFile, rename } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import path from 'node:path';
import { createWorkspaceApp } from '../src/main/bridge/workspace-http.mjs';
import { workspaceTaskStore } from '../src/main/bridge/workspace-tasks.mjs';
import { windowsStartupTimeoutMs } from '../src/main/bridge/task-process.mjs';

const nativeBuildWait = process.platform === 'win32' ? windowsStartupTimeoutMs + 10_000 : 8_000;

test('confidential OAuth and project permissions are enforced on one stable MCP endpoint', async t => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'unified-ws-http-')));
  const one = path.join(base, 'one'), two = path.join(base, 'two'), outside = path.join(base, 'outside');
  await Promise.all([mkdir(one), mkdir(two), mkdir(outside)]);
  const registry = path.join(base, 'projects.json');
  const p1 = { id: 'p-aaaaaaaaaaaa', name: 'Alpha', path: one, access: 'read' };
  const p2 = { id: 'p-bbbbbbbbbbbb', name: 'Beta', path: two, access: 'write' };
  const save = async projects => {
    const staging = registry + '.tmp';
    await writeFile(staging, JSON.stringify({ version: 1, projects }));
    await rename(staging, registry);
  };
  await save([p1, p2]);
  await Promise.all([writeFile(path.join(one, 'README.md'), 'alpha'), writeFile(path.join(two, 'README.md'), 'beta'),
    writeFile(path.join(outside, 'private-file.txt'), 'outside'), writeFile(path.join(two, '.env'), 'private')]);
  await link(path.join(outside, 'private-file.txt'), path.join(two, 'hard.txt'));
  await symlink(outside, path.join(two, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir');
  let handler;
  const taskSessions = [];
  const server = createServer((req, res) => handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await Promise.all(taskSessions.map(session => session.close()));
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await rm(base, { recursive: true });
  });
  const loopback = 'http://127.0.0.1:' + server.address().port;
  const origin = 'https://fixture.ngrok-free.dev';
  const redirect = 'https://oauth-redirect.googleusercontent.com/r/custom-mcp-fixture';
  let savedOAuth, controls;
  const storage = { load: () => savedOAuth, save: v => { savedOAuth = structuredClone(v); } };
  const tasks = workspaceTaskStore({ file: path.join(base, 'task-profiles.json'), registry, save: writeFile,
    findToolchain: () => ({ exe: process.execPath, npm: process.env.npm_execpath }) });
  const trace = [];
  const appConfig = { origin, registry, tasks, onTaskSession: session => taskSessions.push(session),
    traceOAuth: event => trace.push(event), onManualClient: client => { controls = client; } };
  handler = createWorkspaceApp({ ...appConfig, storage });
  const go = (where, options) => fetch(loopback + where, { ...options, redirect: 'manual', signal: AbortSignal.timeout(5000) });
  const postJson = (where, payload, extra = {}) => go(where, { method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra },
    body: JSON.stringify(payload) });
  const form = (where, payload, extra) => go(where, { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...extra }, body: new URLSearchParams(payload) });
  const unauthenticated = await postJson('/mcp', {});
  assert.equal(unauthenticated.status, 401);
  const challengeHeader = unauthenticated.headers.get('www-authenticate');
  assert.match(challengeHeader, /oauth-protected-resource\/mcp/);
  assert.doesNotMatch(challengeHeader, /error=/);
  const invalidBearer = await postJson('/mcp', {}, { authorization: 'Bearer invalid-fixture-token' });
  assert.equal(invalidBearer.status, 401);
  assert.match(invalidBearer.headers.get('www-authenticate'), /error="invalid_token"/);
  const iconReply = await go('/gemrelay-icon.png');
  assert.equal(iconReply.status, 200);
  assert.match(iconReply.headers.get('content-type'), /^image\/png/);
  assert.match(iconReply.headers.get('cache-control'), /public, max-age=/);
  assert.deepEqual(Buffer.from(await iconReply.arrayBuffer()), await readFile(new URL('../assets/icons/gemrelay.png', import.meta.url)));
  assert.equal((await go('/gemrelay-icon.svg')).status, 404);
  const metadata = await go('/.well-known/oauth-protected-resource');
  assert.equal(metadata.status, 200);
  assert.deepEqual(await metadata.json(), await (await go('/.well-known/oauth-protected-resource/mcp')).json());
  const authorizationMetadata = await go('/.well-known/oauth-authorization-server');
  assert.equal(authorizationMetadata.status, 200);
  assert.equal((await authorizationMetadata.json()).registration_endpoint, undefined);
  assert.equal((await postJson('/register', { redirect_uris: [redirect], gemRelayManual: true })).status, 404);
  assert.equal((await form('/confirm', {})).status, 404);
  await controls.setup(redirect);
  const client = { client_id: controls.credential('id'), client_secret: controls.credential('secret') };
  const verifier = 'V'.repeat(64), challenge = createHash('sha256').update(verifier).digest('base64url');
  const request = { client_id: client.client_id, redirect_uri: redirect, resource: origin + '/mcp',
    response_type: 'code', code_challenge_method: 'S256', code_challenge: challenge, state: 'fixture-state' };
  const authorize = fields => go('/authorize?' + new URLSearchParams({ ...request, ...fields }));
  assert.equal((await authorize({ redirect_uri: redirect + '-other' })).status, 400);
  assert.equal((await authorize({ state: 's'.repeat(4097) })).status, 302);
  assert.equal((await authorize({ resource: origin + '/other' })).status, 302);
  assert.equal((await authorize({ code_challenge_method: 'plain' })).status, 302);
  const longState = 'fixture-state.' + 's'.repeat(900);
  const next = await authorize({ state: longState });
  assert.equal(next.status, 303);
  const cb = new URL(next.headers.get('location'));
  assert.equal(cb.origin + cb.pathname, redirect);
  assert.equal(cb.searchParams.get('state'), longState);
  const tokenFields = { grant_type: 'authorization_code', client_id: client.client_id, client_secret: client.client_secret,
    code: cb.searchParams.get('code'), code_verifier: verifier, redirect_uri: redirect };
  const { client_secret: _secret, ...noSecret } = tokenFields;
  assert.equal((await form('/token', noSecret)).status, 400);
  assert.equal((await form('/token', { ...tokenFields, client_secret: 'wrong' })).status, 400);
  assert.equal((await form('/token', { ...tokenFields, code_verifier: 'W'.repeat(64) })).status, 400);
  const issued = await form('/token', tokenFields);
  assert.equal(issued.status, 200);
  const result = await issued.json();
  assert.equal((await form('/token', tokenFields)).status, 400);
  const auth = { authorization: 'Bearer ' + result.access_token };
  let id = 0;
  const rpc = async (method, params, headers = auth) => {
    const reply = await postJson('/mcp', { jsonrpc: '2.0', id: ++id, method, params }, headers);
    assert.equal(reply.status, 200);
    return (await reply.json()).result;
  };
  const initialized = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'test', version: '0.1.0' } });
  assert.deepEqual(initialized.serverInfo.icons, [{ src: origin + '/gemrelay-icon.png', mimeType: 'image/png', sizes: ['256x256'] }]);
  assert.match(initialized.instructions, /shared projects/i);
  assert.doesNotMatch(initialized.instructions, /DBX/);
  const run = (name, args = {}, headers) => rpc('tools/call', { name, arguments: args }, headers);
  const listed = await run('workspace_projects');
  assert.deepEqual(listed.structuredContent.projects.map(x => x.id), [p1.id, p2.id]);
  assert.ok(!JSON.stringify(listed).includes(base));
  assert.equal((await run('workspace_read', { projectId: p1.id, path: 'README.md' })).structuredContent.content, 'alpha');
  const previous = (await run('workspace_read', { projectId: p2.id, path: 'README.md' })).structuredContent.revision;
  const write = { projectId: p2.id, path: 'README.md', content: 'beta edited', revision: previous };
  assert.equal((await run('workspace_write', { ...write, projectId: p1.id })).isError, true);
  for (const name of ['.env', '../one/README.md', 'hard.txt', 'linked-dir/private-file.txt', 'README.md:extra'])
    assert.equal((await run('workspace_read', { projectId: p2.id, path: name })).isError, true);
  assert.ok((await run('workspace_write', write)).structuredContent.reference);
  assert.equal(await readFile(path.join(two, 'README.md'), 'utf8'), 'beta edited');
  assert.equal((await run('workspace_write', write)).isError, true);
  assert.ok((await run('workspace_write', { ...write, path: 'new.txt', revision: null })).structuredContent.reference);
  const workspaceCatalog = (await rpc('tools/list', {})).tools;
  assert.equal(workspaceCatalog.find(tool => tool.name === 'workspace_search').annotations.readOnlyHint, true);
  assert.equal(workspaceCatalog.find(tool => tool.name === 'workspace_patch').annotations.destructiveHint, true);
  for (const name of ['workspace_files', 'workspace_git_status', 'workspace_git_diff'])
    assert.equal(workspaceCatalog.find(tool => tool.name === name).annotations.readOnlyHint, true);
  assert.equal((await run('workspace_git_status', { projectId: p2.id })).structuredContent.available, false);
  const search = (await run('workspace_search', { projectId: p2.id, query: 'beta edited' })).structuredContent;
  assert.deepEqual(search.matches.map(hit => hit.path).sort(), ['README.md', 'new.txt']);
  const section = (await run('workspace_read', { projectId: p2.id, path: 'new.txt', startLine: 1, lineCount: 1 })).structuredContent;
  assert.equal(section.content, 'beta edited');
  const patch = { projectId: p2.id, path: 'new.txt', revision: section.revision,
    edits: [{ startLine: 1, endLine: 1, lines: ['edited through MCP'] }] };
  assert.equal((await run('workspace_patch', patch)).structuredContent.wouldChange, true);
  assert.equal(await readFile(path.join(two, 'new.txt'), 'utf8'), 'beta edited');
  assert.equal((await run('workspace_patch', { ...patch, dryRun: false })).structuredContent.changed, true);
  assert.equal(await readFile(path.join(two, 'new.txt'), 'utf8'), 'edited through MCP');
  assert.match(initialized.instructions, /explicit user confirmation/);
  const tool = name => workspaceCatalog.find(item => item.name === name);
  assert.equal(tool('workspace_preview_changes').annotations.readOnlyHint, true);
  const operationSchema = tool('workspace_preview_changes').inputSchema.properties.changes.items;
  assert.equal(operationSchema.oneOf, undefined);
  assert.deepEqual(operationSchema.properties.op.enum, ['edit', 'create', 'delete', 'move', 'copy', 'replace']);
  assert.equal(tool('workspace_apply_changes').annotations.destructiveHint, true);
  assert.equal(tool('workspace_apply_changes').annotations.readOnlyHint, false);
  const fileRevision = text => createHash('sha256').update(text).digest('hex');
  const read = name => readFile(path.join(two, name), 'utf8');
  await writeFile(path.join(two, 'retire.txt'), 'obsolete');
  const changes = [
    { op: 'edit', path: 'README.md', revision: fileRevision('beta edited'), edits: [{ startLine: 1, endLine: 1, lines: ['batch edit'] }] },
    { op: 'move', path: 'new.txt', to: 'moved.txt', revision: fileRevision('edited through MCP') },
    { op: 'delete', path: 'retire.txt', revision: fileRevision('obsolete') },
    { op: 'create', path: 'added.txt', content: 'new file' },
  ];
  const preview = (await run('workspace_preview_changes', { projectId: p2.id, changes })).structuredContent;
  assert.equal(preview.status, 'preview');
  assert.deepEqual(preview.changes.map(change => change.op), ['edit', 'move', 'delete', 'create']);
  assert.equal(preview.changes[0].edits[0].after[0], 'batch edit');
  assert.equal(await read('README.md'), 'beta edited');
  assert.equal(await read('retire.txt'), 'obsolete');
  await assert.rejects(read('moved.txt'), { code: 'ENOENT' });
  await assert.rejects(read('added.txt'), { code: 'ENOENT' });
  const batch = { projectId: p2.id, previewId: preview.previewId };
  assert.equal((await run('workspace_apply_changes', { ...batch, changes })).isError, true);
  assert.equal((await run('workspace_apply_changes', { ...batch, projectId: p1.id })).structuredContent.status, 'invalid_preview');
  const otherCallback = new URL((await authorize({})).headers.get('location'));
  const otherSession = await (await form('/token', { ...tokenFields, code: otherCallback.searchParams.get('code') })).json();
  assert.equal((await run('workspace_apply_changes', batch, { authorization: 'Bearer ' + otherSession.access_token }))
    .structuredContent.status, 'invalid_preview');
  const refreshResponse = await form('/token', { client_id: client.client_id, client_secret: client.client_secret,
    grant_type: 'refresh_token', refresh_token: result.refresh_token });
  assert.equal(refreshResponse.status, 200);
  const fresh = { authorization: 'Bearer ' + (await refreshResponse.json()).access_token };
  const applied = (await run('workspace_apply_changes', batch, fresh)).structuredContent;
  assert.equal(applied.status, 'applied');
  assert.equal(await read('README.md'), 'batch edit');
  assert.equal(await read('moved.txt'), 'edited through MCP');
  assert.equal(await read('added.txt'), 'new file');
  await assert.rejects(read('new.txt'), { code: 'ENOENT' });
  await assert.rejects(read('retire.txt'), { code: 'ENOENT' });
  assert.deepEqual((await run('workspace_apply_changes', batch)).structuredContent, applied);
  for (const response of [preview, applied]) assert.ok(!JSON.stringify(response).includes(base));
  await t.test('OAuth MCP handoff applies a patch, reads real build diagnostics, then repairs the build',
    { skip: !process.env.npm_execpath?.endsWith('npm-cli.js'), timeout: 2 * nativeBuildWait + 10_000 }, async () => {
      const projectId = p2.id, source = 'build-fixture.mjs';
      const failing = 'console.error("fixture: missing configuration"); process.exitCode = 3;';
      const repaired = 'console.log("fixture: build repaired");';
      await writeFile(path.join(two, 'package.json'), JSON.stringify({ scripts: { build: 'node build-fixture.mjs' } }));
      await tasks.enable(projectId, true);
      const available = (await run('workspace_task_list', { projectId })).structuredContent;
      assert.deepEqual(available.tasks, []);
      assert.ok(!JSON.stringify(available).includes(process.execPath));
      assert.equal((await run('exec_command', { projectId, cmd: 'npm run build && echo fixture' })).isError, true);
      async function editWithPreview(change) {
        const { previewId } = (await run('workspace_preview_changes', { projectId, changes: [change] })).structuredContent;
        const result = await run('workspace_apply_changes', { projectId, previewId });
        assert.equal(result.structuredContent?.status, 'applied', JSON.stringify(result));
      }
      async function build() {
        const request = await run('exec_command', { projectId, cmd: 'npm run build' });
        const command_id = request.structuredContent?.command_id;
        assert.ok(command_id, JSON.stringify(request));
        assert.equal(request.structuredContent.status, 'awaiting_approval');
        assert.equal((await run('read_output', { projectId, command_id },
          { authorization: 'Bearer ' + otherSession.access_token })).isError, true);
        await taskSessions[0].decision(command_id, true);
        const deadline = performance.now() + nativeBuildWait;
        let last;
        do {
          const result = await run('read_output', { projectId, command_id });
          assert.ok(result.structuredContent, JSON.stringify(result));
          last = result.structuredContent;
          if (!['awaiting_approval', 'starting', 'running', 'stopping'].includes(last.status)) return last;
          await wait(50);
        } while (performance.now() < deadline);
        assert.fail(`Build did not finish in ${nativeBuildWait} ms. Last status: ${last.status}. ${last.stderr?.text?.slice(-600) ?? ''}`);
      }
      const diagnostic = build => `${build.status}${build.reason ? ` (${build.reason})` : ''}: ${build.stderr?.text?.slice(-600) ?? ''}`;
      await editWithPreview({ op: 'create', path: source, content: failing });
      const failedBuild = await build();
      assert.equal(failedBuild.exit_code, 3, diagnostic(failedBuild));
      assert.match(failedBuild.stderr.text, /missing configuration/);
      const current = (await run('workspace_read', { projectId, path: source })).structuredContent;
      await editWithPreview({ op: 'replace', path: source, revision: current.revision, content: repaired });
      const successful = await build();
      assert.equal(successful.exit_code, 0, diagnostic(successful));
      assert.match(successful.stdout.text, /build repaired/);
    });
  await save([{ ...p2, access: 'read' }]);
  assert.equal((await run('workspace_read', { projectId: p1.id, path: 'README.md' })).isError, true);
  assert.equal((await run('workspace_write', { ...write, path: 'missing.txt', revision: null })).isError, true);
  handler = createWorkspaceApp({ ...appConfig, storage, extensions: {
    servers: () => [{ id: 'dbx', name: 'dbx', available: true }],
    listTools: async () => [{ name: 'dbx_list_connections', inputSchema: { type: 'object' } }],
  } });
  const withExtensions = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'test', version: '0.1.0' } });
  assert.match(withExtensions.instructions, /DBX database connections/);
  assert.match(withExtensions.instructions, /reused within the conversation/);
  const tools = (await rpc('tools/list', {})).tools;
  assert.equal(tools.find(tool => tool.name === 'antigravity_mcp_find').annotations.readOnlyHint, true);
  const discovery = await run('antigravity_mcp_find', { capability: 'database' });
  assert.equal(discovery.structuredContent.server, 'dbx');
  assert.equal(discovery.structuredContent.tools[0].name, 'dbx_list_connections');
  const refreshed = await form('/token', { client_id: client.client_id, client_secret: client.client_secret,
    grant_type: 'refresh_token', refresh_token: result.refresh_token });
  assert.equal(refreshed.status, 200);
  assert.equal((await refreshed.json()).refresh_token, result.refresh_token);
  const revoked = await form('/revoke', { client_id: client.client_id, client_secret: client.client_secret, token: result.refresh_token });
  assert.equal(revoked.status, 200);
  assert.equal((await postJson('/mcp', {}, auth)).status, 401);
  for (const [stage, status] of [['资源发现（根路径）', 200], ['客户端注册', 404], ['请求授权码', 303],
    ['交换令牌', 200]]) assert.ok(trace.some(event => event.stage === stage && event.status === status));
  for (const reason of ['OAuth state 超长', 'MCP 资源地址不匹配', '缺少或未使用 S256 PKCE'])
    assert.ok(trace.some(event => event.status === 302 && event.reason === reason));
  assert.ok(trace.every(event => ['stage,method,status', 'stage,method,status,reason'].includes(Object.keys(event).join(','))));
  for (const secret of [client.client_secret, result.access_token, cb.searchParams.get('code'), 'fixture-state'])
    assert.ok(!JSON.stringify(trace).includes(secret));
});
