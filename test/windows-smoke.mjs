// Use only on a disposable Windows machine. No account or model quota needed.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpWorker } from "../lib/acp.mjs";
import { baseEnv, binPath, dataDir, run } from "../lib/home.mjs";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

function listening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: Number(port) });
    function finish(ok) { socket.destroy(); resolve(ok); }
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(2000, () => finish(false));
  });
}

// Emulate a host opening the link once, using the runner's normal profile.
// Only the throwaway GitHub VM launches browsers; never target a user's session.
async function warmBrowser(edge) {
  const vendor = edge ? "Microsoft/Edge" : "Google/Chrome";
  const exe = edge ? "msedge.exe" : "chrome.exe";
  const file = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
    .map((base) => path.join(base, vendor, "Application", exe)).find((f) => fs.existsSync(f));
  assert.ok(file, "Browser not installed on runner");
  const state = path.join(process.env.LOCALAPPDATA, vendor, "User Data", "Local State");
  const launch = (args) => spawn(file, args, { stdio: "ignore", windowsHide: true });
  const main = launch(["--no-first-run", "--no-default-browser-check", "about:blank"]);
  main.unref();
  for (let i = 0; i < 60 && !fs.existsSync(state); i++) await sleep(250);
  assert.ok(fs.existsSync(state), "Runner browser did not initialize its profile");
  await sleep(1500);
  assert.equal(main.exitCode, null, "Browser did not stay open");
  return async (url) => {
    const handoff = launch([url]);
    for (let i = 0; i < 60 && handoff.exitCode === null; i++) await sleep(250);
    assert.equal(handoff.exitCode, 0, "URL did not hand off to the running browser");
    assert.equal(main.exitCode, null, "Original browser exited");
    console.log(`${exe}: one simulated host handoff; original browser still running`);
  };
}

assert.equal(process.platform, "win32", "This smoke test requires Windows");
const hosted = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
const root = fs.mkdtempSync(path.join(hosted ? process.env.RUNNER_TEMP : os.tmpdir(), "TRAE test 中文-"));
process.env.XDG_CONFIG_HOME = root;
const userPath = () => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
  "[Environment]::GetEnvironmentVariable('Path','User')"], { encoding: "utf8" });
const original = userPath();
const worker = new AcpWorker({ homeId: "test-worker" });
try {
  const { TraeCliAuthPlugin } = await import("../index.mjs");
  const { auth } = await TraeCliAuthPlugin();
  assert.equal(auth.cli.installed(), false);
  const updates = [];
  await auth.cli.install({
    signal: AbortSignal.timeout(300000),
    progress: (done, total) => updates.push({ done, total }),
  });
  assert.equal(auth.cli.installed(), true);
  console.log("Archive updates:", updates.length, "known total:", updates.some(u => u.total > 0));
  assert.ok(updates.length > 0 && updates.every(({ done, total }) =>
    Number.isSafeInteger(done) && done > 0 && Number.isSafeInteger(total) && (total === 0 || total >= done)));
  const count = updates.length;
  await auth.cli.install({ progress: () => updates.push(null) });
  assert.equal(updates.length, count);
  assert.ok(binPath().startsWith(dataDir() + path.sep));
  assert.equal(path.basename(binPath()), "traex.exe");
  await run(binPath(), ["--version"], baseEnv()).catch(() => { throw new Error("CLI version check failed"); });
  const status = path.join(dataDir(), "install.status");
  for (let i = 0; i < 120 && !fs.existsSync(status); i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal(fs.readFileSync(status, "utf8").trim(), "ok");
  console.log("Official CLI installed and executable");
  const homes = path.join(dataDir(), "homes");
  assert.deepEqual(auth.methods.map(m => m.id), ["enterprise"]);
  const [method] = auth.methods;
  for (const edge of (hosted ? [true, false] : [true])) {
    const open = hosted ? await warmBrowser(edge) : null;
    const attempt = await method.authorize();
    let port;
    try {
      const parsed = new URL(attempt.url);
      assert.ok(parsed.hostname === "console.enterprise.trae.cn");
      assert.ok(parsed.searchParams.has("client_id"));
      assert.equal(attempt.method, "auto");
      assert.equal(attempt.opened, false);
      port = new URL(parsed.searchParams.get("auth_callback_url")).port;
      assert.ok(await listening(port), "No local callback listener");
      await sleep(1500);
      if (open) await open(attempt.url);
      await sleep(1000);
      const dirs = fs.readdirSync(homes).filter((n) => n.startsWith("login-"));
      assert.equal(dirs.length, 1);
      for (const vendor of ["Microsoft/Edge", "Google/Chrome"]) {
        assert.ok(!fs.existsSync(path.join(homes, dirs[0], "AppData/Local", vendor, "User Data")), "Browser created an isolated profile");
      }
      console.log(`${method.id}: local callback listening, no private browser profile`);
    } finally { await attempt.cancel(); }
    assert.ok(!(await listening(port)), "Callback still listening after cancellation");
    assert.ok(!fs.readdirSync(homes).some((n) => n.startsWith("login-")), "Temporary sign-in data left behind");
    console.log(`${method.id}: callback closed and temporary home removed`);
  }
  const proc = await worker.start().catch(() => { throw new Error("ACP initialization failed"); });
  assert.equal(proc.init.protocolVersion, 1);
  console.log("ACP initialized");
} finally {
  const stopped = [...worker.procs].map(({ child }) => once(child, "exit"));
  worker.stop();
  await Promise.all(stopped);
  assert.equal(worker.alive, false);
  console.log("ACP stopped");
  assert.ok(userPath() === original, "User PATH changed");
  console.log("User PATH unchanged");
  if (!hosted) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
}
// The hosted VM disposes of the test browsers; never kill a user's browser.
process.exit(0);
