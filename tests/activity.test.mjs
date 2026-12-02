import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { localActivity } from '../src/main/activity.mjs';

test('call history persists tool and Skill totals separately and strips unnecessary payloads', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'gemrelay-activity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = () => new Date(2026, 11, 2, 12).getTime();
  const ledger = await localActivity(root, { now });
  await ledger.record({ tool: 'workspace_read', durationMs: 8, success: true, arguments: 'never stored' });
  await ledger.record({ tool: 'dbx/dbx_execute_query', durationMs: 14, success: false });
  await ledger.record({ tool: 'skill/global/demo', kind: 'skill', durationMs: 1, success: true });
  assert.doesNotMatch(await readFile(path.join(root, 'gemrelay-activity.json'), 'utf8'), /never stored/);
  const snapshot = (await localActivity(root, { now })).snapshot();
  assert.deepEqual(snapshot.total, { success: 1, failure: 1, total: 2 });
  assert.equal(snapshot.today.total, 2);
  assert.equal(snapshot.skillCalls.total, 1);
  assert.equal(snapshot.logs[0].kind, 'skill');
  assert.equal(snapshot.logs[1].tool, 'dbx/dbx_execute_query');
  assert.equal(snapshot.recent.length, 7);
});
