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

const calls = [];
const env = {
  AI: {
    async run(model, input) {
      calls.push({ model, input });
      if (input && input.text) return { data: input.text.map(() => [0.1, 0.2, 0.3]) };
      if (input && input.tools) {
        return {
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Cairo"}' } },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        };
      }
      return { response: "أهلاً", usage: { prompt_tokens: 1, completion_tokens: 2 } };
    },
  },
};

function post(path, body, headers) {
  return worker.fetch(
    new Request("https://gw.example.workers.dev" + path, {
      method: "POST",
      headers: Object.assign({ "content-type": "application/json" }, headers || {}),
      body: JSON.stringify(body),
    }),
    env
  );
}

async function main() {
  // page
  let res = await worker.fetch(new Request("https://gw.example.workers.dev/"), env);
  const html = await res.text();
  check("page 200", res.status === 200);
  check("page has version", /نسخة 2\.[0-9]+\.[0-9]+/.test(html));
  check("page has base url", html.includes("https://gw.example.workers.dev/v1"));
  check("page has tabs", html.includes('data-tab="t0"') && html.includes("Claude Code"));
  check("page has copyright", html.includes("© جمال أيمن"));
  check("page has chat", html.includes('id="log"') && html.includes("chat/completions"));

  // models include embeddings
  res = await worker.fetch(new Request("https://gw.example.workers.dev/v1/models"), env);
  let body = await res.json();
  check("models include embeddings", body.data.some((m) => m.id.includes("bge-m3")));

  // tool calling
  calls.length = 0;
  res = await post("/v1/chat/completions", {
    model: "auto",
    messages: [{ role: "user", content: "الجو في القاهرة؟" }],
    tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
  });
  body = await res.json();
  check("tool_calls passed to workers ai", !!(calls[0] && calls[0].input.tools));
  check(
    "tool_calls normalized",
    body.choices[0].finish_reason === "tool_calls" &&
      body.choices[0].message.tool_calls[0].function.name === "get_weather" &&
      body.choices[0].message.tool_calls[0].function.arguments === '{"city":"Cairo"}',
    JSON.stringify(body).slice(0, 200)
  );
  check("tool_calls have id", /^call_/.test(body.choices[0].message.tool_calls[0].id));

  // embeddings
  res = await post("/v1/embeddings", { input: ["مرحبا", "عالم"] });
  body = await res.json();
  check("embeddings 200", res.status === 200);
  check("embeddings two vectors", body.data.length === 2 && body.data[0].embedding.length === 3, JSON.stringify(body).slice(0, 160));
  check("embeddings object list", body.object === "list");

  // anthropic non-stream
  res = await post("/v1/messages", {
    model: "auto",
    max_tokens: 100,
    system: "أنت مساعد",
    messages: [{ role: "user", content: "قول أهلاً" }],
  });
  body = await res.json();
  check("anthropic 200", res.status === 200);
  check("anthropic shape", body.type === "message" && body.role === "assistant" && body.content[0].type === "text");
  check("anthropic system forwarded", calls[calls.length - 1].input.messages[0].role === "system");
  check("anthropic stop_reason", body.stop_reason === "end_turn");
  check("anthropic usage", body.usage.input_tokens === 1 && body.usage.output_tokens === 2);

  // anthropic tools
  res = await post("/v1/messages", {
    model: "auto",
    max_tokens: 100,
    messages: [{ role: "user", content: "الجو؟" }],
    tools: [{ name: "get_weather", description: "weather", input_schema: { type: "object" } }],
  });
  body = await res.json();
  check("anthropic tool_use block", body.content.some((c) => c.type === "tool_use" && c.name === "get_weather"));
  check("anthropic stop_reason tool_use", body.stop_reason === "tool_use");
  check(
    "anthropic tool schema converted",
    calls[calls.length - 1].input.tools[0].type === "function" &&
      calls[calls.length - 1].input.tools[0].function.name === "get_weather"
  );

  // anthropic stream
  res = await post("/v1/messages", { model: "auto", max_tokens: 50, stream: true, messages: [{ role: "user", content: "هاي" }] });
  const sse = await res.text();
  check("anthropic stream content-type", (res.headers.get("content-type") || "").includes("text/event-stream"));
  check("anthropic stream events", sse.includes("event: message_start") && sse.includes("event: content_block_delta") && sse.includes("event: message_stop"), sse.slice(0, 160));
  check("anthropic stream text", sse.includes("أهلاً"));

  // auth on new routes
  const guarded = { AI: env.AI, GATEWAY_TOKEN: "s3cret" };
  res = await worker.fetch(
    new Request("https://gw.example.workers.dev/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "x" }] }),
    }),
    guarded
  );
  check("messages needs token", res.status === 401);

  // which model answered: header + body
  res = await post("/v1/chat/completions", { model: "auto", messages: [{ role: "user", content: "hi" }] });
  const chatBody = await res.json();
  check("model header on chat", !!res.headers.get("x-gateway-model"), res.headers.get("x-gateway-model"));
  check("provider header on chat", res.headers.get("x-gateway-provider") === "workersai");
  check("gateway block in body", chatBody.gateway && chatBody.gateway.provider === "workersai" && !!chatBody.gateway.model, JSON.stringify(chatBody.gateway));

  // fallback to another workers ai model when the first one fails
  const seen = [];
  const broken = {
    AI: {
      async run(model, input) {
        seen.push(model);
        if (model === "@cf/openai/gpt-oss-120b") throw new Error("capacity temporarily unavailable");
        return { response: "من موديل تاني", usage: { prompt_tokens: 1, completion_tokens: 2 } };
      },
    },
  };
  res = await worker.fetch(
    new Request("https://gw.example.workers.dev/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
    }),
    broken
  );
  const fb = await res.json();
  check("falls back to next workers ai model", res.status === 200 && fb.choices[0].message.content === "من موديل تاني", JSON.stringify(seen));
  check("fallback reports served model", res.headers.get("x-gateway-model") && res.headers.get("x-gateway-model") !== "@cf/openai/gpt-oss-120b", res.headers.get("x-gateway-model"));

  // the chat keeps its conversation in the browser
  check("chat persists in localStorage", html.includes("gw-chat-v1") && html.includes("restoreChat") && html.includes("saveChat"));

  // gateway token field so switching to GATEWAY_TOKEN is a one-field change later
  check("page has a gateway token field", html.includes('id="key"') && html.includes("gw-key"));

  // quick prompt chips above the composer
  check("page has quick prompts", html.includes('class="chip"') && html.includes("data-fill"));

  // the Arabic setup guide
  res = await worker.fetch(new Request("https://gw.example.workers.dev/guide"), env);
  const guideHtml = await res.text();
  check("guide page 200 html", res.status === 200 && (res.headers.get("content-type") || "").includes("text/html"));
  check("guide has four steps", guideHtml.includes("4 خطوات") && (guideHtml.match(/class="num"/g) || []).length === 4);
  check("guide shows the base url", guideHtml.includes("https://gw.example.workers.dev/v1"));
  check("guide has a worked example", guideHtml.includes("اتجرّب فعلًا") && guideHtml.includes("finish_reason"));
  const homeHtml = await (await worker.fetch(new Request("https://gw.example.workers.dev/"), env)).text();
  check("main page links the guide", homeHtml.includes('href="/guide"'));

  // the inline page script must parse; one syntax error kills every control on the page
  const pageRes = await worker.fetch(new Request("https://gw.example.workers.dev/"), env);
  const pageHtml = await pageRes.text();
  const scriptMatch = pageHtml.match(/<script>([\s\S]*)<\/script>/);
  let parseError = null;
  try {
    new Function(scriptMatch[1]);
  } catch (e) {
    parseError = e.message;
  }
  check("page script parses", !parseError, parseError);

  console.log("\n" + pass + " passed, " + failed + " failed");
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
