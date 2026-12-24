import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Bridge } from "../lib/bridge.mjs";

const script = fileURLToPath(new URL("../lib/mcp-stdio.mjs", import.meta.url));
const options = { timeout: 10000 };
const parameters = { type: "object", properties: { text: { type: "string" } } };
const tools = [{ name: "echo", description: "返回原文", parameters }];
const result = (text, isError) => ({ content: [{ type: "text", text }], ...(isError && { isError }) });
const rpc = (id, method, params) => JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

function fixture(t, options) {
  // /tmp keeps Unix paths short (especially on macOS).
  const tmp = process.platform !== "win32" && fs.existsSync("/tmp") ? "/tmp" : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(tmp, "tcb-test-"));
  const bridge = new Bridge({ ...options, socketDir: dir });
  t.after(() => {
    bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, bridge };
}

function startMcp(t, { dir, endpoint, useEnv = false }) {
  const child = spawn(process.env.MCP_BRIDGE_TEST_EXEC || process.execPath, [script, ...(useEnv ? [] : [endpoint])], {
    // Windows locks the working directory until the child exits. Keep it
    // outside the fixture: Node runs fixture cleanup before the child hook.
    cwd: path.dirname(script),
    env: { ...process.env, XDG_CONFIG_HOME: dir, TRAECLI_BRIDGE_SOCK: useEnv ? endpoint : path.join(dir, "unused.sock") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const done = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const output = lines[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    child.stdin.destroy();
    lines.close();
    await done;
  });
  async function receive(id) {
    const entry = await output.next();
    assert.ok(!entry.done, `MCP process ended without replying: ${stderr}`);
    const message = JSON.parse(entry.value);
    assert.equal(message.jsonrpc, "2.0");
    assert.equal(message.id, id);
    return message;
  }
  return {
    child, done, receive,
    async request(id, method, params) {
      child.stdin.write(rpc(id, method, params));
      return receive(id);
    },
  };
}

for (const transport of process.platform === "win32" ? ["tcp"] : ["unix", "tcp"]) {
  test(`${transport}: initialize, list/replace tools and round-trip Chinese text`, options, async (t) => {
    const calls = [];
    const { dir, bridge } = fixture(t, {
      // Test the platform default, and exercise the Windows transport on Unix too.
      transport: transport === "tcp" && process.platform !== "win32" ? "tcp" : undefined,
      tools,
      onCall(call) {
        calls.push([call.name, call.args]);
        call.finish(result(`收到：${call.args.text}`));
        call.finish(result("重复结果不应发送"));
      },
    });
    await bridge.ready;
    assert.equal(typeof bridge.sock, "string");
    if (transport === "unix") {
      assert.ok(path.isAbsolute(bridge.sock));
      assert.equal(fs.statSync(path.dirname(bridge.sock)).mode & 0o077, 0);
    } else {
      assert.match(bridge.sock, /^tcp:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}$/);
      assert.equal(bridge.server.address().address, "127.0.0.1");
    }
    const mcp = startMcp(t, { dir, endpoint: bridge.sock, useEnv: transport === "unix" });
    const init = await mcp.request(1, "initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
    assert.deepEqual((await mcp.request(2, "tools/list")).result, {
      tools: [{ name: "echo", description: "返回原文", inputSchema: parameters }],
    });
    bridge.setTools([{ name: "echo" }]);
    assert.deepEqual((await mcp.request(3, "tools/list")).result, {
      tools: [{ name: "echo", description: "", inputSchema: { type: "object", properties: {} } }],
    });

    const text = "你好，世界！🙂";
    const bytes = Buffer.from(rpc("call", "tools/call", { name: "echo", arguments: { text } }));
    const split = bytes.indexOf(Buffer.from(text)) + 1;
    mcp.child.stdin.write(bytes.subarray(0, split));
    await new Promise((resolve) => setImmediate(resolve));
    mcp.child.stdin.end(bytes.subarray(split));
    assert.deepEqual((await mcp.receive("call")).result, result(`收到：${text}`));
    assert.deepEqual(calls, [["echo", { text }]]);
    assert.deepEqual(await mcp.done, [0, null]);
    bridge.close();
    if (transport === "unix") assert.ok(!fs.existsSync(bridge.sock));
  });
}

async function unauthenticated(t, port, messages) {
  const sock = net.createConnection({ host: "127.0.0.1", port });
  t.after(() => sock.destroy());
  const chunks = [];
  sock.on("data", (chunk) => chunks.push(chunk));
  sock.on("error", (error) => { assert.equal(error.code, "ECONNRESET"); });
  const closed = new Promise((resolve) => sock.on("close", resolve));
  sock.on("connect", () => sock.write(messages.map((msg) => JSON.stringify(msg) + "\n").join("")));
  await closed;
  assert.equal(Buffer.concat(chunks).length, 0);
}

test("TCP rejects missing and wrong credentials before processing list or call", options, async (t) => {
  let calls = 0;
  const { bridge, dir } = fixture(t, { transport: "tcp", tools, onCall() { calls++; } });
  await bridge.ready;
  const endpoint = new URL(bridge.sock);
  const wrongKey = (endpoint.pathname[1] === "0" ? "1" : "0") + endpoint.pathname.slice(2);
  const requests = [{ type: "list", id: 1 }, { type: "call", id: 2, name: "echo" }];
  const port = Number(endpoint.port);
  await unauthenticated(t, port, requests);
  await unauthenticated(t, port, [{ type: "hello" }, ...requests]);
  await unauthenticated(t, port, [{ type: "hello", key: wrongKey }, ...requests]);
  const rejected = startMcp(t, { dir, endpoint: `tcp://127.0.0.1:${port}/${wrongKey}` });
  const rejection = (await rejected.request(1, "tools/list")).error;
  assert.equal(rejection.code, -32603);
  assert.doesNotMatch(rejection.message, new RegExp(wrongKey));
  assert.equal(calls, 0);
  const authorized = startMcp(t, { dir, endpoint: bridge.sock });
  assert.equal((await authorized.request(1, "tools/list")).result.tools[0].name, "echo");
});

test("tool failures are reported and a disconnect settles an in-flight call", options, async (t) => {
  let entered;
  const inFlight = new Promise((resolve) => { entered = resolve; });
  const { dir, bridge } = fixture(t, {
    transport: "tcp",
    onCall(call) {
      if (call.name === "throw") throw new Error("工具出错");
      if (call.name === "reject") return Promise.reject(new Error("异步失败"));
      if (call.name === "serialize") {
        const cyclic = {};
        cyclic.self = cyclic;
        call.finish(cyclic);
      } else entered(call);
    },
  });
  await bridge.ready;
  const mcp = startMcp(t, { dir, endpoint: bridge.sock });
  for (const [id, name] of [[1, "throw"], [2, "reject"], [3, "serialize"]]) {
    const reply = (await mcp.request(id, "tools/call", { name })).result;
    const message = reply.content[0].text;
    assert.deepEqual(reply, result(message, true));
    assert.match(message, id === 3 ? /serialize|编码/ : /bridge|工具连接/);
    assert.doesNotMatch(message, /工具出错|异步失败/);
  }
  assert.equal((await mcp.request(4, "tools/call", {})).error.code, -32602);
  const pending = mcp.request(5, "tools/call", { name: "wait" });
  const late = await inFlight;
  bridge.close();
  late.finish(result("过迟"));
  assert.equal((await pending).error.code, -32603);
  assert.equal((await mcp.request(6, "tools/list")).error.code, -32603);
});

test("close before ready rejects without publishing a TCP endpoint", options, async (t) => {
  const { bridge } = fixture(t, { transport: "tcp" });
  bridge.close();
  await assert.rejects(bridge.ready, /closed before it started listening/);
  assert.equal(bridge.sock, "");
});
