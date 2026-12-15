# بوابة الكود — gamal-code-gateway

بوابة مفتوحة المصدر تشغّل **موديل ذكاء اصطناعي مجاني داخل أي محرر كود**، من غير حساب تليجرام ولا تشغيل على كمبيوتر. البوابة شغّالة على Cloudflare Workers (الخطة المجانية) وبتتكلم لغة OpenAI، فأي محرر أو أداة بتقبل `OpenAI API` تقدر تستخدمها.

**© جمال أيمن — جميع الحقوق محفوظة**

---

## إيه اللي بتعمله

```
محرر الكود  →  https://gamal-code-gateway.becky-assistant.workers.dev/v1  →  البوابة  →  المزوّد المجاني
```

- `GET /v1/models` — قائمة الموديلات المتاحة.
- `POST /v1/chat/completions` — محادثة كاملة، مع `stream: true` للبث المباشر، و`tools` / `tool_choice` لاستدعاء الأدوات.
- `POST /v1/messages` — نفس المحادثة بس بشكل Anthropic، عشان **Claude Code** وأي أداة بتكلم Anthropic تشتغل على البوابة من غير ما تعدّل حاجة.
- `POST /v1/embeddings` — تمثيلات نصية من `@cf/baai/bge-m3` (1024 بُعد) مجانًا على Workers AI.
- `GET /` — صفحة عربية فيها شات تجريبي من المتصفح، وتبويبات نسخ-ولصق لكل محرر، وحالة المزوّدين.
- `GET /guide` — صفحة عربية بتشرح توصيل أي محرر بالبوابة في 4 خطوات، بمثال شغّال ورد حقيقي.
- `GET /health` — فحص سريع.

الصفحة فيها شات شغّال جوّه المتصفح: بيكتب الرد حرف بحرف، بيعرض كود بألوان وزر نسخ، وفيه زرار وقف. الشات بيفضل فاكر المحادثة، فتقدر تسأل «اسمي إيه؟» بعد ما تقول اسمك وهو يجاوب. والمحادثة بتتحفظ في متصفحك، فلو قفلت الصفحة ورجعت تكمل من نفس المكان. وتحت كل رد مكتوب الموديل اللي رد فعلاً والوقت اللي خده. جرّبه قبل ما تركّب أي حاجة — لو ردّ يبقى البوابة والمفاتيح تمام.

### إزاي تعرف مين ردّ فعلاً

كل رد بيرجع هيدرين: `x-gateway-model` (اسم الموديل اللي رد) و`x-gateway-provider` (المزوّد)، وفي الـ JSON فيه `gateway: { provider, model }`. ولو موديل وقع أو رجّع خطأ، البوابة بتجرّب موديل تاني على نفس المزوّد تلقائي قبل ما ترجع خطأ.

أي اسم موديل بيبعته المحرر (زي `gpt-4o` أو `claude-3-5-sonnet`) البوابة بتحوّله تلقائي للموديل المجاني المتاح، فمش محتاج تظبّط أسماء.

## المزوّدون المجانيون

| المزوّد | مفتاح؟ | الطبقة المجانية | ملاحظات |
|---|---|---|---|
| **Cloudflare Workers AI** | لأ | 10,000 Neurons في اليوم | شغّال من أول لحظة. `@cf/openai/gpt-oss-120b` بياخد حوالي 31818 Neurons لكل مليون توكن دخل و68182 لكل مليون خرج، يعني في حدود ~300 ألف توكن دخل أو ~145 ألف توكن خرج في اليوم. |
| **Google Gemini** | أيوة (مجاني من AI Studio) | `gemini-3.8-flash` وغيره مجانًا على Free tier | الأقوى في البرمجة، وبيدعم tool calling. الحدود بتتشاف في AI Studio وبتتغير. |
| **Groq** | أيوة | مثلاً `openai/gpt-oss-120b`: 30 طلب/دقيقة، 1000 طلب/يوم، 8K توكن/دقيقة | سريع جدًا، بس حد التوكن في الدقيقة صغير، فمش مناسب لملفات كبيرة. |
| **OpenRouter** | أيوة | موديلات `:free` بحد طلبات يومي | مفيد كخطة أخيرة. |

> **ملحوظة أمانة:** GitHub Models اتقفل خالص في 30 يوليو 2026، فمش موجود في القائمة. الأرقام فوق متأخدة من صفحات التسعير والحدود الرسمية لكل مزوّد (ديسمبر 2026) وبتتغير مع الوقت.

البوابة بتجرّب المزوّد اللي له مفتاح، ولو رجّع `429` أو خطأ سيرفر بتنتقل للي بعده، وفي الآخر بترجع لموديل Workers AI المجاني اللي مش محتاج أي مفتاح.

## النشر

### 1) من لوحة Cloudflare (من غير أي أدوات على جهازك)

1. Workers & Pages ← Create ← Worker، وسمّيه `gamal-code-gateway`.
2. Deploy، وبعدها Edit code، وامسح الكود الافتراضي والصق محتوى `src/index.js`.
3. Settings ← Bindings ← Add ← **Workers AI**، واسم المتغير `AI`.
4. Deploy تاني. خلاص، العنوان بقى `https://gamal-code-gateway.becky-assistant.workers.dev`.

### 2) من الطرفية

```bash
npm install
npx wrangler login
npx wrangler deploy
```

`wrangler.toml` فيه binding الـ Workers AI جاهز.

### 3) من GitHub

اربط المستودع بـ Workers Builds، وخلّي أمر النشر `npx wrangler deploy`. أي push بينشر نسخة جديدة.

## المفاتيح (اختياري بس بيرفع الجودة)

كل المفاتيح أسرار: متحطهاش في الكود ولا في المستودع. في لوحة Cloudflare:

**Worker ← Settings ← Variables and Secrets ← Add**

| الاسم | النوع | إيه هو |
|---|---|---|
| `GEMINI_API_KEY` | Secret | مفتاح من [Google AI Studio](https://aistudio.google.com/apikey) |
| `GROQ_API_KEY` | Secret | مفتاح من [console.groq.com](https://console.groq.com/keys) |
| `OPENROUTER_API_KEY` | Secret | مفتاح من [openrouter.ai](https://openrouter.ai/keys) |
| `GATEWAY_TOKEN` | Secret | كلمة تختارها انت (دلوقتي مفعّلة). أي طلب لازم يبعتها في `Authorization: Bearer` أو `x-api-key` |
| `DEFAULT_MODEL` | Text | اختياري، زي `gemini-3.8-flash` |

بعد إضافة أي مفتاح، أعد النشر (أو بس احفظ، الـ secrets بتشتغل فورًا).

## توصيل المحرر

القيم اللي بتتحط في أي محرر أو أداة بتدعم OpenAI:

```
Base URL : https://gamal-code-gateway.becky-assistant.workers.dev/v1
API Key  : المفتاح بتاع البوابة (GATEWAY_TOKEN)
Model    : auto   (أو gemini-3.8-flash، أو @cf/openai/gpt-oss-120b)
```

### OpenCode

```bash
export OPENAI_BASE_URL="https://gamal-code-gateway.becky-assistant.workers.dev/v1"
export OPENAI_API_KEY="any"
opencode --model openai/auto
```

### Cline / Continue / أي إضافة VS Code

اختار Provider = **OpenAI Compatible**، وحط الـ Base URL والـ API Key فوق، واسم الموديل `auto`.

### Claude Code (بشكل Anthropic)

```bash
export ANTHROPIC_BASE_URL="https://gamal-code-gateway.becky-assistant.workers.dev"
export ANTHROPIC_AUTH_TOKEN="any"
claude
```

البوابة بتفهم شكل Anthropic على `/v1/messages` وبتحوّله للمزوّد المجاني، وبتدعم البث واستدعاء الأدوات.

### استدعاء الأدوات (tool calling)

```bash
curl https://gamal-code-gateway.becky-assistant.workers.dev/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"الجو في القاهرة؟"}],"tools":[{"type":"function","function":{"name":"get_weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}]}'
```

الرد بيرجع `finish_reason: "tool_calls"` وفيه `tool_calls` بالشكل اللي OpenAI بتوقعه، فمحررات زي Cline وOpenCode تشتغل بيه.

### التمثيلات النصية (embeddings)

```bash
curl https://gamal-code-gateway.becky-assistant.workers.dev/v1/embeddings \
  -H "content-type: application/json" \
  -d '{"model":"bge-m3","input":["بوابة الكود","code gateway"]}'
```

### تجربة سريعة من الطرفية

```bash
curl https://gamal-code-gateway.becky-assistant.workers.dev/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"اكتب دالة بايثون للعوامل الأولية"}]}'
```

## الخصوصية والحدود

- **المحادثة بتتحفظ في متصفحك انت بس** (في `localStorage` بتاع نفس الموقع). مش بتتحفظ على السيرفر، ومش بتتنقل بين الأجهزة ولا بين متصفحات مختلفة، وبتتمسح لو مسحت بيانات الموقع أو استخدمت تصفح خاص.
- **كل دور بيتبعت للمزوّد ومعاه آخر 12 رسالة**، يعني السياق بيتبعت لـ Workers AI (أو أي مزوّد مفعّل) مع كل طلب، مش الرسالة الأخيرة بس.
- **مفيش حسابات ولا تسجيل دخول** على الصفحة، فمفيش sign-out. مفتاح `GATEWAY_TOKEN` (لو فعّلته) بيتحفظ برضه في متصفحك في نفس التخزين.
- **البوابة مقفولة بمفتاح** `GATEWAY_TOKEN` (سر في إعدادات الـ Worker). المفتاح بيتكتب في خانة الـ API Key في المحرر، وفي خانة "مفتاح البوابة" في الصفحة. الصفحة نفسها و`/health` مفتوحين للقراءة.

## الاختبارات

```bash
npm test
```

اختبارات محلية من غير شبكة: التوجيه، البث، المصادقة، الأخطاء، استدعاء الأدوات، `/v1/messages` (كامل وبث)، `/v1/embeddings`، وصفحة الـ HTML. `npm test` بيشغّل الملفين: 30 + 39 اختبار.

## الحدود الحقيقية

- خطة Workers المجانية: 100,000 طلب في اليوم، و10ms وقت معالج لكل طلب (الوقت اللي بتستناه الشبكة مش محسوب).
- Workers AI: 10,000 Neurons في اليوم. لو خلصت، البوابة بترجع خطأ واضح لحد ما يتجدد بكرة.
- بعض موديلات Workers AI مش بتدعم tool calling زي ما المحررات بتحب؛ Gemini هو الأفضل للشغل اللي محتاج أدوات.
- البوابة بتجرّب لحد 3 موديلات من Workers AI لو الأول وقع، بس الحد اليومي (Neurons) واحد للحساب كله، فلو خلص مش هيفرق.
- البوابة مش بتخزّن أي محادثة ولا أي مفتاح في الكود.

## الترخيص

جميع الحقوق محفوظة — شوف [LICENSE](LICENSE). © جمال أيمن ٢٠٢٦.

---

## English (short)

An OpenAI-compatible gateway on Cloudflare Workers that puts a free AI model inside any code editor — no Telegram account automation, no computer needed.

- Providers: Workers AI (no key, free daily allocation), Google Gemini free tier, Groq, OpenRouter. Keys are Worker secrets, never in the repo.
- Endpoints: `GET /v1/models`, `POST /v1/chat/completions` (streaming + tools), `POST /v1/messages` (Anthropic shape, for Claude Code), `POST /v1/embeddings` (bge-m3), `GET /` (Arabic page with a live multi-turn chat, copy-paste setups per editor, provider status), `GET /guide` (Arabic 4-step setup guide with a worked example), `GET /health`.
- Every response says who answered: `x-gateway-model` / `x-gateway-provider` headers plus a `gateway` block in the JSON body. Failed models fall through to the next one automatically.
- Tool calling is normalized to the OpenAI shape (`tool_calls`, `finish_reason: "tool_calls"`, streaming tool deltas) for every provider.
- Unknown model names fall back to the best configured provider, and `429`/`5xx` falls through to the next one.
- Deploy: dashboard paste, `wrangler deploy`, or GitHub Workers Builds.

All rights reserved © Gamal Ayman 2026.
