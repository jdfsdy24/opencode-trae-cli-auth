import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { enterpriseSlot, personalAccount, sameAccount, accountScope } from '../lib/accounts.mjs';
import { AcpWorker } from '../lib/acp.mjs';
import { baseEnv, binPath, homeDir, packSignIn } from '../lib/home.mjs';

async function isolated(run) {
  const old = process.env.XDG_CONFIG_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-accounts-'));
  process.env.XDG_CONFIG_HOME = root;
  try {
    const { TraeCliAuthPlugin } = await import('../index.mjs');
    await run((await TraeCliAuthPlugin()).auth);
  } finally {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function fixture(company, withId) {
  const dir = baseEnv({}, 'fixture').TRAECLI_HOME;
  const trae = { user_name: 'same-user', phone: 'same-phone', credential: company };
  if (withId) trae.tenant_id = company;
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ trae }));
  return { type: 'api', key: packSignIn('fixture'), metadata: enterpriseSlot() };
}

test('same phone and username: both organizations survive refresh with or without a tenant ID', () => isolated(async auth => {
  for (const withId of [true, false]) {
    const a = fixture('org-a', withId), b = fixture('org-b', withId);
    assert.equal(auth.same(a, b), false);
    assert.notEqual(a.metadata.email, b.metadata.email);
    for (const item of [a, b]) {
      assert.doesNotMatch(JSON.stringify(item.metadata), /same-user|same-phone|org-[ab]/);
      await auth.loader(async () => item);
      const refreshed = await auth.refresh(item);
      assert.deepEqual(refreshed.metadata, item.metadata);
      assert.equal(auth.same(item, refreshed), true);
      assert.equal(refreshed.key, item.key);
    }
  }
}));

test('names cannot merge enterprise, personal, unmarked or incomplete records', () => {
  const enterprise = { metadata: enterpriseSlot() };
  const name = enterprise.metadata.email;
  const personal = { metadata: personalAccount(name) };
  const legacy = { metadata: { email: name } };
  const incomplete = { metadata: { loginKind: 'enterprise', email: name } };
  for (const other of [legacy, personal, incomplete]) {
    assert.equal(sameAccount(enterprise, other), false);
    assert.equal(sameAccount(other, enterprise), false);
  }
  assert.equal(sameAccount(incomplete, incomplete), false);
  assert.equal(sameAccount(personal, legacy), false);
  assert.equal(sameAccount(personal, structuredClone(personal)), undefined);
});

test('unverified enterprise replacement stops before installation or authorization', () => isolated(async auth => {
  for (const account of [{ metadata: enterpriseSlot() }, { metadata: { email: 'legacy' } }]) {
    const result = await auth.methods[0].authorize(undefined, { account });
    assert.equal(result.type, 'failed');
    assert.match(result.error, /Add account|添加账号/);
    assert.ok(!fs.existsSync(binPath()));
  }
}));

test('identical snapshots and conversation IDs still get independent homes, workers and multi-turn sessions', () => isolated(async auth => {
  const a = fixture('same-snapshot', false), b = { ...a, metadata: enterpriseSlot() };
  assert.notEqual(accountScope(a), accountScope(b));
  fs.mkdirSync(path.dirname(binPath()), { recursive: true });
  fs.writeFileSync(binPath(), 'unused');
  const original = AcpWorker.prototype.start;
  const workers = new Set();
  let sessions = 0;
  AcpWorker.prototype.start = async function () {
    workers.add(this);
    this.current ??= { sessions: new Map() };
    this.request = async (proc, method, params) => {
      if (method === 'session/new') return { sessionId: String(++sessions) };
      if (method === 'session/prompt') {
        const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: params.sessionId } };
        for (const cb of this.waiters) cb({ params: { sessionId: params.sessionId, update } });
      }
      return {};
    };
    return this.current;
  };
  try {
    const loaders = await Promise.all([a, b].map(item => auth.loader(async () => item)));
    const messages = [{ role: 'user', content: 'one' }];
    const round = () => Promise.all(loaders.map(async loader => {
      const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
        headers: { 'x-traecli-session': 'shared-id' }, body: JSON.stringify({ messages }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).choices[0].message.content;
    }));
    const first = await round();
    assert.notEqual(first[0], first[1]);
    messages.push({ role: 'assistant', content: 'reply' }, { role: 'user', content: 'two' });
    assert.deepEqual(await round(), first);
    assert.equal(sessions, 2);
    assert.equal(workers.size, 2);
    assert.equal(new Set([...workers].map(w => w.cwd)).size, 2);
    assert.equal(new Set([...workers].map(w => homeDir(w.homeId))).size, 2);
  } finally {
    AcpWorker.prototype.start = original;
    for (const worker of workers) clearTimeout(worker.idleTimer);
  }
}));
