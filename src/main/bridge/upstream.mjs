import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { discover, readSkill } from './discovery.mjs';
import { authorizeWorkspaceFile } from './workspace-tools.mjs';

const direct = new Set(['dbx', 'context7', 'gsap-master', 'penpot', 'qgis']);
const providerForCapability = { database: 'dbx', docs: 'context7', design: 'penpot', animation: 'gsap-master', gis: 'qgis', workspace: 'fastctx' };
const toolCatalogTtl = 5 * 60 * 1000;
const fastctxNames = new Set(['inspect_local_file', 'replace']);
const excludedTool = /(?:^|[_\.\-])(?:terminal|shell|exec(?:ute)?_(?:code|python|script|command|javascript)|run_(?:python|shell|script|command)|arbitrary_code)(?:$|[_\.\-])/i;
const key = z.string().min(1).max(200);
const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const failure = message => ({ isError: true, content: [{ type: 'text', text: message }] });
const readableSkill = skill => !/(?:exploit|game-hacking|reverse-api|reverse-engineer|offensive|malware|jailbreak)/i.test(skill.name);
export const upstreamAvailable = item => item.enabled && item.transport === 'stdio' &&
  (direct.has(item.name) || item.name === 'fastctx');

async function connect(server) {
  const e = server.entry;
  const env = Object.fromEntries(Object.entries(e.env ?? {}).filter(([, v]) => typeof v === 'string'));
  const transport = new StdioClientTransport({
    command: path.normalize(e.command),
    args: server.name === 'fastctx' ? ['serve'] : (e.args ?? []).filter(x => typeof x === 'string'),
    env, stderr: 'ignore',
  });
  const client = new Client({ name: 'GemRelay', version: '0.5.0' });
  try { await client.connect(transport, { timeout: 10000 }); return client; }
  catch (error) { await client.close().catch(() => {}); throw error; }
}

export async function upstreamHub({ registry, inventory = discover, connectTo = connect, now = () => performance.now() } = {}) {
  const catalog = await inventory();
  const clients = new Map(), toolCache = new Map(), pendingLists = new Map();
  let closed = false;
  const available = upstreamAvailable;
  function invalidate(id) {
    toolCache.delete(id);
    pendingLists.delete(id);
  }
  function byId(id) {
    const item = catalog.servers.get(id);
    if (!item || !available(item)) throw Error('This Antigravity MCP is disabled or not available through GemRelay.');
    return item;
  }
  function clientFor(server) {
    if (closed) throw Error('The tunnel has stopped.');
    if (!clients.has(server.id)) {
      const pending = Promise.resolve().then(() => connectTo(server)).then(async client => {
        if (closed) { await client.close(); throw Error('The tunnel has stopped.'); }
        client.onclose = () => {
          if (clients.get(server.id) === pending) {
            clients.delete(server.id);
            invalidate(server.id);
          }
        };
        client.setNotificationHandler?.(ToolListChangedNotificationSchema, () => {
          if (clients.get(server.id) === pending) invalidate(server.id);
        });
        return client;
      });
      clients.set(server.id, pending);
      void pending.catch(() => { if (clients.get(server.id) === pending) clients.delete(server.id); });
    }
    return clients.get(server.id);
  }
  async function fetchTools(item, client) {
    const tools = [];
    let cursor, pages = 0;
    const seen = new Set();
    do {
      if (++pages > 30) throw Error('The upstream catalog has too many pages.');
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: 15000 });
      for (const tool of page.tools) {
        if (/^[A-Za-z0-9._-]{1,120}$/.test(tool.name) && !seen.has(tool.name) &&
            !excludedTool.test(tool.name) && (item.name !== 'fastctx' || fastctxNames.has(tool.name))) {
          tools.push(tool);
          seen.add(tool.name);
        }
      }
      if (cursor && cursor === page.nextCursor) throw Error('Upstream tool catalog pagination stalled.');
      cursor = page.nextCursor;
      if (tools.length > 500 || seen.size > 500) throw Error('The upstream tool catalog is too large.');
    } while (cursor);
    return tools;
  }
  async function catalogFor(item, refresh = false) {
    const { id } = item;
    if (closed) throw Error('The tunnel has stopped.');
    if (pendingLists.has(id)) return pendingLists.get(id);
    const cached = toolCache.get(id);
    if (!refresh && cached && now() < cached.expiresAt) return cached;
    toolCache.delete(id);
    const pending = (async () => {
      const client = await clientFor(item);
      const tools = await fetchTools(item, client);
      // A disconnect or tools/list_changed may have invalidated this fetch in flight.
      if (closed || pendingLists.get(id) !== pending) throw Error('The upstream tool catalog changed while loading. Retry discovery.');
      const entry = { client, tools, expiresAt: now() + toolCatalogTtl };
      toolCache.set(id, entry);
      return entry;
    })().finally(() => { if (pendingLists.get(id) === pending) pendingLists.delete(id); });
    pendingLists.set(id, pending);
    return pending;
  }
  const listTools = async (id, refresh) => (await catalogFor(byId(id), refresh)).tools;
  async function invoke(id, name, args = {}, projectId, serializeWrite) {
    const item = byId(id);
    const entry = await catalogFor(item);
    const { client, tools } = entry;
    if (!tools.some(t => t.name === name)) throw Error('This tool is not available. List the MCP tools first.');
    const call = async () => {
      if (item.name === 'fastctx') {
        if (!projectId) throw Error('Select a GemRelay project ID for FastCtx.');
        if (name === 'inspect_local_file') {
          if (Array.isArray(args.files) || typeof args.file_path !== 'string' || args.view || args.pdf_mode || args.pages)
            throw Error('FastCtx requires one project-relative text file.');
          args = { ...args, file_path: await authorizeWorkspaceFile(registry, projectId, args.file_path) };
        } else {
          if (typeof args.path !== 'string' || args.glob || args.fallback_encoding)
            throw Error('FastCtx replace requires one project-relative text file.');
          args = { ...args, path: await authorizeWorkspaceFile(registry, projectId, args.path, args.dry_run !== true) };
        }
      }
      if (closed || toolCache.get(id) !== entry) throw Error('This tool catalog changed. List the MCP tools again.');
      return client.callTool({ name, arguments: args }, undefined, { timeout: 25000 });
    };
    return serializeWrite && item.name === 'fastctx' && name === 'replace' && args.dry_run !== true
      ? serializeWrite(call) : call();
  }
  return {
    servers: () => [...catalog.servers.values()].map(item => ({
      id: item.id, name: item.name, source: item.source, transport: item.transport,
      enabled: item.enabled, available: available(item), projectRequired: item.name === 'fastctx',
    })),
    listTools, invoke,
    isListed: (id, tool) => toolCache.get(id)?.tools.some(item => item.name === tool) ?? false,
    async fastctx(name, args) {
      const item = [...catalog.servers.values()].find(server => server.name === 'fastctx' && available(server));
      if (!item) throw Error('FastCtx is not available.');
      return (await clientFor(item)).callTool({ name, arguments: args }, undefined, { timeout: 15000 });
    },
    get hasFastCtx() { return [...catalog.servers.values()].some(server => server.name === 'fastctx' && available(server)); },
    skills(offset, limit) {
      const list = [...catalog.skills.values()].sort((a, b) => a.id.localeCompare(b.id));
      return { total: list.length, skills: list.slice(offset, offset + limit).map(skill =>
        ({ id: skill.id, name: skill.name, source: skill.source, description: skill.description, available: readableSkill(skill) })),
        nextOffset: offset + limit < list.length ? offset + limit : null };
    },
    async skill(id, offset) {
      const skill = catalog.skills.get(id);
      if (!skill) throw Error('Skill not found.');
      // Skill documents may contain commands; the relay only returns the instruction text.
      if (!readableSkill(skill))
        throw Error('This Skill is available only in Antigravity.');
      return readSkill(skill, offset);
    },
    async close() {
      closed = true;
      await Promise.allSettled([...clients.values()].map(async pending => (await pending).close()));
      clients.clear(); toolCache.clear(); pendingLists.clear();
    },
  };
}

export function registerUpstream(mcp, hub, onToolCall, serializeWrite) {
  const observe = async (name, kind, started, response) => {
    try { await onToolCall?.({ tool: name, kind, success: !response.isError, durationMs: Math.round(performance.now() - started) }); }
    catch { /* Statistics cannot change the tool result. */ }
    return response;
  };
  const paging = { query: z.string().max(120).default(''), offset: z.number().int().min(0).max(500).default(0),
    limit: z.number().int().min(1).max(25).default(15) };
  const toolPage = async (server, { query, offset, limit }) => {
    try {
      const match = query.trim().toLowerCase();
      const tools = (await hub.listTools(server)).filter(t => !match || (t.name + ' ' + (t.description ?? '')).toLowerCase().includes(match));
      return result({ server, total: tools.length, tools: tools.slice(offset, offset + limit),
        nextOffset: offset + limit < tools.length ? offset + limit : null });
    }
    catch { return failure('This MCP could not list its tools. Check the Antigravity configuration and provider state.'); }
  };
  mcp.registerTool('antigravity_mcp_list', {
    description: 'List enabled MCP providers from the local Antigravity catalog and whether GemRelay can call them.',
    inputSchema: z.strictObject({}), annotations: readOnly,
  }, async () => result({ servers: hub.servers() }));
  mcp.registerTool('antigravity_mcp_tools', {
    description: 'Fetch original tool names, descriptions, annotations and JSON input schemas. Optionally search by name or description and continue with nextOffset.',
    inputSchema: z.strictObject({ server: key, ...paging }), annotations: readOnly,
  }, ({ server, ...page }) => toolPage(server, page));
  mcp.registerTool('antigravity_mcp_find', {
    title: 'Find Antigravity tools',
    description: 'Find the installed Antigravity tools for a capability such as database connections, SQL queries, documentation, design, animation, GIS or workspace files. Returns the server ID and matching tool schemas, or candidate server IDs if several are configured. Does not run tools.',
    inputSchema: z.strictObject({ capability: z.enum(Object.keys(providerForCapability)), ...paging }), annotations: readOnly,
  }, ({ capability, ...page }) => {
    const servers = hub.servers().filter(server => server.available && server.name === providerForCapability[capability]);
    return servers.length === 1 ? toolPage(servers[0].id, page) : result({ servers, tools: [] });
  });
  mcp.registerTool('antigravity_mcp_call', {
    description: 'Call an Antigravity tool by its known server ID, original name and input schema. Pass exactly one original arguments object or its JSON serialization in argumentsJson. FastCtx requires a GemRelay project ID and a project-relative file; DBX enforces its own connection permissions.',
    inputSchema: z.strictObject({ server: key, tool: key, arguments: z.record(z.string(), z.unknown()).optional(),
      argumentsJson: z.string().max(65536).optional(), projectId: key.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async ({ server, tool, arguments: values, argumentsJson, projectId }) => {
    const started = performance.now();
    if (values && argumentsJson !== undefined) return failure('Use either arguments or argumentsJson.');
    let args = values ?? {};
    if (argumentsJson !== undefined) {
      try { args = JSON.parse(argumentsJson); } catch { return failure('argumentsJson must be a JSON object.'); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) return failure('argumentsJson must be a JSON object.');
    }
    let response;
    try { response = await hub.invoke(server, tool, args, projectId, serializeWrite); }
    catch (error) {
      const detail = error.message;
      response = failure(/^(?:This Antigravity MCP|This tool is not available|This tool catalog changed|Select a GemRelay|FastCtx requires|FastCtx replace requires|The project|Use a project-relative)/.test(detail)
        ? detail : 'The upstream tool failed. Check its arguments and local provider state.');
    }
    return hub.isListed(server, tool) ? observe(server + '/' + tool, 'tool', started, response) : response;
  });
  mcp.registerTool('antigravity_skills_list', {
    description: 'List local Antigravity Skill names and descriptions. This does not execute skills.',
    inputSchema: z.strictObject({ offset: z.number().int().nonnegative().max(10000).default(0),
      limit: z.number().int().min(1).max(40).default(20) }), annotations: readOnly,
  }, async ({ offset, limit }) => result(hub.skills(offset, limit)));
  mcp.registerTool('antigravity_skill_read', {
    description: 'Read the instruction document for a listed Antigravity Skill, in pages. This does not execute Skill scripts.',
    inputSchema: z.strictObject({ id: key, offset: z.number().int().min(0).max(262144).default(0) }), annotations: readOnly,
  }, async ({ id, offset }) => {
    const started = performance.now();
    let response;
    try { response = result(await hub.skill(id, offset)); }
    catch { response = failure('This Antigravity Skill could not be read.'); }
    return observe(('skill/' + id).slice(0, 200), 'skill', started, response);
  });
}
