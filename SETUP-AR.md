# دليل سريع — بوابة الكود على موبايلك

البوابة شغالة دلوقتي على:

```
https://gamal-code-gateway.becky-assistant.workers.dev
```

افتح الرابط من أي متصفح: هتلاقي صفحة عربية فيها شات تجريبي شغّال، وتبويبات فيها أوامر جاهزة للنسخ لكل محرر، وحالة المزوّدين. اسأل الشات أي حاجة، لو ردّ يبقى كل حاجة تمام.

---

## 1) القيم اللي تحطها في أي محرر كود

| الخانة | القيمة |
|---|---|
| Base URL | `https://gamal-code-gateway.becky-assistant.workers.dev/v1` |
| API Key | أي كلمة، مثلاً `gamal` (لو مفعّلت `GATEWAY_TOKEN` حط قيمته) |
| Model | `auto` |

`auto` معناها: البوابة تختار أحسن موديل متاح عندك لوحدها. أي اسم موديل تاني (زي `gpt-4o`) هيشتغل برضه ويتحوّل تلقائي.

## 1.5) Claude Code

```bash
export ANTHROPIC_BASE_URL="https://gamal-code-gateway.becky-assistant.workers.dev"
export ANTHROPIC_AUTH_TOKEN="gamal"
claude
```

## 2) من الموبايل من غير أي تثبيت: GitHub Codespaces

1. افتح `github.com/codespaces` واعمل Codespace جديد (فيه ساعات مجانية كل شهر).
2. جوه المحرر افتح Terminal واكتب:

```bash
curl -fsSL https://opencode.ai/install | bash
export OPENAI_BASE_URL="https://gamal-code-gateway.becky-assistant.workers.dev/v1"
export OPENAI_API_KEY="gamal"
opencode --model openai/auto
```

3. خلاص، بتكلم الموديل من متصفح الموبايل.

## 3) أي إضافة في VS Code (Cline / Continue / Roo)

- Provider: **OpenAI Compatible**
- Base URL: اللي فوق (لازم ينتهي بـ `/v1`)
- API Key: أي كلمة
- Model: `auto`

## 4) تزوّد الجودة بمفتاح Gemini مجاني (اختياري بس يستاهل)

الموديل اللي شغال دلوقتي (GPT-OSS 120B من Cloudflare) مجاني بالكامل من غير أي مفتاح، بس حده 10,000 Neurons في اليوم. لو عايز موديل أقوى في البرمجة:

1. افتح `aistudio.google.com/apikey` واعمل مفتاح (مجاني، من غير كارت).
2. في لوحة Cloudflare: **Workers & Pages ← gamal-code-gateway ← Settings ← Variables and Secrets ← Add**
   - Name: `GEMINI_API_KEY`
   - Type: **Secret**
   - Value: المفتاح بتاعك
3. Save. من غير إعادة نشر. البوابة هتلاقي المفتاح وتبدأ تستخدم `gemini-3.8-flash` تلقائي.

> المفتاح ده مينفعش يتحفظ في الكود ولا في المستودع. لو حد طلب منك تحطه في الشات، متعملهاش.

نفس الطريقة تنفع لـ `GROQ_API_KEY` و`OPENROUTER_API_KEY`.

## 5) تقفل البوابة على نفسك (مستحسن)

البوابة دلوقتي مفتوحة لأي حد يعرف الرابط. عشان تقفلها:

**Settings ← Variables and Secrets ← Add** → Name: `GATEWAY_TOKEN`، Type: **Secret**، Value: أي كلمة تختارها.

بعدها أي محرر لازم يبعت نفس الكلمة في `API Key`.

## 6) حدود الاستخدام (بصراحة)

- Cloudflare Workers مجاني: 100,000 طلب في اليوم.
- Workers AI مجاني: 10,000 Neurons في اليوم (حوالي 145 ألف توكن رد أو 300 ألف توكن سؤال، حسب الموديل).
- الموديلات المجانية مش زي المدفوعة في الذكاء، وممكن تبطّأ وقت الزحمة.
- لو خلصت حصة اليوم، البوابة هترجع رسالة خطأ واضحة، وترجع تشتغل بعد نص الليل UTC.

## 7) لو حصلت مشكلة

- **401 unauthorized**: في `GATEWAY_TOKEN` مفعّل، ابعته في خانة API Key.
- **503 no_provider**: مفيش مزوّد مفعّل، راجع خطوة 4.
- **429 / 5xx**: البوابة بتجرّب المزوّد اللي بعده لوحدها، وترجع لموديل Cloudflare المجاني.

---

© جمال أيمن — MIT
