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
  const find = exposed.get('antigravity_mcp_find');
  assert.deepEqual((await find({ capability: 'database', query: 'query', offset: 0, limit: 15 })).structuredContent,
    { server: 'dbx', total: 1, tools: [schema], nextOffset: null });
  assert.deepEqual((await find({ capability: 'gis', query: '', offset: 0, limit: 15 })).structuredContent,
    { servers: [], tools: [] });
  const withMultiple = new Map();
  const dbx = hub.servers().find(item => item.id === 'dbx');
  const plugin = { ...dbx, id: 'global/plugin/example/dbx' };
  registerUpstream({ registerTool: (name, _options, handler) => withMultiple.set(name, handler) }, {
    servers: () => [dbx, plugin], listTools: () => assert.fail('Discovery must not choose an ambiguous provider'),
  });
  assert.deepEqual((await withMultiple.get('antigravity_mcp_find')({ capability: 'database' })).structuredContent,
    { servers: [dbx, plugin], tools: [] });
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

test('tool discovery shares one catalog fetch and refreshes on expiry, change and disconnect', async t => {
  let tick = 0, connections = 0, lists = 0, catalogName = 'dbx_first', client, changed, hold, fail = false;
  const names = async hub => (await hub.listTools('dbx')).map(tool => tool.name);
  const config = { id: 'dbx', name: 'dbx', transport: 'stdio', enabled: true };
  const hub = await upstreamHub({ now: () => tick,
    inventory: async () => ({ servers: new Map([['dbx', config]]), skills: new Map() }),
    connectTo: async () => {
      connections++;
      client = { setNotificationHandler: (_schema, callback) => { changed = callback; },
        listTools: async () => {
          lists++;
          if (hold) await hold;
          if (fail) throw Error('fixture unavailable');
          return { tools: [{ name: catalogName, inputSchema: { type: 'object' } }] };
        },
        callTool: async () => ({ content: [] }), close: async () => {},
      };
      return client;
    },
  });
  t.after(() => hub.close());
  assert.deepEqual(await Promise.all([names(hub), names(hub), names(hub)]), Array(3).fill(['dbx_first']));
  await hub.invoke('dbx', 'dbx_first');
  assert.equal(lists, 1);
  catalogName = 'dbx_second';
  tick = 5 * 60 * 1000 - 1;
  assert.deepEqual(await names(hub), ['dbx_first']);
  tick++;
  fail = true;
  await assert.rejects(names(hub), /fixture unavailable/);
  fail = false;
  assert.deepEqual(await names(hub), ['dbx_second']);
  catalogName = 'dbx_third';
  await changed();
  await assert.rejects(hub.invoke('dbx', 'dbx_second'), /This tool is not available/);
  assert.deepEqual(await names(hub), ['dbx_third']);
  const oldChange = changed;
  client.onclose();
  catalogName = 'dbx_fourth';
  assert.deepEqual(await names(hub), ['dbx_fourth']);
  await oldChange();
  assert.deepEqual(await names(hub), ['dbx_fourth']);
  assert.equal(connections, 2);
  assert.equal(lists, 5);

  let release;
  hold = new Promise(resolve => { release = resolve; });
  const stale = assert.rejects(hub.listTools('dbx', true), /catalog changed/i);
  await new Promise(resolve => setImmediate(resolve));
  await changed();
  hold = null;
  release();
  await stale;
  catalogName = 'dbx_fifth';
  assert.deepEqual(await names(hub), ['dbx_fifth']);
});
