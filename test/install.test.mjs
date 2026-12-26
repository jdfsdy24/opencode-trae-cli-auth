import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { TraeCliAuthPlugin } from '../index.mjs';
import { binPath, dataDir, INSTALL_URL, installLog } from '../lib/home.mjs';
import { currentArchive, downloadReporter } from '../lib/download.mjs';

const filename = 'traex-macos-aarch64.tar.gz';
const manifest = { product: 'traecli', channel: 'public', release_channel: 'stable', artifacts: [{ filename, size: 120 }] };
async function isolated(fn) {
  const original = process.env.XDG_CONFIG_HOME, fetch = globalThis.fetch;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-install-'));
  process.env.XDG_CONFIG_HOME = root;
  try {
    globalThis.fetch = async () => { throw new Error('offline'); };
    const { auth } = await TraeCliAuthPlugin();
    await fn(auth.cli, dataDir());
  } finally {
    globalThis.fetch = fetch;
    if (original === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = original;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('only main archives in live installer directories count', () => isolated(async (_, root) => {
  for (const [dir, name] of [['traecli-install.ABC123', filename], ['traecli-install-1234abcd', 'traex-windows-x86_64.zip']]) {
    const folder = path.join(root, dir);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, name);
    fs.writeFileSync(file, 'abc');
    fs.writeFileSync(path.join(folder, 'traex'), 'not downloaded bytes');
    fs.writeFileSync(path.join(folder, 'rg-linux-aarch64.zip'), 'helper');
    fs.writeFileSync(path.join(root, name), 'outside');
    if (process.platform !== 'win32') fs.symlinkSync(file, path.join(folder, 'traex-linux-aarch64.tar.gz'));
    assert.equal(currentArchive(root, 0).done, 3);
    fs.utimesSync(file, 1, 1);
    assert.equal(currentArchive(root, 2000), undefined);
    fs.rmSync(folder, { recursive: true });
  }
}));

test('missing, invalid or mismatched totals never hide downloaded bytes', () => isolated(async () => {
  for (const data of [null, { ...manifest, channel: 'other' }, { ...manifest, artifacts: [{ filename, size: -1 }] }, manifest]) {
    globalThis.fetch = async () => { if (!data) throw new Error('unavailable'); return Response.json(data); };
    const updates = [];
    const reporter = downloadReporter((...args) => updates.push(args));
    try {
      await sleep(20);
      reporter.sample({ name: 'traex-linux-x86_64.tar.gz', done: 10 });
      reporter.sample({ name: filename, done: 50 });
      reporter.sample({ name: filename, done: 50 });
      reporter.sample({ name: filename, done: 121 });
      reporter.sample(undefined);
      assert.deepEqual(updates, [[10, 0], [50, data === manifest ? 120 : 0], [121, 0]]);
    } finally { reporter.close(); }
  }
}));

test('cancel one waiter, keep the shared install, then reuse it offline', () => isolated(async (cli, root) => {
  let starts = 0, requests = 0;
  const ctl = new AbortController(), updates = [];
  globalThis.fetch = async url => {
    requests++;
    if (url !== INSTALL_URL) return Response.json(manifest);
    starts++;
    // Represent a running installer with this process. No child is spawned.
    fs.writeFileSync(path.join(root, 'install.pid'), String(process.pid));
    return new Response('TRAECLI_INSTALL_SKIP_USER_PATH TRAECLI_INSTALL_KEEP_EXISTING_COMMANDS');
  };
  assert.equal(cli.name, 'TRAE CLI');
  assert.equal(cli.installed(), false);
  await assert.rejects(cli.install({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(requests, 0);
  const cancelled = cli.install({ signal: ctl.signal, progress() { ctl.abort(); } });
  const active = cli.install({ signal: AbortSignal.timeout(6000), progress: (...args) => updates.push(args) });
  await sleep(50);
  const temp = path.join(root, 'staging', 'traecli-install.ABC123');
  fs.mkdirSync(temp, { recursive: true });
  fs.writeFileSync(path.join(temp, filename), Buffer.alloc(60));
  await assert.rejects(cancelled, { name: 'AbortError' });
  await sleep(50);
  fs.writeFileSync(path.join(temp, filename), Buffer.alloc(120));
  fs.mkdirSync(path.dirname(binPath()), { recursive: true });
  fs.writeFileSync(binPath(), 'fixture');
  assert.equal(cli.installed(), false);
  await sleep(500);
  fs.writeFileSync(path.join(root, 'install.status'), 'ok');
  fs.rmSync(path.join(root, 'install.pid'));
  await active;
  assert.deepEqual(updates, [[60, 120], [120, 120]]);
  assert.equal(starts, 1);
  assert.equal(cli.installed(), true);
  const before = requests;
  await cli.install({ progress() {} });
  assert.equal(requests, before);
}));

test('an installer fetch failure is safe and can be retried immediately', () => isolated(async (cli) => {
  let attempts = 0;
  globalThis.fetch = async url => {
    if (url !== INSTALL_URL) throw new Error('no manifest');
    attempts++;
    throw new Error('private-example.invalid');
  };
  for (let i = 1; i <= 2; i++) {
    await assert.rejects(cli.install({ progress() {} }), e => /installation failed|安装失败/.test(e.message) && !e.message.includes('private-example'));
    assert.equal(attempts, i);
    assert.equal(cli.installed(), false);
    assert.ok(!fs.readFileSync(installLog(), 'utf8').includes('private-example'));
  }
}));
