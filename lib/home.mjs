// Installs the official TRAE CLI and keeps its sign-in portable between
// Magpie restarts: the CLI's own folder (~/.trae under a private HOME) is
// packed into the account's sign-in and unpacked before every use.
import { installFailed, installing, PluginError, text } from "./i18n.mjs";
import { currentArchive, downloadReporter } from "./download.mjs";
import { setTimeout as sleep } from "node:timers/promises";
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

// The release is hundreds of MB, far longer than Magpie waits for a sign-in to
// start. So the installer runs as its own detached process: magpie may give
// up on a sign-in, or restart the plugin host, and the download goes on.
// Cancelling a sign-in stops that waiter, not another account’s download.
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

function activeArchive() {
  try {
    const since = fs.statSync(path.join(dataDir(), win ? "install.ps1" : "install.sh")).mtimeMs;
    return currentArchive(path.join(dataDir(), "staging"), since);
  } catch { return undefined; }
}

export function installProgress() { return activeArchive()?.done || 0; }

// The installer can publish the binary before it has finished setting it up.
export function needsInstall() {
  return !fs.existsSync(binPath()) || (installState() !== "ok" && !!readInstallerPid());
}

function writeInstallerScript(script) {
  // Runs install.sh (already downloaded next to it) in the background and
  // leaves its outcome in a status file.
  const runner = path.join(dataDir(), "install-runner.sh");
  fs.writeFileSync(runner, [
    "#!/bin/sh",
    `SCRIPT=${shq(script)} BIN=${shq(binPath())} STATUS=${shq(statusFile())} PIDF=${shq(pidFile())}`,
    'trap \'rc=$?; if [ $rc -eq 0 ] && [ -x "$BIN" ]; then s=ok; else s="failed $rc"; fi; printf %s "$s" > "$STATUS.tmp"; mv "$STATUS.tmp" "$STATUS"; rm -f "$PIDF"\' EXIT',
    'i=0; while [ $i -lt 3 ]; do sh "$SCRIPT" && [ -x "$BIN" ] && exit 0; i=$((i+1)); sleep 3; done; exit 1',
    "",
  ].join("\n"));
  return runner;
}

function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function fail(log = () => {}) {
  try { fs.writeFileSync(statusFile(), "failed 1"); } catch {}
  log(installFailed().message);
}

// Downloads the official platform installer here (node fetch), then runs it as its own
// detached process.
let starting = null;
function startInstaller(log = () => {}) {
  if (fs.existsSync(binPath()) || readInstallerPid()) return Promise.resolve();
  if (!starting) {
    starting = spawnInstaller(log).catch(() => fail(log)).finally(() => { starting = null; });
  }
  return starting;
}

async function spawnInstaller(log = () => {}) {
  if (fs.existsSync(binPath()) || readInstallerPid()) return;
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staging = path.join(dir, "staging");
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  try { fs.rmSync(statusFile(), { force: true }); } catch {}
  const script = path.join(dir, win ? "install.ps1" : "install.sh");
  const env = baseEnv({ TRAECLI_INSTALL_ASSUME_YES: "1", TRAECLI_INSTALL_KEEP_EXISTING_COMMANDS: "1",
    TRAECLI_INSTALL_AUTO_UPDATE: "0", TMPDIR: staging, TEMP: staging, TMP: staging }, "install");
  const launch = win
    ? windowsInstaller(env, fileURLToPath(new URL("./install-win.ps1", import.meta.url)))
    : { cmd: "sh", args: [writeInstallerScript(script)], env };
  const out = fs.openSync(installLog(), "w", 0o600);
  fs.writeSync(out, `${new Date().toISOString()} ${installing()}\n`);
  log(installing());
  try {
    const res = await fetch(INSTALL_URL, { signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (win && !["TRAECLI_INSTALL_SKIP_USER_PATH", "TRAECLI_INSTALL_KEEP_EXISTING_COMMANDS"].every((flag) => bytes.includes(flag))) {
      throw new Error("The official installer no longer advertises private Windows installation");
    }
    fs.writeFileSync(script, bytes);
  } catch {
    fs.writeSync(out, `${installFailed().message}\n`);
    fs.closeSync(out);
    return fail(log);
  }
  try {
    if (fs.existsSync(binPath()) || readInstallerPid()) return;
    fs.writeSync(out, `${new Date().toISOString()} ${text("Starting the installer.", "正在启动安装程序。")}\n`);
    const child = spawn(launch.cmd, launch.args, {
      env: launch.env, cwd: dir, detached: !win, windowsHide: true,
      stdio: "ignore", // The external installer may print paths or signed URLs.
    });
    child.once("error", () => fail(log));
    if (win) {
      // Keep the PowerShell handle alive on Bun for Windows.
      child.once("close", () => {
        if (needsInstall() && !installState()) fail(log);
      });
    } else child.unref();
    fs.writeFileSync(pidFile(), String(child.pid || 0));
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

// Native Magpie installation, legacy login and restored-account requests
// share a single installer but wait independently, each with its own deadline.
export async function ensureTraecli({ log = () => {}, waitMs = 0, signal, progress } = {}) {
  signal?.throwIfAborted();
  if (!needsInstall()) return binPath();
  if (!readInstallerPid() && !starting) {
    if (installState().startsWith("failed")) log(text("Retrying TRAE CLI installation.", "正在重试安装 TRAE CLI。"));
    startInstaller(log);
  }
  const reporter = typeof progress === "function" ? downloadReporter(progress) : null;
  const until = Date.now() + waitMs;
  let missingSince;
  try {
    for (;;) {
      signal?.throwIfAborted();
      if (!needsInstall()) {
        log(text("TRAE CLI is ready.", "TRAE CLI 已安装完成。"));
        return binPath();
      }
      if (!starting && !readInstallerPid()) {
        // Allow a short grace period for older runners publishing their status.
        missingSince ??= Date.now();
        if (installState().startsWith("failed") || Date.now() - missingSince > 2000) throw installFailed();
      } else missingSince = undefined;
      if (!starting) reporter?.sample(activeArchive());
      if (Date.now() >= until) {
        const mb = Math.round(installProgress() / 1048576);
        throw Object.assign(new PluginError(installing(mb)), { installing: true });
      }
      await sleep(reporter ? 400 : 1000, undefined, { signal });
    }
  } finally { reporter?.close(); }
}

export function cleanupLogins() {
  try {
    // Throwaway HOME folders of sign-ins that never finished.
    const homes = path.join(dataDir(), "homes");
    for (const n of fs.existsSync(homes) ? fs.readdirSync(homes) : []) {
      if (!n.startsWith("login-")) continue;
      const p = path.join(homes, n);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 2 * 3600 * 1000) fs.rmSync(p, { recursive: true, force: true }); } catch {}
    }
  } catch {}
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
  fs.mkdirSync(homeDir(id), { recursive: true, mode: 0o700 });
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
  fs.mkdirSync(homeDir(id), { recursive: true, mode: 0o700 });
  fs.rmSync(root, { recursive: true, force: true });
  for (const [rel, b64] of Object.entries(files)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, Buffer.from(b64, "base64"), { mode: 0o600 });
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
