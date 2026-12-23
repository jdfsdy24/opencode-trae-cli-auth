// Installs the official TRAE CLI and keeps its sign-in portable between
// Magpie restarts: the CLI's own folder (~/.trae under a private HOME) is
// packed into the account's sign-in and unpacked before every use.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";

import { fileURLToPath } from "node:url";
import { windowsBinary, windowsEnvironment, windowsInstaller } from "./windows.mjs";

const win = process.platform === "win32";
export const INSTALL_URL = `https://trae.cn/trae-cli/install.${win ? "ps1" : "sh"}`;

export function magpieConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg ? path.join(xdg, "magpie") : path.join(os.homedir(), ".config", "magpie");
}

export function dataDir() {
  return path.join(magpieConfigDir(), "trae-cli-provider");
}

// Every sign-in (enterprise or personal) gets its own private HOME, so
// several accounts of the plugin can run side by side without swapping each
// other's credential.
export function homeDir(id = "default") {
  const safe = String(id || "default").replace(/[^a-z0-9-]/gi, "").slice(0, 64) || "default";
  return path.join(dataDir(), "homes", safe);
}

export function binPath() {
  return win ? windowsBinary(dataDir()) : path.join(dataDir(), "bin", "traecli");
}

export function workspaceDir() {
  return path.join(dataDir(), "workspace");
}

export function baseEnv(extra = {}, id = "default") {
  const home = homeDir(id);
  const bin = path.join(dataDir(), "bin");
  fs.mkdirSync(path.join(home, ".trae", "cli"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspaceDir(), { recursive: true });
  const env = win ? windowsEnvironment(process.env, home, bin) : { ...process.env };
  // Do not let a host's CLI profile, token, installer overrides or browser
  // configuration select an unrelated account or installation.
  for (const k of Object.keys(env)) {
    if (/^(PUPPETEER_|CHROME_|BROWSER$|DISPLAY$|WAYLAND_DISPLAY$|TRAE(?:X|CLI)?_|CODEX_HOME$)/i.test(k)) delete env[k];
  }
  if (win) {
    for (const d of [env.APPDATA, env.LOCALAPPDATA]) fs.mkdirSync(d, { recursive: true });
  } else {
    env.PATH = [bin, env.PATH].filter(Boolean).join(path.delimiter);
  }
  return Object.assign(env, {
    HOME: home, TRAE_HOME: path.join(home, ".trae"), TRAECLI_HOME: path.join(home, ".trae", "cli"),
    TRAECLI_INSTALL_DIR: bin, TRAECLI_STATE_DIR: path.join(dataDir(), "state"),
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"), NO_COLOR: "1",
  }, extra);
}

// The release is ~570 MB, far longer than magpie waits for a sign-in to
// start. So the installer runs as its own detached process: magpie may give
// up on a sign-in, or restart the plugin host, and the download goes on.
// Its progress is the release folder under state/releases.
const pidFile = () => path.join(dataDir(), "install.pid");
const statusFile = () => path.join(dataDir(), "install.status");
export const installLog = () => path.join(dataDir(), "install.log");

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readInstallerPid() {
  try {
    const pid = parseInt(fs.readFileSync(pidFile(), "utf8"), 10);
    return pid > 0 && alive(pid) ? pid : 0;
  } catch {
    return 0;
  }
}

function dirSize(root, depth = 3) {
  let total = 0;
  let names;
  try { names = fs.readdirSync(root); } catch { return 0; }
  for (const n of names) {
    const p = path.join(root, n);
    let st;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isDirectory()) { if (depth > 0) total += dirSize(p, depth - 1); }
    else total += st.size;
  }
  return total;
}

// Bytes of the release download so far: what install.sh has staged (its temp
// folder) plus what it has put in place (state/releases).
export function installProgress() {
  let total = dirSize(path.join(dataDir(), "state", "releases"));
  const tmp = os.tmpdir();
  try {
    for (const n of fs.readdirSync(tmp)) {
      if (n.startsWith("traecli-")) total += dirSize(path.join(tmp, n), 2);
    }
  } catch {}
  return total;
}

function writeInstallerScript(script) {
  // Runs install.sh (already downloaded next to it) in the background and
  // leaves its outcome in a status file.
  const runner = path.join(dataDir(), "install-runner.sh");
  fs.writeFileSync(runner, [
    "#!/bin/sh",
    `SCRIPT=${shq(script)} BIN=${shq(binPath())} STATUS=${shq(statusFile())} PIDF=${shq(pidFile())}`,
    'trap \'rc=$?; rm -f "$PIDF"; if [ $rc -eq 0 ] && [ -x "$BIN" ]; then s=ok; else s="failed $rc"; fi; printf %s "$s" > "$STATUS.tmp"; mv "$STATUS.tmp" "$STATUS"\' EXIT',
    'i=0; while [ $i -lt 3 ]; do sh "$SCRIPT" && [ -x "$BIN" ] && exit 0; i=$((i+1)); sleep 3; done; exit 1',
    "",
  ].join("\n"));
  return runner;
}

function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function logTail(n = 2, max = 240) {
  try {
    return fs.readFileSync(installLog(), "utf8").trim().split("\n").filter((l) => l.trim()).slice(-n).join(" / ").slice(-max);
  } catch {
    return "";
  }
}

function fail(log = () => {}, why = "") {
  try {
    fs.writeFileSync(statusFile(), `failed 0${why ? ": " + why : ""}`);
  } catch {}
  log(`TRAE CLI installer could not start: ${why}`);
}

// Downloads the official platform installer here (node fetch), then runs it as its own
// detached process.
let starting = null;
function startInstaller(log = () => {}) {
  if (fs.existsSync(binPath()) || readInstallerPid()) return Promise.resolve();
  if (!starting) {
    starting = spawnInstaller(log).finally(() => {
      // Give the pid file a moment before another caller decides to restart.
      setTimeout(() => { starting = null; }, 2000).unref?.();
    });
  }
  return starting;
}

async function spawnInstaller(log = () => {}) {
  if (fs.existsSync(binPath()) || readInstallerPid()) return;
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  try { fs.rmSync(statusFile(), { force: true }); } catch {}
  const script = path.join(dir, win ? "install.ps1" : "install.sh");
  const env = baseEnv({ TRAECLI_INSTALL_ASSUME_YES: "1" }, "install");
  const launch = win
    ? windowsInstaller(env, fileURLToPath(new URL("./install-win.ps1", import.meta.url)))
    : { cmd: "sh", args: [writeInstallerScript(script)], env };
  const out = fs.openSync(installLog(), "a");
  fs.writeSync(out, `\n--- ${new Date().toISOString()} installing TRAE CLI from ${INSTALL_URL}\n`);
  try {
    const res = await fetch(INSTALL_URL, { signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (win && !["TRAECLI_INSTALL_SKIP_USER_PATH", "TRAECLI_INSTALL_KEEP_EXISTING_COMMANDS"].every((flag) => bytes.includes(flag))) {
      throw new Error("The official installer no longer advertises private Windows installation");
    }
    fs.writeFileSync(script, bytes);
  } catch (e) {
    fs.writeSync(out, `could not download the installer: ${e?.message || e}\n`);
    fs.closeSync(out);
    return fail(log, `downloading ${INSTALL_URL} failed (${e?.message || e})`);
  }
  try {
    if (fs.existsSync(binPath()) || readInstallerPid()) return;
    fs.writeSync(out, `${new Date().toISOString()} running ${path.basename(script)}\n`);
    const child = spawn(launch.cmd, launch.args, {
      env: launch.env, cwd: dir, detached: !win, windowsHide: true,
      stdio: win ? ["ignore", "pipe", "pipe"] : ["ignore", out, out],
    });
    child.once("error", (e) => fail(log, `spawning ${launch.cmd} failed (${e.message})`));
    if (win) {
      // Bun's detached Windows children may report an immediate exit. Keep
      // the handle until PowerShell closes, without blocking plugin startup.
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => {
        try { fs.appendFileSync(installLog(), chunk); } catch {}
      });
      child.once("close", (code) => {
        if (!fs.existsSync(binPath()) && !installState()) {
          fail(log, `PowerShell exited (${code}); check script policy and ${installLog()}`);
        }
      });
    } else child.unref();
    fs.writeFileSync(pidFile(), String(child.pid || 0));
    log(`installing TRAE CLI in the background (pid ${child.pid}); log: ${installLog()}`);
  } finally {
    fs.closeSync(out);
  }
}

function installState() {
  try {
    return fs.readFileSync(statusFile(), "utf8").trim();
  } catch {
    return "";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolves once the CLI is there. Waits up to waitMs (default: not at all);
// while the background installer is going, a timeout carries `installing`.
export async function ensureTraecli({ log = () => {}, waitMs = 0 } = {}) {
  if (fs.existsSync(binPath())) return binPath();
  const st0 = installState();
  if (st0.startsWith("failed")) {
    log(`previous install failed (${st0}); starting over`);
    try { fs.rmSync(statusFile(), { force: true }); } catch {}
  }
  if (!readInstallerPid()) startInstaller(log).catch((e) => fail(log, e.message));
  if (fs.existsSync(binPath())) return binPath();
  const until = Date.now() + waitMs;
  for (;;) {
    if (fs.existsSync(binPath())) {
      log(`TRAE CLI is installed at ${binPath()}`);
      return binPath();
    }
    const st = installState();
    if (st.startsWith("failed") && !readInstallerPid()) {
      try { fs.rmSync(statusFile(), { force: true }); } catch {}
      throw new Error(`TRAE CLI installer failed (${st.slice(8).trim() || "exit code"}): ${logTail() || "no log"}. The next sign-in tries again.`);
    }
    if (Date.now() >= until) {
      const mb = Math.round(installProgress() / 1048576);
      throw Object.assign(new Error(`The TRAE CLI is still installing in the background (${mb} MB of ~570 MB downloaded). Sign in again once it has finished.${logTail(1) ? ` Last log line: ${logTail(1)}` : ""}`), { installing: true });
    }
    await sleep(1000);
  }
}

// Kick off the download when the plugin loads, so it is ready by the time
// anyone signs in.
export function preinstall(log = () => {}) {
  try {
    // Throwaway HOME folders of sign-ins that never finished.
    const homes = path.join(dataDir(), "homes");
    for (const n of fs.existsSync(homes) ? fs.readdirSync(homes) : []) {
      if (!n.startsWith("login-")) continue;
      const p = path.join(homes, n);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 2 * 3600 * 1000) fs.rmSync(p, { recursive: true, force: true }); } catch {}
    }
  } catch {}
  try {
    if (!fs.existsSync(binPath()) && !readInstallerPid()) {
      startInstaller(log).catch((e) => fail(log, e?.message || String(e)));
    }
  } catch (e) {
    log("could not start the TRAE CLI installer:", e?.message || e);
  }
}

export function run(cmd, args, env, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env, windowsHide: true, timeout: opts.timeout || 60000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

// Keep sqlite WAL/SHM: recent sign-in writes can live there.
const SKIP = /(^|\/)(sandbox|tmp|shell_snapshots)(\/|$)|(^|\/)logs_[^/]*$/;
const MAX_FILE = 32 * 1024 * 1024;

function walk(root, rel = "", out = []) {
  for (const name of fs.readdirSync(path.join(root, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    if (SKIP.test(r)) continue;
    const st = fs.lstatSync(path.join(root, r));
    if (st.isDirectory()) walk(root, r, out);
    else if (st.isFile() && st.size <= MAX_FILE) out.push(r);
  }
  return out;
}

export function packSignIn(id = "default") {
  const root = path.join(homeDir(id), ".trae");
  const files = {};
  if (!fs.existsSync(root)) return "";
  for (const rel of walk(root)) files[rel] = fs.readFileSync(path.join(root, rel)).toString("base64");
  const raw = Buffer.from(JSON.stringify({ v: 1, files }));
  return "traecli1:" + zlib.gzipSync(raw, { level: 9 }).toString("base64");
}

// Record that the private home dir now holds exactly this pack.
export function markPacked(pack, id = "default") {
  const stamp = path.join(homeDir(id), ".pack-stamp");
  fs.mkdirSync(homeDir(id), { recursive: true });
  fs.writeFileSync(stamp, crypto.createHash("sha256").update(pack).digest("hex"));
}

export function unpackSignIn(pack, id = "default") {
  if (!pack || !pack.startsWith("traecli1:")) return false;
  const raw = zlib.gunzipSync(Buffer.from(pack.slice("traecli1:".length), "base64")).toString();
  const { files } = JSON.parse(raw);
  // Packs use slash-separated relative names, including packs made on Windows.
  // Validate the whole pack before replacing an existing sign-in. Reject drive
  // letters, UNC names, NTFS streams, reserved devices and ambiguous segments.
  for (const rel of Object.keys(files)) {
    if (rel.split("/").some((s) => !s || /[\\:\x00-\x1f<>"|?*]|[. ]$/.test(s)
        || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s))) {
      throw new Error("Invalid TRAE CLI sign-in path");
    }
  }
  const root = path.join(homeDir(id), ".trae");
  // Only replace when it differs, so concurrent sessions don't fight.
  const stamp = path.join(homeDir(id), ".pack-stamp");
  const hash = crypto.createHash("sha256").update(pack).digest("hex");
  try {
    if (fs.readFileSync(stamp, "utf8") === hash && fs.existsSync(path.join(root, "cli"))) return false;
  } catch {}
  fs.mkdirSync(homeDir(id), { recursive: true });
  fs.rmSync(root, { recursive: true, force: true });
  for (const [rel, b64] of Object.entries(files)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(b64, "base64"));
  }
  fs.writeFileSync(stamp, hash);
  return true;
}

// Changes whenever the CLI rewrites its credential (a token refresh).
export function authStamp(id = "default") {
  try {
    const st = fs.statSync(path.join(homeDir(id), ".trae", "cli", "auth.json"));
    return st.size + ":" + st.mtimeMs;
  } catch {
    return "";
  }
}

export function signedInName(id = "default") {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(homeDir(id), ".trae", "cli", "auth.json"), "utf8"));
    return d?.trae?.user_name || "";
  } catch {
    return "";
  }
}

export async function loginStatus(id = "default") {
  try {
    const { stdout, stderr } = await run(binPath(), ["login", "status"], baseEnv({}, id), { timeout: 20000 });
    return `${stdout} ${stderr}`.trim();
  } catch (e) {
    return (e.stdout || e.stderr || e.message || "").trim();
  }
}
