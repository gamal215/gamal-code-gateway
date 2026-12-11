import worker from "../src/index.js";

let pass = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log("ok   " + name);
  } else {
    failed++;
    console.log("FAIL " + name + (extra ? " -> " + extra : ""));
  }
}

function streamOf(chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

const aiCalls = [];
const env = {
  AI: {
    async run(model, input) {
      aiCalls.push({ model, input });
      if (input.stream && input.tools) {
        // Workers AI sends the tool call in fragments: id and name first, then
        // one slice of the JSON arguments per chunk.
        return streamOf([
          'data: {"tool_calls":[{"id":"chatcmpl-tool-abc","type":"function","function":{"name":"get_weather","arguments":""}}]}\n\n',
          'data: {"tool_calls":[{"function":{"arguments":"{\\"ci"}}]}\n\n',
          'data: {"tool_calls":[{"function":{"arguments":"ty\\":\\"Cairo\\"}"}}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
      if (input.stream) {
        return streamOf([
          'data: {"response":"أهلاً "}\n\n',
          'data: {"response":"بك"}\n\ndata: {"response":" في البوابة"}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
      return { response: "pong from " + model, usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } };
    },
  },
};

function post(body, headers) {
  return worker.fetch(
    new Request("https://gw.example.workers.dev/v1/chat/completions", {
      method: "POST",
      headers: Object.assign({ "content-type": "application/json" }, headers || {}),
      body: JSON.stringify(body),
    }),
    env
  );
}

async function main() {
  // 1. models
  let res = await worker.fetch(new Request("https://gw.example.workers.dev/v1/models"), env);
  let body = await res.json();
  check("GET /v1/models 200", res.status === 200);
  check("models lists auto", body.data.some((m) => m.id === "auto"));
  check("models lists workers ai", body.data.some((m) => m.id === "@cf/openai/gpt-oss-120b"));
  check("cors on models", res.headers.get("access-control-allow-origin") === "*");

  // 2. non-stream completion with unknown model name
  res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "ping" }] });
  body = await res.json();
  check("unknown model -> 200", res.status === 200, res.status);
  check("unknown model routed to workers ai default", body.model === "gpt-4o" && body.choices[0].message.content.includes("gpt-oss-120b"), JSON.stringify(body).slice(0, 200));
  check("usage passed through", body.usage && body.usage.total_tokens === 7);

  // 3. streaming
  res = await post({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] });
  const text = await res.text();
  check("stream content-type", (res.headers.get("content-type") || "").includes("text/event-stream"));
  check("stream has chunks", text.includes('"delta"') && text.includes("أهلاً"), text.slice(0, 120));
  check("stream ends with DONE", text.trim().endsWith("data: [DONE]"));
  check("stream finish_reason stop", text.includes('"finish_reason":"stop"'));

  // 3b. streamed tool call: one call per index, arguments stitched back together
  res = await post({
    model: "auto",
    stream: true,
    messages: [{ role: "user", content: "الجو في القاهرة؟" }],
    tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
  });
  const toolText = await res.text();
  const toolChunks = toolText
    .split("\n")
    .filter((l) => l.startsWith("data: {") && l.includes(`"delta":{"tool_calls"`))
    .map((l) => JSON.parse(l.slice(6)));
  const indexes = new Set();
  let args = "";
  let ids = 0;
  let names = 0;
  for (const c of toolChunks) {
    for (const tc of c.choices[0].delta.tool_calls) {
      indexes.add(tc.index);
      if (tc.id) ids += 1;
      if (tc.function && tc.function.name) names += 1;
      if (tc.function && tc.function.arguments) args += tc.function.arguments;
    }
  }
  check("streamed tool call stays on one index", indexes.size === 1 && indexes.has(0), [...indexes].join(","));
  check("streamed tool call has one id and one name", ids === 1 && names === 1, ids + "/" + names);
  check("streamed tool arguments reassemble", args === '{"city":"Cairo"}', args);
  check("streamed tool finish_reason", toolText.includes('"finish_reason":"tool_calls"'));

  // 4. multimodal content flattened for workers ai
  aiCalls.length = 0;
  res = await post({
    model: "auto",
    messages: [{ role: "user", content: [{ type: "text", text: "اشرح" }, { type: "image_url", image_url: { url: "x" } }] }],
  });
  body = await res.json();
  check("array content flattened", aiCalls[0].input.messages[0].content === "اشرح\n[image omitted]", JSON.stringify(aiCalls[0].input.messages[0]));

  // 5. auth
  const guarded = { AI: env.AI, GATEWAY_TOKEN: "s3cret" };
  res = await worker.fetch(new Request("https://gw.example.workers.dev/v1/models"), guarded);
  check("no token -> 401", res.status === 401);
  res = await worker.fetch(new Request("https://gw.example.workers.dev/v1/models", { headers: { authorization: "Bearer s3cret" } }), guarded);
  check("right token -> 200", res.status === 200);
  res = await worker.fetch(new Request("https://gw.example.workers.dev/v1/models", { headers: { authorization: "Bearer wrong" } }), guarded);
  check("wrong token -> 401", res.status === 401);
  res = await worker.fetch(new Request("https://gw.example.workers.dev/v1/models", { headers: { "x-api-key": "s3cret" } }), guarded);
  check("x-api-key works", res.status === 200);

  // 5b. the page and guide tell the truth about the lock, without leaking the token
  let pageRes = await worker.fetch(new Request("https://gw.example.workers.dev/"), guarded);
  const pageHtml = await pageRes.text();
  check("locked page asks for the gateway key", pageHtml.includes("المفتاح بتاع البوابة"), "");
  check("locked page drops the any-word key", !pageHtml.includes('api_key="gamal"'), "");
  check("locked page never prints the token", !pageHtml.includes("s3cret"), "");
  check("page still public when locked", pageRes.status === 200);
  const guideRes = await worker.fetch(new Request("https://gw.example.workers.dev/guide"), guarded);
  const guideHtml = await guideRes.text();
  check("locked guide shows the auth header", guideHtml.includes("authorization: Bearer"), "");
  check("locked guide never prints the token", !guideHtml.includes("s3cret"), "");

  // 6. bad input
  res = await post({ messages: [] });
  check("empty messages -> 400", res.status === 400);
  res = await worker.fetch(
    new Request("https://gw.example.workers.dev/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: "nope" }),
    env
  );
  check("bad json -> 400", res.status === 400);

  // 7. no provider at all
  res = await post({ model: "auto", messages: [{ role: "user", content: "hi" }] });
  const bare = await worker.fetch(
    new Request("https://gw.example.workers.dev/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
    }),
    {}
  );
  check("no provider -> 503", bare.status === 503);

  // 8. options + page + 404
  res = await worker.fetch(new Request("https://gw.example.workers.dev/v1/chat/completions", { method: "OPTIONS" }), env);
  check("OPTIONS 204", res.status === 204);
  res = await worker.fetch(new Request("https://gw.example.workers.dev/"), env);
  const html = await res.text();
  check("page renders", res.status === 200 && html.includes("© جمال أيمن") && html.includes("GATEWAY_TOKEN"));
  check("page does not leak token value", !html.includes("s3cret"));
  res = await worker.fetch(new Request("https://gw.example.workers.dev/nope"), env);
  check("404 route", res.status === 404);

  // 9. gemini routing when key present (no network: fetch stub)
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url, init });
    return new Response(
      JSON.stringify({ id: "x", object: "chat.completion", model: "gemini-3.8-flash", choices: [{ index: 0, message: { role: "assistant", content: "من جوجل" }, finish_reason: "stop" }] }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  const withGemini = { AI: env.AI, GEMINI_API_KEY: "fake" };
  res = await worker.fetch(
    new Request("https://gw.example.workers.dev/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] }),
    }),
    withGemini
  );
  const gbody = await res.json();
  check("gemini routed", seen[0] && seen[0].url.includes("generativelanguage.googleapis.com") && seen[0].init.headers.authorization === "Bearer fake");
  check("gemini answer returned", gbody.choices[0].message.content === "من جوجل");

  // 10. fallback when gemini 429 and workers ai available
  seen.length = 0;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429 });
  aiCalls.length = 0;
  res = await worker.fetch(
    new Request("https://gw.example.workers.dev/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
    }),
    withGemini
  );
  const fbody = await res.json();
  check("429 falls back to workers ai", res.status === 200 && aiCalls.length === 1 && fbody.choices[0].message.content.includes("pong"), res.status + " " + JSON.stringify(fbody).slice(0, 160));
  globalThis.fetch = realFetch;

  console.log("\n" + pass + " passed, " + failed + " failed");
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
