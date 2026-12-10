/**
 * بوابة الكود — an OpenAI-compatible gateway on Cloudflare Workers
 * © جمال أيمن — MIT
 *
 * Routes
 *   GET  /                     Arabic status page + built-in chat
 *   GET  /v1/models            model list
 *   POST /v1/chat/completions  chat (stream or json)
 *   GET  /health               tiny health check
 *
 * Providers (each one is optional, enabled by what the Worker has configured)
 *   workersai   env.AI binding                  no API key, Cloudflare free allocation
 *   gemini      env.GEMINI_API_KEY              Google AI Studio free tier
 *   groq        env.GROQ_API_KEY                Groq free tier
 *   openrouter  env.OPENROUTER_API_KEY          OpenRouter free models
 */

const VERSION = "1.1.0";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-max-age": "86400",
};

const WORKERS_AI_MODELS = [
  "@cf/openai/gpt-oss-120b",
  "@cf/openai/gpt-oss-20b",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/google/gemma-4-26b-a4b-it",
];

const GEMINI_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
];

const GROQ_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];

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

function json(data, status) {
  return new Response(JSON.stringify(data, null, 2), {
    status: status || 200,
    headers: headers({ "content-type": "application/json; charset=utf-8" }),
  });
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

function newId() {
  return "chatcmpl-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/* ------------------------------------------------------------------ auth */

function tokenFrom(req) {
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.replace(/^Bearer\s+/i, "").trim();
  return (
    bearer ||
    (req.headers.get("x-api-key") || "").trim() ||
    (req.headers.get("api-key") || "").trim()
  );
}

function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

function authorized(req, env) {
  if (!env.GATEWAY_TOKEN) return true; // open: the status page says so in Arabic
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

  // Unknown name (gpt-4o, claude-…, anything an editor sends by default):
  // use the first provider that is configured.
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

function convertWorkersAiStream(stream, model, id, created) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  let sentRole = false;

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
      sentRole = true;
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
        controller.enqueue(encoder.encode(chunk({}, "stop")));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      } catch (err) {
        controller.enqueue(
          encoder.encode("data: " + JSON.stringify({ error: { message: String(err && err.message ? err.message : err) } }) + "\n\n")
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

  let result;
  try {
    result = await env.AI.run(model, input);
  } catch (err) {
    const message = String((err && err.message) || err);
    // Some Workers AI models reject tool definitions; retry once without them.
    if (input.tools) {
      const retry = Object.assign({}, input);
      delete retry.tools;
      try {
        result = await env.AI.run(model, retry);
      } catch (err2) {
        return fail(502, "upstream_error", "Cloudflare Workers AI: " + String((err2 && err2.message) || err2));
      }
    } else {
      return fail(502, "upstream_error", "Cloudflare Workers AI: " + message);
    }
  }

  if (stream && result instanceof ReadableStream) {
    return new Response(convertWorkersAiStream(result, requestedModel || model, id, created), {
      headers: sseHeaders(),
    });
  }

  let text = "";
  if (typeof result === "string") text = result;
  else if (result && result.response != null) text = String(result.response);
  else if (result && result.choices && result.choices[0] && result.choices[0].message) {
    const m = result.choices[0].message;
    text = typeof m.content === "string" ? m.content : "";
    if (!text && typeof m.reasoning === "string") text = m.reasoning;
    if (Array.isArray(m.tool_calls)) result.tool_calls = m.tool_calls;
  } else if (result && typeof result.text === "string") text = result.text;
  const message = { role: "assistant", content: text };
  if (result && Array.isArray(result.tool_calls) && result.tool_calls.length) {
    message.tool_calls = result.tool_calls;
    message.content = text || null;
  }

  const payload = {
    id,
    object: "chat.completion",
    created,
    model: requestedModel || model,
    choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
  };
  if (result && result.usage) payload.usage = result.usage;
  return json(payload);
}

/* ------------------------------------------------------- upstream proxy */

async function callUpstream(provider, body, env, requestedModel) {
  const key =
    provider === "gemini" ? env.GEMINI_API_KEY : provider === "groq" ? env.GROQ_API_KEY : env.OPENROUTER_API_KEY;

  const payload = Object.assign({}, body, { model: body.model });
  const init = {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + key,
    },
    body: JSON.stringify(payload),
  };
  if (provider === "openrouter") {
    init.headers["http-referer"] = "https://github.com/gamal215/gamal-code-gateway";
    init.headers["x-title"] = "بوابة الكود";
  }
  return fetch(ENDPOINTS[provider], init);
}

async function proxiedChat(provider, body, env, requestedModel) {
  const res = await callUpstream(provider, body, env, requestedModel);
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
    return new Response(res.body, { headers: sseHeaders() });
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return fail(502, "bad_upstream", provider + " returned a non-JSON response");
  }
  if (data && data.object === "chat.completion") {
    data.model = requestedModel || data.model;
  }
  return json(data);
}

/* --------------------------------------------------------------- routes */

async function handleChat(req, env) {
  let body;
  try {
    body = await req.json();
  } catch (e) {
    return fail(400, "invalid_json", "الطلب لازم يكون JSON صحيح.");
  }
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

  if (target.provider === "workersai") {
    return workersAiChat(body, env, requestedModel);
  }

  // Gemini / Groq / OpenRouter: try in order, so a 429 or 5xx moves to the next
  // configured provider instead of failing the editor.
  const order = [target.provider].concat(
    target.fallbackChain ? chainFor(env).filter((p) => p !== target.provider && p !== "workersai") : []
  );
  let lastError = null;
  for (const provider of order) {
    const model = provider === target.provider ? target.model : DEFAULTS[provider];
    const attempt = Object.assign({}, body, { model });
    try {
      return await proxiedChat(provider, attempt, env, requestedModel);
    } catch (err) {
      lastError = err;
      const retryable = !err.status || err.status === 429 || err.status >= 500;
      if (!retryable || order.indexOf(provider) === order.length - 1) break;
    }
  }
  // Last resort: the free Workers AI model needs no key at all.
  if (env.AI && target.provider !== "workersai") {
    try {
      return await workersAiChat(Object.assign({}, body, { model: DEFAULTS.workersai }), env, requestedModel);
    } catch (e) {}
  }
  return fail(
    502,
    "upstream_error",
    (lastError && lastError.message) || "فشل الاتصال بالمزوّد. جرّب تاني بعد شوية."
  );
}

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
  add("auto", "gateway");
  return { object: "list", data };
}

/* ------------------------------------------------------------------ page */

function page(env) {
  const have = available(env);
  const rows = [
    ["Cloudflare Workers AI", "workersai", "مجاني من غير أي مفتاح (10,000 Neurons في اليوم)"],
    ["Google Gemini", "gemini", "مفتاح من Google AI Studio — طبقة مجانية"],
    ["Groq", "groq", "مفتاح من console.groq.com — طبقة مجانية"],
    ["OpenRouter", "openrouter", "مفتاح من openrouter.ai — موديلات مجانية"],
  ]
    .map((row) => {
      const on = have.indexOf(row[1]) >= 0;
      return (
        '<li class="' +
        (on ? "on" : "off") +
        '"><b>' +
        row[0] +
        "</b><span>" +
        row[2] +
        '</span><em>' +
        (on ? "شغّال" : "مش مفعّل") +
        "</em></li>"
      );
    })
    .join("");

  const modelList = modelsList(env)
    .data.map((m) => "<code>" + m.id + "</code>")
    .join(" ");

  const authNote = env.GATEWAY_TOKEN
    ? '<p class="ok">البوابة مقفولة بمفتاح <code>GATEWAY_TOKEN</code>، وكل طلب لازم يبعته في <code>Authorization: Bearer</code>.</p>'
    : '<p class="warn">البوابة مفتوحة لأي حد يعرف الرابط. لو عايز تقفلها: Settings ← Variables and Secrets ← ضيف <code>GATEWAY_TOKEN</code> بأي كلمة تختارها، وبعدها حط نفس الكلمة في المحرر.</p>';

  return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>بوابة الكود — جمال أيمن</title>
<style>
:root{--bg:#0d1117;--card:#161b22;--line:#232b36;--fg:#e6edf3;--dim:#8b949e;--acc:#f0b429}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.7 system-ui,"Segoe UI",Tahoma,sans-serif}
main{max-width:820px;margin:0 auto;padding:24px 18px 60px}
h1{font-size:24px;margin:0 0 4px}h1 span{color:var(--acc)}
p.sub{color:var(--dim);margin:0 0 22px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin:0 0 16px}
h2{font-size:16px;margin:0 0 12px;color:var(--acc)}
ul.prov{list-style:none;margin:0;padding:0}
ul.prov li{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;padding:8px 0;border-bottom:1px solid var(--line)}
ul.prov li:last-child{border:0}ul.prov span{color:var(--dim);flex:1 1 200px}
ul.prov em{font-style:normal;font-size:12px;padding:2px 8px;border-radius:99px}
li.on em{background:#16351f;color:#3fb950}li.off em{background:#2d1a1a;color:#f85149}
code{background:#0b0f14;border:1px solid var(--line);border-radius:6px;padding:1px 6px;font-size:13px;word-break:break-all}
.ok{color:#3fb950;margin:0}.warn{color:var(--acc);margin:0}
pre{background:#0b0f14;border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;font-size:13px}
#log{min-height:80px;max-height:340px;overflow:auto;background:#0b0f14;border:1px solid var(--line);border-radius:8px;padding:12px;white-space:pre-wrap}
#log .u{color:var(--acc)}#log .a{color:#79c0ff}
form{display:flex;gap:8px;margin-top:10px}
input[type=text]{flex:1;background:#0b0f14;border:1px solid var(--line);border-radius:8px;color:var(--fg);padding:10px}
button{background:var(--acc);color:#0d1117;border:0;border-radius:8px;padding:10px 16px;font-weight:700;cursor:pointer}
button:disabled{opacity:.5}
footer{color:var(--dim);font-size:12px;text-align:center;margin-top:26px}
</style></head><body><main>
<h1>بوابة <span>الكود</span></h1>
<p class="sub">موديل ذكاء اصطناعي مجاني في أي محرر كود — نسخة ${VERSION}</p>

<div class="card"><h2>المزوّدون</h2><ul class="prov">${rows}</ul>${authNote}</div>

<div class="card"><h2>العنوان اللي تحطه في المحرر</h2>
<p>Base URL:</p><pre id="base"></pre>
<p>API Key: أي كلمة (أو قيمة <code>GATEWAY_TOKEN</code> لو مفعّلة)</p>
<p>الموديلات المتاحة:</p><p>${modelList}</p></div>

<div class="card"><h2>جرّب من هنا</h2>
<div id="log">اكتب سؤال وهتلاقي الرد بيتكتب لوحده.</div>
<form id="f"><input id="q" type="text" placeholder="مثال: اكتب دالة بايثون تحسب الأعداد الأولية" autocomplete="off"><button id="b">ابعت</button></form>
</div>

<footer>© جمال أيمن — MIT</footer>
</main>
<script>
const base = location.origin + "/v1";
document.getElementById("base").textContent = base;
const log = document.getElementById("log"), q = document.getElementById("q"), b = document.getElementById("b");
const token = ${JSON.stringify(env.GATEWAY_TOKEN ? "GATEWAY_TOKEN" : "")};
function line(cls, text){ const d = document.createElement("div"); d.className = cls; d.textContent = text; log.appendChild(d); log.scrollTop = log.scrollHeight; return d; }
document.getElementById("f").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = q.value.trim(); if (!text) return;
  q.value = ""; b.disabled = true;
  line("u", "أنت: " + text);
  const answer = line("a", "…");
  try {
    const headers = { "content-type": "application/json" };
    const key = localStorage.getItem("gw-token");
    if (key) headers.authorization = "Bearer " + key;
    else if (token) headers.authorization = "Bearer " + (prompt("مفتاح البوابة (GATEWAY_TOKEN):") || "");
    const res = await fetch("/v1/chat/completions", { method: "POST", headers,
      body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: text }] }) });
    if (!res.ok || !res.body) { answer.textContent = "خطأ: " + (await res.text()); return; }
    const reader = res.body.getReader(); const dec = new TextDecoder(); let out = ""; let buf = "";
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split("\\n\\n"); buf = parts.pop();
      for (const part of parts) {
        const row = part.trim(); if (!row.startsWith("data:")) continue;
        const payload = row.slice(5).trim(); if (payload === "[DONE]") continue;
        try { const j = JSON.parse(payload); const d = j.choices && j.choices[0] && j.choices[0].delta;
          if (d && d.content) { out += d.content; answer.textContent = "الموديل: " + out; } } catch (err) {}
      }
    }
    if (!out) answer.textContent = "الموديل مرجّعش نص.";
  } catch (err) { answer.textContent = "خطأ: " + err.message; }
  finally { b.disabled = false; }
});
</script></body></html>`;
}

/* ---------------------------------------------------------------- fetch */

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (path === "/" && req.method === "GET") {
      return new Response(page(env), {
        headers: headers({ "content-type": "text/html; charset=utf-8" }),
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

    return fail(404, "not_found", "المسار مش موجود. جرّب /v1/chat/completions أو /v1/models.");
  },
};
