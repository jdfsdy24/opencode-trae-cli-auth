import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpWorker } from '../lib/acp.mjs';
import { binPath, dataDir, ensureTraecli, installLog } from '../lib/home.mjs';
import { installing, instructions, publicError, text } from '../lib/i18n.mjs';

const marker = 'private-example.invalid';
async function isolated(fn) {
  const old = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, TRAECLI_LANG: process.env.TRAECLI_LANG, TRAECLI_DEBUG: process.env.TRAECLI_DEBUG };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-locale-'));
  process.env.XDG_CONFIG_HOME = root;
  const fetch = globalThis.fetch;
  let downloads = 0;
  globalThis.fetch = async () => { downloads++; throw new Error(marker); };
  try {
    const { TraeCliAuthPlugin } = await import('../index.mjs');
    await fn(TraeCliAuthPlugin, () => downloads);
  } finally {
    globalThis.fetch = fetch;
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('native Magpie labels and all model IDs load without downloading the CLI', () => isolated(async (create, downloads) => {
  const plugin = await create();
  const cfg = {};
  await plugin.config(cfg);
  assert.equal(downloads(), 0);
  assert.ok(!fs.existsSync(dataDir()));
  assert.deepEqual(plugin.auth.methods.map(m => m.id), ['enterprise', 'personal']);
  for (const method of plugin.auth.methods) {
    assert.equal(method.label, method.labels.en);
    assert.match(method.labels.zh, /登录/);
    assert.match(method.labels['zh-TW'], /登入/);
  }
  const ids = Object.keys(cfg.provider.traecli.models);
  assert.equal(ids.length, 30);
  assert.ok(ids.includes('MiniMax-M4-Highspeed-Max') && ids.includes('Kimi-K3.1-Pro-Highspeed-Max'));
}));

test('single-string UI works on remote servers and allows explicit language selection', () => isolated(async (create) => {
  assert.equal(text('EN', '中', { LC_ALL: 'zh_CN.UTF-8', LANG: 'en' }), '中\nEN');
  assert.equal(text('EN', '中', { LANG: 'en-US' }), 'EN\n中');
  const { auth } = await create();
  for (const lang of ['zh', 'en']) {
    process.env.TRAECLI_LANG = lang;
    for (const kind of ['enterprise', 'personal']) {
      assert.match(instructions(kind, 'auto'), lang === 'zh' ? /浏览器/ : /browser/);
      assert.match(instructions(kind, 'code'), lang === 'zh' ? /授权码/ : /authorization code/);
    }
    await assert.rejects(auth.loader(async () => null), lang === 'zh' ? /请先登录/ : /Sign in/);
    assert.match(installing(37), /37 MB/);
    assert.ok(!installing().includes('\n'));
  }
}));

test('first login shows download notice, failed downloads stay private, installed CLI is reused', () => isolated(async (create, downloads) => {
  process.env.TRAECLI_LANG = 'zh';
  const notices = [];
  const { auth } = await create({ client: { tui: { showToast: ({ body }) => notices.push(body.message) } } });
  await assert.rejects(auth.methods[0].authorize(), /安装失败/);
  assert.match(notices[0], /数百 MB/);
  assert.equal(downloads(), 1);
  assert.ok(!fs.readFileSync(installLog(), 'utf8').includes(marker));
  fs.mkdirSync(path.dirname(binPath()), { recursive: true });
  fs.writeFileSync(binPath(), 'dummy');
  assert.equal(await ensureTraecli(), binPath());
  assert.equal(downloads(), 1);
}));

test('timeouts, expired sessions, request URLs and debug permissions never echo private data', () => isolated(async (create) => {
  process.env.TRAECLI_LANG = 'zh';
  process.env.TRAECLI_DEBUG = '1';
  const logs = [];
  const worker = new AcpWorker({ onLog: (...args) => logs.push(args) });
  worker._answer({ child: { stdin: { write() {} } } }, { id: 1, method: 'session/request_permission', params: { toolCall: { rawInput: marker } } });
  assert.ok(!JSON.stringify(logs).includes(marker));
  for (const [reason, expected] of [['timeout', /超时/], ['not signed in', /登录已失效/], ['unknown', /请求失败/]]) {
    const safe = publicError({ message: marker, data: { message: `${reason}: ${marker}` } });
    assert.match(safe.message, expected);
    assert.ok(!safe.message.includes(marker));
  }
  const { auth } = await create();
  await assert.rejects(auth.loader(async () => ({ key: 'traecli1:invalid' })), /登录已失效/);
  const loader = await auth.loader(async () => ({ key: 'fixture' }));
  const res = await loader.fetch(`https://${marker}/unavailable`);
  assert.equal(res.status, 404);
  assert.ok(!(await res.text()).includes(marker));
  const bad = await loader.fetch(`${loader.baseURL}/chat/completions`, { body: 'null' });
  assert.equal(bad.status, 400);
}));
