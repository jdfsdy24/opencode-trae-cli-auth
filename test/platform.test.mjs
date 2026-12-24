import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import { windowsBinary, windowsEnvironment, windowsInstaller, windowsLoginEnvironment } from "../lib/windows.mjs";
import { baseEnv, binPath, homeDir, signedInName, unpackSignIn } from "../lib/home.mjs";
import { loginLink, startLogin } from "../lib/login.mjs";
import { AcpWorker } from "../lib/acp.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "provider 中文-"));
const original = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = tmp;
after(() => {
  if (original === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = original;
  fs.rmSync(tmp, { recursive: true, force: true });
});
const dir = String.raw`C:\Users\Test & Example\中文`;
const bin = path.win32.join(dir, "bin");

test("Windows: find the private exe, not a command shim, in either release layout", () => {
  for (const root of [bin, path.win32.join(dir, "state", "current")]) {
    for (const sub of ["", "bin"]) {
      const exe = path.win32.join(root, sub, "traex.exe");
      assert.equal(windowsBinary(dir, (p) => p === exe || p.endsWith(".cmd")), exe);
    }
  }
  assert.equal(windowsBinary(dir, () => false), path.win32.join(bin, "traex.exe"));
});

test("Windows: single case-insensitive PATH and no changes to the user installation", () => {
  const from = { Path: "C:\\tools", UserProfile: "other", appData: "other", LocalAppData: "other" };
  const env = windowsEnvironment(from, dir, bin);
  assert.equal(env.PATH, `${bin};C:\\tools`);
  assert.equal(env.Path, undefined);
  assert.equal(env.USERPROFILE, dir);
  assert.equal(env.HOMEDRIVE + env.HOMEPATH, dir);
  assert.ok([env.APPDATA, env.LOCALAPPDATA].every((d) => d.startsWith(dir + "\\")));
  const file = path.win32.join(dir, "run me.ps1");
  const command = windowsInstaller(env, file);
  assert.equal(command.args.at(-1), file);
  assert.equal(command.args.at(-2), "-File");
  assert.equal(command.env.TRAECLI_INSTALL_SKIP_USER_PATH, "1");
  assert.equal(command.env.TRAECLI_INSTALL_KEEP_EXISTING_COMMANDS, "1");
  assert.equal(command.env.TRAECLI_INSTALL_REMOVE_COCO, "0");
  assert.equal(from.UserProfile, "other");
});

test("private profile exists before login, different accounts have different homes", () => {
  const one = baseEnv({}, "a-one");
  const two = baseEnv({}, "a-two");
  assert.notEqual(one.TRAECLI_HOME, two.TRAECLI_HOME);
  assert.equal(one.TRAE_HOME, path.join(homeDir("a-one"), ".trae"));
  assert.ok(fs.statSync(one.TRAECLI_HOME).isDirectory());
  if (process.platform === "win32") assert.equal(two.USERPROFILE, homeDir("a-two"));
});

test("reject path traversal, drives, streams, UNC and reserved names before writing", () => {
  for (const rel of ["../escape", "..\\escape", "C:/tmp/a", "/abs", "a//b", "\\\\server\\file", "a:stream", "cli/NUL.txt", ".. /file"]) {
    const pack = "traecli1:" + zlib.gzipSync(JSON.stringify({ v: 1, files: { [rel]: "YQ==" } })).toString("base64");
    assert.throws(() => unpackSignIn(pack, "test"), /Invalid TRAE CLI sign-in path/);
    assert.ok(!fs.existsSync(homeDir("test")));
  }
});

const enterprise = "https://console.enterprise.trae.cn/authorization?auth_type=code&state=abc";
const personal = "https://www.trae.cn/authorization?auth_type=local&state=abc";
test("require a complete link from the requested official host", () => {
  assert.equal(loginLink(enterprise, "enterprise"), undefined);
  assert.equal(loginLink(enterprise + "\n", "personal"), undefined);
  assert.equal(loginLink(`\x1b[32m${personal}\x1b[0m\r\n`, "personal"), personal);
  assert.equal(loginLink("https://www.trae.cn.example.org/authorization?q=test\n", "personal"), undefined);
});

function mockLogin(kind, id) {
  const cli = new EventEmitter();
  for (const stream of ["stdin", "stdout", "stderr"]) cli[stream] = new PassThrough();
  const folder = baseEnv({}, id).TRAECLI_HOME;
  cli.kill = () => cli.emit("close", 1);
  function success() {
    fs.writeFileSync(path.join(folder, "auth.json"), JSON.stringify({ trae: { user_name: kind } }));
    cli.emit("close", 0);
  }
  cli.stdin.once("data", (chunk) => {
    assert.equal(chunk.toString(), "example-code-for-testing" + (process.platform === "win32" ? "\r\n" : "\r"));
    success();
  });
  setImmediate(() => {
    cli.stderr.write(enterprise.slice(0, -4));
    cli.stdout.write("unrelated output\n");
    if (kind === "personal") { cli.stdout.write(personal + "\r\n"); setImmediate(success); }
    else setImmediate(() => cli.stderr.write(enterprise.slice(-4) + "\r\n"));
  });
  return cli;
}

test("split stderr login, stale callbacks, code and automatic sign-in", async () => {
  const exe = binPath();
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, "dummy");
  const old = await startLogin("enterprise", undefined, mockLogin);
  const active = await startLogin("enterprise", undefined, mockLogin);
  await assert.rejects(old.finish("example-code-for-testing"), /no longer waiting|登录已结束/);
  assert.equal(active.url, enterprise);
  assert.equal(active.method, "code");
  await assert.rejects(active.finish("invalid\ncode"), /authorization code|授权码格式/);
  const first = await active.finish("example-code-for-testing");
  assert.equal(first.account, "enterprise");
  assert.ok(unpackSignIn(first.key, "restore"));
  assert.equal(signedInName("restore"), "enterprise");
  const auto = await startLogin("personal", undefined, mockLogin);
  assert.equal(auto.method, "auto");
  assert.equal((await auto.finish()).account, "personal");
  assert.ok(!fs.readdirSync(path.dirname(homeDir())).some((n) => n.startsWith("login-")));
  fs.unlinkSync(exe);
});

test("missing ACP executable rejects promptly instead of timing out", { timeout: 5000 }, async () => {
  const worker = new AcpWorker();
  await assert.rejects(worker.start());
  assert.equal(worker.pending.size, 0);
  assert.equal(worker.alive, false);
});
const user = String.raw`C:\Users\Example 用户`;
const source = {
  UserProfile: user, LOCALAPPDATA: user + '\\AppData\\Local', AppData: user + '\\AppData\\Roaming',
  HomeDrive: 'C:', HomePath: user.slice(2), TRAECLI_HOME: user + '\\.trae\\cli', TRAECLI_PERSONAL_ACCESS_TOKEN: 'not-a-token',
};
for (const kind of ['enterprise', 'personal']) test(`Windows fallback ${kind}: reuse shell profile, not TRAE sign-in`, () => {
  const home = `D:\\Private\\login-${kind}`;
  const env = windowsEnvironment({}, home, 'D:\\Cli\\bin');
  env.TRAE_HOME = home + '\\.trae';
  env.TRAECLI_HOME = home + '\\.trae\\cli';
  const login = windowsLoginEnvironment(env, source);
  for (const key of ['UserProfile', 'LOCALAPPDATA', 'AppData', 'HomeDrive', 'HomePath']) {
    assert.equal(login[key.toUpperCase()], source[key]);
  }
  assert.equal(login.TRAECLI_PERSONAL_ACCESS_TOKEN, undefined);
  for (const k of ['HOME', 'TRAE_HOME', 'TRAECLI_HOME', 'PATH']) assert.equal(login[k], env[k]);
  assert.equal(env.USERPROFILE, home);
  assert.equal(env.LOCALAPPDATA, home + '\\AppData\\Local');
  assert.ok(!Object.hasOwn(windowsLoginEnvironment(env, {}), 'LOCALAPPDATA'));
});
