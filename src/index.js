/**
 * بوابة الكود — an OpenAI-compatible gateway on Cloudflare Workers
 * © جمال أيمن — MIT
 *
 * Routes
 *   GET  /                      Arabic status page, chat, and copy-paste setups
 *   GET  /v1/models             model list
 *   POST /v1/chat/completions   chat (stream or json, tool calling)
 *   POST /v1/messages           Anthropic-compatible shim (Claude-style clients)
 *   POST /v1/embeddings         embeddings (Workers AI)
 *   GET  /health                tiny health check
 *
 * Providers (each optional, enabled by what the Worker has configured)
 *   workersai   env.AI binding                  no API key, Cloudflare free allocation
 *   gemini      env.GEMINI_API_KEY              Google AI Studio free tier
 *   groq        env.GROQ_API_KEY                Groq free tier
 *   openrouter  env.OPENROUTER_API_KEY          OpenRouter free models
 */

const VERSION = "2.7.0";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-max-age": "86400",
  "access-control-expose-headers": "x-gateway-model, x-gateway-provider",
};

const WORKERS_AI_MODELS = [
  "@cf/openai/gpt-oss-120b",
  "@cf/openai/gpt-oss-20b",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/google/gemma-4-26b-a4b-it",
];

const GEMINI_MODELS = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash"];
const GROQ_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];

const EMBEDDING_MODEL = "@cf/baai/bge-m3";

const DEFAULTS = {
  gemini: "gemini-3.8-flash",
  workersai: "@cf/openai/gpt-oss-120b",
  groq: "openai/gpt-oss-120b",
  openrouter: "openrouter/auto",
};

const ENDPOINTS = {
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  groq: "https://api.groq.com/openai/v1/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
};

const CHAIN = ["gemini", "workersai", "groq", "openrouter"];

const PROVIDER_INFO = {
  workersai: {
    name: "Cloudflare Workers AI",
    note: "مجاني من غير أي مفتاح (10,000 Neurons في اليوم)",
  },
  gemini: { name: "Google Gemini", note: "مفتاح من Google AI Studio — طبقة مجانية" },
  groq: { name: "Groq", note: "مفتاح من console.groq.com — طبقة مجانية" },
  openrouter: { name: "OpenRouter", note: "مفتاح من openrouter.ai — موديلات مجانية" },
};

function available(env) {
  const list = [];
  if (env.GEMINI_API_KEY) list.push("gemini");
  if (env.AI) list.push("workersai");
  if (env.GROQ_API_KEY) list.push("groq");
  if (env.OPENROUTER_API_KEY) list.push("openrouter");
  return list;
}

function headers(extra) {
  return Object.assign({}, CORS, extra || {});
}

function json(data, status, extra) {
  return new Response(JSON.stringify(data, null, 2), {
    status: status || 200,
    headers: headers(Object.assign({ "content-type": "application/json; charset=utf-8" }, extra || {})),
  });
}

function modelHeaders(model, provider) {
  const out = {};
  if (model) out["x-gateway-model"] = String(model);
  if (provider) out["x-gateway-provider"] = String(provider);
  return out;
}

function fail(status, type, message) {
  return json({ error: { message: message, type: type, code: type } }, status);
}

function sseHeaders() {
  return headers({
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
}

function newId(prefix) {
  return (prefix || "chatcmpl-") + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/* ------------------------------------------------------------------ auth */

function tokenFrom(req) {
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.replace(/^Bearer\s+/i, "").trim();
  return bearer || (req.headers.get("x-api-key") || "").trim() || (req.headers.get("api-key") || "").trim();
}

function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

function authorized(req, env) {
  if (!env.GATEWAY_TOKEN) return true; // open: the page says so in Arabic
  return same(tokenFrom(req), env.GATEWAY_TOKEN);
}

/* --------------------------------------------------------- model routing */

function resolveModel(requested, env) {
  const raw = String(requested || "").trim();
  const have = available(env);
  const fallback = env.DEFAULT_MODEL ? String(env.DEFAULT_MODEL).trim() : "";
  const pick = (provider, model) => (have.indexOf(provider) >= 0 ? { provider, model } : null);

  let m;
  if ((m = /^cf\/(.+)$/i.exec(raw))) return pick("workersai", "@cf/" + m[1]);
  if ((m = /^gemini\/(.+)$/i.exec(raw))) return pick("gemini", m[1]);
  if ((m = /^groq\/(.+)$/i.exec(raw))) return pick("groq", m[1]);
  if ((m = /^openrouter\/(.+)$/i.exec(raw))) return pick("openrouter", raw.slice("openrouter/".length));
  if (/^@cf\//i.test(raw)) return pick("workersai", raw);
  if (/^gemini[-.]/i.test(raw)) return pick("gemini", raw);
  if (/^openai\/|^qwen\//i.test(raw)) return pick("groq", raw);

  if (fallback) {
    const explicit = resolveModel(fallback, env);
    if (explicit) return explicit;
  }

  for (const provider of CHAIN) {
    if (have.indexOf(provider) >= 0) return { provider, model: DEFAULTS[provider], fallbackChain: true };
  }
  return null;
}

function chainFor(env) {
  return CHAIN.filter((p) => available(env).indexOf(p) >= 0);
}

/* -------------------------------------------------------------- messages */

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if (typeof part.text === "string") return part.text;
          if (part.type === "image_url") return "[image omitted]";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return content == null ? "" : String(content);
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map((msg) => {
    const out = { role: msg.role || "user", content: textOf(msg.content) };
    if (msg.name) out.name = msg.name;
    if (msg.tool_call_id) out.tool_call_id = msg.tool_call_id;
    if (msg.tool_calls) out.tool_calls = msg.tool_calls;
    return out;
  });
}

/* ----------------------------------------------------------- Workers AI */

function normalizeToolCalls(calls) {
  if (!Array.isArray(calls)) return null;
  const out = calls.map((call, i) => {
    const fn = call.function || call;
    let args = fn.arguments;
    if (args && typeof args === "object") args = JSON.stringify(args);
    if (typeof args !== "string") args = "{}";
    return {
      id: call.id || "call_" + Math.random().toString(36).slice(2, 10) + i,
      type: "function",
      function: { name: fn.name || "", arguments: args },
    };
  });
  return out.length ? out : null;
}

/**
 * Workers AI streams a tool call as fragments: the first fragment carries the
 * id and name, the rest carry only a slice of the JSON arguments. OpenAI's
 * format wants one tool call per index, with the id and name on the first
 * chunk and only the argument slice after that. Merge the fragments back into
 * one call per index so editors see a single, parseable tool call.
 */
function mergeToolFragments(rawCalls, state) {
  const out = [];
  for (const raw of rawCalls) {
    if (!raw || typeof raw !== "object") continue;
    const fn = raw.function && typeof raw.function === "object" ? raw.function : raw;
    const name = typeof fn.name === "string" ? fn.name : "";
    let args = fn.arguments;
    if (args && typeof args === "object") args = JSON.stringify(args);
    if (typeof args !== "string") args = "";
    const id = typeof raw.id === "string" ? raw.id : "";

    let index;
    if (typeof raw.index === "number") {
      index = raw.index;
      if (!state.open.has(index)) {
        index = state.next++;
        state.open.set(index, { id: id || "call_" + Math.random().toString(36).slice(2, 10), name });
      }
    } else if (id || name) {
      index = -1;
      for (const [i, info] of state.open) {
        if ((id && info.id === id) || (name && info.name === name)) {
          index = i;
          break;
        }
      }
      if (index < 0) {
        index = state.next++;
        state.open.set(index, { id: id || "call_" + Math.random().toString(36).slice(2, 10), name });
      }
    } else if (state.last >= 0) {
      index = state.last;
    } else {
      index = state.next++;
      state.open.set(index, { id: "call_" + Math.random().toString(36).slice(2, 10), name });
    }
    state.last = index;

    const info = state.open.get(index);
    if (name && !info.name) info.name = name;
    if (!info.started) {
      info.started = true;
      out.push({ index, id: info.id, type: "function", function: { name: info.name, arguments: "" } });
    }
    if (args) out.push({ index, function: { arguments: args } });
  }
  return out;
}

function convertWorkersAiStream(stream, model, id, created) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  const tools = { next: 0, last: -1, open: new Map() };

  const chunk = (delta, finish) =>
    "data: " +
    JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish || null }],
    }) +
    "\n\n";

  return new ReadableStream({
    async start(controller) {
      const reader = stream.getReader();
      controller.enqueue(encoder.encode(chunk({ role: "assistant", content: "" })));
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            let obj;
            try {
              obj = JSON.parse(payload);
            } catch (e) {
              continue;
            }
            const choice = obj.choices && obj.choices[0];
            const rawCalls = obj.tool_calls || (choice && choice.delta && choice.delta.tool_calls);
            if (Array.isArray(rawCalls) && rawCalls.length) {
              for (const delta of mergeToolFragments(rawCalls, tools)) {
                controller.enqueue(encoder.encode(chunk({ tool_calls: [delta] })));
              }
            }
            let piece = "";
            if (obj.response != null) piece = obj.response;
            else if (obj.content != null) piece = obj.content;
            else if (choice && choice.delta && typeof choice.delta.content === "string") piece = choice.delta.content;
            else if (choice && typeof choice.text === "string") piece = choice.text;
            if (typeof piece === "string" && piece.length) {
              controller.enqueue(encoder.encode(chunk({ content: piece })));
            }
          }
        }
        controller.enqueue(encoder.encode(chunk({}, tools.next > 0 ? "tool_calls" : "stop")));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      } catch (err) {
        controller.enqueue(
          encoder.encode(
            "data: " + JSON.stringify({ error: { message: String(err && err.message ? err.message : err) } }) + "\n\n"
          )
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      } finally {
        try {
          controller.close();
        } catch (e) {}
      }
    },
    cancel() {
      try {
        stream.cancel();
      } catch (e) {}
    },
  });
}

async function workersAiChat(body, env, requestedModel) {
  const stream = !!body.stream;
  const model = body.model;
  const id = newId();
  const created = Math.floor(Date.now() / 1000);

  const input = { messages: normalizeMessages(body.messages), stream };
  if (body.max_tokens != null) input.max_tokens = body.max_tokens;
  if (body.max_completion_tokens != null) input.max_tokens = body.max_completion_tokens;
  if (body.temperature != null) input.temperature = body.temperature;
  if (body.top_p != null) input.top_p = body.top_p;
  if (body.tools) input.tools = body.tools;

  const candidates = [model];
  for (const alt of WORKERS_AI_MODELS) {
    if (alt !== model && candidates.length < 3) candidates.push(alt);
  }

  let result;
  let lastError = null;
  let served = model;
  outer: for (const candidate of candidates) {
    for (const attempt of [input, input.tools ? Object.assign({}, input, { tools: undefined }) : null]) {
      if (!attempt) break;
      try {
        result = await env.AI.run(candidate, attempt);
        served = candidate;
        break outer;
      } catch (err) {
        lastError = err;
      }
    }
  }
  if (result == null) {
    return fail(502, "upstream_error", "Cloudflare Workers AI: " + String((lastError && lastError.message) || lastError));
  }

  if (stream && result instanceof ReadableStream) {
    return new Response(convertWorkersAiStream(result, requestedModel || served, id, created), {
      headers: Object.assign({}, sseHeaders(), modelHeaders(served, "workersai")),
    });
  }

  let text = "";
  let toolCalls = null;
  if (typeof result === "string") text = result;
  else if (result && result.response != null) text = String(result.response);
  else if (result && result.choices && result.choices[0] && result.choices[0].message) {
    const m = result.choices[0].message;
    text = typeof m.content === "string" ? m.content : "";
    toolCalls = normalizeToolCalls(m.tool_calls);
    if (!text && typeof m.reasoning === "string") text = m.reasoning;
  } else if (result && typeof result.text === "string") text = result.text;

  toolCalls = toolCalls || normalizeToolCalls(result && result.tool_calls);

  const message = { role: "assistant", content: toolCalls ? text || null : text };
  if (toolCalls) message.tool_calls = toolCalls;

  const payload = {
    id,
    object: "chat.completion",
    created,
    model: requestedModel || model,
    choices: [{ index: 0, message, finish_reason: toolCalls ? "tool_calls" : "stop" }],
  };
  if (result && result.usage) payload.usage = result.usage;
  payload.gateway = { provider: "workersai", model: served };
  return json(payload, 200, modelHeaders(served, "workersai"));
}

/* ------------------------------------------------------- upstream proxy */

async function callUpstream(provider, body, env) {
  const key =
    provider === "gemini" ? env.GEMINI_API_KEY : provider === "groq" ? env.GROQ_API_KEY : env.OPENROUTER_API_KEY;

  const init = {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify(body),
  };
  if (provider === "openrouter") {
    init.headers["http-referer"] = "https://github.com/gamal215/gamal-code-gateway";
    init.headers["x-title"] = "بوابة الكود";
  }
  return fetch(ENDPOINTS[provider], init);
}

async function proxiedChat(provider, body, env, requestedModel) {
  const res = await callUpstream(provider, body, env);
  if (!res.ok) {
    const text = await res.text();
    let message = text;
    try {
      const parsed = JSON.parse(text);
      message = (parsed.error && (parsed.error.message || parsed.error)) || text;
      if (typeof message === "object") message = JSON.stringify(message);
    } catch (e) {}
    const err = new Error(provider + " (" + res.status + "): " + String(message).slice(0, 600));
    err.status = res.status;
    throw err;
  }
  if (body.stream) {
    return new Response(res.body, {
      headers: Object.assign({}, sseHeaders(), modelHeaders(requestedModel || body.model, provider)),
    });
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return fail(502, "bad_upstream", provider + " returned a non-JSON response");
  }
  if (data && data.object === "chat.completion") {
    const served = data.model;
    data.model = requestedModel || data.model;
    data.gateway = { provider: provider, model: served };
    return json(data, 200, modelHeaders(served, provider));
  }
  return json(data, 200, modelHeaders(data && data.model, provider));
}

/* ------------------------------------------------------------ chat entry */

async function runChat(body, env) {
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return fail(400, "missing_messages", "لازم تبعت messages فيها رسالة واحدة على الأقل.");
  }
  const requestedModel = String(body.model || "");
  const target = resolveModel(requestedModel, env);
  if (!target) {
    return fail(
      503,
      "no_provider",
      "مفيش مزوّد متاح. فعّل Workers AI أو ضيف مفتاح Gemini/Groq/OpenRouter في إعدادات الـ Worker."
    );
  }
  body.model = target.model;

  if (target.provider === "workersai") return workersAiChat(body, env, requestedModel);

  const order = [target.provider].concat(
    target.fallbackChain ? chainFor(env).filter((p) => p !== target.provider && p !== "workersai") : []
  );
  let lastError = null;
  for (const provider of order) {
    const attempt = Object.assign({}, body, { model: provider === target.provider ? target.model : DEFAULTS[provider] });
    try {
      return await proxiedChat(provider, attempt, env, requestedModel);
    } catch (err) {
      lastError = err;
      const retryable = !err.status || err.status === 429 || err.status >= 500;
      if (!retryable || order.indexOf(provider) === order.length - 1) break;
    }
  }
  if (env.AI && target.provider !== "workersai") {
    try {
      return await workersAiChat(Object.assign({}, body, { model: DEFAULTS.workersai }), env, requestedModel);
    } catch (e) {}
  }
  return fail(502, "upstream_error", (lastError && lastError.message) || "فشل الاتصال بالمزوّد. جرّب تاني بعد شوية.");
}

async function handleChat(req, env) {
  let body;
  try {
    body = await req.json();
  } catch (e) {
    return fail(400, "invalid_json", "الطلب لازم يكون JSON صحيح.");
  }
  return runChat(body, env);
}

/* --------------------------------------------------- Anthropic-compatible */

function fromAnthropicTools(tools) {
  if (!Array.isArray(tools)) return undefined;
  const out = tools
    .map((t) => {
      if (!t || !t.name) return null;
      return {
        type: "function",
        function: {
          name: t.name,
          description: t.description || "",
          parameters: t.input_schema || { type: "object", properties: {} },
        },
      };
    })
    .filter(Boolean);
  return out.length ? out : undefined;
}

function fromAnthropicRequest(body) {
  const messages = [];
  if (body.system) messages.push({ role: "system", content: textOf(body.system) });
  for (const msg of body.messages || []) {
    if (Array.isArray(msg.content)) {
      const textParts = [];
      const toolResults = [];
      for (const part of msg.content) {
        if (typeof part === "string") textParts.push(part);
        else if (part && part.type === "text") textParts.push(part.text || "");
        else if (part && part.type === "tool_result") {
          toolResults.push({
            role: "tool",
            tool_call_id: part.tool_use_id,
            content: typeof part.content === "string" ? part.content : textOf(part.content),
          });
        } else if (part && part.type === "tool_use") {
          textParts.push("[tool_use " + part.name + "]");
        }
      }
      if (textParts.length) messages.push({ role: msg.role, content: textParts.join("\n") });
      for (const result of toolResults) messages.push(result);
    } else {
      messages.push({ role: msg.role, content: textOf(msg.content) });
    }
  }
  const openai = { model: body.model, messages, stream: false };
  if (body.max_tokens != null) openai.max_tokens = body.max_tokens;
  if (body.temperature != null) openai.temperature = body.temperature;
  if (body.top_p != null) openai.top_p = body.top_p;
  if (body.stop_sequences) openai.stop = body.stop_sequences;
  const tools = fromAnthropicTools(body.tools);
  if (tools) openai.tools = tools;
  return openai;
}

function anthropicMessage(openaiResponse, model) {
  const choice = (openaiResponse.choices && openaiResponse.choices[0]) || {};
  const message = choice.message || {};
  const content = [];
  if (typeof message.content === "string" && message.content.length) {
    content.push({ type: "text", text: message.content });
  }
  for (const call of message.tool_calls || []) {
    let input = {};
    try {
      input = JSON.parse(call.function.arguments || "{}");
    } catch (e) {
      input = {};
    }
    content.push({ type: "tool_use", id: call.id, name: call.function.name, input });
  }
  if (!content.length) content.push({ type: "text", text: "" });
  const stop = message.tool_calls && message.tool_calls.length ? "tool_use" : "end_turn";
  const usage = openaiResponse.usage || {};
  return {
    id: openaiResponse.id || newId("msg_"),
    type: "message",
    role: "assistant",
    model: model || openaiResponse.model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens || 0,
      output_tokens: usage.completion_tokens || 0,
    },
  };
}

async function handleAnthropic(req, env) {
  let body;
  try {
    body = await req.json();
  } catch (e) {
    return fail(400, "invalid_json", "الطلب لازم يكون JSON صحيح.");
  }
  const openai = fromAnthropicRequest(body);
  const wantsStream = !!body.stream;
  openai.stream = false; // we stream the Anthropic events ourselves
  const res = await runChat(openai, env);
  if (!res.ok) return res;
  const data = await res.json();
  if (!data || !data.choices) {
    return fail(502, "bad_upstream", "المزوّد رجّع رد غير متوقع.");
  }
  const message = anthropicMessage(data, body.model);

  if (!wantsStream) return json(message);

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const send = (event, payload) =>
        controller.enqueue(encoder.encode("event: " + event + "\ndata: " + JSON.stringify(payload) + "\n\n"));

      send("message_start", {
        type: "message_start",
        message: Object.assign({}, message, { content: [], stop_reason: null, usage: { input_tokens: message.usage.input_tokens, output_tokens: 0 } }),
      });
      let index = 0;
      for (const block of message.content) {
        if (block.type === "text") {
          send("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
          if (block.text) {
            send("content_block_delta", {
              type: "content_block_delta",
              index,
              delta: { type: "text_delta", text: block.text },
            });
          }
        } else if (block.type === "tool_use") {
          send("content_block_start", {
            type: "content_block_start",
            index,
            content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
          });
          send("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
          });
        }
        send("content_block_stop", { type: "content_block_stop", index });
        index += 1;
      }
      send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: message.stop_reason, stop_sequence: null },
        usage: { output_tokens: message.usage.output_tokens },
      });
      send("message_stop", { type: "message_stop" });
      controller.close();
    },
  });
  return new Response(stream, { headers: sseHeaders() });
}

/* ------------------------------------------------------------- embeddings */

async function handleEmbeddings(req, env) {
  if (!env.AI) return fail(503, "no_provider", "الـ embeddings محتاجة Workers AI مفعّل.");
  let body;
  try {
    body = await req.json();
  } catch (e) {
    return fail(400, "invalid_json", "الطلب لازم يكون JSON صحيح.");
  }
  const input = body.input;
  const texts = Array.isArray(input) ? input.map((x) => textOf(x)) : [textOf(input)];
  if (!texts.length || !texts[0]) return fail(400, "missing_input", "لازم تبعت input.");
  const model = String(body.model || EMBEDDING_MODEL);
  const aiModel = /^@cf\//.test(model) ? model : EMBEDDING_MODEL;
  let result;
  try {
    result = await env.AI.run(aiModel, { text: texts });
  } catch (err) {
    return fail(502, "upstream_error", "Cloudflare Workers AI: " + String((err && err.message) || err));
  }
  const vectors = (result && (result.data || result)) || [];
  return json({
    object: "list",
    model: aiModel,
    data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
    usage: { prompt_tokens: texts.join(" ").split(/\s+/).length, total_tokens: texts.join(" ").split(/\s+/).length },
  });
}

/* ------------------------------------------------------------ model list */

function modelsList(env) {
  const data = [];
  const add = (id, owned) => data.push({ id, object: "model", created: 1735689600, owned_by: owned });

  if (env.GEMINI_API_KEY) GEMINI_MODELS.forEach((m) => add(m, "google"));
  if (env.AI) WORKERS_AI_MODELS.forEach((m) => add(m, "cloudflare"));
  if (env.GROQ_API_KEY) GROQ_MODELS.forEach((m) => add("groq/" + m, "groq"));
  if (env.OPENROUTER_API_KEY) {
    add("openrouter/openrouter/auto", "openrouter");
    add("openrouter/meta-llama/llama-3.3-70b-instruct:free", "openrouter");
  }
  if (env.AI) add(EMBEDDING_MODEL, "cloudflare");
  add("auto", "gateway");
  return { object: "list", data };
}

/* ------------------------------------------------------------------ page */

function esc(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function page(env, origin) {
  const have = available(env);
  const rows = Object.keys(PROVIDER_INFO)
    .map((key) => {
      const info = PROVIDER_INFO[key];
      const on = have.indexOf(key) >= 0;
      return (
        '<li class="' +
        (on ? "on" : "off") +
        '"><span class="dot"></span><b>' +
        info.name +
        "</b><span>" +
        info.note +
        '</span><em>' +
        (on ? "شغّال" : "مش مفعّل") +
        "</em></li>"
      );
    })
    .join("");

  const models = modelsList(env)
    .data.map((m) => m.id)
    .filter((id) => id !== "auto" && !id.startsWith("@cf/baai"));
  const options = ['<option value="auto">auto — اختار أحسن موديل</option>']
    .concat(models.map((m) => '<option value="' + esc(m) + '">' + esc(m) + "</option>"))
    .join("");

  const base = origin + "/v1";
  const locked = !!env.GATEWAY_TOKEN;
  const keySample = locked ? "حط-المفتاح-هنا" : "gamal";
  const keyShort = locked ? "المفتاح بتاع البوابة" : "أي كلمة، مثلاً gamal";
  const openCode =
    "curl -fsSL https://opencode.ai/install | bash\n" +
    'export OPENAI_BASE_URL="' +
    base +
    '"\n' +
    'export OPENAI_API_KEY="' + keySample + '"\n' +
    "opencode --model openai/auto";
  const cline =
    "Provider : OpenAI Compatible\nBase URL : " + base + "\nAPI Key  : " + keyShort + "\nModel    : auto";
  const curl =
    'curl ' +
    base +
    "/chat/completions \\\n" +
    '  -H "content-type: application/json" \\\n' +
    "  -d '{\"model\":\"auto\",\"messages\":[{\"role\":\"user\",\"content\":\"اكتب دالة بايثون للعوامل الأولية\"}]}'";
  const python =
    "from openai import OpenAI\n\n" +
    "client = OpenAI(base_url=\"" +
    base +
    '\", api_key="' + keySample + '")\n\n' +
    'r = client.chat.completions.create(model="auto", messages=[\n' +
    '    {"role": "user", "content": "اشرح لي recursion في سطرين"}\n' +
    "])\n" +
    "print(r.choices[0].message.content)";
  const claudeCode =
    'export ANTHROPIC_BASE_URL="' + origin + '"\n' + 'export ANTHROPIC_AUTH_TOKEN="' + keySample + '"\n' + "claude";

  const tabs = [
    ["OpenCode", openCode],
    ["Cline / Continue", cline],
    ["curl", curl],
    ["Python", python],
    ["Claude Code", claudeCode],
  ];

  const tabButtons = tabs
    .map(
      (t, i) =>
        '<button class="tab' + (i === 0 ? " active" : "") + '" data-tab="t' + i + '">' + esc(t[0]) + "</button>"
    )
    .join("");
  const tabPanes = tabs
    .map(
      (t, i) =>
        '<div class="pane' +
        (i === 0 ? " active" : "") +
        '" id="t' +
        i +
        '"><pre><code>' +
        esc(t[1]) +
        '</code></pre><button class="copy" data-copy="t' +
        i +
        '">نسخ</button></div>'
    )
    .join("");

  const authNote = env.GATEWAY_TOKEN
    ? '<p class="ok">البوابة مقفولة بمفتاح <code>GATEWAY_TOKEN</code>: أي محرر لازم يبعته في خانة API Key.</p>'
    : '<p class="warn">البوابة مفتوحة لأي حد يعرف الرابط. عشان تقفلها: Settings ← Variables and Secrets ← ضيف <code>GATEWAY_TOKEN</code> بأي كلمة تختارها، وحطها في المحرر.</p>';

  return `<!doctype html>
<html lang="ar" dir="rtl"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>بوابة الكود — جمال أيمن</title>
<meta name="description" content="موديل ذكاء اصطناعي مجاني داخل أي محرر كود">
<style>
:root{--bg:#0b0f14;--card:#131a23;--card2:#0f151d;--line:#222c38;--fg:#e6edf3;--dim:#8b98a5;--acc:#f0b429;--ok:#3fb950;--bad:#f85149}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(1200px 600px at 80% -10%,#1b2431 0%,var(--bg) 60%);color:var(--fg);font:15px/1.75 system-ui,"Segoe UI",Tahoma,sans-serif}
main{max-width:880px;margin:0 auto;padding:28px 18px 70px}
header{margin-bottom:22px}
h1{font-size:27px;margin:0 0 6px;letter-spacing:-.3px}
h1 span{color:var(--acc)}
p.sub{color:var(--dim);margin:0;font-size:14.5px}
.badges{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
.badge{font-size:12.5px;border:1px solid var(--line);background:var(--card);border-radius:99px;padding:4px 11px;color:var(--dim)}
.badge b{color:var(--fg);font-weight:600}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;margin:0 0 16px}
h2{font-size:16px;margin:0 0 14px;color:var(--acc);display:flex;align-items:center;gap:8px}
h2 small{color:var(--dim);font-weight:400;font-size:12.5px}
ul.prov{list-style:none;margin:0;padding:0}
ul.prov li{display:flex;flex-wrap:wrap;gap:10px;align-items:baseline;padding:9px 0;border-bottom:1px solid var(--line);font-size:14px}
ul.prov li:last-child{border:0}
ul.prov li span:not(.dot){color:var(--dim);flex:1 1 190px;font-size:13px}
ul.prov em{font-style:normal;font-size:12px;padding:2px 9px;border-radius:99px}
li.on em{background:#12301c;color:var(--ok)}li.off em{background:#2d1a1a;color:var(--bad)}
.dot{width:8px;height:8px;border-radius:50%;display:inline-block}
li.on .dot{background:var(--ok)}li.off .dot{background:#3a4553}
code{background:#0a0e13;border:1px solid var(--line);border-radius:6px;padding:1px 6px;font-size:13px;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
pre{background:#0a0e13;border:1px solid var(--line);border-radius:10px;padding:13px;overflow:auto;font-size:13px;margin:0;direction:ltr;text-align:left}
pre code{background:none;border:0;padding:0;white-space:pre}
.ok{color:var(--ok);margin:12px 0 0;font-size:13.5px}
.warn{color:var(--acc);margin:12px 0 0;font-size:13.5px}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.tab{background:var(--card2);color:var(--dim);border:1px solid var(--line);border-radius:8px;padding:6px 12px;font-size:13px;cursor:pointer;font-family:inherit}
.tab.active{color:var(--fg);border-color:#3a4655;background:#1a2330}
.pane{display:none;position:relative}.pane.active{display:block}.pane pre{padding-top:36px}
.copy{position:absolute;top:10px;left:10px;background:#1a2330;color:var(--dim);border:1px solid var(--line);border-radius:7px;padding:3px 10px;font-size:12px;cursor:pointer;font-family:inherit}
.copy:hover{color:var(--fg)}
#log{min-height:120px;max-height:420px;overflow:auto;background:var(--card2);border:1px solid var(--line);border-radius:10px;padding:14px;font-size:14px}
#log .row{margin:0 0 14px}
#log .who{font-size:11.5px;color:var(--dim);margin-bottom:3px}
#log .u{color:var(--acc);font-weight:600}
#log .a{color:#79c0ff;font-weight:600}
#log .body{white-space:pre-wrap;word-break:break-word}
#log .meta{font-size:11.5px;color:var(--dim);margin-top:6px;text-align:right;overflow-wrap:anywhere}
#log pre{margin:8px 0;position:relative;padding-top:34px}
#log .cbtn{position:absolute;top:6px;left:6px;font-size:11px;background:#1a2330;color:var(--dim);border:1px solid var(--line);border-radius:6px;padding:2px 8px;cursor:pointer}
#log .mdh{font-weight:700;margin:10px 0 4px;white-space:pre-wrap}
#log .mdl{margin:6px 0;padding-inline-start:20px}
#log .mdl li{margin:3px 0}
#log blockquote{border-inline-start:3px solid var(--line);margin:8px 0;padding-inline-start:10px;color:var(--dim);white-space:pre-wrap}
#log .body code{background:#0a0e13;border:1px solid var(--line);border-radius:5px;padding:1px 5px;font-size:12.5px;direction:ltr;display:inline-block}
.composer{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}
select,textarea,input[type=text],input[type=password]{background:var(--card2);border:1px solid var(--line);border-radius:10px;color:var(--fg);padding:11px;font:inherit}
.keyrow{display:flex;gap:8px;align-items:center;margin-top:10px;font-size:12.5px;color:var(--dim);flex-wrap:wrap}
.keyrow label{flex:0 0 auto}
.keyrow input{flex:1 1 220px;padding:8px 10px;font-size:13px;min-width:160px}
select{min-width:170px}
textarea{flex:1 1 320px;resize:vertical;min-height:52px;max-height:180px}
button.primary{background:var(--acc);color:#0b0f14;border:0;border-radius:10px;padding:11px 20px;font-weight:700;cursor:pointer;font-family:inherit}
button.primary:disabled{opacity:.45;cursor:default}
button.ghost{background:transparent;color:var(--dim);border:1px solid var(--line);border-radius:10px;padding:11px 14px;cursor:pointer;font-family:inherit}
.hint{color:var(--dim);font-size:12.5px;margin-top:10px}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
.chip{background:#1a2330;color:var(--dim);border:1px solid var(--line);border-radius:999px;padding:5px 12px;font-size:12.5px;cursor:pointer;font-family:inherit}
.chip:hover{color:var(--fg);border-color:var(--acc)}
.toplink{margin:14px 0 0;font-size:13.5px}
.toplink a{color:var(--acc);text-decoration:none;border-bottom:1px solid rgba(240,180,41,.35);padding-bottom:1px}
.toplink a:hover{border-bottom-color:var(--acc)}
p code,.hint code,li code{unicode-bidi:isolate;direction:ltr;white-space:nowrap;display:inline-block;max-width:100%}
footer{color:var(--dim);font-size:12.5px;text-align:center;margin-top:26px}
@media(max-width:520px){h1{font-size:22px}main{padding:20px 13px 60px}#log{max-height:60vh}.chip{font-size:12px;padding:5px 10px}}
</style></head><body><main>
<header>
<h1>بوابة <span>الكود</span></h1>
<p class="sub">موديل ذكاء اصطناعي مجاني جوّه أي محرر كود — من غير أي مفتاح مدفوع، ومن غير كمبيوتر. نسخة ${VERSION}</p>
<div class="badges">
<div class="badge">المزوّدون الشغّالون: <b>${have.length ? have.join(" + ") : "لا شيء"}</b></div>
<div class="badge">اللغة: <b>OpenAI API</b></div>
<div class="badge">المسار: <b>/v1</b></div>
</div>
<p class="toplink"><a href="/guide">دليل التركيب في 4 خطوات ←</a></p>
</header>

<div class="card">
<h2>جرّبه دلوقتي <small>من المتصفح، من غير أي إعداد</small></h2>
<div id="log"><div class="row"><div class="who">البوابة</div><div class="body">اكتب سؤالك تحت وهتلاقي الرد بيتكتب حرف بحرف.</div></div></div>
<div class="composer">
<select id="model">${options}</select>
<textarea id="q" placeholder="مثال: اكتب دالة JS ترتّب مصفوفة أسماء عربية" rows="1"></textarea>
<button class="primary" id="send">ابعت</button>
<button class="ghost" id="stop" hidden>وقف</button>
<button class="ghost" id="clear">مسح</button>
</div>
<div class="chips">
<button class="chip" data-fill="اشرح الكود ده خطوة خطوة: ">اشرح كود</button>
<button class="chip" data-fill="فيه إيه غلط في الكود ده؟ ">صلّح خطأ</button>
<button class="chip" data-fill="اكتب دالة بايثون ">اكتب دالة</button>
</div>
<div class="keyrow">
<label for="key">مفتاح البوابة</label>
<input id="key" type="password" autocomplete="off" placeholder="${locked ? "الصق المفتاح بتاع البوابة هنا" : "سيبه فاضي لو البوابة مفتوحة"}" aria-label="مفتاح البوابة">
</div>
<div class="hint" id="hint">بيستخدم الموديل اللي في القائمة. لو الطلب طويل، الرد ممكن ياخد ثواني. المحادثة بتتحفظ في المتصفح ده بس.</div>
</div>

<div class="card">
<h2>ركّبه في محررك <small>انسخ والصق</small></h2>
<div class="tabs">${tabButtons}</div>
${tabPanes}
<div class="hint">Base URL دايمًا: <code>${esc(base)}</code> — و API Key: ${locked ? "المفتاح بتاع البوابة (من غير مسافات زيادة)" : "أي كلمة"}.</div>
</div>

<div class="card">
<h2>المزوّدون <small>اللي شغّال واللي ممكن تفعّله</small></h2>
<ul class="prov">${rows}</ul>
${authNote}
<p class="hint">لإضافة مفتاح: Workers &amp; Pages ← هذا الـ Worker ← Settings ← Variables and Secrets ← Add، والنوع Secret. المفاتيح عمرها ما تتحفظ في الكود.</p>
</div>

<div class="card">
<h2>المسارات المتاحة <small>للمهندسين</small></h2>
<p><code>GET /v1/models</code> — قائمة الموديلات</p>
<p><code>POST /v1/chat/completions</code> — محادثة، بث، وأدوات (tool calling)</p>
<p><code>POST /v1/messages</code> — صيغة Anthropic لأدوات زي Claude Code</p>
<p><code>POST /v1/embeddings</code> — تحويل النص لأرقام للبحث</p>
<p><code>GET /health</code> — فحص سريع</p>
</div>

<footer>© جمال أيمن — MIT · نسخة ${VERSION}</footer>
</main>
<script>
const log = document.getElementById("log");
const q = document.getElementById("q");
const send = document.getElementById("send");
const stopBtn = document.getElementById("stop");
const modelSel = document.getElementById("model");
const chatLog = [];
const keyInput = document.getElementById("key");
try {
  keyInput.value = localStorage.getItem("gw-key") || "";
} catch (e) {}
keyInput.addEventListener("input", () => {
  try {
    if (keyInput.value.trim()) localStorage.setItem("gw-key", keyInput.value.trim());
    else localStorage.removeItem("gw-key");
  } catch (e) {}
});
let controller = null;

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".pane").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(btn.dataset.tab).classList.add("active");
  });
});
document.querySelectorAll(".copy").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const text = document.querySelector("#" + btn.dataset.copy + " code").innerText;
    try { await navigator.clipboard.writeText(text); btn.textContent = "تم النسخ"; }
    catch (e) { btn.textContent = "اختار يدوي"; }
    setTimeout(() => (btn.textContent = "نسخ"), 1500);
  });
});

function addRow(who, cls, text) {
  const row = document.createElement("div");
  row.className = "row";
  row.innerHTML = '<div class="who ' + cls + '">' + who + "</div>";
  const body = document.createElement("div");
  body.className = "body";
  body.textContent = text;
  row.appendChild(body);
  log.appendChild(row);
  log.scrollTop = log.scrollHeight;
  return body;
}

const STORE = "gw-chat-v1";

function saveChat() {
  try {
    localStorage.setItem(STORE, JSON.stringify({ v: 1, at: Date.now(), messages: chatLog }));
  } catch (e) {}
}

function restoreChat() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(STORE) || "null");
  } catch (e) {
    saved = null;
  }
  if (!saved || !Array.isArray(saved.messages) || !saved.messages.length) return;
  saved.messages.forEach((m) => {
    if (!m || typeof m.content !== "string" || !m.content) return;
    if (m.role === "user") {
      addRow("أنت", "u", m.content);
      chatLog.push({ role: "user", content: m.content });
    } else {
      const body = addRow("الموديل", "a", "");
      render(body, m.content);
      chatLog.push({ role: "assistant", content: m.content });
    }
  });
  while (chatLog.length > 12) chatLog.shift();
  const mins = Math.max(1, Math.round((Date.now() - (saved.at || Date.now())) / 60000));
  document.getElementById("hint").textContent =
    "كمّلت المحادثة اللي قبل كده (" + chatLog.length + " رسالة، آخرها قبل " + mins + " دقيقة). زرار مسح بيبدأ من جديد.";
}

function addMeta(bodyEl, text) {
  const row = bodyEl.parentNode;
  let meta = row.querySelector(".meta");
  if (!meta) {
    meta = document.createElement("div");
    meta.className = "meta";
    row.appendChild(meta);
  }
  meta.textContent = text;
  log.scrollTop = log.scrollHeight;
}

function escHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function mdInline(text) {
  const bits = String(text).split(/(\`[^\`\\n]+\`)/);
  return bits
    .map((b) => {
      if (b.length > 1 && b[0] === "\`" && b[b.length - 1] === "\`") {
        return "<code>" + escHtml(b.slice(1, -1)) + "</code>";
      }
      let h = escHtml(b);
      h = h.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
      h = h.replace(/(^|[\\s(])\\*([^*\\n]+)\\*/g, "$1<em>$2</em>");
      h = h.replace(/(^|[\\s(])_([^_\\n]+)_(?=[\\s).,؛،!?]|$)/g, "$1<em>$2</em>");
      h = h.replace(/\\*\\*/g, "");
      return h;
    })
    .join("");
}

function mdBlocks(text, target) {
  const lines = String(text).split("\\n");
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (!t) { i++; continue; }
    if (/^#{1,6}\\s/.test(t)) {
      const el = document.createElement("div");
      el.className = "mdh";
      el.innerHTML = mdInline(t.replace(/^#{1,6}\\s*/, ""));
      target.appendChild(el);
      i++;
      continue;
    }
    const numbered = /^\\d+[.)]\\s+/.test(t);
    const bullet = /^[-*+]\\s+/.test(t);
    if (numbered || bullet) {
      const list = document.createElement(numbered ? "ol" : "ul");
      list.className = "mdl";
      while (i < lines.length) {
        const cur = lines[i].trim();
        const isItem = numbered ? /^\\d+[.)]\\s+/.test(cur) : /^[-*+]\\s+/.test(cur);
        if (!isItem) break;
        const li = document.createElement("li");
        li.innerHTML = mdInline(cur.replace(numbered ? /^\\d+[.)]\\s+/ : /^[-*+]\\s+/, ""));
        list.appendChild(li);
        i++;
      }
      target.appendChild(list);
      continue;
    }
    if (/^>\\s?/.test(t)) {
      const bq = document.createElement("blockquote");
      bq.innerHTML = mdInline(t.replace(/^>\\s?/, ""));
      target.appendChild(bq);
      i++;
      continue;
    }
    const el = document.createElement("div");
    el.style.whiteSpace = "pre-wrap";
    el.innerHTML = mdInline(lines[i]);
    target.appendChild(el);
    i++;
  }
}

function render(target, text) {
  const parts = text.split(/\`\`\`/);
  target.innerHTML = "";
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const code = part.replace(/^[a-zA-Z0-9+#-]*\\n/, "");
      const pre = document.createElement("pre");
      const btn = document.createElement("button");
      btn.className = "cbtn";
      btn.textContent = "نسخ";
      btn.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(code); btn.textContent = "تم"; }
        catch (e) { btn.textContent = "لا"; }
        setTimeout(() => (btn.textContent = "نسخ"), 1200);
      });
      pre.appendChild(btn);
      const codeEl = document.createElement("code");
      codeEl.textContent = code;
      pre.appendChild(codeEl);
      target.appendChild(pre);
    } else if (part.trim()) {
      mdBlocks(part.replace(/^\\n+|\\n+$/g, ""), target);
    }
  });
  log.scrollTop = log.scrollHeight;
}

let paintTarget = null;
let paintText = "";
let paintQueued = false;
function renderSoon(target, text) {
  paintTarget = target;
  paintText = text;
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => {
    paintQueued = false;
    render(paintTarget, paintText);
  });
}

async function ask() {
  const text = q.value.trim();
  if (!text) return;
  q.value = "";
  send.disabled = true;
  stopBtn.hidden = false;
  addRow("أنت", "u", text);
  const answer = addRow("الموديل", "a", "…");
  let out = "";
  const started = Date.now();
  controller = new AbortController();
  try {
    const headers = { "content-type": "application/json" };
    const key = localStorage.getItem("gw-key") || "gamal";
    headers.authorization = "Bearer " + key;
    const res = await fetch("/v1/chat/completions", {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: modelSel.value,
        stream: true,
        messages: chatLog.concat([{ role: "user", content: text }]).slice(-12),
      }),
    });
    if (!res.ok || !res.body) {
      answer.textContent = "خطأ: " + (await res.text());
      addMeta(answer, "");
      return;
    }
    const servedFull = res.headers.get("x-gateway-model") || modelSel.value;
    const served = servedFull.split("/").pop();
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const events = buf.split("\\n\\n");
      buf = events.pop();
      for (const ev of events) {
        const line = ev.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          const data = JSON.parse(payload);
          const delta = data.choices && data.choices[0] && data.choices[0].delta;
          if (delta && delta.content) {
            out += delta.content;
            renderSoon(answer, out);
          }
        } catch (e) {}
      }
    }
    if (!out) {
      answer.textContent = "الموديل مرجّعش نص. جرّب موديل تاني من القائمة.";
      addMeta(answer, "");
    } else {
      render(answer, out);
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      addMeta(answer, "الموديل: " + served + " · " + secs + " ثانية");
      document.getElementById("hint").textContent =
        "خلص في " + secs + " ثانية · " + out.length + " حرف · الرد جاي من " + served;
      chatLog.push({ role: "user", content: text });
      chatLog.push({ role: "assistant", content: out });
      while (chatLog.length > 12) chatLog.shift();
      saveChat();
    }
  } catch (err) {
    if (err.name === "AbortError") {
      answer.textContent = out + "\\n\\n[وقفت]";
      if (out) {
        chatLog.push({ role: "user", content: text });
        chatLog.push({ role: "assistant", content: out });
        while (chatLog.length > 12) chatLog.shift();
        saveChat();
      }
    } else {
      answer.textContent = "خطأ: " + err.message;
    }
  } finally {
    send.disabled = false;
    stopBtn.hidden = true;
    controller = null;
  }
}

send.addEventListener("click", ask);
stopBtn.addEventListener("click", () => controller && controller.abort());
document.getElementById("clear").addEventListener("click", () => {
  log.innerHTML = "";
  chatLog.length = 0;
  try {
    localStorage.removeItem(STORE);
  } catch (e) {}
  document.getElementById("hint").textContent = "اتمسح. اسأل من جديد.";
});
q.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    ask();
  }
});
document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    q.value = chip.dataset.fill;
    q.focus();
    try {
      q.setSelectionRange(q.value.length, q.value.length);
    } catch (e) {}
  });
});
restoreChat();
</script></body></html>`;
}

/* ----------------------------------------------------------------- guide */

function guidePage(env, origin) {
  const base = origin + "/v1";
  const locked = !!env.GATEWAY_TOKEN;
  const keySample = locked ? "حط-المفتاح-هنا" : "gamal";
  const curl =
    "curl " + base + "/chat/completions \\\n" +
    '  -H "content-type: application/json" \\\n' +
    (locked ? '  -H "authorization: Bearer ' + keySample + '" \\\n' : "") +
    "  -d '{\"model\":\"auto\",\"messages\":[{\"role\":\"user\",\"content\":\"رد بكلمة واحدة بس: تمام\"}]}'";


  return `<!doctype html>
<html lang="ar" dir="rtl"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>دليل التركيب — بوابة الكود</title>
<meta name="description" content="إزاي توصّل أي محرر كود ببوابة الكود في 4 خطوات">
<style>
:root{--bg:#0b0f14;--card:#131a23;--card2:#0f151d;--line:#222c38;--fg:#e6edf3;--dim:#8b98a5;--acc:#f0b429;--ok:#3fb950}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;line-height:1.85}
main{max-width:820px;margin:0 auto;padding:34px 20px 70px}
h1{font-size:26px;margin:0 0 6px}
h1 span{color:var(--acc)}
.sub{color:var(--dim);margin:0 0 26px;font-size:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px 22px 18px;margin:0 0 16px}
.step{display:flex;gap:12px;align-items:flex-start;margin:0 0 6px}
.num{flex:0 0 30px;height:30px;border-radius:50%;background:var(--acc);color:#0b0f14;font-weight:800;display:flex;align-items:center;justify-content:center;font-size:14px}
h2{font-size:17px;margin:2px 0 10px}
p,li{font-size:14.5px}
ul,ol{padding-inline-start:22px;margin:8px 0}
a{color:var(--acc)}
code{background:#0a0e13;border:1px solid var(--line);border-radius:6px;padding:1px 6px;font-size:13px;unicode-bidi:isolate;direction:ltr;display:inline;overflow-wrap:anywhere;vertical-align:bottom}
pre{background:#0a0e13;border:1px solid var(--line);border-radius:10px;padding:14px;overflow:auto;font-size:13px;margin:10px 0;direction:ltr;text-align:left}
pre code{border:0;padding:0;background:none;display:block;white-space:pre}
table{width:100%;border-collapse:collapse;margin:8px 0;font-size:14px;table-layout:fixed}
td:first-child,th:first-child{width:34%}
th,td{text-align:start;padding:10px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--dim);font-weight:600;font-size:12.5px}
.tag{display:inline-block;background:rgba(63,185,80,.12);color:var(--ok);border:1px solid rgba(63,185,80,.35);border-radius:999px;padding:1px 10px;font-size:12px;margin-inline-start:6px}
.note{color:var(--dim);font-size:13px;margin-top:8px}
h3{font-size:15px;margin:16px 0 2px;color:var(--fg)}
h3:first-of-type{margin-top:6px}
.mini{font-size:14px;margin:2px 0 6px}
.mini li{margin:2px 0}
code.url{display:block;margin-top:4px;padding:6px 9px;word-break:break-all;white-space:normal;direction:ltr;text-align:left}
footer{color:var(--dim);font-size:12.5px;text-align:center;margin-top:26px}
.back{display:inline-block;margin-bottom:18px;color:var(--dim);text-decoration:none;font-size:13.5px}
.back:hover{color:var(--fg)}
</style></head><body><main>
<a class="back" href="/">→ رجوع للبوابة</a>
<h1>دليل التركيب <span>في 4 خطوات</span></h1>
<p class="sub">توصّل أي محرر كود بالبوابة. مش محتاج تسطّب حاجة على جهازك غير المحرر نفسه.</p>

<div class="card">
<div class="step"><div class="num">1</div><h2>اتأكد إن البوابة شغالة</h2></div>
<p>افتح <a href="/">الصفحة الرئيسية</a> واسأل الشات أي حاجة. لو ردّ، البوابة والمزوّد تمام ومعاك موديل مجاني شغّال. لو ماردّش، متكملش الخطوات دي وروح لآخر الصفحة.</p>
</div>

<div class="card">
<div class="step"><div class="num">2</div><h2>خد القيمتين دول</h2></div>
<table>
<tr><th>الخانة</th><th>القيمة</th></tr>
<tr><td colspan="2"><b>Base URL</b><br><code class="url">${esc(base)}</code></td></tr>
<tr><td><b>API Key</b></td><td>${locked ? "المفتاح بتاع البوابة — من غير مسافات زيادة" : "أي كلمة، مثلاً <code>gamal</code> — البوابة مش بتدقق عليها"}</td></tr>
<tr><td><b>Model</b></td><td><code>auto</code> — أو اسم موديل معيّن لو عايز</td></tr>
</table>
<p class="note">${locked ? "البوابة مقفولة بمفتاح واحد. من غيره كل طلب بيرجع 401، فحطه في خانة الـ API Key في المحرر بالظبط زي ما هو." : "لو صاحب البوابة فعّل <code>GATEWAY_TOKEN</code>، حط قيمته في خانة الـ API Key بدل أي كلمة."}</p>
</div>

<div class="card">
<div class="step"><div class="num">3</div><h2>حطهم في محررك</h2></div>
<h3>OpenCode (من الطرفية)</h3>
<pre><code>export OPENAI_BASE_URL="${esc(base)}"
export OPENAI_API_KEY="${esc(keySample)}"
opencode --model openai/auto</code></pre>

<h3>Cline / Continue / Roo (إضافات VS Code)</h3>
<ul class="mini"><li><code>Provider: OpenAI Compatible</code></li><li>Base URL و API Key زي خطوة 2</li><li><code>Model: auto</code></li></ul>

<h3>Claude Code</h3>
<pre><code>export ANTHROPIC_BASE_URL="${esc(origin)}"
export ANTHROPIC_AUTH_TOKEN="${esc(keySample)}"
claude</code></pre>

<h3>أي أداة بتتكلم OpenAI</h3>
<p class="mini">حط الـ Base URL والـ API Key من خطوة 2، والموديل <code>auto</code>. خلاص.</p>

<p class="note">نفس الأوامر موجودة كمان في تبويبات <a href="/">الصفحة الرئيسية</a> بأزرار نسخ.</p>
</div>

<div class="card">
<div class="step"><div class="num">4</div><h2>جرّب أول طلب</h2></div>
<p>الصق ده في الطرفية. لو رجع كلام، يبقى كل حاجة متوصّلة صح:</p>
<pre><code>${esc(curl)}</code></pre>
<p>وده رد حقيقي من البوابة على نفس الأمر بالظبط <span class="tag">اتجرّب فعلًا</span></p>
<pre><code>{
  "model": "auto",
  "choices": [
    { "message": { "role": "assistant", "content": "تمام" }, "finish_reason": "stop" }
  ],
  "usage": { "prompt_tokens": 74, "completion_tokens": 63, "total_tokens": 137 },
  "gateway": { "provider": "workersai", "model": "@cf/openai/gpt-oss-120b" }
}</code></pre>
<p class="note">الهيدر <code>x-gateway-model</code> في الرد بيقولك الموديل اللي رد فعلاً.</p>
</div>

<div class="card">
<h2>إيه المجاني، وإيه حدوده، وإيه اللي لسه مش متأكد منه</h2>
<h3>مجاني بالكامل</h3>
<ul class="mini">
<li>Cloudflare Workers على الخطة المجانية: <b>100,000 طلب</b> في اليوم، و10ms وقت معالج للطلب (الوقت اللي بتستنى فيه الشبكة مش محسوب).</li>
<li>Workers AI: <b>10,000 Neurons</b> في اليوم، بتترجع 00:00 UTC — تقريبًا 300 ألف توكن سؤال أو 145 ألف توكن رد على <code>gpt-oss-120b</code>.</li>
<li>مفيش كارت، مفيش اشتراك، مفيش تسجيل دخول.</li>
</ul>
<h3>حدود لازم تعرفها</h3>
<ul class="mini">
<li>الحد اليومي واحد للحساب كله، مش لكل محرر: لو خلص، خلص للكل.</li>
<li>الموديل المجاني أضعف من المدفوع في المهام الطويلة، وممكن يبطّأ وقت الزحمة.</li>
<li>لو الحصة خلصت، البوابة بترجع خطأ واضح، وترجع تشتغل بعد نص الليل UTC.</li>
<li>البوابة مفتوحة لأي حد يعرف الرابط — مفيش مفتاح مفعّل دلوقتي.</li>
</ul>
<h3>لسه مش متأكد منه</h3>
<ul class="mini">
<li>المحرر نفسه (Cline / Continue / OpenCode / Claude Code) مش مجرّب من جهاز. اللي اتجرّب على النسخة الحية هو نفس الطلبات اللي المحررات بتبعتها (بث، أدوات، صيغة Anthropic) من الطرفية وبمكتبة <code>openai</code> الرسمية.</li>
<li>استدعاء الأدوات بيرجع <code>tool_calls</code> صح في الطلب العادي وفي البث، بس الموديل المجاني مش دقيق في اختيار الأداة زي المدفوع.</li>
<li>Gemini و Groq و OpenRouter مدعومين في الكود، بس مفيش مفتاح متحط على النسخة الحية، فمجرّبينش خالص.</li>
<li>السلوك عند الوصول لحد النيورونز اليومي نفسه مش متشوف.</li>
</ul>
</div>

<div class="card">
<h2>لو حصلت مشكلة</h2>
<ul>
<li><b>401:</b> البوابة متقفلة بـ <code>GATEWAY_TOKEN</code>، وحط قيمته في خانة الـ API Key.</li>
<li><b>429 أو 503:</b> الحد المجاني خلص أو المزوّد مشغول. استنى شوية أو جرّب موديل تاني.</li>
<li><b>المحرر بيقول الموديل مش موجود:</b> اكتب <code>auto</code> في خانة الموديل، البوابة بتحوّل أي اسم موديل للمتاح.</li>
<li><b>الصفحة نفسها مفتوحة:</b> شوف <a href="/health">/health</a> — لو <code>ok: true</code> يبقى المشكلة في إعدادات المحرر مش في البوابة.</li>
</ul>
</div>

<footer>© جمال أيمن — MIT · نسخة ${VERSION}</footer>
</main></body></html>`;
}

/* ---------------------------------------------------------------- fetch */

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (path === "/" && req.method === "GET") {
      return new Response(page(env, url.origin), {
        headers: headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }),
      });
    }

    if (path === "/guide" || path === "/دليل") {
      return new Response(guidePage(env, url.origin), {
        headers: headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }),
      });
    }

    if (path === "/health") {
      return json({ ok: true, version: VERSION, providers: available(env) });
    }

    if (path === "/v1/models" || path === "/models") {
      if (!authorized(req, env)) return fail(401, "unauthorized", "المفتاح غلط أو ناقص.");
      return json(modelsList(env));
    }

    if (path === "/v1/chat/completions" || path === "/chat/completions") {
      if (!authorized(req, env)) return fail(401, "unauthorized", "المفتاح غلط أو ناقص.");
      if (req.method !== "POST") return fail(405, "method_not_allowed", "استخدم POST.");
      return handleChat(req, env);
    }

    if (path === "/v1/messages" || path === "/messages") {
      if (!authorized(req, env)) return fail(401, "unauthorized", "المفتاح غلط أو ناقص.");
      if (req.method !== "POST") return fail(405, "method_not_allowed", "استخدم POST.");
      return handleAnthropic(req, env);
    }

    if (path === "/v1/embeddings" || path === "/embeddings") {
      if (!authorized(req, env)) return fail(401, "unauthorized", "المفتاح غلط أو ناقص.");
      if (req.method !== "POST") return fail(405, "method_not_allowed", "استخدم POST.");
      return handleEmbeddings(req, env);
    }

    return fail(404, "not_found", "المسار مش موجود. جرّب /v1/chat/completions أو /v1/models.");
  },
};
