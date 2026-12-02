// The relay as systemd runs it: SIGTERM closes sockets and the database and exits 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELAY = fileURLToPath(new URL('../server/relay.js', import.meta.url));

test('SIGTERM shuts the relay down cleanly', { skip: process.platform === 'win32' && 'Windows has no SIGTERM' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-sig-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [RELAY], {
    env: { ...process.env, PORT: '0', FABRIC_DB: path.join(dir, 'fabric.db'), FABRIC_MODELS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 100 && !/listening on/.test(out); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(out, /listening on/);
  child.kill('SIGTERM');
  const { code, signal } = await exited;
  assert.equal(signal, null, 'not killed by the signal');
  assert.equal(code, 0);
  assert.match(out, /SIGTERM: shutting down/);
  assert.ok(fs.existsSync(path.join(dir, 'fabric.db')));
});

test('FABRIC_HOST: bind to one address, or refuse a name', async (t) => {
  const { createRelay } = await import('../server/relay.js');
  const local = await createRelay({ port: 0, dataFile: null, log: () => {}, host: '127.0.0.1' });
  t.after(() => local.close());
  assert.equal(local.address, '127.0.0.1');
  assert.equal((await fetch(`http://127.0.0.1:${local.port}/`)).status, 200);
  await assert.rejects(createRelay({ port: 0, dataFile: null, log: () => {}, host: 'localhost' }), /FABRIC_HOST/);
  const all = await createRelay({ port: 0, dataFile: null, log: () => {} });
  t.after(() => all.close());
  assert.notEqual(all.address, '127.0.0.1', 'default: every interface');
});

test('SIGTERM shuts an SFU media node down cleanly', { skip: process.platform === 'win32' && 'Windows has no SIGTERM' }, async () => {
  const NODE = fileURLToPath(new URL('../server/sfu-node.js', import.meta.url));
  const child = spawn(process.execPath, [NODE], {
    env: { ...process.env, SFU_NODE_PORT: '0', FABRIC_SFU_NODE_SECRET: 'a test secret, 16+ chars' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 100 && !/listening on/.test(out); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(out, /listening on/);
  child.kill('SIGTERM');
  const { code, signal } = await exited;
  assert.equal(signal, null, 'not killed by the signal');
  assert.equal(code, 0);
  assert.match(out, /SIGTERM: shutting down/);
});
