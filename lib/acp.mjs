// A small ACP (Agent Client Protocol) client over stdio, one `traecli acp serve`
// worker per sign-in, sessions multiplexed on it.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { binPath, baseEnv, workspaceDir } from "./home.mjs";

const IDLE_MS = 10 * 60 * 1000;
const INIT_TIMEOUT = 120 * 1000;

export class AcpWorker {
  constructor({ onLog = () => {}, homeId = "default" } = {}) {
    this.onLog = onLog;
    this.homeId = homeId;
    this.cwd = /^a-[a-f0-9]{16}$/.test(homeId) ? path.join(workspaceDir(), homeId) : workspaceDir();
    this.procs = new Set();
    this.nextId = 1;
    this.pending = new Map(); // id -> {resolve, reject, proc}
    this.waiters = new Set();
    this.idleTimer = null;
    this.starting = null;
    this.current = null;
  }

  async start() {
    // A CLI that has exited can't answer anything: start a fresh one.
    if (this.current && !this.current.dead) {
      this.touch();
      return this.current;
    }
    if (!this.starting) {
      this.starting = this._start()
        .then((p) => { this.current = p; return p; })
        .finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  async _start() {
    const proc = this._spawn();
    const init = await this.request(proc, "initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "opencode-trae-cli-auth", version: "0.2.10" },
    }, { timeout: INIT_TIMEOUT }).catch((err) => {
      if (!proc.dead) proc.child.kill();
      throw err;
    });
    proc.init = init;
    this.touch();
    return proc;
  }

  _spawn() {
    fs.mkdirSync(this.cwd, { recursive: true, mode: 0o700 });
    const child = spawn(binPath(), ["acp", "serve"], {
      cwd: this.cwd,
      env: baseEnv({}, this.homeId),
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const proc = { child, buf: "", sessions: new Map(), dead: false };
    this.procs.add(proc);
    child.stdout.setEncoding("utf8").on("data", (d) => this._onData(proc, d));
    const fail = (error) => {
      if (proc.dead) return;
      proc.dead = true;
      this.onLog("TRAE CLI worker exited");
      this.procs.delete(proc);
      for (const [id, p] of this.pending) {
        if (p.proc === proc) {
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.reject(error);
        }
      }
    };
    child.once("error", fail);
    child.stdin.on("error", (e) => { fail(e); child.kill(); });
    child.once("exit", (code, signal) => fail(new Error(`TRAE CLI exited (${signal || code})`)));
    return proc;
  }

  _onData(proc, text) {
    proc.buf += text;
    let i;
    while ((i = proc.buf.indexOf("\n")) >= 0) {
      const line = proc.buf.slice(0, i).trim();
      proc.buf = proc.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      this._onMessage(proc, msg);
    }
  }

  _onMessage(proc, msg) {
    if (msg.method && msg.id !== undefined) {
      this._answer(proc, msg);
      return;
    }
    if (msg.method) {
      const s = proc.sessions.get(msg.params?.sessionId);
      if (s) s.updates.push(msg.params);
      for (const w of this.waiters) w(msg);
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(Object.assign(new Error(msg.error.message || "ACP error"), { code: msg.error.code, data: msg.error.data }));
    else p.resolve(msg.result);
  }

  // Requests from the agent to us: no filesystem, no terminal, no tools.
  _answer(proc, msg) {
    const reply = (result) => this._write(proc, { jsonrpc: "2.0", id: msg.id, result });
    const fail = (message) => this._write(proc, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message } });
    switch (msg.method) {
      case "session/request_permission": {
        const opts = msg.params?.options || [];
        if (process.env.TRAECLI_DEBUG) this.onLog("request_permission");
        if (this.permissionPolicy?.(msg.params)) {
          const allow = opts.find((o) => o.kind === "allow_once") || opts.find((o) => o.kind === "allow_always");
          if (allow) return reply({ outcome: { outcome: "selected", optionId: allow.optionId } });
        }
        const deny = opts.find((o) => o.kind === "reject_once") || opts.find((o) => o.kind === "reject_always");
        if (deny) return reply({ outcome: { outcome: "selected", optionId: deny.optionId } });
        return reply({ outcome: { outcome: "cancelled" } });
      }
      case "fs/read_text_file":
      case "fs/write_text_file":
        return fail("The TRAE CLI bridge has no filesystem access; answer from the conversation.");
      case "terminal/create":
      case "terminal/output":
      case "terminal/wait_for_exit":
      case "terminal/kill":
      case "terminal/release":
      case "terminal/current_directory":
        return fail("The TRAE CLI bridge has no terminal; answer from the conversation.");
      default:
        return fail("Method not supported by the TRAE CLI bridge.");
    }
  }

  _write(proc, obj) {
    if (proc.dead) return;
    try { proc.child.stdin.write(JSON.stringify(obj) + "\n"); } catch {}
  }

  request(proc, method, params, { timeout = 10 * 60 * 1000, signal } = {}) {
    if (proc.dead) return Promise.reject(new Error("TRAE CLI is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`TRAE CLI did not answer ${method} in ${Math.round(timeout / 1000)}s`));
      }, timeout);
      this.pending.set(id, { resolve, reject, proc, timer });
      if (signal) {
        const onAbort = () => {
          if (this.pending.has(id)) {
            this.pending.delete(id);
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { aborted: true }));
          }
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      this._write(proc, { jsonrpc: "2.0", id, method, params });
    });
  }

  async newSession(proc, { cwd, mcpServers = [] } = {}) {
    const r = await this.request(proc, "session/new", { cwd: cwd || this.cwd, mcpServers }, { timeout: 3 * 60 * 1000 });
    const s = { id: r.sessionId, updates: [], configOptions: r.configOptions || [] };
    proc.sessions.set(s.id, s);
    return s;
  }

  async setModel(proc, session, model) {
    const opt = (session.configOptions || []).find((o) => o.id === "model");
    const known = !opt || !opt.options || opt.options.some((o) => o.value === model);
    if (!known) return false;
    const r = await this.request(proc, "session/set_config_option", { sessionId: session.id, configId: "model", value: model });
    if (r?.configOptions) session.configOptions = r.configOptions;
    return true;
  }

  // Set any other session option (e.g. reasoning_effort); false when the CLI
  // doesn't offer this option or value.
  async setOption(proc, session, configId, value) {
    const opt = (session.configOptions || []).find((o) => o.id === configId);
    if (!opt || (opt.options && !opt.options.some((o) => o.value === value))) return false;
    const r = await this.request(proc, "session/set_config_option", { sessionId: session.id, configId, value });
    if (r?.configOptions) session.configOptions = r.configOptions;
    return true;
  }

  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop("idle"), IDLE_MS);
    this.idleTimer.unref?.();
  }

  stop() {
    this.onLog("stopping TRAE CLI worker");
    for (const proc of this.procs) {
      try { proc.child.kill("SIGTERM"); } catch {}
    }
  }

  get alive() {
    for (const p of this.procs) if (!p.dead) return true;
    return false;
  }
}

// Map a chat completions / responses / messages body into ACP prompt blocks.
export function messageText(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part) return "";
        if (typeof part === "string") return part;
        if (part.type === "text" || part.type === "input_text" || part.type === "output_text") return part.text || "";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}
