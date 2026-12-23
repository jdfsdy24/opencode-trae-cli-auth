// Local smoke test: loads the plugin the way Magpie's host would, signs in
// with a credential folder already present, and asks one question.
import { TraeCliAuthPlugin } from "../index.mjs";

const model = process.env.MODEL || "MiniMax-M4-Highspeed";
const plugin = await TraeCliAuthPlugin({ client: {}, project: {}, directory: process.cwd() });
const cfg = {};
await plugin.config(cfg);
console.log("provider:", cfg.provider.traecli.name, Object.keys(cfg.provider.traecli.models).length, "models");

const loader = await plugin.auth.loader(async () => ({ type: "oauth", key: "local-test", accountId: "local" }));
const t0 = Date.now();
const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-traecli-session": "s-" + Date.now() },
  body: JSON.stringify({
    model,
    stream: true,
    messages: [
      { role: "system", content: "You are concise." },
      { role: "user", content: "请原样输出：PLUGIN-OK-20261223" },
    ],
  }),
});
console.log("status", res.status, res.headers.get("content-type"));
const reader = res.body.getReader();
const dec = new TextDecoder();
let text = "";
let sse = "";
while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  sse += dec.decode(value, { stream: true });
  const lines = sse.split("\n");
  sse = lines.pop();
  for (const line of lines) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    try {
      const j = JSON.parse(line.slice(6));
      text += j.choices?.[0]?.delta?.content || "";
      if (j.error) console.log("ERR", j.error.message);
      if (j.usage) console.log("usage", JSON.stringify(j.usage));
    } catch {}
  }
}
console.log("text:", JSON.stringify(text));
console.log("ms", Date.now() - t0);

// Second turn on the same session (should continue the ACP session).
const t1 = Date.now();
const res2 = await loader.fetch(`${loader.baseURL}/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-traecli-session": "s-cont" },
  body: JSON.stringify({
    model,
    messages: [
      { role: "user", content: "记住一个数字：4271。只回复 OK。" },
    ],
  }),
});
console.log("turn1", res2.status, JSON.stringify(await res2.text()).slice(0, 200));
const res3 = await loader.fetch(`${loader.baseURL}/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-traecli-session": "s-cont" },
  body: JSON.stringify({
    model,
    messages: [
      { role: "user", content: "记住一个数字：4271。只回复 OK。" },
      { role: "assistant", content: "OK" },
      { role: "user", content: "刚才的数字是多少？只回复数字。" },
    ],
  }),
});
const j3 = await res3.json();
console.log("turn2", res3.status, JSON.stringify(j3.choices?.[0]?.message?.content), "ms", Date.now() - t1);
process.exit(0);
