import { issue } from "./i18n.mjs";
import { spawn } from "node:child_process";
import { baseEnv, binPath, workspaceDir } from "./home.mjs";

export const hosts = { enterprise: "console.enterprise.trae.cn", personal: "www.trae.cn" };
const types = { enterprise: "traeTobBrowser", personal: "traePersonalBrowser" };

function validLink(result, kind) {
  if (result?.type !== types[kind] || typeof result.loginId !== "string" || !result.loginId) return false;
  try {
    const { authUrl } = result;
    if (!authUrl.startsWith(`https://${hosts[kind]}/authorization?`) || /[\s\x00-\x1f\x7f#]/.test(authUrl)) return false;
    const q = new URL(authUrl).searchParams;
    const callbacks = q.getAll("auth_callback_url");
    if (q.getAll("auth_type").length !== 1 || q.get("auth_type") !== "local" || callbacks.length !== 1) return false;
    const cb = new URL(callbacks[0]);
    return Number(cb.port) > 0 && callbacks[0] === `http://127.0.0.1:${cb.port}/authorize`;
  } catch { return false; }
}

// Unlike `login`, app-server returns the URL to its client. Magpie alone
// decides whether to open it. No browser inherits the CLI's private profile.
export function browserLogin(kind, id, launch = spawn) {
  const child = launch(binPath(), ["app-server", "--listen", "stdio://"], {
    env: baseEnv({}, id), cwd: workspaceDir(), windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  let resolveLink, rejectLink, complete, loginId, closing = false, success = false;
  const link = new Promise((resolve, reject) => { resolveLink = resolve; rejectLink = reject; });
  const done = new Promise((resolve) => { complete = resolve; });
  let timer = setTimeout(() => stop(false), 90000);
  function send(method, params, id) {
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  }
  function kill() { try { child.kill(); } catch {} }
  function stop(ok, cancel = false) {
    if (closing) return;
    closing = true;
    success = ok;
    clearTimeout(timer);
    timer = setTimeout(kill, 1500);
    try {
      if (cancel && loginId) send("account/login/cancel", { loginId }, 3);
      child.stdin.end();
    } catch { kill(); }
  }
  child.once("close", () => {
    closing = true;
    clearTimeout(timer);
    if (process.platform === "darwin") rejectLink(issue("TRAE CLI could not start local sign-in. Update the CLI and retry on this Mac.", "无法启动本机登录，请更新 CLI 后在这台 Mac 上重试。"));
    else rejectLink(issue("TRAE CLI could not start browser sign-in. Retry or use TRAECLI_LOGIN_MODE=cli.", "无法启动浏览器登录。请重试，或设置 TRAECLI_LOGIN_MODE=cli 后重启宿主。"));
    complete(success);
  });
  child.once("error", () => stop(false));
  child.stdin.on("error", () => stop(false));
  child.stdout.on("error", () => stop(false));
  let buffer = "", expected = 1;
  function receive(msg) {
    if (msg.method === "account/login/completed") {
      if (loginId && msg.params?.loginId === loginId) stop(msg.params.success === true);
      return;
    }
    if (msg.method || msg.id !== expected || loginId) return;
    if (msg.error || !msg.result) return stop(false);
    if (expected === 1) {
      expected = 2;
      send("initialized", {});
      send("account/login/start", { type: types[kind] }, 2);
    } else {
      if (!validLink(msg.result, kind)) return stop(false);
      loginId = msg.result.loginId;
      clearTimeout(timer);
      timer = setTimeout(() => stop(false, true), 600000);
      resolveLink(msg.result.authUrl);
    }
  }
  child.stdout.setEncoding("utf8").on("data", (text) => {
    if (closing) return;
    buffer += text;
    if (buffer.length > 1024 * 1024) return stop(false);
    let i;
    while (!closing && (i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line) continue;
      // Never surface protocol payloads (including rejected URLs) in logs.
      try { receive(JSON.parse(line)); } catch { stop(false); }
    }
  });
  send("initialize", { clientInfo: { name: "opencode-trae-cli-auth", version: "0.2.10" } }, 1);
  return { link, done, async cancel() { stop(false, true); await done; } };
}
