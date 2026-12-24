// A stdio MCP server started by the TRAE CLI for one chat session.
import { bridgeFailed, text } from "./i18n.mjs";
import net from "node:net";

const endpoint = process.argv[2] || process.env.TRAECLI_BRIDGE_SOCK;
if (!endpoint) {
  console.error(text("TRAE CLI tool bridge: no bridge socket given", "缺少 TRAE CLI 工具连接地址。"));
  process.exit(1);
}

let key;
let address = { path: endpoint };
if (endpoint.startsWith("tcp:")) {
  const match = /^tcp:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/([a-f0-9]{64})$/.exec(endpoint);
  if (!match || match[0] !== endpoint || Number(match[1]) > 65535) {
    console.error(text("TRAE CLI tool bridge: invalid bridge endpoint", "TRAE CLI 工具连接地址无效。"));
    process.exit(1);
  }
  address = { host: "127.0.0.1", port: Number(match[1]) };
  key = match[2];
}

let nextId = 1;
const pending = new Map();
let connected = false;
let failure;
let resolveReady, rejectReady;
const ready = new Promise((resolve, reject) => {
  resolveReady = resolve;
  rejectReady = reject;
});
ready.catch(() => {});

const sock = net.createConnection(address);
const handshakeTimer = setTimeout(() => disconnect("The tool bridge handshake timed out."), 5000);

function disconnect(message) {
  if (failure) return;
  failure = new Error(message);
  clearTimeout(handshakeTimer);
  rejectReady(failure);
  for (const request of pending.values()) request.finish(failure);
  sock.destroy();
}

sock.on("error", () => disconnect("Could not connect to or communicate with the tool bridge."));
sock.on("close", () => disconnect(connected ? "The tool bridge closed." : "The tool bridge closed during authentication."));

function toSock(obj) { sock.write(JSON.stringify(obj) + "\n"); }
function toClient(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }

let buf = "";
sock.setEncoding("utf8");
sock.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let msg;
    try { msg = JSON.parse(line); } catch { disconnect("Invalid tool bridge response."); return; }
    if (!connected) {
      if (msg?.type !== "hello") { disconnect("Invalid tool bridge handshake."); return; }
      connected = true;
      clearTimeout(handshakeTimer);
      resolveReady();
      continue;
    }
    const request = pending.get(msg?.id);
    if (!request) continue;
    if (msg.type === "error") request.finish(new Error(msg.message));
    else if (msg.type === request.responseType) request.finish(null, msg);
    else { disconnect("Invalid tool bridge response."); return; }
  }
});

sock.on("connect", () => toSock({ type: "hello", key }));

async function ask(payload, responseType, timeout) {
  await ready;
  if (failure) throw failure;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = timeout && setTimeout(() => finish(new Error("The tool bridge did not return the tool list in time.")), timeout);
    function finish(error, msg) {
      clearTimeout(timer);
      pending.delete(id);
      if (error) reject(error);
      else resolve(msg);
    }
    pending.set(id, { finish, responseType });
    try { toSock({ ...payload, id }); } catch (error) { finish(error); }
  });
}

let stdin = "";
let active = 0;
let ended = false;
function closeWhenDone() { if (ended && active === 0) sock.destroy(); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
  let i;
  while ((i = stdin.indexOf("\n")) >= 0) {
    const line = stdin.slice(0, i);
    stdin = stdin.slice(i + 1);
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    active++;
    handle(msg).finally(() => { active--; closeWhenDone(); });
  }
});
process.stdin.on("end", () => { ended = true; closeWhenDone(); });

async function handle(msg) {
  if (typeof msg?.method !== "string" || msg.id === undefined) return;
  const id = msg.id;
  const reply = (result) => toClient({ jsonrpc: "2.0", id, result });
  const error = (code, message) => toClient({ jsonrpc: "2.0", id, error: { code, message } });
  try {
    if (msg.method === "initialize") {
      await ready;
      if (failure) throw failure;
      reply({
        protocolVersion: msg.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "magpie-agent-tools", version: "0.1.0" },
      });
    } else if (msg.method === "ping") {
      reply({});
    } else if (msg.method === "tools/list") {
      const { tools } = await ask({ type: "list" }, "tools", 10000);
      reply({
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description || "",
          inputSchema: t.parameters && Object.keys(t.parameters).length ? t.parameters : { type: "object", properties: {} },
        })),
      });
    } else if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      if (typeof name !== "string" || !name || typeof args !== "object" || Array.isArray(args)) {
        error(-32602, text("Invalid tool name or arguments.", "工具名称或参数无效。"));
        return;
      }
      const { result } = await ask({ type: "call", name, args }, "result");
      reply(result || { content: [{ type: "text", text: "(no result)" }] });
    } else {
      error(-32601, text("Method not found.", "找不到此方法。"));
    }
  } catch {
    error(-32603, bridgeFailed().message);
  }
}
