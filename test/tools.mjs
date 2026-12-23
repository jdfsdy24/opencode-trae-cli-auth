// Tool-call smoke test: the agent offers one tool, the model is expected to
// call it, the agent "runs" it, and the model answers with the result.
import { TraeCliAuthPlugin } from "../index.mjs";

const model = process.env.MODEL || "MiniMax-M4-Highspeed";
const plugin = await TraeCliAuthPlugin({ client: {}, project: {}, directory: process.cwd() });
const loader = await plugin.auth.loader(async () => ({ type: "oauth", key: "local-test", accountId: "local" }));
const headers = { "content-type": "application/json", "x-traecli-session": "tools-" + Date.now() };

const tools = [{
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
}];

async function post(body) {
  const t0 = Date.now();
  const res = await loader.fetch(`${loader.baseURL}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body) });
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("event-stream")) {
    const j = await res.json();
    console.log("status", res.status, JSON.stringify(j).slice(0, 400), "ms", Date.now() - t0);
    return j;
  }
  let text = "", sse = "", tool = null, finish = null;
  const dec = new TextDecoder();
  const reader = res.body.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    sse += dec.decode(value, { stream: true });
    const lines = sse.split("\n");
    sse = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const j = JSON.parse(line.slice(6));
      const c = j.choices?.[0];
      if (j.error) console.log("ERR", j.error.message);
      text += c?.delta?.content || "";
      if (c?.delta?.tool_calls) tool = c.delta.tool_calls[0];
      if (c?.finish_reason) finish = c.finish_reason;
    }
  }
  console.log("stream ms", Date.now() - t0, "finish", finish, "text", JSON.stringify(text.slice(0, 200)));
  if (tool) console.log("tool", tool.id, tool.function.name, tool.function.arguments);
  return { text, tool, finish };
}

const user = { role: "user", content: "请查询北京的天气，用一句话告诉我。" };
const r1 = await post({ model, stream: true, tools, messages: [user] });
if (!r1.tool) { console.log("NO TOOL CALL"); process.exit(1); }
const call = r1.tool;
const messages = [
  user,
  { role: "assistant", content: null, tool_calls: [{ id: call.id, type: "function", function: { name: call.function.name, arguments: call.function.arguments } }] },
  { role: "tool", tool_call_id: call.id, content: "Weather in Beijing: rainy, 9°C, wind 6 m/s (from the agent's real tool)" },
];
const r2 = await post({ model, stream: true, tools, messages });
if (!r2.text || r2.tool) console.log("UNEXPECTED turn2", JSON.stringify(r2));
process.exit(0);
