import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { store } from './storage.mjs';
import { workspaceToolNames } from './bridge/workspace-tools.mjs';

const logLimit = 300;
const dayLimit = 30;
const toolLimit = 600;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const counters = z.strictObject({ success: count, failure: count });
const tool = z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/);
const skillTool = 'antigravity_skill_read';
const eventSchema = z.strictObject({
  tool, kind: z.enum(['tool', 'skill']), success: z.boolean(), time: count.max(8640000000000000), durationMs: count.max(86400000),
});
const activitySchema = z.strictObject({
  version: z.literal(1),
  totals: z.record(tool, counters).refine(value => Object.keys(value).length <= toolLimit + 1),
  days: z.array(counters.extend({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })).max(dayLimit),
  logs: z.array(eventSchema).max(logLimit),
});
const empty = () => ({ success: 0, failure: 0 });
const dateKey = date => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
  String(date.getDate()).padStart(2, '0')].join('-');
const details = value => ({ ...value, total: value.success + value.failure });
const increment = (value, method) => { value[method] = Math.min(value[method] + 1, Number.MAX_SAFE_INTEGER); };

export async function localActivity(folder, { now = Date.now } = {}) {
  const file = path.join(folder, 'gemrelay-activity.json');
  let data = { version: 1, totals: {}, days: [], logs: [] };
  let canWrite = true, durable = true, queue = Promise.resolve();
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 512 * 1024) throw Error('Invalid activity file');
    data = activitySchema.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') canWrite = durable = false;
  }
  function snapshot() {
    const today = new Date(now());
    const recent = Array.from({ length: 7 }, (_, index) => {
      const date = dateKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6 + index));
      const bucket = data.days.find(day => day.date === date);
      return { date, ...details(bucket ? { success: bucket.success, failure: bucket.failure } : empty()) };
    });
    const names = [...new Set([...workspaceToolNames, ...Object.keys(data.totals)])].filter(name => name !== skillTool);
    const tools = names.map(name => ({ name, ...details(data.totals[name] ?? empty()) }))
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    const total = tools.reduce((acc, row) => ({
      success: acc.success + row.success, failure: acc.failure + row.failure,
    }), empty());
    return { durable, logLimit, tools, recent, total: details(total), today: recent.at(-1),
      skillCalls: details(data.totals[skillTool] ?? empty()), logs: data.logs.map(event => ({ ...event })) };
  }
  async function record({ tool: name, kind = 'tool', success, durationMs }) {
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') return;
    const entry = eventSchema.parse({ tool: name, kind, success, durationMs, time: now() });
    const outcome = success ? 'success' : 'failure';
    const bucketName = kind === 'skill' ? skillTool :
      Object.hasOwn(data.totals, name) || Object.keys(data.totals).length < toolLimit ? name : 'upstream/other';
    increment(data.totals[bucketName] ??= empty(), outcome);
    const date = dateKey(new Date(entry.time));
    let bucket = data.days.find(day => day.date === date);
    if (!bucket) {
      bucket = { date, ...empty() };
      data.days.push(bucket);
      data.days.sort((a, b) => b.date.localeCompare(a.date));
      data.days.length = Math.min(data.days.length, dayLimit);
    }
    if (kind === 'tool') increment(bucket, outcome);
    data.logs.unshift(entry);
    data.logs.length = Math.min(data.logs.length, logLimit);
    if (!canWrite) return;
    queue = queue.then(async () => {
      try { await store(file, JSON.stringify(data)); durable = true; }
      catch { durable = false; }
    });
    await queue;
  }
  return { snapshot, record };
}
