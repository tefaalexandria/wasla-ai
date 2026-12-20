# Wasla AI — وصلة

شات على شكل واتساب، في كل غرفة أكتر من موديل بيرد على رسايلك في نفس الوقت.

- الواجهة: HTML/CSS/JS بسيطة (مجلد `public/`).
- الخادم: Cloudflare Worker واحد (`src/index.js`) — API + توزيع الرسايل على الموديلات.
- التخزين: Cloudflare D1 (جدولين: `rooms` و`messages`).
- الموديلات: Workers AI (مجاني على خطة Workers Free).

## اللي شغال

- سياق كامل لكل موديل (آخر 40 رسالة في الغرفة، مع اسم صاحب كل رسالة).
- رد على رسالة معينة (quote) والردود التانية بتقرا السياق.
- كل موديل ليه لون ثابت في اسمه وفقاعته، ووضع ليلي.
- الموديلات بتشتغل بالتوازي، لكل واحد مهلة، ولو مردش بيتعمل له محاولة تانية تلقائيًا.
- رد الموديل بيتسجل "قيد الانتظار" الأول، فمفيش رد بيضيع لو الاتصال قطع.
- أي لينك في رسالتك بيتقرا محتواه قبل ما يتبعت للموديلات.
- كود الغرفة بيتقرا من سر (Secret) اسمه `ROOM_CODE`، مش مكتوب في الكود.

## التشغيل

```bash
npm i
npx wrangler d1 create wasla-db     # مرة واحدة، وحط الـ database_id في wrangler.toml
npx wrangler d1 execute wasla-db --remote --file schema.sql
printf '%s' 'YOUR-INVITE-CODE' | npx wrangler secret put ROOM_CODE
npx wrangler deploy
```

Live: https://wasla-ai.tefakingshot.workers.dev
