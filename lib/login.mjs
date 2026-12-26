import { issue, loginFailed } from "./i18n.mjs";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { authStamp, baseEnv, binPath, ensureTraecli, homeDir, packSignIn, signedInName, workspaceDir } from "./home.mjs";
import { browserLogin, hosts } from "./browser-login.mjs";
import { windowsLoginEnvironment } from "./windows.mjs";

const win = process.platform === "win32";
let pending;

// Linux uses a PTY; the macOS script command cannot rely on a controlling
// terminal when launched by a GUI. Use the official browser RPC on macOS.
export function usesBrowserLogin(platform, mode) {
  return platform === "darwin" || (platform === "win32" && mode !== "cli");
}

function spawnLogin(kind, homeId) {
  const args = ["login", `--${kind}`];
  const env = baseEnv({}, homeId);
  const options = { env, cwd: win ? workspaceDir() : homeDir(homeId), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] };
  if (win) return spawn(binPath(), args, { ...options, env: windowsLoginEnvironment(env) });
  env.TERM ||= "xterm-256color";
  const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  return spawn("script", ["-qefc", [binPath(), ...args].map(quote).join(" "), "/dev/null"], options);
}

// Never return a partial link or log the CLI's output (which may contain a code).
export function loginLink(text, kind) {
  const clean = text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  for (const [raw] of clean.matchAll(/https:\/\/[^\s\x1b]+(?=\s)/g)) {
    if (raw.startsWith(`https://${hosts[kind]}/authorization?`) && raw.split("?")[1]) return raw;
  }
}

function removeHome(id) {
  if (win) {
    try { fs.rmSync(path.join(homeDir(id), ".trae"), { recursive: true, force: true, maxRetries: 2 }); } catch {}
  }
  try { fs.rmSync(homeDir(id), { recursive: true, force: true, maxRetries: 2 }); } catch {}
}

function terminalLogin(kind, id, launch = spawnLogin) {
  const child = launch(kind, id);
  let resolveLink, rejectLink, complete, closed = false;
  const link = new Promise((resolve, reject) => { resolveLink = resolve; rejectLink = reject; });
  const done = new Promise((resolve) => { complete = resolve; });
  function cancel() {
    if (!closed) { try { child.kill(); } catch {} }
    return done;
  }
  function onClose(code) {
    if (closed) return;
    closed = true;
    if (win) {
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
    }
    complete(code === 0);
    rejectLink(issue("TRAE CLI exited before printing a sign-in link", "未能获取 TRAE CLI 登录链接，请重试。Linux 请确认已安装 script 命令。"));
  }
  child.once("error", () => onClose(1));
  // A Windows browser started by the CLI may inherit its stdio handles.
  if (win) child.once("exit", onClose);
  child.once("close", onClose);
  child.stdin.on("error", cancel);
  for (const stream of [child.stdout, child.stderr]) {
    let buffer = "";
    stream.setEncoding("utf8").on("data", (text) => {
      buffer = (buffer + text).slice(-65536);
      const url = loginLink(buffer, kind);
      if (url) resolveLink(url);
    });
  }
  return { link, done, cancel, get closed() { return closed; },
    submit(text) { child.stdin.write(text + (win ? "\r\n" : "\r")); } };
}

export async function startLogin(kind, log, launch, { signal, browser = !launch && usesBrowserLogin(process.platform, process.env.TRAECLI_LOGIN_MODE) } = {}) {
  if (!Object.hasOwn(hosts, kind)) throw issue("Unknown TRAE sign-in method", "不支持此 TRAE 登录方式。");
  signal?.throwIfAborted();
  await ensureTraecli({ log, waitMs: 8000, signal });
  signal?.throwIfAborted();
  pending?.cancel();
  const id = `login-${kind}-${randomBytes(10).toString("hex")}`;
  let flow;
  try { flow = (browser ? browserLogin : terminalLogin)(kind, id, launch); }
  catch (err) { removeHome(id); throw err; }
  let cleanup, finishing = false;
  const attempt = { cancel };
  pending = attempt;
  let timer = setTimeout(cancel, 90000);
  function cancel() {
    if (cleanup) return cleanup;
    clearTimeout(timer);
    if (pending === attempt) pending = null;
    cleanup = flow.cancel().then(() => removeHome(id));
    return cleanup;
  }
  flow.done.then((ok) => { if (!ok) cancel(); });
  signal?.addEventListener("abort", cancel, { once: true });
  let url;
  try { url = await flow.link; }
  catch (err) { await cancel(); throw err; }
  finally { signal?.removeEventListener("abort", cancel); }
  if (pending !== attempt) throw issue("TRAE sign-in was cancelled or replaced. Start it again.", "本次登录已取消或被新的登录替代，请重新登录。");
  clearTimeout(timer);
  timer = setTimeout(cancel, 10 * 60 * 1000);
  timer.unref?.();
  const auto = new URL(url).searchParams.get("auth_type") === "local";
  return {
    url, method: auto ? "auto" : "code", opened: win && !browser, cancel,
    async finish(code) {
      if (finishing || pending !== attempt) throw issue("This TRAE sign-in is no longer waiting. Start it again.", "本次登录已结束，请重新登录。");
      const text = String(code || "").trim();
      if (!auto && !flow.closed && !/^[^\s\x00-\x1f\x7f]{16,4096}$/.test(text)) {
        throw Object.assign(issue("That does not look like a TRAE CLI authorization code", "授权码格式不正确，请重新复制完整的 TRAE CLI 授权码。"), { invalid: true });
      }
      finishing = true;
      clearTimeout(timer);
      timer = setTimeout(cancel, auto ? 300000 : 120000);
      try {
        if (!auto && !flow.closed) flow.submit(text);
        if (!(await flow.done) || pending !== attempt) throw loginFailed();
        if (!authStamp(id)) throw issue("No TRAE CLI credential was found. Start a new sign-in.", "未找到 TRAE CLI 登录凭据，请重新发起登录。");
        return { key: packSignIn(id), account: signedInName(id) || "trae-cli" };
      } finally { await cancel(); }
    },
  };
}
