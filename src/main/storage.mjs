import { readFile, writeFile, rename, realpath, lstat, mkdir, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ngrokOrigin } from './ngrok.mjs';

const id = z.string().regex(/^p-[a-f0-9]{12}$/);
const project = z.strictObject({ id, name: z.string().min(1).max(100), path: z.string().min(1).max(2048), access: z.enum(['read', 'write']) });
const registrySchema = z.strictObject({ version: z.literal(1), projects: z.array(project).max(100) });
const compare = s => process.platform === 'linux' ? s : s.toLowerCase();
export async function store(file, data) {
  const tmp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  try { await writeFile(tmp, data, { flag: 'wx', mode: 0o600 }); await rename(tmp, file); }
  finally { await unlink(tmp).catch(() => {}); }
}
async function load(file, fallback) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 256 * 1024) throw Error('配置文件无效。');
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
async function root(c) {
  if (!path.isAbsolute(c) || (process.platform === 'win32' && !/^[a-z]:\\/i.test(c))) throw Error('请选择本机项目目录。');
  const resolved = path.resolve(c);
  const canonical = await realpath(resolved);
  if (compare(canonical) !== compare(resolved) || !((await lstat(resolved)).isDirectory()) ||
      [path.parse(resolved).root, homedir()].some(d => compare(d) === compare(resolved)))
    throw Error('请选择具体目录，不要使用软链接、用户目录或磁盘根目录。');
  return canonical;
}
function overlaps(a, b) {
  let x = compare(a), y = compare(b);
  return x === y || x.startsWith(y + path.sep) || y.startsWith(x + path.sep);
}
export async function localStore(folder) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const privateFolder = await realpath(folder);
  const registry = path.join(folder, 'antigravity-projects.json');
  const settingsFile = path.join(folder, 'settings.json');
  let pending = Promise.resolve();
  const invoke = fn => {
    const result = pending.then(fn);
    pending = result.catch(() => {});
    return result;
  };
  const projects = async () => registrySchema.parse(await load(registry, { version: 1, projects: [] })).projects;
  const save = list => store(registry, JSON.stringify(registrySchema.parse({ version: 1, projects: list }), null, 2) + '\n');
  return {
    registry, projects,
    async getSettings() { return { origin: (await load(settingsFile, {})).origin ?? '' }; },
    async setOrigin(value) { const origin = ngrokOrigin(value); await store(settingsFile, JSON.stringify({ origin })); return origin; },
    add: directory => invoke(async () => {
      const current = await projects();
      const canonical = await root(directory);
      if (overlaps(privateFolder, canonical)) throw Error('应用数据目录不能共享。');
      if (current.some(x => overlaps(x.path, canonical))) throw Error('已有同名目录，或新目录与已有项目互相包含。');
      const data = { id: 'p-' + randomBytes(6).toString('hex'), path: canonical,
        name: path.basename(canonical).slice(0, 100), access: 'read' };
      await save([...current, data]);
      return data;
    }),
    permission: (value, access) => invoke(async () => {
      id.parse(value); z.enum(['read', 'write']).parse(access);
      const current = await projects();
      if (!current.some(x => x.id === value)) throw Error('项目已被移除。');
      await save(current.map(x => x.id === value ? { ...x, access } : x));
    }),
    remove: value => invoke(async () => { id.parse(value); await save((await projects()).filter(x => x.id !== value)); }),
    import: source => invoke(async () => {
      const old = registrySchema.parse(await load(source, null)).projects;
      const merged = await projects();
      let count = 0;
      for (const entry of old) {
        const canonical = await root(entry.path).catch(() => null);
        if (!canonical || overlaps(privateFolder, canonical) ||
          merged.some(x => overlaps(x.path, canonical) || x.id === entry.id) || merged.length >= 100) continue;
        // Kept IDs allow handoff continuity, but old write permission is never granted automatically.
        merged.push({ ...entry, path: canonical, access: 'read' });
        count++;
      }
      if (count) await save(merged);
      return { count, skipped: old.length - count };
    }),
  };
}
