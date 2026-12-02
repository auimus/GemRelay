import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { tunnelController } from '../src/main/ngrok.mjs';

test('ngrok session starts only after matching public health, disables inspect and stops cleanly', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'agy-ngrok-'));
  const origin = 'https://bridge-fixture.ngrok-free.app';
  const token = 'fixture-token-not-real';
  const states = [];
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  let local, terminated = false;
  child.kill = () => { terminated = true; child.emit('close', 0); };
  const instance = tunnelController({
    folder, registry: path.join(folder, 'antigravity-projects.json'), change: s => states.push(s.phase),
    getBinary: async () => 'official-binary-fixture',
    spawnAgent: (binary, args, options) => {
      assert.equal(binary, 'official-binary-fixture');
      assert.ok(args.includes('--inspect=false'));
      assert.ok(!args.includes(token));
      assert.equal(options.env.NGROK_AUTHTOKEN, token);
      local = args[1];
      return child;
    },
    probe: async requested => {
      assert.equal(requested, origin + '/healthz');
      return fetch(local + '/healthz');
    },
  });
  t.after(async () => { instance.stop(); await rm(folder, { recursive: true }); });
  await assert.rejects(instance.start(origin, ''));
  const online = await instance.start(origin, token);
  assert.equal(online.url, origin + '/mcp');
  assert.equal(online.pairing, undefined);
  assert.equal(online.phase, 'online');
  const cfg = await readFile(path.join(folder, 'ngrok-agent.yml'), 'utf8');
  assert.match(cfg, /web_addr: false/);
  assert.ok(!cfg.includes(token));
  instance.stop();
  assert.ok(terminated);
  assert.deepEqual(states, ['starting', 'starting', 'online', 'offline']);
  await assert.rejects(fetch(local + '/healthz'), /fetch failed/);
});
