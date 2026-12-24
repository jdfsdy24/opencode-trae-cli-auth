// The bridge between the TRAE CLI's MCP server and a Magpie chat session.
import { bridgeFailed, text } from "./i18n.mjs";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const LOOPBACK = "127.0.0.1";
const HELLO_TIMEOUT = 5000;
const MAX_HELLO_LENGTH = 1024;
const toolError = (text) => ({ content: [{ type: "text", text }], isError: true });

export class Bridge {
  constructor({ tools = [], onCall = () => { throw new Error("No tool handler is available."); },
    transport = process.platform === "win32" ? "tcp" : "unix", socketDir } = {}) {
    this.tools = tools;
    this.onCall = onCall;
    this.conns = new Set();
    this.closed = false;
    this.sock = "";

    if (transport === "tcp") {
      this.key = crypto.randomBytes(32).toString("hex");
    } else if (transport === "unix") {
      // Keep the path short and only let the owner traverse the socket directory.
      this.dir = fs.mkdtempSync(path.join(socketDir ?? (fs.existsSync("/tmp") ? "/tmp" : os.tmpdir()), "tcb-"));
      this.sock = path.join(this.dir, "bridge.sock");
    } else {
      throw new Error("Unsupported tool bridge transport.");
    }

    this.server = net.createServer((sock) => this._accept(sock));
    let resolveReady;
    this.ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      this.rejectReady = reject;
    });
    // A caller may cancel or do other setup before it gets to await ready.
    this.ready.catch(() => {});
    this.server.once("listening", () => {
      if (this.closed) { this.server.close(); return; }
      if (this.key) this.sock = `tcp://${LOOPBACK}:${this.server.address().port}/${this.key}`;
      resolveReady();
    });
    const onError = () => { this.rejectReady(bridgeFailed()); this.close(); };
    this.server.on("error", onError);
    try {
      if (this.key) this.server.listen({ host: LOOPBACK, port: 0 });
      else this.server.listen(this.sock);
    } catch (error) {
      onError(error);
    }
  }

  _accept(sock) {
    if (this.closed) { sock.destroy(); return; }
    const conn = { sock, buf: "", calls: new Map(), authorized: false };
    const timer = setTimeout(() => sock.destroy(), HELLO_TIMEOUT);
    this.conns.add(conn);
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      conn.buf += chunk;
      let i;
      while ((i = conn.buf.indexOf("\n")) >= 0) {
        if (!conn.authorized && i > MAX_HELLO_LENGTH) { sock.destroy(); return; }
        const line = conn.buf.slice(0, i);
        conn.buf = conn.buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { sock.destroy(); return; }
        if (!conn.authorized) {
          if (msg?.type !== "hello" || !this._verifyKey(msg.key)) { sock.destroy(); return; }
          conn.authorized = true;
          clearTimeout(timer);
          this._send(conn, { type: "hello" });
        } else {
          this._onMessage(conn, msg);
          if (sock.destroyed) return;
        }
      }
      if (!conn.authorized && conn.buf.length > MAX_HELLO_LENGTH) sock.destroy();
    });
    sock.on("close", () => {
      clearTimeout(timer);
      conn.calls.clear();
      this.conns.delete(conn);
    });
    sock.on("error", () => sock.destroy());
  }

  _verifyKey(key) {
    if (!this.key) return true; // The private Unix socket directory is the access control.
    return typeof key === "string" && /^[a-f0-9]{64}$/.test(key)
      && crypto.timingSafeEqual(Buffer.from(key, "hex"), Buffer.from(this.key, "hex"));
  }

  _send(conn, obj) {
    const line = JSON.stringify(obj) + "\n";
    try { conn.sock.write(line); } catch { conn.sock.destroy(); }
  }

  _onMessage(conn, msg) {
    if (!Number.isSafeInteger(msg?.id)) { conn.sock.destroy(); return; }
    const { type, id } = msg;
    if (type === "list") {
      try { this._send(conn, { type: "tools", id, tools: this.tools }); }
      catch { this._send(conn, { type: "error", id, message: "Could not serialize the tool list." }); }
    } else if (type === "call") {
      if (conn.calls.has(id)) { conn.sock.destroy(); return; }
      const call = { id, name: msg.name, args: msg.args || {}, finish: (result) => {
        if (conn.calls.get(id) !== call) return;
        conn.calls.delete(id);
        try { this._send(conn, { type: "result", id, result }); }
        catch { this._send(conn, { type: "result", id, result: toolError(text("Could not serialize the tool result.", "无法编码工具结果。")) }); }
      } };
      conn.calls.set(id, call);
      const fail = () => call.finish(toolError(bridgeFailed().message));
      try { Promise.resolve(this.onCall(call)).catch(fail); }
      catch (error) { fail(error); }
    } else {
      conn.sock.destroy();
    }
  }

  // Replace the tool list the MCP server hands to the CLI.
  setTools(tools) { this.tools = tools; }

  static spec(mcpScript) {
    return { command: process.execPath, args: [mcpScript] };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.rejectReady(new Error("The tool bridge closed before it started listening."));
    for (const conn of this.conns) {
      conn.calls.clear();
      conn.sock.destroy();
    }
    try { this.server.close(); } catch {}
    if (this.dir) {
      try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch {}
    }
  }
}
