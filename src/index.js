// Wasla AI — chat rooms with free AI models and human members, WhatsApp-style.
// Cloudflare Worker: static assets + JSON API + model fan-out on Workers AI.
//
// Secrets: ROOM_CODE (Ahmed's own login code — the owner)
// Bindings: DB (D1), AI (Workers AI), ASSETS

const MODELS = [
  {
    id: 'llama',
    name: 'Llama 3.3',
    aliases: ['llama', 'لاما', 'l'],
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
    aliases: ['gpt', 'gptoss', 'gpt-oss', 'جيبيتي'],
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
    aliases: ['qwen', 'كوين', 'قوين'],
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
    aliases: ['mistral', 'ميسترال'],
    short: 'M',
    color: '#f97316',
    model: '@cf/mistralai/mistral-small-3.1-24b-instruct',
    max_tokens: 900,
    temperature: 0.7,
    persona: 'انت الأخف والأسرع في الغرفة. ردودك قصيرة وودودة، وبتحب تقول الخلاصة في أول سطر.',
  },
  {
    id: 'gemini',
    name: 'Gemini 3.5 Lite',
    aliases: ['gemini', 'جيمناي', 'جيميني'],
    short: '✧',
    color: '#4285f4',
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    fallback: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.8-flash-lite', 'gemini-flash-latest'],
    max_tokens: 900,
    temperature: 0.6,
    persona: 'انت سريع ومركز. بتحب تجاوب بإجابة منظمة قصيرة، وبتقول بصراحة لو السؤال محتاج معلومة ناقصة.',
  },
];

function activeModels(env) {
  return MODELS.filter((m) => m.provider !== 'gemini' || !!env.GEMINI_API_KEY);
}

const HUMAN_COLORS = ['#0b7d68', '#c2185b', '#3949ab', '#00838f', '#8d6e63', '#5e35b1', '#2e7d32', '#ad1457'];
const OWNER_ID = 'ahmed';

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

  if (path === '/api/login' && method === 'POST') return login(request, url, env);

  // files are served on an unguessable key, so <img> tags work without a header
  const fileMatch = path.match(/^\/api\/files\/([^/]+)$/);
  if (fileMatch && method === 'GET') return serveFile(env, fileMatch[1]);

  const me = await auth(env, request);
  if (!me) return json({ error: 'محتاج كود الدخول' }, 401);

  if (path === '/api/me' && method === 'POST') {
    const body = await readJson(request);
    const name = String(body.name || '').trim().slice(0, 30);
    if (!name) return json({ error: 'اكتب اسمك' }, 400);
    await env.DB.prepare('UPDATE members SET name = ? WHERE id = ?').bind(name, me.id).run();
    const fresh = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(me.id).first();
    return json({ ok: true, me: publicMember(fresh || { ...me, name }) });
  }

  if (path === '/api/rooms' && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT r.id, r.name, r.members, r.created_at,
              (SELECT body FROM messages m WHERE m.room_id = r.id AND m.body <> '' ORDER BY m.id DESC LIMIT 1) AS last_body,
              (SELECT author_name FROM messages m WHERE m.room_id = r.id AND m.body <> '' ORDER BY m.id DESC LIMIT 1) AS last_author,
              (SELECT created_at FROM messages m WHERE m.room_id = r.id AND m.body <> '' ORDER BY m.id DESC LIMIT 1) AS last_at,
              (SELECT count(*) FROM messages m WHERE m.room_id = r.id AND m.status = 'pending') AS pending
       FROM rooms r ORDER BY COALESCE((SELECT max(id) FROM messages m WHERE m.room_id = r.id), 0) DESC`
    ).all();
    return json({
      rooms: (rows.results || []).map(shapeRoom),
      models: activeModels(env).map(publicModel),
      humans: await listHumans(env),
      me: publicMember(me),
    });
  }

  if (path === '/api/rooms' && method === 'POST') {
    if (!me.is_owner) return json({ error: 'الأونر بس هو اللي بيعمل غرف' }, 403);
    const body = await readJson(request);
    const name = String(body.name || '').trim().slice(0, 60) || 'غرفة جديدة';
    const members = (Array.isArray(body.members) ? body.members : MODELS.map((m) => m.id))
      .filter((id) => activeModels(env).some((m) => m.id === id));
    if (!members.length) return json({ error: 'اختار موديل واحد على الأقل' }, 400);
    members.unshift(me.id);
    const id = 'room_' + randHex(6);
    const now = Date.now();
    await env.DB.prepare('INSERT INTO rooms (id, name, members, created_at) VALUES (?,?,?,?)')
      .bind(id, name, JSON.stringify(members), now).run();
    return json({ room: shapeRoom({ id, name, members: JSON.stringify(members), created_at: now }) });
  }

  let m = path.match(/^\/api\/rooms\/([^/]+)$/);
  if (m && method === 'GET') return getRoomFeed(env, me, m[1], Number(url.searchParams.get('after') || 0));

  if (path === '/api/upload' && method === 'POST') return handleUpload(request, env);


  m = path.match(/^\/api\/rooms\/([^/]+)\/messages$/);
  if (m && method === 'POST') {
    const body = await readJson(request);
    const text = String(body.text || '').trim().slice(0, MAX_TEXT);
    if (!text && !body.attachment) return json({ error: 'الرسالة فاضية' }, 400);
    const replyTo = body.replyTo ? Number(body.replyTo) : null;
    return json(await sendMessage(env, ctx, me, m[1], text, replyTo, body.attachment || null));
  }

  m = path.match(/^\/api\/messages\/(\d+)\/retry$/);
  if (m && method === 'POST') return json(await retryMessage(env, ctx, Number(m[1])));

  m = path.match(/^\/api\/rooms\/([^/]+)\/members$/);
  if (m && method === 'GET') {
    const room = await getRoom(env, m[1]);
    if (!room) return json({ error: 'الغرفة مش موجودة' }, 404);
    return json({ members: await roomMembers(env, room), me: publicMember(me) });
  }
  if (m && method === 'POST') {
    if (!me.is_owner) return json({ error: 'الأونر بس' }, 403);
    const body = await readJson(request);
    const ids = (Array.isArray(body.members) ? body.members : []).filter((id) => activeModels(env).some((x) => x.id === id));
    if (!ids.length) return json({ error: 'اختار موديل واحد على الأقل' }, 400);
    const room = await getRoom(env, m[1]);
    const current = JSON.parse(room.members || '[]').filter((x) => !activeModels(env).some((mm) => mm.id === x));
    const next = [...current, ...ids];
    await env.DB.prepare('UPDATE rooms SET members = ? WHERE id = ?').bind(JSON.stringify(next), m[1]).run();
    return json({ ok: true });
  }

  m = path.match(/^\/api\/rooms\/([^/]+)\/invites$/);
  if (m && method === 'POST') {
    if (!me.is_owner) return json({ error: 'الأونر بس هو اللي بيعمل دعوات' }, 403);
    const room = await getRoom(env, m[1]);
    if (!room) return json({ error: 'الغرفة مش موجودة' }, 404);
    const body = await readJson(request).catch(() => ({}));
    const label = String(body.label || '').trim().slice(0, 40);
    const code = randCode(8);
    await env.DB.prepare('INSERT INTO invites (code, room_id, label, created_at) VALUES (?,?,?,?)')
      .bind(code, room.id, label, Date.now()).run();
    const origin = new URL(request.url).origin;
    return json({ invite: { code, label, room_id: room.id, link: origin + '/?code=' + code } });
  }

  m = path.match(/^\/api\/rooms\/([^/]+)\/members\/([^/]+)$/);
  if (m && method === 'DELETE') {
    if (!me.is_owner) return json({ error: 'الأونر بس' }, 403);
    const roomId = m[1];
    const memberId = m[2];
    if (memberId === me.id) return json({ error: 'مش هتقدر تشيل نفسك' }, 400);
    const room = await getRoom(env, roomId);
    if (!room) return json({ error: 'الغرفة مش موجودة' }, 404);
    const ids = JSON.parse(room.members || '[]').filter((x) => x !== memberId);
    await env.DB.prepare('UPDATE rooms SET members = ? WHERE id = ?').bind(JSON.stringify(ids), roomId).run();
    if (!activeModels(env).some((x) => x.id === memberId)) {
      // a human: removing them from the room revokes their code everywhere
      await env.DB.prepare('DELETE FROM members WHERE id = ?').bind(memberId).run();
      const rooms = await env.DB.prepare('SELECT id, members FROM rooms').all();
      for (const r of rooms.results || []) {
        const list = JSON.parse(r.members || '[]');
        if (list.includes(memberId)) {
          await env.DB.prepare('UPDATE rooms SET members = ? WHERE id = ?')
            .bind(JSON.stringify(list.filter((x) => x !== memberId)), r.id).run();
        }
      }
    }
    return json({ ok: true });
  }

  return json({ error: 'مش موجود' }, 404);
}

// ---------- auth & members ----------

async function login(request, url, env) {
  const body = await readJson(request);
  const code = String(body.code || '').trim();
  if (!code) return json({ error: 'اكتب كود الدخول' }, 400);

  let member = await memberByCode(env, code);
  let needsName = false;

  if (!member) {
    const invite = await env.DB.prepare('SELECT * FROM invites WHERE code = ? AND used_at IS NULL').bind(code).first();
    if (!invite) {
      await sleep(350);
      return json({ error: 'الكود غلط' }, 401);
    }
    member = await createInvitedMember(env, invite);
    needsName = !member.name;
  }

  if (member && !member.name) needsName = true;
  if (!member) return json({ error: 'الكود غلط' }, 401);

  return json({
    ok: true,
    me: publicMember(member),
    needsName,
    models: activeModels(env).map(publicModel),
    humans: await listHumans(env),
  });
}

async function memberByCode(env, code) {
  if (safeEqual(code, String(env.ROOM_CODE || ''))) {
    let owner = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(OWNER_ID).first();
    if (!owner) {
      const now = Date.now();
      await env.DB.prepare('INSERT INTO members (id, name, color, kind, code, is_owner, created_at) VALUES (?,?,?,?,?,1,?)')
        .bind(OWNER_ID, 'أحمد', '#0b7d68', 'human', null, now).run();
      owner = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(OWNER_ID).first();
    }
    return owner;
  }
  return (await env.DB.prepare('SELECT * FROM members WHERE code = ?').bind(code).first()) || null;
}

async function auth(env, request) {
  const code = String(request.headers.get('x-wasla-code') || '');
  if (!code) return null;
  return memberByCode(env, code);
}

async function createInvitedMember(env, invite) {
  const count = await env.DB.prepare("SELECT count(*) AS n FROM members WHERE kind = 'human'").first();
  const color = HUMAN_COLORS[(count ? count.n : 0) % HUMAN_COLORS.length];
  const id = 'u_' + randHex(5);
  const now = Date.now();
  await env.DB.prepare('INSERT INTO members (id, name, color, kind, code, is_owner, created_at) VALUES (?,?,?,?,?,0,?)')
    .bind(id, '', color, 'human', invite.code, now).run();
  await env.DB.prepare('UPDATE invites SET used_at = ?, used_by = ? WHERE code = ?').bind(now, id, invite.code).run();
  const room = await getRoom(env, invite.room_id);
  if (room) {
    const ids = JSON.parse(room.members || '[]');
    if (!ids.includes(id)) {
      ids.unshift(id);
      await env.DB.prepare('UPDATE rooms SET members = ? WHERE id = ?').bind(JSON.stringify(ids), room.id).run();
    }
  }
  return await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(id).first();
}

async function listHumans(env) {
  const rows = await env.DB.prepare("SELECT * FROM members WHERE kind = 'human'").all();
  return (rows.results || []).map(publicMember);
}

async function roomMembers(env, room) {
  const ids = JSON.parse(room.members || '[]');
  const humans = await listHumans(env);
  return ids.map((id) => {
    const model = activeModels(env).find((x) => x.id === id);
    if (model) return { ...publicModel(model), kind: 'model' };
    const human = humans.find((h) => h.id === id);
    if (human) return { ...human, kind: 'human' };
    return null;
  }).filter(Boolean);
}

function publicMember(m) {
  return {
    id: m.id,
    name: m.name || 'عضو جديد',
    color: m.color || '#667781',
    short: m.name ? m.name.trim().charAt(0) : '؟',
    is_owner: !!m.is_owner,
    kind: 'human',
  };
}

function publicModel(m) {
  return { id: m.id, name: m.name, short: m.short, color: m.color, kind: 'model', aliases: m.aliases || [m.id] };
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
  return (await env.DB.prepare('SELECT * FROM rooms WHERE id = ?').bind(roomId).first()) || null;
}

async function getRoomFeed(env, me, roomId, after) {
  const room = await getRoom(env, roomId);
  if (!room) return json({ error: 'الغرفة مش موجودة' }, 404);
  await sweepStale(env, roomId);
  const q = after
    ? env.DB.prepare('SELECT * FROM messages WHERE room_id = ? AND id > ? ORDER BY id ASC LIMIT 300').bind(roomId, after)
    : env.DB.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY id ASC LIMIT 300').bind(roomId);
  const rows = await q.all();
  return json({
    room: shapeRoom(room),
    messages: (rows.results || []).map(shapeMessage),
    members: await roomMembers(env, room),
    me: publicMember(me),
  });
}

function shapeMessage(r) {
  let links = [];
  try { links = r.links ? JSON.parse(r.links) : []; } catch {}
  return {
    id: r.id,
    room_id: r.room_id,
    author_id: r.author_id,
    author_name: r.author_name,
    author_color: r.author_color || null,
    kind: r.kind,
    body: r.body,
    reply_to: r.reply_to || null,
    status: r.status,
    error: r.error || null,
    links: links.map((l) => l.url),
    attachment: parseAtt(r.attachment),
    at: r.created_at,
  };
}

async function sweepStale(env, roomId) {
  const cut = Date.now() - STALE_PENDING_MS;
  await env.DB.prepare(
    "UPDATE messages SET status = 'failed', error = 'انتهت المهلة', updated_at = ? WHERE room_id = ? AND status = 'pending' AND updated_at < ?"
  ).bind(Date.now(), roomId, cut).run();
}

async function sendMessage(env, ctx, me, roomId, text, replyTo, attachment) {
  const room = await getRoom(env, roomId);
  if (!room) return { error: 'الغرفة مش موجودة' };
  const ids = JSON.parse(room.members || '[]');
  if (!ids.includes(me.id)) return { error: 'انت مش عضو في الغرفة دي' };
  let modelIds = ids.filter((id) => activeModels(env).some((m) => m.id === id));

  // @mentions decide who answers
  const mentioned = parseMentions(text, activeModels(env));
  if (mentioned.length) modelIds = modelIds.filter((id) => mentioned.includes(id));

  let att = null;
  let attText = '';
  if (attachment && attachment.key) {
    const got = await env.WASLA_FILES.getWithMetadata(attachment.key, { type: 'arrayBuffer' });
    if (got && got.value) {
      const bytes = got.value;
      const info = got.metadata || {};
      att = { key: attachment.key, name: info.name || attachment.name || 'ملف', type: info.type || attachment.type || '', size: bytes.byteLength };
      if ((att.type || '').startsWith('image/')) {
        attText = await describeImage(env, bytes, att.type);
      } else if (isTexty(att.type, att.name)) {
        attText = new TextDecoder().decode(bytes).slice(0, 12000);
      } else {
        attText = '(ملف مش نصي، مش مقروء)';
      }
    }
  }

  const now = Date.now();
  const ins = await env.DB.prepare(
    "INSERT INTO messages (room_id, author_id, author_name, author_color, kind, body, reply_to, status, attachment, attachment_text, created_at, updated_at) VALUES (?,?,?,?,?,?,?, 'done', ?, ?, ?, ?)"
  ).bind(roomId, me.id, me.name || 'عضو', me.color, 'human', text, replyTo, att ? JSON.stringify(att) : null, attText || null, now, now).run();
  const userMsgId = ins.meta.last_row_id;

  const pend = [];
  for (const mid of modelIds) {
    const model = activeModels(env).find((x) => x.id === mid);
    const r = await env.DB.prepare(
      "INSERT INTO messages (room_id, author_id, author_name, author_color, kind, body, reply_to, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?, 'pending', ?, ?)"
    ).bind(roomId, model.id, model.name, model.color, 'model', '', userMsgId, now + 1, now + 1).run();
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
  const model = activeModels(env).find((x) => x.id === row.author_id);
  if (!model) return { error: 'الموديل مش موجود' };
  await env.DB.prepare("UPDATE messages SET status = 'pending', error = NULL, updated_at = ? WHERE id = ?").bind(Date.now(), msgId).run();
  const target = row.reply_to || msgId;
  ctx.waitUntil(runFanout(env, room, target, [{ model, msgId }], true).catch(() => {}));
  return { ok: true };
}

// ---------- model fan-out ----------

async function runFanout(env, room, userMsgId, pend) {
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

  const names = await roomMembers(env, room);
  await Promise.allSettled(pend.map((p) => runOne(env, room, p.model, p.msgId, history, userMsg, links, names)));
}

async function loadHistory(env, roomId, uptoId) {
  const rows = await env.DB.prepare(
    "SELECT * FROM messages WHERE room_id = ? AND id <= ? AND status <> 'pending' AND (body <> '' OR kind = 'human') ORDER BY id DESC LIMIT ?"
  ).bind(roomId, uptoId, HISTORY_LIMIT).all();
  return (rows.results || []).reverse();
}

async function runOne(env, room, model, msgId, history, userMsg, links, names) {
  let lastErr = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const messages = buildMessages(room, model, history, userMsg, links, names);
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

function buildMessages(room, model, history, userMsg, links, names) {
  const others = names.filter((n) => n.id !== model.id).map((n) => n.name);
  const humans = names.filter((n) => n.kind === 'human').map((n) => n.name);
  const senderName = userMsg.author_name || 'حد';

  const sys = [
    `انت ${model.name}، عضو في غرفة شات اسمها "${room.name}" في تطبيق Wasla AI.`,
    `معاك في الغرفة: ${others.join('، ') || 'مفيش حد تاني'}.`,
    humans.length > 1 ? `الناس اللي بتكتب في الغرفة: ${humans.join('، ')}.` : 'اللي بيكلمكم اسمه أحمد.',
    model.persona,
    'قواعد:',
    '- اتكلم بالعربي المصري البسيط، زي صاحب خبير مش روبوت.',
    '- خليك مختصر: من سطرين لستة سطور، إلا لو طلب تفصيل.',
    '- رد على آخر رسالة. لو اللي كتب مش أحمد، خاطبه باسمه.',
    '- لو في رد على رسالة قديمة، هتلاقيها مكتوبة في أول الرسالة بين علامات تنصيص، وخدها في الحسبان.',
    '- لو الرسالة فيها محتوى لينك، استخدم المحتوى ده في إجابتك.',
    '- متكتبش مقدمات زي "سؤال جميل"، ومتعرفش نفسك ومتسردش أعضاء الغرفة.',
    '- لو مش متأكد من رقم أو قاعدة، قول إنك مش متأكد بدل ما تخترع.',
  ].join('\n');

  const out = [{ role: 'system', content: sys }];

  for (const m of history) {
    if (m.id === userMsg.id) continue;
    const body = String(m.body || '').trim();
    if (!body) continue;
    if (m.kind === 'model' && m.author_id === model.id) {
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
  last += `[${senderName}]: ` + String(userMsg.body || '').trim();
  if (userMsg.attachment_text) {
    const a = parseAtt(userMsg.attachment) || {};
    last += (a.type || '').startsWith('image/')
      ? `\n\n---\n[الصورة اللي بعتها "${a.name || 'صورة'}"] وصفها: ${String(userMsg.attachment_text).slice(0, 3000)}`
      : `\n\n---\n[محتوى الملف "${a.name || 'ملف'}"]\n${String(userMsg.attachment_text).slice(0, 9000)}`;
  }
  if (links.length) {
    last += '\n\n---\nمحتوى اللينكات اللي في الرسالة:\n' + links
      .map((l) => `[${l.url}]\n${(l.title ? l.title + '\n' : '') + l.text}`)
      .join('\n\n');
  }
  out.push({ role: 'user', content: last.slice(0, 14000) });
  return out;
}

async function callModel(env, model, messages) {
  if (model.provider === 'gemini') return callGemini(env, model, messages);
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

async function callGemini(env, model, messages) {
  const key = env.GEMINI_API_KEY;
  if (!key) throw new Error('مفيش مفتاح جيمناي');
  const sys = (messages.find((m) => m.role === 'system') || {}).content || '';
  const contents = messages
    .filter((m) => m.role !== 'system' && m.content && m.content.trim())
    .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  if (!contents.length) throw new Error('مفيش رسالة');
  const names = model.fallback && model.fallback.length ? model.fallback : [model.model];
  let lastErr = null;
  for (const name of names) {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(name) + ':generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      signal: AbortSignal.timeout(24000),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sys }] },
        contents,
        generationConfig: {
          temperature: typeof model.temperature === 'number' ? model.temperature : 0.6,
          maxOutputTokens: model.max_tokens || 800,
        },
      }),
    });
    if (res.status === 404) { lastErr = new Error('الموديل ' + name + ' مش متاح'); continue; }
    if (res.status === 429) { const t = await res.text(); throw new Error('خلصت حصة جيمناي المجانية: ' + t.slice(0, 100)); }
    if (!res.ok) { const t = await res.text(); throw new Error('جيمناي ' + res.status + ': ' + t.slice(0, 120)); }
    const j = await res.json();
    const text = ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [])
      .map((p) => p.text || '').join('').trim();
    if (!text) throw new Error('رد فاضي');
    return text;
  }
  throw lastErr || new Error('جيمناي مردش');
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


// ---------- files ----------

const MAX_UPLOAD = 10 * 1024 * 1024;

async function handleUpload(request, env) {
  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') return json({ error: 'مفيش ملف' }, 400);
  if (file.size > MAX_UPLOAD) return json({ error: 'الملف أكبر من ١٠ ميجا' }, 413);
  const key = randHex(16);
  const buf = await file.arrayBuffer();
  const name = file.name || 'file';
  let type = file.type || '';
  if (!type || type === 'application/octet-stream') type = guessType(name);
  await env.WASLA_FILES.put(key, buf, { metadata: { name, type } });
  return json({ ok: true, key, name: file.name || 'file', type: file.type || '', size: file.size, url: '/api/files/' + key });
}

async function serveFile(env, key) {
  const got = await env.WASLA_FILES.getWithMetadata(key, { type: 'arrayBuffer' });
  if (!got || !got.value) return new Response('مش موجود', { status: 404 });
  const meta = got.metadata || {};
  return new Response(got.value, {
    headers: {
      'content-type': meta.type || 'application/octet-stream',
      'cache-control': 'private, max-age=86400',
      'content-disposition': 'inline; filename="' + encodeURIComponent(meta.name || 'file') + '"',
    },
  });
}

function guessType(name) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  const map = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  };
  return map[ext] || 'application/octet-stream';
}

function parseAtt(raw) {
  if (!raw) return null;
  try {
    const a = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!a || !a.key) return null;
    return { ...a, url: '/api/files/' + a.key };
  } catch { return null; }
}

function isTexty(type, name) {
  const t = String(type || '');
  if (t.startsWith('text/')) return true;
  if (/json|xml|csv|javascript|typescript|yaml|x-sh|sql|html/.test(t)) return true;
  return /\.(txt|md|csv|json|js|ts|py|html|css|xml|yml|yaml|sql|log|sh|ini|env)$/i.test(String(name || ''));
}

function toBase64(bytes) {
  const arr = new Uint8Array(bytes);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    bin += String.fromCharCode.apply(null, arr.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function describeImage(env, bytes, mime) {
  if (!env.GEMINI_API_KEY) return '(صورة، ومفيش موديل بيشوف الصور دلوقتي)';
  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [
            { text: 'وصف تفصيلي بالعربي المصري للصورة دي في ٤ سطور: إيه اللي فيها، أي نصوص أو أرقام مكتوبة، وأي تفاصيل مهمة. من غير مقدمات.' },
            { inline_data: { mime_type: mime || 'image/jpeg', data: toBase64(bytes) } },
          ],
        }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 400 },
      }),
    });
    if (!res.ok) return '(اتعذر قراءة الصورة)';
    const j = await res.json();
    const text = ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [])
      .map((p) => p.text || '').join('').trim();
    return text || '(اتعذر قراءة الصورة)';
  } catch {
    return '(اتعذر قراءة الصورة)';
  }
}

// ---------- mentions ----------

function parseMentions(text, models) {
  const found = [];
  const re = /@([\p{L}\p{N}_\-\.]+)/gu;
  let m;
  const hay = String(text || '');
  while ((m = re.exec(hay)) !== null) {
    const token = m[1].toLowerCase().replace(/[.\-]+$/, '');
    for (const model of models) {
      const names = [model.id, ...(model.aliases || [])].map((x) => String(x).toLowerCase());
      if (names.includes(token) || names.some((n) => n.replace(/[\s-]/g, '') === token)) {
        if (!found.includes(model.id)) found.push(model.id);
      }
    }
  }
  return found;
}

// ---------- helpers ----------


function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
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

function randCode(n) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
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
