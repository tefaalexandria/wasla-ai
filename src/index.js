// Wasla AI — chat rooms with several free AI models, WhatsApp-style.
// Cloudflare Worker: static assets + JSON API + model fan-out on Workers AI.
//
// Secrets: ROOM_CODE (invite code, never in source)
// Bindings: DB (D1), AI (Workers AI), ASSETS

const MODELS = [
  {
    id: 'llama',
    name: 'Llama 3.3',
    short: 'L',
    color: '#1d9bf0',
    model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    max_tokens: 900,
    temperature: 0.6,
    persona: 'طريقتك عملية ومباشرة. بترد على النقطة اللي تهم من غير مقدمات ولا مجاملات، وبتحب الأمثلة الواقعية بالأرقام.',
  },
  {
    id: 'gptoss',
    name: 'GPT-OSS 120B',
    short: 'G',
    color: '#10a37f',
    model: '@cf/openai/gpt-oss-120b',
    max_tokens: 900,
    temperature: 0.5,
    persona: 'انت المحلل في الغرفة. بتحب ترتب الإجابة وتفصصها، وتنبه على أي خطر أو تفصيلة ناس كتير بتغفل عنها.',
  },
  {
    id: 'qwen',
    name: 'Qwen 3.8',
    short: 'Q',
    color: '#7c3aed',
    model: '@cf/qwen/qwen3.8-27b',
    max_tokens: 900,
    temperature: 0.6,
    persona: 'انت دقيق في الحسابات والقواعد. لو فيه رقم أو نسبة أو خطوة إجرائية، اكتبها بدقة وبيّن الطريقة.',
  },
  {
    id: 'mistral',
    name: 'Mistral Small',
    short: 'M',
    color: '#f97316',
    model: '@cf/mistralai/mistral-small-3.1-24b-instruct',
    max_tokens: 900,
    temperature: 0.7,
    persona: 'انت الأخف والأسرع في الغرفة. ردودك قصيرة وودودة، وبتحب تقول الخلاصة في أول سطر.',
  },
];

const MAX_TEXT = 4000;
const MAX_LINKS = 3;
const LINK_TIMEOUT_MS = 8000;
const LINK_TEXT_CAP = 2500;
const ATTEMPT_TIMEOUT_MS = [26000, 20000];
const HISTORY_LIMIT = 40;
const STALE_PENDING_MS = 150000;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }
    try {
      return await handleApi(request, url, env, ctx);
    } catch (err) {
      return json({ error: String((err && err.message) || err) }, 500);
    }
  },
};

// ---------- routing ----------

async function handleApi(request, url, env, ctx) {
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/login' && method === 'POST') {
    const body = await readJson(request);
    const ok = safeEqual(String(body.code || '').trim(), String(env.ROOM_CODE || ''));
    if (!ok) {
      await sleep(350);
      return json({ error: 'الكود غلط' }, 401);
    }
    return json({ ok: true, models: MODELS.map(publicModel) });
  }

  if (!codeOk(request, env)) return json({ error: 'محتاج كود الدخول' }, 401);

  if (path === '/api/rooms' && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT r.id, r.name, r.members, r.created_at,
              (SELECT body FROM messages m WHERE m.room_id = r.id AND m.body <> '' ORDER BY m.id DESC LIMIT 1) AS last_body,
              (SELECT author_name FROM messages m WHERE m.room_id = r.id AND m.body <> '' ORDER BY m.id DESC LIMIT 1) AS last_author,
              (SELECT created_at FROM messages m WHERE m.room_id = r.id AND m.body <> '' ORDER BY m.id DESC LIMIT 1) AS last_at,
              (SELECT count(*) FROM messages m WHERE m.room_id = r.id AND m.status = 'pending') AS pending
       FROM rooms r ORDER BY COALESCE((SELECT max(id) FROM messages m WHERE m.room_id = r.id), 0) DESC`
    ).all();
    return json({ rooms: (rows.results || []).map(shapeRoom), models: MODELS.map(publicModel) });
  }

  if (path === '/api/rooms' && method === 'POST') {
    const body = await readJson(request);
    const name = String(body.name || '').trim().slice(0, 60) || 'غرفة جديدة';
    const members = (Array.isArray(body.members) ? body.members : MODELS.map((m) => m.id))
      .filter((id) => MODELS.some((m) => m.id === id));
    if (!members.length) return json({ error: 'اختار موديل واحد على الأقل' }, 400);
    const id = 'room_' + randHex(6);
    const now = Date.now();
    await env.DB.prepare('INSERT INTO rooms (id, name, members, created_at) VALUES (?,?,?,?)')
      .bind(id, name, JSON.stringify(members), now).run();
    return json({ room: shapeRoom({ id, name, members: JSON.stringify(members), created_at: now }) });
  }

  let m = path.match(/^\/api\/rooms\/([^/]+)$/);
  if (m && method === 'GET') return getRoomFeed(env, m[1], Number(url.searchParams.get('after') || 0));

  m = path.match(/^\/api\/rooms\/([^/]+)\/messages$/);
  if (m && method === 'POST') {
    const body = await readJson(request);
    const text = String(body.text || '').trim().slice(0, MAX_TEXT);
    if (!text) return json({ error: 'الرسالة فاضية' }, 400);
    const replyTo = body.replyTo ? Number(body.replyTo) : null;
    const out = await sendMessage(env, ctx, m[1], text, replyTo);
    return json(out);
  }

  m = path.match(/^\/api\/messages\/(\d+)\/retry$/);
  if (m && method === 'POST') {
    const out = await retryMessage(env, ctx, Number(m[1]));
    return json(out);
  }

  m = path.match(/^\/api\/rooms\/([^/]+)\/members$/);
  if (m && method === 'POST') {
    const body = await readJson(request);
    const members = (Array.isArray(body.members) ? body.members : []).filter((id) => MODELS.some((x) => x.id === id));
    if (!members.length) return json({ error: 'اختار موديل واحد على الأقل' }, 400);
    await env.DB.prepare('UPDATE rooms SET members = ? WHERE id = ?').bind(JSON.stringify(members), m[1]).run();
    return json({ ok: true });
  }

  return json({ error: 'مش موجود' }, 404);
}

// ---------- rooms & messages ----------

function shapeRoom(r) {
  let members = [];
  try { members = JSON.parse(r.members || '[]'); } catch {}
  return {
    id: r.id,
    name: r.name,
    members,
    created_at: r.created_at,
    last_body: r.last_body || '',
    last_author: r.last_author || '',
    last_at: r.last_at || null,
    pending: r.pending || 0,
  };
}

async function getRoom(env, roomId) {
  const r = await env.DB.prepare('SELECT * FROM rooms WHERE id = ?').bind(roomId).first();
  return r || null;
}

async function getRoomFeed(env, roomId, after) {
  const room = await getRoom(env, roomId);
  if (!room) return json({ error: 'الغرفة مش موجودة' }, 404);
  await sweepStale(env, roomId);
  const q = after
    ? env.DB.prepare('SELECT * FROM messages WHERE room_id = ? AND id > ? ORDER BY id ASC LIMIT 300').bind(roomId, after)
    : env.DB.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY id ASC LIMIT 300').bind(roomId);
  const rows = await q.all();
  return json({ room: shapeRoom(room), messages: (rows.results || []).map(shapeMessage) });
}

function shapeMessage(r) {
  let links = [];
  try { links = r.links ? JSON.parse(r.links) : []; } catch {}
  return {
    id: r.id,
    room_id: r.room_id,
    author_id: r.author_id,
    author_name: r.author_name,
    kind: r.kind,
    body: r.body,
    reply_to: r.reply_to || null,
    status: r.status,
    error: r.error || null,
    links: links.map((l) => l.url),
    at: r.created_at,
  };
}

async function sweepStale(env, roomId) {
  const cut = Date.now() - STALE_PENDING_MS;
  await env.DB.prepare(
    "UPDATE messages SET status = 'failed', error = 'انتهت المهلة', updated_at = ? WHERE room_id = ? AND status = 'pending' AND updated_at < ?"
  ).bind(Date.now(), roomId, cut).run();
}

async function sendMessage(env, ctx, roomId, text, replyTo) {
  const room = await getRoom(env, roomId);
  if (!room) return { error: 'الغرفة مش موجودة' };
  let members = [];
  try { members = JSON.parse(room.members || '[]'); } catch {}

  const now = Date.now();
  const ins = await env.DB.prepare(
    "INSERT INTO messages (room_id, author_id, author_name, kind, body, reply_to, status, created_at, updated_at) VALUES (?,?,?,?,?,?, 'done', ?, ?)"
  ).bind(roomId, 'user', 'أحمد', 'user', text, replyTo, now, now).run();
  const userMsgId = ins.meta.last_row_id;

  const pend = [];
  for (const mid of members) {
    const model = MODELS.find((x) => x.id === mid);
    if (!model) continue;
    const r = await env.DB.prepare(
      "INSERT INTO messages (room_id, author_id, author_name, kind, body, reply_to, status, created_at, updated_at) VALUES (?,?,?,?,?,?, 'pending', ?, ?)"
    ).bind(roomId, model.id, model.name, 'model', '', userMsgId, now + 1, now + 1).run();
    pend.push({ model, msgId: r.meta.last_row_id });
  }

  ctx.waitUntil(runFanout(env, room, userMsgId, pend).catch(() => {}));
  return { ok: true, messageId: userMsgId, pending: pend.map((p) => p.msgId) };
}

async function retryMessage(env, ctx, msgId) {
  const row = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(msgId).first();
  if (!row || row.kind !== 'model') return { error: 'مش لاقي الرسالة' };
  const room = await getRoom(env, row.room_id);
  if (!room) return { error: 'الغرفة مش موجودة' };
  const model = MODELS.find((x) => x.id === row.author_id);
  if (!model) return { error: 'الموديل مش موجود' };
  await env.DB.prepare("UPDATE messages SET status = 'pending', error = NULL, updated_at = ? WHERE id = ?").bind(Date.now(), msgId).run();
  const target = row.reply_to || msgId;
  ctx.waitUntil(runFanout(env, room, target, [{ model, msgId }], true).catch(() => {}));
  return { ok: true };
}

// ---------- model fan-out ----------

async function runFanout(env, room, userMsgId, pend, isRetry = false) {
  const history = await loadHistory(env, room.id, userMsgId);
  const userMsg = history.find((x) => x.id === userMsgId) || null;
  if (!userMsg) return;

  let links = [];
  if (userMsg.links) {
    try { links = JSON.parse(userMsg.links); } catch {}
  }
  if (!links.length) {
    const urls = extractUrls(userMsg.body);
    if (urls.length) {
      links = await readLinks(urls);
      if (links.length) {
        await env.DB.prepare('UPDATE messages SET links = ? WHERE id = ?').bind(JSON.stringify(links), userMsg.id).run();
      }
    }
  }

  await Promise.allSettled(
    pend.map((p) => runOne(env, room, p.model, p.msgId, history, userMsg, links))
  );
}

async function loadHistory(env, roomId, uptoId) {
  const rows = await env.DB.prepare(
    "SELECT * FROM messages WHERE room_id = ? AND id <= ? AND status <> 'pending' AND (body <> '' OR kind = 'user') ORDER BY id DESC LIMIT ?"
  ).bind(roomId, uptoId, HISTORY_LIMIT).all();
  return (rows.results || []).reverse();
}

async function runOne(env, room, model, msgId, history, userMsg, links) {
  let lastErr = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const messages = buildMessages(room, model, history, userMsg, links);
      const text = await withTimeout(callModel(env, model, messages), ATTEMPT_TIMEOUT_MS[attempt] || 20000);
      const clean = String(text || '').trim();
      if (!clean) throw new Error('رد فاضي');
      await env.DB.prepare("UPDATE messages SET body = ?, status = 'done', error = NULL, updated_at = ? WHERE id = ?")
        .bind(clean, Date.now(), msgId).run();
      return;
    } catch (err) {
      lastErr = String((err && err.message) || err);
      if (attempt === 0) await sleep(600);
    }
  }
  await env.DB.prepare("UPDATE messages SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
    .bind(lastErr.slice(0, 200) || 'مردش', Date.now(), msgId).run();
}

function buildMessages(room, model, history, userMsg, links) {
  const memberNames = (JSON.parse(room.members || '[]'))
    .map((id) => (MODELS.find((m) => m.id === id) || {}).name)
    .filter(Boolean);

  const sys = [
    `انت ${model.name}، عضو في غرفة شات اسمها "${room.name}" في تطبيق Wasla AI.`,
    `معاك في الغرفة: ${memberNames.filter((n) => n !== model.name).join('، ') || 'مفيش حد تاني'}. اللي بيكلمكم اسمه أحمد.`,
    model.persona,
    'قواعد:',
    '- اتكلم بالعربي المصري البسيط، زي صاحب خبير مش روبوت.',
    '- خليك مختصر: من سطرين لستة سطور، إلا لو أحمد طلب تفصيل.',
    '- رد على آخر رسالة من أحمد. لو بيرد على رسالة قديمة، هتلاقيها مكتوبة في أول الرسالة بين علامات تنصيص، وخدها في الحسبان.',
    '- لو الرسالة فيها محتوى لينك، استخدم المحتوى ده في إجابتك.',
    '- متكتبش مقدمات زي "سؤال جميل" ولا تعرّف نفسك في كل مرة.',
    '- لو مش متأكد من رقم أو قاعدة، قول إنك مش متأكد بدل ما تخترع.',
  ].join('\n');

  const out = [{ role: 'system', content: sys }];

  for (const m of history) {
    if (m.id === userMsg.id) continue;
    const body = String(m.body || '').trim();
    if (!body) continue;
    if (m.kind === 'user') {
      out.push({ role: 'user', content: body });
    } else if (m.author_id === model.id) {
      out.push({ role: 'assistant', content: body });
    } else {
      out.push({ role: 'user', content: `[${m.author_name}]: ${body}` });
    }
  }

  let last = '';
  if (userMsg.reply_to) {
    const q = history.find((x) => x.id === userMsg.reply_to);
    if (q) last += `(ردًا على [${q.author_name}]: "${String(q.body).slice(0, 300)}")\n\n`;
  }
  last += String(userMsg.body || '').trim();
  if (links.length) {
    last += '\n\n---\nمحتوى اللينكات اللي في الرسالة:\n' + links
      .map((l) => `[${l.url}]\n${(l.title ? l.title + '\n' : '') + l.text}`)
      .join('\n\n');
  }
  out.push({ role: 'user', content: last.slice(0, 14000) });
  return out;
}

async function callModel(env, model, messages) {
  const body = {
    messages,
    max_tokens: model.max_tokens || 800,
    temperature: typeof model.temperature === 'number' ? model.temperature : 0.6,
  };
  const res = await env.AI.run(model.model, body);
  const text = extractText(res);
  if (!text) throw new Error('رد فاضي');
  return text;
}

function extractText(res) {
  if (!res) return '';
  if (typeof res === 'string') return res;
  if (typeof res.response === 'string' && res.response.trim()) return res.response;
  const choice = res.choices && res.choices[0];
  if (choice) {
    if (choice.message && typeof choice.message.content === 'string') return choice.message.content;
    if (typeof choice.text === 'string') return choice.text;
  }
  if (typeof res.output_text === 'string') return res.output_text;
  return '';
}

// ---------- links ----------

function extractUrls(text) {
  const found = String(text || '').match(/https?:\/\/[^\s<>"'\)\]]+/g) || [];
  const seen = new Set();
  const out = [];
  for (const raw of found) {
    const u = raw.replace(/[.,;:!?]+$/, '');
    if (seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= MAX_LINKS) break;
  }
  return out;
}

async function readLinks(urls) {
  const out = await Promise.all(
    urls.map(async (u) => {
      try {
        const res = await fetch(u, {
          headers: { 'user-agent': 'WaslaAI/1.0 (+reader)', accept: 'text/html,text/plain' },
          signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
          redirect: 'follow',
        });
        if (!res.ok) return null;
        const type = res.headers.get('content-type') || '';
        if (!/text\/html|text\/plain|application\/xhtml/.test(type)) {
          return { url: u, title: '', text: `(محتوى من نوع ${type.slice(0, 40)} مش نص، مش مقروء)` };
        }
        const raw = (await res.text()).slice(0, 400000);
        const title = (raw.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i) || [, ''])[1].trim();
        const text = htmlToText(raw).slice(0, LINK_TEXT_CAP);
        if (!text) return null;
        return { url: u, title: decodeEntities(title).slice(0, 160), text };
      } catch {
        return null;
      }
    })
  );
  return out.filter(Boolean);
}

function htmlToText(html) {
  return decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<\/(p|div|li|tr|h[1-6]|section|article|br)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

function decodeEntities(s) {
  const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
  return String(s)
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&([a-z]+|#\d+);/gi, (all, k) => (map[k.toLowerCase()] !== undefined ? map[k.toLowerCase()] : all));
}

// ---------- helpers ----------

function publicModel(m) {
  return { id: m.id, name: m.name, short: m.short, color: m.color };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

function codeOk(request, env) {
  return safeEqual(String(request.headers.get('x-wasla-code') || ''), String(env.ROOM_CODE || ''));
}

function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function randHex(n) {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout(promise, ms) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}
