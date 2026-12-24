import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, dirname } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { browserLogin } from '../lib/browser-login.mjs';
import { startLogin } from '../lib/login.mjs';
import { binPath, unpackSignIn, signedInName } from '../lib/home.mjs';

const enterprise = 'console.enterprise.trae.cn';
const personal = 'www.trae.cn';
const callback = 'http://127.0.0.1:12345/authorize';
const authUrl = (host, target = callback, path = '/authorization') =>
  `https://${host}${path}?auth_type=local&auth_callback_url=${encodeURIComponent(target)}`;
const line = (message) => `${JSON.stringify(message)}\n`;
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

async function within(promise, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Attach rejection handlers immediately; some failures settle both promises at once.
function observe(promise) {
  const state = { settled: false };
  state.result = promise.then(
    (value) => ({ ok: true, value }),
    () => ({ ok: false }),
  ).then((result) => {
    state.settled = true;
    return result;
  });
  return state;
}

function mockCli() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = null; // spawn with ignored stderr
  const requests = [];
  let wake, closed, buffer = '';
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const entry of lines) {
      if (!entry.trim()) continue;
      try {
        requests.push(JSON.parse(entry));
      } catch {
        requests.push(null);
      }
    }
    if (requests.length) wake?.();
  });

  function close(code = 0, signal = null) {
    closed ??= nextTurn().then(() => {
      child.emit('exit', code, signal);
      child.stdout.end();
      child.emit('close', code, signal);
    });
    return closed;
  }
  child.stdin.once('finish', () => close());
  child.kill = () => {
    close(null, 'SIGTERM');
    return true;
  };

  return {
    child,
    close,
    send(message) { child.stdout.write(line(message)); },
    async request(method) {
      if (!requests.length) {
        try {
          await within(new Promise((resolve) => { wake = resolve; }), method);
        } finally {
          wake = undefined;
        }
      }
      const request = requests.shift();
      assert.ok(request?.method === method, `Expected outgoing ${method}`);
      return request;
    },
  };
}

async function withLogin(kind, run) {
  const config = mkdtempSync(join(tmpdir(), 'trae-browser-test-'));
  const previousConfig = process.env.XDG_CONFIG_HOME;
  const cli = mockCli();
  const loginId = `${basename(config)}-login`;
  let spawnCount = 0;
  try {
    process.env.XDG_CONFIG_HOME = config;
    const login = browserLogin(kind, basename(config), (_cmd, _args, _opts) => {
      assert.equal(++spawnCount, 1, 'Expected one CLI process');
      return cli.child;
    });
    const link = observe(login.link);
    const done = observe(login.done);
    assert.equal(typeof login.cancel, 'function');
    await run({ cli, login, loginId, link, done });
  } finally {
    try {
      cli.child.stdin.end();
      await cli.close();
    } finally {
      if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousConfig;
      rmSync(config, { recursive: true, force: true });
    }
  }
}

async function expectStart(cli, type) {
  const init = await cli.request('initialize');
  assert.equal(init.id, 1);
  cli.send({ id: 1, result: {} });
  assert.equal((await cli.request('initialized')).id, undefined);
  const start = await cli.request('account/login/start');
  assert.equal(start.id, 2);
  assert.equal(start.params?.type, type);
}

const startResult = (type, loginId, url) => ({ id: 2, result: { type, loginId, authUrl: url } });
const completed = (loginId, success) => ({ method: 'account/login/completed', params: { loginId, success } });

async function expectLink(link, url) {
  const result = await within(link.result, 'login link');
  assert.ok(result.ok && result.value === url, 'Expected the synthetic authorization URL');
}

async function expectDone(done, value) {
  const result = await within(done.result, 'login completion');
  assert.ok(result.ok && result.value === value, `Expected completion to resolve ${value}`);
}

async function expectStartFailure(link, done) {
  const result = await within(link.result, 'login link rejection');
  assert.equal(result.ok, false, 'A failed start must not publish a link');
  const completion = await within(done.result, 'failed login completion');
  assert.ok(!completion.ok || completion.value === false, 'A failed start must not report success');
}

test('enterprise login parses split and coalesced lines and ignores another login ID', async () => {
  const type = 'traeTobBrowser';
  await withLogin('enterprise', async ({ cli, link, done, loginId }) => {
    await expectStart(cli, type);
    const url = authUrl(enterprise);
    const reply = line(startResult(type, loginId, url));
    const split = reply.indexOf('authUrl') + 3;
    cli.child.stdout.write(reply.slice(0, split));
    await nextTurn();
    assert.equal(link.settled, false, 'A partial response is not a link');
    cli.child.stdout.write(reply.slice(split) + line(completed(`${loginId}-other`, true)));
    await expectLink(link, url);
    await nextTurn();
    assert.equal(done.settled, false, 'Another login ID must not complete this login');
    cli.send(completed(loginId, true));
    await expectDone(done, true);
  });
});

test('personal login publishes a link and reports a matching unsuccessful completion', async () => {
  const type = 'traePersonalBrowser';
  await withLogin('personal', async ({ cli, link, done, loginId }) => {
    await expectStart(cli, type);
    const url = authUrl(personal);
    cli.send(startResult(type, loginId, url));
    await expectLink(link, url);
    cli.send(completed(loginId, false));
    await expectDone(done, false);
  });
});

test('login start RPC error rejects the link and settles completion', async () => {
  await withLogin('enterprise', async ({ cli, link, done }) => {
    await expectStart(cli, 'traeTobBrowser');
    cli.send({ id: 2, error: { code: -32000, message: 'mock login error' } });
    await expectStartFailure(link, done);
  });
});

test('CLI closing before its login response settles both promises', async () => {
  await withLogin('enterprise', async ({ cli, link, done }) => {
    await expectStart(cli, 'traeTobBrowser');
    await cli.close(1);
    await expectStartFailure(link, done);
  });
});

test('cancel sends a request for the unfinished login and settles completion', async () => {
  const type = 'traeTobBrowser';
  await withLogin('enterprise', async ({ cli, login, link, done, loginId }) => {
    await expectStart(cli, type);
    const url = authUrl(enterprise);
    cli.send(startResult(type, loginId, url));
    await expectLink(link, url);
    const cancellation = observe(login.cancel());
    const request = await cli.request('account/login/cancel');
    assert.ok(request.params?.loginId === loginId, 'Expected cancellation for the active login ID');
    if (request.id !== undefined && !cli.child.stdout.writableEnded) {
      cli.send({ id: request.id, result: {} });
    }
    const result = await within(cancellation.result, 'cancel');
    assert.ok(result.ok && result.value === undefined, 'Expected cancel to resolve without a value');
    await expectDone(done, false);
  });
});

for (const [label, url] of [
  ['malformed', 'not a URL'],
  ['unexpected host', authUrl('example.invalid')],
  ['host for another login kind', authUrl(personal)],
  ['unexpected path', authUrl(enterprise, callback, '/other')],
  ['non-loopback callback', authUrl(enterprise, 'http://example.invalid:12345/authorize')],
  ['unexpected callback path', authUrl(enterprise, 'http://127.0.0.1:12345/other')],
]) {
  test(`login rejects an authorization URL with ${label}`, async () => {
    const type = 'traeTobBrowser';
    await withLogin('enterprise', async ({ cli, link, done, loginId }) => {
      await expectStart(cli, type);
      cli.send(startResult(type, loginId, url));
      await expectStartFailure(link, done);
    });
  });
}

test('only pack a completed private sign-in after the CLI closes, then remove its home', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trae-pack-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  try {
    mkdirSync(dirname(binPath()), { recursive: true });
    writeFileSync(binPath(), 'dummy');
    for (const kind of ['enterprise', 'personal']) {
      const cli = mockCli();
      const type = kind === 'enterprise' ? 'traeTobBrowser' : 'traePersonalBrowser';
      let env;
      const starting = startLogin(kind, undefined, (_cmd, args, opts) => {
        assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
        env = opts.env;
        return cli.child;
      }, { browser: true });
      await expectStart(cli, type);
      cli.send(startResult(type, kind, authUrl(kind === 'enterprise' ? enterprise : personal)));
      const attempt = await starting;
      assert.equal(attempt.method, 'auto');
      assert.equal(attempt.opened, false);
      const finishing = attempt.finish();
      cli.child.once('exit', () => {
        writeFileSync(join(env.TRAECLI_HOME, 'auth.json'), JSON.stringify({ trae: { user_name: kind } }));
      });
      cli.send(completed(kind, true));
      const result = await finishing;
      assert.equal(result.account, kind);
      assert.ok(!existsSync(env.HOME));
      assert.ok(unpackSignIn(result.key, `restore-${kind}`));
      await assert.rejects(attempt.finish(), /no longer waiting|登录已结束/);
    }
    for (const kind of ['enterprise', 'personal']) assert.equal(signedInName(`restore-${kind}`), kind);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
