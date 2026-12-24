// Disposable macOS CI only. No browser, authorization code or model request.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { AcpWorker } from '../lib/acp.mjs';
import { baseEnv, binPath, dataDir, ensureTraecli, run } from '../lib/home.mjs';

async function listening(port) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port });
    const finish = value => { s.destroy(); resolve(value); };
    s.once('connect', () => finish(true));
    s.once('error', () => finish(false));
    s.setTimeout(1500, () => finish(false));
  });
}

assert.equal(process.platform, 'darwin');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-cli-'));
process.env.XDG_CONFIG_HOME = root;
delete process.env.TRAECLI_LOGIN_MODE;
const worker = new AcpWorker({ homeId: 'test-worker' });
let phase = 'install';
try {
  console.log('macOS', process.arch, process.versions.bun ? 'Bun' : 'Node');
  await ensureTraecli({ waitMs: 420000, log: console.log });
  phase = 'version';
  assert.ok(fs.realpathSync(binPath()).startsWith(fs.realpathSync(dataDir()) + path.sep));
  await run(binPath(), ['--version'], baseEnv());
  console.log('Official CLI installed and executable');
  const { TraeCliAuthPlugin } = await import('../index.mjs');
  const { auth } = await TraeCliAuthPlugin();
  for (const method of auth.methods) {
    phase = method.id + ' sign-in';
    const attempt = await method.authorize();
    let port;
    try {
      assert.equal(attempt.method, 'auto');
      assert.equal(attempt.opened, false);
      const parsed = new URL(attempt.url);
      assert.ok(parsed.searchParams.has('client_id'));
      port = Number(new URL(parsed.searchParams.get('auth_callback_url')).port);
      assert.ok(await listening(port));
    } finally { await attempt.cancel(); }
    for (let i = 0; i < 20 && await listening(port); i++) await sleep(100);
    assert.ok(!await listening(port));
    assert.ok(!fs.readdirSync(path.join(dataDir(), 'homes')).some(n => n.startsWith('login-')));
    console.log(method.id, 'validated URL, callback opened and cleaned up');
  }
  phase = 'ACP initialize';
  const proc = await worker.start();
  assert.equal(proc.init.protocolVersion, 1);
  console.log('ACP initialized');
} catch {
  // A raw exception may contain a sign-in URL or a child process diagnostic.
  console.error('macOS smoke check failed:', phase);
  process.exitCode = 1;
} finally {
  worker.stop();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
}
