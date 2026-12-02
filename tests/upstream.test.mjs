import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerUpstream, upstreamHub } from '../src/main/bridge/upstream.mjs';

test('MCP catalog relays DBX schemas, enforces FastCtx project scopes and reads Skill text', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gemrelay-upstream-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = path.join(root, 'projects.json'), id = 'p-aabbccddee01';
  const file = path.join(root, 'README.md');
  const skillFile = path.join(root, 'SKILL.md');
  await Promise.all([
    writeFile(registry, JSON.stringify({ version: 1, projects: [{ id, name: 'Fixture', path: root, access: 'read' }] })),
    writeFile(file, 'fixture'), writeFile(skillFile, 'example instructions'),
  ]);
  const config = (name, transport = 'stdio', enabled = true) => ({ id: name, name, transport, enabled, source: 'global' });
  const schema = { name: 'dbx_execute_query', description: 'Fixture query', inputSchema: { type: 'object',
    properties: { query: { type: 'string' } }, required: ['query'] }, annotations: { readOnlyHint: true } };
  const tool = name => ({ name, inputSchema: { type: 'object' } });
  const calls = [], closes = [];
  const hub = await upstreamHub({
    registry,
    inventory: async () => ({
      servers: new Map([['dbx', config('dbx')], ['fastctx', config('fastctx')], ['xterminal', config('xterminal', 'http')]]),
      skills: new Map([['global/demo', { id: 'global/demo', name: 'demo', source: 'global', description: 'fixture', file: skillFile, resolved: skillFile }]]),
    }),
    connectTo: async server => ({
      listTools: async () => ({ tools: server.id === 'dbx' ? [schema] : ['inspect_local_file', 'replace', 'run'].map(tool) }),
      callTool: async args => { calls.push([server.id, args]); return { content: [{ type: 'text', text: 'fixture reply' }] }; },
      close: async () => { closes.push(server.id); },
    }),
  });
  t.after(() => hub.close());
  assert.equal(hub.servers().find(s => s.id === 'xterminal').available, false);
  assert.deepEqual(await hub.listTools('dbx'), [schema]);
  assert.deepEqual((await hub.listTools('fastctx')).map(t => t.name), ['inspect_local_file', 'replace']);
  assert.equal((await hub.skill('global/demo', 0)).content, 'example instructions');
  const exposed = new Map(), events = [];
  registerUpstream({ registerTool: (name, _options, handler) => exposed.set(name, handler) }, hub, event => events.push(event));
  await exposed.get('antigravity_mcp_tools')({ server: 'dbx', query: '', offset: 0, limit: 15 });
  assert.equal(events.length, 0);
  await exposed.get('antigravity_mcp_call')({ server: 'dbx', tool: schema.name, argumentsJson: '{"query":"select 42"}' });
  assert.deepEqual(calls[0], ['dbx', { name: schema.name, arguments: { query: 'select 42' } }]);
  assert.equal(events[0].tool, 'dbx/dbx_execute_query');
  assert.ok(!JSON.stringify(events).includes('select 42'));
  await assert.rejects(hub.invoke('fastctx', 'inspect_local_file', { file_path: '../elsewhere.txt' }, id));
  await assert.rejects(hub.invoke('fastctx', 'replace', { path: 'README.md' }, id), /read-only/);
  await hub.invoke('fastctx', 'inspect_local_file', { file_path: 'README.md' }, id);
  assert.equal(calls[1][1].arguments.file_path, file);
  await exposed.get('antigravity_skill_read')({ id: 'global/demo', offset: 0 });
  assert.equal(events.at(-1).kind, 'skill');
  await hub.close();
  assert.deepEqual(closes.sort(), ['dbx', 'fastctx']);
});
