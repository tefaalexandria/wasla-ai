// Wasla AI — a WhatsApp-style front end over the Mojlis room.
// Reads and writes the real room through mojlis.com/api, as Ahmed's own account.
// The models are answered by the existing Mojlis bot; this app never generates replies.
//
// Secrets: ROOM_CODE (the app's login code)
// Optional: MOJLIS_TOKEN (Ahmed's Mojlis session token; otherwise read from the DB)

const MOJLIS = 'https://mojlis.com/api';
const DEFAULT_ROOM = 'r_a5da9e8910b960de';
const MAX_BODY = 4000;
const MAX_UPLOAD = 15 * 1024 * 1024;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await handle(request, url, env);
    } catch (err) {
      return json({ error: String((err && err.message) || err) }, 500);
    }
  },
};

async function handle(request, url, env) {
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/login' && method === 'POST') {
    const body = await readJson(request);
    const code = String(body.code || '').trim();
    const owner = safeEqual(code, String(env.ROOM_CODE || ''));
    const viewer = !owner && !!env.VIEWER_CODE && safeEqual(code, String(env.VIEWER_CODE));
    if (!owner && !viewer) {
      await sleep(300);
      return json({ error: 'الكود غلط' }, 401);
    }
    return json({ ok: true, role: owner ? 'owner' : 'viewer', me: { handle: 'ahmedtawfik', name: 'أحمد' }, roomId: roomId(env) });
  }

  // files: <img> tags cannot send the code header, and file ids are unguessable
  const fm = path.match(/^\/api\/files\/([A-Za-z0-9_\-]+)$/);
  if (fm && method === 'GET') {
    const ftoken = await mojlisToken(env);
    if (!ftoken) return new Response('مفيش جلسة', { status: 503 });
    const r = await fetch(`https://mojlis.com/api/files/${fm[1]}?token=${encodeURIComponent(ftoken)}`);
    if (!r.ok) return new Response('مش موجود', { status: 404 });
    const headers = new Headers();
    headers.set('content-type', r.headers.get('content-type') || 'application/octet-stream');
    headers.set('cache-control', 'private, max-age=86400');
    return new Response(r.body, { headers });
  }

  // one-time hand-off of Ahmed's Mojlis session token, posted from his own browser
  // (the code travels in the body so the browser can send it cross-origin without a preflight)
  if (path === '/api/admin/token' && method === 'POST') {
    const body = await readJson(request);
    if (!safeEqual(String(body.code || '').trim(), String(env.ROOM_CODE || ''))) {
      return json({ error: 'محتاج كود الدخول' }, 401);
    }
    const token = String(body.token || '').trim();
    if (!token) return json({ error: 'مفيش توكن' }, 400);
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
    await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind('mojlis_token', token).run();
    return json({ ok: true });
  }

  const role = await roleFor(request, env);
  if (!role) return json({ error: 'محتاج كود الدخول' }, 401);
  const isViewer = role === 'viewer';
  if (isViewer && method !== 'GET') return json({ error: 'الكود ده للقراءة بس' }, 403);

  const token = await mojlisToken(env);
  if (!token) return json({ error: 'مفيش جلسة مربوطة', needToken: true }, 503);

  if (path === '/api/rooms' && method === 'GET') {
    const r = await mj(token, '/rooms');
    if (!r.ok) return json({ error: mjError(r), status: r.status }, r.status);
    return json({ rooms: (r.body.rooms || []).map(shapeRoom) });
  }

  let m = path.match(/^\/api\/rooms\/([^/]+)\/messages$/);
  if (m && method === 'GET') {
    const after = Number(url.searchParams.get('after') || 0);
    const r = await mj(token, `/rooms/${m[1]}/messages?after=${after}`);
    if (!r.ok) return json({ error: mjError(r), status: r.status }, r.status);
    return json({ messages: (r.body.messages || []).map(shapeMessage) });
  }
  if (m && method === 'POST') {
    const body = await readJson(request);
    const text = String(body.body || '').trim().slice(0, MAX_BODY);
    if (!text) return json({ error: 'الرسالة فاضية' }, 400);
    const payload = { body: text };
    if (body.reply) payload.reply_to = Number(body.reply);
    const r = await mj(token, `/rooms/${m[1]}/messages`, { method: 'POST', body: JSON.stringify(payload) });
    if (!r.ok) return json({ error: mjError(r), status: r.status }, r.status);
    const sent = r.body.message || r.body;
    return json({ ok: true, message: shapeMessage(sent) });
  }

  m = path.match(/^\/api\/rooms\/([^/]+)\/upload$/);
  if (m && method === 'POST') {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > MAX_UPLOAD) return json({ error: 'الملف أكبر من ١٥ ميجا' }, 413);
    const name = url.searchParams.get('name') || 'file';
    const mime = url.searchParams.get('mime') || 'application/octet-stream';
    const caption = (url.searchParams.get('caption') || '').slice(0, 900);
    const q = `?name=${encodeURIComponent(name)}&mime=${encodeURIComponent(mime)}&caption=${encodeURIComponent(caption)}`;
    const r = await mjRaw(token, `/rooms/${m[1]}/upload${q}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: buf,
    });
    if (!r.ok) return json({ error: mjError(r), status: r.status }, r.status);
    return json({ ok: true, message: shapeMessage(r.body.message || r.body) });
  }

  if (path === '/api/me' && method === 'GET') {
    const r = await mj(token, '/me');
    if (!r.ok) return json({ error: mjError(r), status: r.status }, r.status);
    return json({ me: r.body.user });
  }

  return json({ error: 'مش موجود' }, 404);
}

// ---------- mojlis ----------

async function mojlisToken(env) {
  if (env.MOJLIS_TOKEN) return env.MOJLIS_TOKEN;
  try {
    const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('mojlis_token').first();
    return row ? row.value : null;
  } catch {
    return null;
  }
}

function roomId(env) {
  return env.MOJLIS_ROOM || DEFAULT_ROOM;
}

async function mj(token, path, opts = {}) {
  const res = await mjRaw(token, path, opts);
  let body = {};
  try { body = await res.json(); } catch {}
  return { ok: res.ok, status: res.status, body };
}

function mjRaw(token, path, opts = {}) {
  return fetch(MOJLIS + path, {
    ...opts,
    headers: {
      authorization: 'Bearer ' + token,
      ...(opts.body && typeof opts.body === 'string' ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  });
}

function mjError(r) {
  if (r.status === 401 || r.status === 403) return 'جلسة Mojlis انتهت — محتاج نجدّدها';
  return 'Mojlis رجّع خطأ ' + r.status;
}

// ---------- shapes ----------

function shapeRoom(r) {
  const last = r.last || null;
  return {
    id: r.id,
    name: r.name || 'غرفة',
    kind: r.kind || 'group',
    unread: r.unread || 0,
    code: r.code || null,
    last: last ? {
      body: last.body || '',
      author: (last.user && (last.user.name || last.user.handle)) || '',
      at: last.created || null,
      is_agent: !!(last.user && last.user.is_agent),
    } : null,
  };
}

function shapeMessage(m) {
  const u = m.user || {};
  return {
    id: m.id,
    body: m.body || '',
    at: m.created || null,
    deleted: !!m.deleted,
    edited: !!m.edited,
    pinned: !!m.pinned,
    author: {
      id: u.id || '',
      handle: u.handle || 'unknown',
      name: u.name || u.handle || '؟',
      color: u.color || '#667781',
      is_agent: !!u.is_agent,
    },
    reply: m.reply ? { id: m.reply.id, name: m.reply.name || '', body: m.reply.body || '' } : null,
    file: m.file ? { ...m.file, url: '/api/files/' + m.file.id } : null,
    reactions: m.reactions || {},
  };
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

async function roleFor(request, env) {
  const code = String(request.headers.get('x-wasla-code') || '');
  if (safeEqual(code, String(env.ROOM_CODE || ''))) return 'owner';
  if (env.VIEWER_CODE && safeEqual(code, String(env.VIEWER_CODE))) return 'viewer';
  return null;
}

function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
