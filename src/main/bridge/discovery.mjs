import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { parse } from 'jsonc-parser';

const skipped = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'vendor', 'dist', 'build']);

async function files(root) {
  try { return (await readdir(root)).sort(); }
  catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return []; throw e; }
}

async function isDirectory(root) {
  try { return (await stat(root)).isDirectory(); }
  catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false; throw e; }
}

async function text(p, limit) {
  const info = await stat(p);
  if (!info.isFile() || info.size > limit) throw Error('Document exceeds file limit or is not a regular file.');
  return (await readFile(p, 'utf8')).replace(/^\uFEFF/, '');
}

export async function discover({ home = path.join(homedir(), '.gemini'), workspace, allow } = {}) {
  const servers = new Map();
  const skills = new Map();
  const warnings = [];
  const roots = [{ dir: path.join(home, 'antigravity', 'builtin'), source: 'builtin' },
    { dir: path.join(home, 'config'), source: 'global' }];
  if (workspace) {
    const directories = [];
    for (let p = workspace;; p = path.dirname(p)) {
      directories.push(p);
      if ((await files(p)).includes('.git')) break;
      if (p === path.dirname(p)) { directories.length = 1; break; }
    }
    // Higher priority workspace entries replace lower priority global entries by name.
    for (const [i, dir] of directories.reverse().entries()) {
      for (const prefix of ['_agent', '_agents', '.agent', '.agents']) {
        roots.push({ dir: path.join(dir, prefix), source: 'workspace/' + i + '/' + prefix });
      }
    }
  }
  for (const root of roots) {
    const pluginDir = path.join(root.dir, 'plugins');
    for (const plugin of await files(pluginDir)) {
      const dir = path.join(pluginDir, plugin);
      if (await isDirectory(dir)) await add({ dir, source: root.source + '/plugin/' + plugin, pluginRoot: dir });
    }
    await add(root);
  }
  for (const server of servers.values()) {
    server.allowed = server.enabled && (!allow || allow.has(server.name));
  }
  return { servers, skills, warnings };

  async function add(root) {
    try {
      const cfg = await text(path.join(root.dir, 'mcp_config.json'), 1024 * 1024);
      const errors = [];
      const parsed = parse(cfg, errors, { allowTrailingComma: true });
      if (errors.length || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Invalid MCP file');
      const map = parsed.mcpServers;
      if (map && (typeof map !== 'object' || Array.isArray(map))) throw Error('Invalid MCP map');
      for (const [name, entry] of Object.entries(map ?? {})) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const command = typeof entry.command === 'string' && entry.command;
        const url = [entry.serverUrl, entry.httpUrl, entry.url].find(v => typeof v === 'string' && v);
        const transport = command && !url ? 'stdio' : url && !command ? 'http' : 'unknown';
        const id = root.pluginRoot ? root.source + '/' + name : name;
        servers.set(id, { id, name, source: root.source, transport, entry, url,
          pluginRoot: root.pluginRoot, enabled: entry.disabled !== true && entry.enabled !== false });
      }
    } catch (e) {
      if (e.code !== 'ENOENT') warnings.push(root.source + ': MCP config ignored');
    }
    const skillRoot = path.join(root.dir, 'skills');
    await visit(skillRoot, 0, new Set());

    async function visit(dir, depth, seen) {
      if (depth > 7 || !(await isDirectory(dir))) return;
      try {
        const resolved = await realpath(dir);
        if (seen.has(resolved)) return;
        seen.add(resolved);
        const children = await files(dir);
        if (depth && children.includes('SKILL.md')) {
          const file = path.join(dir, 'SKILL.md');
          try {
            const body = await text(file, 256 * 1024);
            const front = body.match(/^---\r?\n([\s\S]{0,16000}?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
            const name = unquote(front.match(/^name:[ \t]*([^\r\n]+)$/m)?.[1]) || path.basename(dir);
            const description = unquote(front.match(/^description:[ \t]*([^\r\n]+)$/m)?.[1]);
            const id = root.source + '/' + path.relative(skillRoot, dir).split(path.sep).join('/');
            skills.set(id, { id, name, source: root.source, description: description?.slice(0, 420) ?? '',
              file, resolved: await realpath(file) });
          } catch { warnings.push(root.source + ': an unreadable Skill was skipped'); }
        }
        for (const child of children) {
          if (!skipped.has(child.toLowerCase()) && child !== 'SKILL.md') await visit(path.join(dir, child), depth + 1, seen);
        }
      } catch { warnings.push(root.source + ': an unreadable skill directory was skipped'); }
    }
  }
}

function unquote(s) {
  return s?.trim().replace(/^(["'])(.*)\1$/, '$2');
}

export async function readSkill(skill, offset) {
  if (await realpath(skill.file) !== skill.resolved) throw Error('The skill path changed; restart the MCP server.');
  const contents = await text(skill.resolved, 256 * 1024);
  const limit = 12000;
  const body = contents.slice(offset, offset + limit);
  return { id: skill.id, name: skill.name, content: body, offset,
    nextOffset: offset + limit < contents.length ? offset + limit : null };
}
