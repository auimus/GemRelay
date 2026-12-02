import assert from 'node:assert/strict';
import test from 'node:test';
import { createReleaseUpdates, releasePage } from '../src/main/updates.mjs';

const latest = 'https://api.github.com/repos/auimus/GemRelay/releases/latest';
const listing = 'https://api.github.com/repos/auimus/GemRelay/releases?per_page=1';
const json = (value, status = 200, headers) => Response.json(value, { status, headers });
const stable = tag_name => ({ tag_name, draft: false, prerelease: false, html_url: 'https://example.invalid/untrusted' });

test('compares GitHub release versions numerically and derives links on the fixed repository', async () => {
  let data = stable('v0.10.0');
  const checker = createReleaseUpdates({ version: '0.9.0', request: async (url, options) => {
    assert.equal(url, latest);
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.ok(options.signal instanceof AbortSignal);
    return json(data);
  } });
  assert.equal(checker.downloadPage(), releasePage);
  assert.deepEqual(await checker.check(), { status: 'available', version: '0.10.0' });
  assert.equal(checker.downloadPage(), releasePage + '/tag/v0.10.0');
  data = stable('0.9.0+build.2');
  assert.deepEqual(await checker.check(), { status: 'current', version: '0.9.0' });
  assert.equal(checker.downloadPage(), releasePage);
  data = stable('v0.8.9');
  assert.deepEqual(await checker.check(), { status: 'ahead', version: '0.8.9' });
  data = { ...stable('v1.0.0-rc.2'), prerelease: true };
  assert.deepEqual(await checker.check(), { status: 'unpublished' });
  data = stable('../../elsewhere');
  assert.deepEqual(await checker.check(), { status: 'invalid_release' });
  const beta = createReleaseUpdates({ version: '0.9.0-beta.1', request: async () => json(stable('v0.9.0')) });
  assert.equal((await beta.check()).status, 'available');
});

test('distinguishes no stable release from an inaccessible repository, rate limits and GitHub errors', async () => {
  let access = false, responseCode = 404;
  const calls = [];
  const checker = createReleaseUpdates({ version: '0.5.0', request: async (url, options) => {
    calls.push([url, options.headers.Authorization]);
    if (responseCode === 403) return json({}, 403, { 'x-ratelimit-remaining': '0' });
    if (url === listing && access) return json([]);
    return json({ message: 'fixture upstream error' }, responseCode);
  } });
  assert.deepEqual(await checker.check(), { status: 'unreachable_repo' });
  assert.deepEqual(calls, [[latest, undefined], [listing, undefined]]);
  access = true;
  assert.deepEqual(await checker.check(), { status: 'unpublished' });
  assert.deepEqual(calls.at(-1), [listing, undefined]);
  responseCode = 401;
  assert.deepEqual(await checker.check(), { status: 'unreachable_repo' });
  responseCode = 403;
  assert.deepEqual(await checker.check(), { status: 'rate_limited' });
  responseCode = 502;
  assert.deepEqual(await checker.check(), { status: 'error' });
});

test('coalesces simultaneous checks and handles network or timeout failures without leaking error details', async () => {
  let fetchCount = 0, fail = false;
  const request = async () => {
    fetchCount++;
    if (fail) throw new Error('fixture internal network error');
    return json(stable('v0.5.1'));
  };
  const checker = createReleaseUpdates({ version: '0.5.0', request });
  const results = await Promise.all([checker.check(), checker.check(), checker.check()]);
  assert.equal(fetchCount, 1);
  assert.equal(results.every(value => value.status === 'available'), true);
  fail = true;
  assert.deepEqual(await checker.check(), { status: 'network_error' });
  assert.equal(checker.downloadPage(), releasePage);
});
