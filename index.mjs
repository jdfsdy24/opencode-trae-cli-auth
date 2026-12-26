// OpenCode / Magpie provider plugin: TRAE CN models through the official
// TRAE CLI (`traecli acp serve`) over the Agent Client Protocol.
//
// The calling agent's tools (Codex, Claude Code, OpenCode…) are handed to the
// TRAE CLI as MCP tools, one stdio server per chat session talking back over a
// local channel (lib/bridge.mjs). A tool the model calls becomes an OpenAI
// tool_calls answer; the agent runs it and sends the result back as a tool
// message, which the plugin passes into the waiting MCP call.
import { expired, installing, installFailed, instructions, issue, loginFailed, publicError, signInLabels, text } from "./lib/i18n.mjs";
import { accountScope, enterpriseSlot, sameAccount } from "./lib/accounts.mjs";
import { startLogin } from "./lib/login.mjs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpWorker, messageText } from "./lib/acp.mjs";
import { Bridge } from "./lib/bridge.mjs";
import { authStamp, ensureTraecli, loginStatus, markPacked, packSignIn, cleanupLogins, needsInstall, unpackSignIn } from "./lib/home.mjs";

const PROVIDER = "traecli";
const BASE_URL = "http://traecli.invalid/v1";
const VERSION = "0.2.11";
const MCP_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "lib", "mcp-stdio.mjs");
const SESSION_HEADER = "x-traecli-session";

const MODEL_IDS = [
  "Doubao-Seed-2.2-Turbo", "Doubao-Seed-Evolving", "Doubao-Seed-2.1-Pro-0915", "Doubao-Seed-2.1-Turbo",
  "Doubao-Seed-Code", "Coze-2.2-Turbo",
  "Kimi-K3.2-Flash", "Kimi-K3.1-Pro-Highspeed", "Kimi-K3.1-Pro-Highspeed-Max", "Kimi-K3.1-Pro", "Kimi-K3", "Kimi-K2.8-Preview",
  "GLM-5.4", "GLM-5.3-FlashX", "GLM-5.3-Flash", "GLM-5.3",
  "DeepSeek-V4.1-Flash-1214", "DeepSeek-V4.1-Flash-1017", "DeepSeek-V4.1-Flash", "DeepSeek-V4-Pro",
  "MiniMax-M4-Highspeed", "MiniMax-M4-Highspeed-Max", "MiniMax-M4", "MiniMax-M3.1-Flash",
  "MiMo-V2.6-Pro", "MiMo-V2.6-Flash",
  "Step-5", "Step-5-Preview",
  "Qwen4-Max", "Qwen3.8-Max",
];

const DEFAULT_MODEL = "Doubao-Seed-2.2-Turbo";
// The CLI refreshes its token on its own; every so often the account's saved
// sign-in is re-packed from the private home dir, so a restart never restores
// a credential the CLI has since replaced.
const REPACK_EVERY = 30 * 60 * 1000;

// TRAE CLI's own ids, where a model id Magpie can carry differs. A "-Max"
// suffix names the same model with reasoning_effort pinned to the CLI's
// highest level ("high"); without it the CLI's own default applies.
const CLI_MODEL = {
  "DeepSeek-V4-Pro": "DeepSeek-V4-Pro 正式版",
  "MiniMax-M4-Highspeed-Max": "MiniMax-M4-Highspeed",
  "Kimi-K3.1-Pro-Highspeed-Max": "Kimi-K3.1-Pro-Highspeed",
};
const MAX_EFFORT = /-Max$/;

function modelEntry(id) {
  return {
    name: id,
    limit: { context: 200000, output: 32000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
  };
}

const log = (...a) => console.error(`[trae-cli ${VERSION}]`, ...a);

// Loading the plugin to inspect providers must not start a large download.
cleanupLogins();

// ---------------------------------------------------------------- workers

const workers = new Map(); // signInHash -> AcpWorker
const sessions = new Map(); // account + Magpie session key -> chat session state

function signInHash(key) {
  return crypto.createHash("sha256").update(key || "").digest("hex").slice(0, 16);
}

// Each sign-in gets its own private HOME, named after its account scope.
function accountHome(key) {
  return "a-" + signInHash(key);
}

function workerFor(key) {
  const h = signInHash(key);
  let w = workers.get(h);
  if (!w) {
    w = new AcpWorker({ onLog: log, homeId: accountHome(key) });
    // Only tool calls that came from the agent's own MCP tools are approved
    // (the CLI marks them in the tool call or in its rawInput metadata).
    w.permissionPolicy = (params) => {
      const tc = params?.toolCall || {};
      return tc._meta?.is_mcp_tool_call === true || tc.rawInput?._meta?.codex_approval_kind === "mcp_tool_call";
    };
    workers.set(h, w);
  }
  return w;
}

function dropWorker(key) {
  const h = signInHash(key);
  const w = workers.get(h);
  if (w) w.stop("sign-in changed");
  workers.delete(h);
  for (const [k, s] of sessions) if (s.workerHash === h) { s.bridge?.close(); sessions.delete(k); }
}

function acquireSlot(worker) {
  // Each worker serves at most 4 prompts at once; more wait in line.
  worker.inflight = worker.inflight || 0;
  worker.queue = worker.queue || [];
  if (worker.inflight < 4) {
    worker.inflight++;
    return Promise.resolve(() => {
      worker.inflight--;
      const next = worker.queue.shift();
      if (next) next();
    });
  }
  return new Promise((resolve) => {
    worker.queue.push(() => {
      worker.inflight++;
      resolve(() => {
        worker.inflight--;
        const next = worker.queue.shift();
        if (next) next();
      });
    });
  });
}

// ---------------------------------------------------------------- sign-in

function enterpriseSignIn(client) {
  const id = "enterprise";
  const labels = signInLabels[id];
  return {
    type: "oauth", id, label: labels.en, labels,
    async authorize(inputs, { signal, account: previous } = {}) {
      // Without a verified organization ID a replacement could silently
      // redirect an existing gateway key to a different company.
      if (previous) {
        return { type: "failed", error: text(
          "Use Add account, choose the organization and verify it before removing the old account.",
          "请用“添加账号”选择企业，核对新账号后再移除旧记录，避免覆盖其他企业。") };
      }
      const slot = enterpriseSlot();
      if (needsInstall() && !signal?.aborted) {
        try {
          const body = { title: "TRAE CLI", variant: "info", message: installing() };
          Promise.resolve(client?.tui?.showToast?.({ body })).catch(() => {});
        } catch { /* not every host has a UI */ }
      }
      const login = await startLogin(id, log, undefined, { signal }).catch((e) => {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        throw publicError(e, loginFailed);
      });
      return {
        url: login.url, method: login.method, opened: login.opened, cancel: () => login.cancel(),
        instructions: instructions(login.method) + "\n" + text(
          `Choose the intended organization. This sign-in will appear as ${slot.account}.`,
          `请在授权页确认所选企业。本次登录将显示为 ${slot.account}。`),
        async callback(code, { signal } = {}) {
          const abort = () => login.cancel();
          if (signal?.aborted) abort();
          signal?.addEventListener("abort", abort, { once: true });
          const { key } = await login.finish(code).catch((e) => { throw publicError(e, loginFailed); }).finally(() => signal?.removeEventListener("abort", abort));
          const metadata = slot;
          dropWorker(accountScope({ key, metadata }));
          return { type: "success", key, accountId: metadata.account, metadata, expires: Date.now() + REPACK_EVERY };
        },
      };
    },
  };
}

// ---------------------------------------------------------------- requests

function textParts(content, out = []) {
  if (content == null) return out;
  if (typeof content === "string") { out.push(content); return out; }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part) continue;
      if (typeof part === "string") out.push(part);
      else if (part.type === "text" || part.type === "input_text" || part.type === "output_text") out.push(part.text || "");
      else if (part.type === "image_url" || part.type === "input_image") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
        if (url) out.push({ image: url });
      }
    }
  }
  return out;
}

const plainText = (content) => textParts(content).map((p) => (typeof p === "string" ? p : "[image]")).join("\n");

function flatten(conversation) {
  const lines = [];
  for (const m of conversation) {
    const t = messageText(m.content).trim();
    const calls = (m.tool_calls || []).map((c) => ` ${c.function?.name}(${c.function?.arguments})`).join("");
    if (!t && !calls) continue;
    const role = m.role === "assistant" ? "Assistant" : m.role === "tool" ? "Tool result" : m.role === "developer" ? "Developer" : "User";
    const body = (t.length > 12000 ? t.slice(0, 12000) + " …[truncated]" : t) + calls;
    lines.push(`${role}: ${body}`);
  }
  return lines.join("\n\n");
}

async function toBlocks(parts) {
  const blocks = [];
  for (const p of parts) {
    if (typeof p === "string") { if (p) blocks.push({ type: "text", text: p }); continue; }
    if (p && p.image) {
      try {
        let mime = "image/png";
        let data;
        const m = /^data:([^;,]+);base64,(.*)$/s.exec(p.image);
        if (m) { mime = m[1]; data = m[2]; }
        else if (/^https?:\/\//.test(p.image)) {
          const r = await fetch(p.image);
          mime = (r.headers.get("content-type") || "image/png").split(";")[0];
          data = Buffer.from(await r.arrayBuffer()).toString("base64");
        }
        if (data) blocks.push({ type: "image", mimeType: mime, data });
      } catch (e) {
        log(text("Image unavailable; skipped.", "图片无法读取，已跳过。"));
      }
    }
  }
  return blocks;
}

function normalizeTools(body) {
  const raw = Array.isArray(body.tools) ? body.tools : [];
  const tools = [];
  for (const t of raw) {
    const fn = t?.type === "function" && t.function ? t.function : t?.name ? t : null;
    if (!fn?.name) continue;
    let parameters = fn.parameters;
    if (typeof parameters === "string") { try { parameters = JSON.parse(parameters); } catch { parameters = undefined; } }
    tools.push({ name: String(fn.name).slice(0, 64), description: fn.description || "", parameters: parameters || { type: "object", properties: {} } });
  }
  return tools;
}

const toolsHash = (tools) => crypto.createHash("sha1").update(JSON.stringify(tools)).digest("hex").slice(0, 12);

function sse(controller, obj) {
  controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`));
}

function errorResponse(status, message, { type = "api_error", headers = {} } = {}) {
  return new Response(JSON.stringify({ error: { message, type, code: null } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

// ---------------------------------------------------------------- chat session

function newChatState({ worker, proc, key, model, tools }) {
  const st = {
    worker, proc, workerHash: signInHash(key), model,
    toolsHash: toolsHash(tools), tools,
    bridge: null, acp: null, sentLen: 0, lastUserText: "",
    events: [], waiters: new Set(), waitIdx: 0,
    pendingCalls: new Map(), returnedCalls: new Set(), usedToolIds: new Set(),
    prompt: null, abort: null, lock: Promise.resolve(),
  };
  if (tools.length) {
    st.bridge = new Bridge({
      tools,
      onCall: (call) => {
        // The model sometimes asks for the same tool with the same arguments
        // twice while the first call is still running; hand out one tool call
        // and give the same result to every copy.
        const key = callKey(call);
        if (process.env.TRAECLI_DEBUG) log("mcp call");
        for (const [, rec] of st.pendingCalls) {
          if (callKey(rec) === key) { (rec.more ||= []).push(call.finish); return; }
        }
        const id = "call_" + crypto.randomBytes(12).toString("hex");
        const rec = { id, name: call.name, args: call.args, mcpId: call.id, finish: call.finish, more: [] };
        st.pendingCalls.set(id, rec);
        pushEvent(st, { type: "tool", call: rec });
      },
    });
  }
  return st;
}

function pushEvent(st, ev) {
  st.events.push(ev);
  for (const w of st.waiters) w();
  st.waiters.clear();
}

function waitForEvent(st, idx, ms = 1000) {
  if (idx < st.events.length) return Promise.resolve();
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    st.waiters.add(() => { clearTimeout(t); r(); });
  });
}

async function startPrompt(st, blocks, signal) {
  st.abort = signal;
  st.waitIdx = st.events.length;
  const acpSession = st.acp;
  const onMsg = (msg) => {
    if (msg.params?.sessionId === acpSession.id) {
      pushEvent(st, { type: "update", msg });
    }
  };
  st.worker.waiters.add(onMsg);
  st.prompt = st.worker.request(st.proc, "session/prompt", { sessionId: acpSession.id, prompt: blocks }, { signal })
    .then((r) => pushEvent(st, { type: "done", result: r }), (e) => pushEvent(st, { type: "error", error: e }))
    .finally(() => st.worker.waiters.delete(onMsg));
  const onAbort = () => st.worker._write(st.proc, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: acpSession.id } });
  signal?.addEventListener("abort", onAbort, { once: true });
}

function finishToolCall(st, toolMsg) {
  const id = toolMsg.tool_call_id || "";
  st.usedToolIds.add(id);
  const call = st.pendingCalls.get(id);
  const text = plainText(toolMsg.content) || "(no output)";
  if (!call) return false;
  st.pendingCalls.delete(id);
  const isError = !!(toolMsg._meta?.error || toolMsg.is_error);
  const result = { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
  call.finish(result);
  for (const f of call.more || []) f(result);
  return true;
}

const callKey = (c) => c.name + "\u0000" + safeJson(c.args);

function nextToolToReturn(st) {
  for (const [id, call] of st.pendingCalls) {
    if (!st.returnedCalls.has(id)) { st.returnedCalls.add(id); return call; }
  }
  return null;
}

const toolResultJson = (call) => JSON.stringify({ name: call.name, arguments: safeJson(call.args) });
function safeJson(v) { try { return typeof v === "string" ? v : JSON.stringify(v); } catch { return String(v); } }

async function handleChat(worker, proc, key, body, init) {
  const model = body.model || DEFAULT_MODEL;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = normalizeTools(body);
  const system = messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => plainText(m.content)).filter(Boolean).join("\n\n");
  const conversation = messages.filter((m) => m.role !== "system" && m.role !== "developer");
  const last = conversation[conversation.length - 1];
  if (!last) return errorResponse(400, text("The last message must be from the user.", "最后一条消息必须来自用户。"), { type: "invalid_request_error" });
  const lastIsToolResult = last.role === "tool" || (last.role === "assistant" && Array.isArray(last.tool_calls) && last.tool_calls.length);
  if (!lastIsToolResult && last.role !== "user") {
    return errorResponse(400, text("The last message must be from the user.", "最后一条消息必须来自用户。"), { type: "invalid_request_error" });
  }

  const headers = new Headers(init?.headers || {});
  const sessionId = headers.get(SESSION_HEADER) || crypto.createHash("sha256").update(JSON.stringify(messages.slice(0, 2))).digest("hex");
  const sessionKey = `${signInHash(key)}:${sessionId}`;
  const release = await acquireSlot(worker);
  try {
    const lastUserText = plainText(last.content);
    let st = sessions.get(sessionKey);
    const sameTools = st && st.toolsHash === toolsHash(tools);
    const canContinue = !lastIsToolResult && st && sameTools && st.workerHash === signInHash(key) && st.model === model && st.proc === proc && !st.proc?.dead &&
      conversation.length > st.sentLen && conversation[st.sentLen - 1]?.role === "user" &&
      plainText(conversation[st.sentLen - 1].content) === st.lastUserText;
    const continuing = st && sameTools && st.workerHash === signInHash(key) && st.model === model && st.proc === proc && !st.proc?.dead &&
      lastIsToolResult && conversation.length > st.sentLen &&
      conversation[st.sentLen - 1]?.role === "user" &&
      plainText(conversation[st.sentLen - 1].content) === st.lastUserText &&
      conversation[st.sentLen]?.role === "assistant";

    if (process.env.TRAECLI_DEBUG) log("match", { canContinue: !!canContinue, continuing: !!continuing });
    if (!canContinue && !continuing) {
      if (st) { st.bridge?.close(); }
      st = newChatState({ worker, proc, key, model, tools });
      sessions.set(sessionKey, st);
    }
    st.proc = proc;
    st.abort = init?.signal;
    worker.touch();

    // One request at a time per conversation.
    const prev = st.lock;
    let unlock;
    st.lock = new Promise((r) => { unlock = r; });
    await prev;

    try {
      return await respond(st, { conversation, last, system, canContinue, continuing, body, init, sessionKey });
    } finally {
      unlock();
    }
  } catch (e) {
    const safe = publicError(e);
    if (safe.modelMissing) return errorResponse(404, safe.message, { type: "model_not_found" });
    if (safe.expired) return errorResponse(401, safe.message, { headers: { "x-magpie-sign-in": "expired" } });
    return errorResponse(502, safe.message);
  } finally {
    release();
  }
}

async function ensureAcpSession(st, { preamble, history, lastUserText, images = [] }) {
  if (st.acp) return;
  if (st.bridge) await st.bridge.ready;
  const mcpServers = st.bridge
    ? [{ name: "agent", command: process.execPath, args: [MCP_SCRIPT], env: [{ name: "TRAECLI_BRIDGE_SOCK", value: st.bridge.sock }] }]
    : [];
  st.acp = await st.worker.newSession(st.proc, { mcpServers });
  const ok = await st.worker.setModel(st.proc, st.acp, CLI_MODEL[st.model] || st.model);
  if (!ok) {
    const e = issue("This TRAE account does not offer the selected model. Choose another model.", "当前 TRAE 账号不支持所选模型，请切换模型。");
    e.modelMissing = true;
    throw e;
  }
  if (MAX_EFFORT.test(st.model)) {
    await st.worker.setOption(st.proc, st.acp, "reasoning_effort", "high");
  }
  st.acp.updates.length = 0;
  st.firstBlocks = [
    { type: "text", text: `${preamble}\n\n${history}User: ${lastUserText}` },
    ...(await toBlocks(images)),
  ];
}

async function respond(st, { conversation, last, system, canContinue, continuing, body, init, sessionKey }) {
  const toolNote = st.bridge
    ? `The calling agent's tools are available to you as MCP tools on server "agent" (shown to you as mcp__agent__<name>). To act on files, run commands, search the web or anything else, call these tools; never use your own built-in tools for that. When you call a tool, the call pauses while the agent runs it, and its result comes back to you in a following message; keep going until you have a final answer.`
    : "You are reached through a text-only API bridge. You have no tools, files or terminal in this conversation; do not try to use them. Answer in plain text (Markdown is fine).";
  const preamble = [
    system ? `Instructions from the calling agent:\n${system}` : "",
    toolNote,
  ].filter(Boolean).join("\n\n");

  const lastUserText = plainText(last.content);
  let blocks;
  if (canContinue) {
    blocks = await toBlocks(textParts(last.content));
    st.sentLen = conversation.length;
    st.lastUserText = lastUserText;
  } else if (continuing) {
    // Tool results for the call(s) we handed out: pass them into the waiting MCP call.
    let passed = 0;
    for (let i = st.sentLen; i < conversation.length; i++) {
      if (conversation[i].role === "tool" && finishToolCall(st, conversation[i])) passed++;
    }
    if (process.env.TRAECLI_DEBUG) log("continue", { passed, pending: st.pendingCalls.size, returned: st.returnedCalls.size, promptRunning: st.promptRunning, events: st.events.length, waitIdx: st.waitIdx });
    st.sentLen = conversation.length;
    if (!passed && !st.pendingCalls.size) {
      // Nothing we know about: start a fresh conversation instead.
      st.bridge?.close();
      const fresh = newChatState({ worker: st.worker, proc: st.proc, key: "", model: st.model, tools: st.tools });
      fresh.workerHash = st.workerHash;
      sessions.set(sessionKey, fresh);
      Object.assign(st, fresh);
      st.sentLen = 0;
      return respond(st, { conversation, last, system, canContinue: false, continuing: false, body, init, sessionKey });
    }
  } else {
    const history = conversation.length > 1 ? `[Earlier conversation]\n${flatten(conversation.slice(0, -1))}\n[End of earlier conversation]\n\n` : "";
    const images = textParts(last.content).filter((p) => typeof p !== "string");
    st.firstBlocks = null;
    await ensureAcpSession(st, { preamble, history, lastUserText, images });
    blocks = st.firstBlocks;
    st.sentLen = conversation.length;
    st.lastUserText = lastUserText;
  }

  // Already have a tool call to hand over (for example several at once)?
  const ready = nextToolToReturn(st);
  const id = "chatcmpl-" + crypto.randomBytes(12).toString("hex");
  const created = Math.floor(Date.now() / 1000);
  const usage = (u) => u ? { prompt_tokens: u.inputTokens ?? 0, completion_tokens: u.outputTokens ?? 0, total_tokens: u.totalTokens ?? 0 } : undefined;

  const run = async (onText, onTool) => {
    if (ready) { onTool?.(ready); return { tool: ready }; }
    if (!st.promptRunning) {
      await startPrompt(st, blocks, init?.signal);
      st.promptRunning = true;
    }
    try {
      while (true) {
        while (st.waitIdx < st.events.length) {
          const ev = st.events[st.waitIdx++];
          if (process.env.TRAECLI_DEBUG) log("event", ev.type, st.waitIdx - 1);
          if (ev.type === "update") {
            const u = ev.msg?.params?.update || ev.msg?.update || {};
            if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text" && u.content.text) onText(u.content.text);
          } else if (ev.type === "tool") {
            onTool?.(ev.call);
            st.returnedCalls.add(ev.call.id);
            return { tool: ev.call };
          } else if (ev.type === "done") {
            st.promptRunning = false;
            return { result: ev.result };
          } else if (ev.type === "error") {
            st.promptRunning = false;
            throw ev.error;
          }
        }
        await waitForEvent(st, st.waitIdx);
      }
    } finally {
      if (st.events.length > st.waitIdx + 2000) { st.events.splice(0, st.waitIdx); st.waitIdx = 0; }
    }
  };

  const complete = (r, finish) => ({ finish_reason: finish, ...(r?.result ? { usage: usage(r.result.usage) } : {}) });

  const toolDelta = (call) => ({
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: toolResultJson(call) } }] }, finish_reason: null }],
  });

  try {
    if (body.stream) {
      const stream = new ReadableStream({
        start(controller) {
          (async () => {
            let chars = 0;
            try {
              sse(controller, { id, object: "chat.completion.chunk", created, model: st.model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
              const r = await run(
                (text) => {
                  chars += text.length;
                  sse(controller, { id, object: "chat.completion.chunk", created, model: st.model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
                },
                (call) => sse(controller, { id, object: "chat.completion.chunk", created, model: st.model, ...toolDelta(call) }),
              );
              if (r.tool) {
                st.promptRunning = true;
                sse(controller, { id, object: "chat.completion.chunk", created, model: st.model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
              } else {
                if (!chars && !r.result) sse(controller, { id, object: "chat.completion.chunk", created, model: st.model, choices: [{ index: 0, delta: { content: text("(empty answer)", "（没有回复）") }, finish_reason: null }] });
                sse(controller, { id, object: "chat.completion.chunk", created, model: st.model, choices: [{ index: 0, delta: {}, ...complete(r, r.result?.stopReason === "max_tokens" ? "length" : "stop") }] });
              }
              controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
            } catch (e) {
              if (init?.signal?.aborted) {
                // Client went away; nothing to send.
              } else {
                const safe = publicError(e);
                const error = { message: safe.message, type: safe.modelMissing ? "model_not_found" : "api_error" };
                sse(controller, { id, object: "chat.completion.chunk", created, model: st.model, choices: [], error });
              }
            } finally {
              controller.close();
            }
          })();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
      });
    }

    let answer = "";
    const r = await run((t) => { answer += t; });
    if (r.tool) {
      st.promptRunning = true;
      return new Response(JSON.stringify({
        id, object: "chat.completion", created, model: st.model,
        choices: [{ index: 0, message: { role: "assistant", content: answer || null, tool_calls: [{ id: r.tool.id, type: "function", function: { name: r.tool.name, arguments: toolResultJson(r.tool) } }] }, finish_reason: "tool_calls" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      id, object: "chat.completion", created, model: st.model,
      choices: [{ index: 0, message: { role: "assistant", content: answer }, ...complete(r, r.result?.stopReason === "max_tokens" ? "length" : "stop") }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  } catch (e) {
    if (st.events[st.waitIdx - 1]?.type === "error") {
      st.bridge?.close();
      sessions.delete(sessionKey);
    }
    throw e;
  }
}

// ---------------------------------------------------------------- plugin

export const TraeCliAuthPlugin = async ({ client } = {}) => ({
  config: async (cfg) => {
    cfg.provider ??= {};
    cfg.provider[PROVIDER] ??= {
      name: "TRAE CLI · 豆包企业版",
      npm: "@ai-sdk/openai-compatible",
      api: BASE_URL,
      models: Object.fromEntries(MODEL_IDS.map((id) => [id, modelEntry(id)])),
    };
  },

  "chat.headers": async (input, output) => {
    if (input?.model?.providerID === PROVIDER && input?.sessionID) {
      output.headers = output.headers || {};
      output.headers[SESSION_HEADER] = String(input.sessionID);
    }
  },

  auth: {
    provider: PROVIDER,
    same: sameAccount,
    // Magpie waits in its native installer UI before starting the OAuth
    // timer. Older hosts still enter authorize directly and use its fallback.
    cli: {
      name: "TRAE CLI",
      installed: () => !needsInstall(),
      async install({ signal, progress } = {}) {
        try { await ensureTraecli({ signal, progress, waitMs: 30 * 60 * 1000 }); }
        catch (e) {
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          throw publicError(e, installFailed);
        }
      },
    },
    methods: [enterpriseSignIn(client)],

    refreshLead: REPACK_EVERY + 5 * 60 * 1000,

    // magpie calls this before the sign-in comes due (OpenCode ignores it).
    async refresh(auth) {
      try {
        // The home dir wins: it holds whatever the CLI last refreshed.
        const id = auth?.key ? accountHome(accountScope(auth)) : "default";
        let key = packSignIn(id);
        if (!key && auth?.key) { unpackSignIn(auth.key, id); key = packSignIn(id); }
        if (!key) return undefined;
        markPacked(key, id);
        return { key, metadata: auth?.metadata, expires: Date.now() + REPACK_EVERY };
      } catch { throw expired(); }
    },

    async loader(getAuth) {
      let auth;
      try { auth = await getAuth(); } catch { throw expired(); }
      if (!auth?.key) throw issue("Sign in with TRAE CLI first.", "请先登录 TRAE CLI。");
      const id = accountHome(accountScope(auth));
      try { unpackSignIn(auth.key, id); } catch { throw expired(); }
      const scope = accountScope(auth);
      let savedKey = auth.key;
      // When the CLI rewrote its credential while running, keep the account's
      // sign-in in step with it.
      let packed = authStamp(id);
      const repack = async () => {
        try {
          const now = authStamp(id);
          if (!now || now === packed || !client?.auth?.set) return;
          const pack = packSignIn(id);
          if (!pack) return;
          if (pack === savedKey) { packed = now; return; }
          await client.auth.lock({ path: { id: PROVIDER } }, async (stored) => {
            const cur = stored?.data || (stored && !stored.run ? stored : null);
            if (!cur || cur.key !== savedKey || accountScope(cur) !== scope) return;
            await client.auth.set({ path: { id: PROVIDER }, body: { ...cur, key: pack, expires: Date.now() + REPACK_EVERY } });
            savedKey = pack;
            markPacked(pack, id);
          });
          packed = now;
        } catch {
          log(text("Could not save the refreshed TRAE CLI sign-in.", "无法保存更新后的 TRAE CLI 登录信息。"));
        }
      };
      const repackTimer = setInterval(() => { repack(); }, 10 * 60 * 1000);
      repackTimer.unref?.();
      return {
        baseURL: BASE_URL,
        async fetch(input, init) {
          const url = typeof input === "string" ? input : input?.url || String(input);
          if (!/\/chat\/completions\b/.test(url)) {
            return errorResponse(404, text("TRAE CLI only supports chat completions.", "TRAE CLI 仅支持聊天补全接口。"));
          }
          let body;
          try { body = JSON.parse(typeof init?.body === "string" ? init.body : Buffer.from(init?.body || "{}").toString()); }
          catch { body = null; }
          if (!body || typeof body !== "object" || Array.isArray(body)) { return errorResponse(400, text("Expected a JSON object.", "请求体必须是 JSON 对象。"), { type: "invalid_request_error" }); }
          try { await ensureTraecli({ log, waitMs: 8000 }); }
          catch (e) { return errorResponse(503, publicError(e, installFailed).message); }
          const worker = workerFor(scope);
          let proc;
          try {
            proc = await worker.start();
          } catch (e) {
            const status = await loginStatus(id);
            if (/not (?:logged|signed) in|未登录|未保存/i.test(status)) {
              return errorResponse(401, expired().message, { headers: { "x-magpie-sign-in": "expired" } });
            }
            dropWorker(scope);
            return errorResponse(502, text("Could not start TRAE CLI. Check the installation and retry.", "无法启动 TRAE CLI，请检查安装后重试。"));
          }
          try {
            return await handleChat(worker, proc, scope, body, init);
          } catch (e) {
            return errorResponse(502, publicError(e).message);
          } finally {
            repack();
          }
        },
      };
    },
  },
});

export default { id: PROVIDER, server: TraeCliAuthPlugin };
