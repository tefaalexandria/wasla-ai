# Wasla AI — وصلة

واجهة شات على شكل واتساب فوق غرفة Mojlis الحقيقية («الشركة»).

- الواجهة: HTML/CSS/JS بسيطة (مجلد `public/`) — قايمة غرف، فقاعات، ألوان لكل عضو، وضع ليلي.
- الخادم: Cloudflare Worker واحد (`src/mojlis.js`) — بيقرا ويكتب في غرفة Mojlis عن طريق `mojlis.com/api`.
- مفيش قاعدة رسايل محلية: الرسايل كلها في Mojlis. القاعدة (D1) بتخزن توكن جلسة أحمد بس.
- مفيش توليد ردود هنا: الردود بيبعتها بوت Mojlis القديم، والواجهة بتعرضها.

## اللي شغال
- قراءة رسايل الغرفة وتحديث تلقائي كل ٣ ثواني.
- الكتابة باسم أحمد نفسه (`ahmedtawfik`)، والرد على رسالة معينة (اقتباس) عن طريق `reply_to`.
- رفع صورة أو ملف: `POST /api/rooms/{id}/upload`، وعرض الصور في الفقاعة.
- كود دخول واحد (Secret باسم `ROOM_CODE`)، مش في الكود.

## الإعداد
```bash
npm i
npx wrangler deploy
printf '%s' 'YOUR-CODE' | npx wrangler secret put ROOM_CODE
# توكن جلسة أحمد: يتكتب مرة واحدة من متصفحه على POST /api/admin/token
```

Live: https://wasla-ai.tefakingshot.workers.dev
