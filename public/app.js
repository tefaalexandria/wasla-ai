/* Wasla AI — front end over the Mojlis room */
const $ = (id) => document.getElementById(id);
const ME = 'ahmedtawfik';

const state = {
  code: localStorage.getItem('wasla_code') || '',
  me: { handle: ME, name: 'أحمد' },
  roomId: null,
  rooms: [],
  room: null,
  messages: [],
  replyTo: null,
  attachment: null,
  poll: null,
  lastKey: '',
  sending: false,
  filter: '',
};

/* ---------- api ---------- */
async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    method: opts.method || 'GET',
    headers: { 'content-type': 'application/json', 'x-wasla-code': state.code },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (res.status === 401) { logout(); throw new Error('unauthorized'); }
  if (!res.ok) {
    if (data.error && data.error.indexOf('Mojlis') >= 0) showBanner(data.error);
    throw new Error(data.error || 'حصلت مشكلة');
  }
  return data;
}

/* ---------- auth ---------- */
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = $('code').value.trim();
  if (!code) return;
  $('login-btn').disabled = true;
  $('login-err').textContent = '';
  try {
    const res = await api('/login', { method: 'POST', body: { code } });
    state.code = code;
    localStorage.setItem('wasla_code', code);
    state.me = res.me || state.me;
    state.roomId = res.roomId;
    await boot();
  } catch (err) {
    $('login-err').textContent = err.message === 'unauthorized' ? 'الكود غلط' : err.message;
  } finally {
    $('login-btn').disabled = false;
  }
});

function logout() {
  localStorage.removeItem('wasla_code');
  state.code = '';
  stopPoll();
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
}

async function boot() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('me-line').textContent = 'أحمد · متصل بـ Mojlis';
  await loadRooms();
  const first = state.rooms.find((r) => r.id === state.roomId) || state.rooms[0];
  if (first) await openRoom(first.id);
}

async function loadRooms() {
  const data = await api('/rooms');
  state.rooms = data.rooms || [];
  renderRooms();
}

/* ---------- helpers ---------- */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function linkify(s) {
  return esc(s).replace(/(https?:\/\/[^\s<]+)/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
}
function timeOf(ts) {
  if (!ts) return '';
  try { return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(ts)); }
  catch { return ''; }
}
function dayOf(ts) {
  try { return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(ts)); }
  catch { return ''; }
}
function initial(name) { return (name || '?').trim().charAt(0); }
function prettyName(name) {
  return String(name || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim() || String(name || '');
}
function avatar(a, cls = '') {
  return `<div class="avatar ${cls}" style="background:${esc(a.color || '#667781')}">${esc(initial(a.name))}</div>`;
}
function showBanner(msg) {
  const b = $('banner');
  b.textContent = msg;
  b.classList.remove('hidden');
}
function hideBanner() { $('banner').classList.add('hidden'); }

/* ---------- room list ---------- */
function renderRooms() {
  const q = state.filter.trim();
  const rooms = q ? state.rooms.filter((r) => (r.name || '').includes(q)) : state.rooms;
  $('room-list').innerHTML = rooms.map((r) => {
    const last = r.last;
    const preview = last && last.body
      ? `<b>${esc(last.author)}:</b> ${esc(last.body.slice(0, 70))}`
      : 'لسه مفيش رسايل';
    return `<div class="room-item ${state.room && state.room.id === r.id ? 'active' : ''}" data-room="${r.id}">
      <div class="avatar group"><span class="mini">${esc(initial(r.name))}</span></div>
      <div class="txt">
        <div class="top"><span class="nm">${esc(r.name)}</span><span class="tm">${last ? timeOf(last.at) : ''}</span></div>
        <div class="pv">${preview}</div>
      </div>
      ${r.unread ? `<span class="badge">${r.unread}</span>` : ''}
    </div>`;
  }).join('') || '<div style="padding:24px;text-align:center;color:#667781;font-size:13px">مفيش غرف</div>';

  $('room-list').querySelectorAll('.room-item').forEach((el) => {
    el.addEventListener('click', () => openRoom(el.dataset.room));
  });
}
$('search').addEventListener('input', (e) => { state.filter = e.target.value; renderRooms(); });

/* ---------- open room ---------- */
async function openRoom(id) {
  state.room = state.rooms.find((r) => r.id === id) || { id, name: 'غرفة' };
  state.replyTo = null;
  state.lastKey = '';
  state.messages = [];
  $('empty-state').classList.add('hidden');
  $('chat-inner').classList.remove('hidden');
  $('app').classList.add('open');
  hideReply();
  hideBanner();
  renderRooms();
  renderHead();
  $('messages').innerHTML = '';
  await refresh(true);
  startPoll();
}

function renderHead() {
  const room = state.room || {};
  $('room-name').textContent = room.name || 'غرفة';
  const people = new Map();
  for (const m of state.messages) {
    if (m.author && m.author.handle) people.set(m.author.handle, m.author);
  }
  const list = [...people.values()];
  const names = list.map((p) => prettyName(p.name));
  const shown = names.slice(0, 3).join(' · ');
  $('room-members').textContent = list.length
    ? (names.length > 3 ? `${shown} · +${names.length - 3}` : shown)
    : 'Mojlis';
  $('room-av').innerHTML = list.slice(0, 3).map((p) => avatar(p)).join('');
}

/* ---------- messages ---------- */
async function refresh(full) {
  if (!state.room) return;
  const after = full ? 0 : (state.messages.length ? state.messages[state.messages.length - 1].id : 0);
  const data = await api(`/rooms/${state.room.id}/messages?after=${after}`);
  const fresh = data.messages || [];
  if (full) state.messages = fresh.slice(-200);
  else if (fresh.length) {
    const seen = new Set(state.messages.map((m) => m.id));
    for (const m of fresh) if (!seen.has(m.id)) state.messages.push(m);
    state.messages.sort((a, b) => a.id - b.id);
    state.messages = state.messages.slice(-200);
  }
  const key = state.messages.map((m) => m.id + ':' + (m.deleted ? 'd' : '') + ':' + m.body.length).join('|');
  if (key !== state.lastKey) {
    state.lastKey = key;
    renderMessages();
    renderHead();
  }
}

function renderMessages() {
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  let html = '';
  let lastDay = '';
  for (const m of state.messages) {
    const day = dayOf(m.at);
    if (day !== lastDay) { html += `<div class="day">${esc(day)}</div>`; lastDay = day; }
    html += bubble(m);
  }
  box.innerHTML = html;
  box.querySelectorAll('[data-reply]').forEach((b) => {
    b.addEventListener('click', () => startReply(Number(b.dataset.reply)));
  });
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

function bubble(m) {
  const out = m.author.handle === ME;
  const color = m.author.color || '#667781';
  let inner = '';

  if (!out) inner += `<div class="who">${esc(prettyName(m.author.name))}${m.author.is_agent ? '<span class="agent-tag">وكيل</span>' : ''}</div>`;

  if (m.reply) {
    inner += `<div class="quote" style="--mc:${color}"><div class="qn">${esc(m.reply.name)}</div><div class="qt">${esc((m.reply.body || '').slice(0, 140))}</div></div>`;
  }

  if (m.deleted) {
    inner += `<div class="body deleted">اتمسحت</div>`;
  } else {
    if (m.file) {
      const f = m.file;
      const url = f.url || f.path || '';
      const isImg = /^image\//.test(f.mime || f.type || '');
      if (isImg && url) inner += `<a href="${esc(url)}" target="_blank" rel="noopener"><img class="att-img" src="${esc(url)}" alt=""></a>`;
      else inner += `<a class="att-file" href="${esc(url)}" target="_blank" rel="noopener">📄 <span class="n">${esc(f.name || 'ملف')}</span></a>`;
    }
    if (m.body) inner += `<div class="body">${linkify(m.body)}</div>`;
  }

  inner += `<div class="meta"><span>${timeOf(m.at)}</span>${out ? '<span class="tick">✓✓</span>' : ''}</div>`;

  return `<div class="msg ${out ? 'out' : 'in'}">
    <div class="row">
      ${out ? '' : avatar(m.author, 'sm')}
      <div class="bubble" style="--mc:${color}">${inner}</div>
      <button class="reply-btn" data-reply="${m.id}" title="رد">↩</button>
    </div>
  </div>`;
}

/* ---------- reply ---------- */
function startReply(id) {
  const m = state.messages.find((x) => x.id === id);
  if (!m) return;
  state.replyTo = m;
  $('reply-author').textContent = prettyName(m.author.name);
  $('reply-text').textContent = (m.body || 'رسالة').slice(0, 120);
  $('reply-bar').classList.remove('hidden');
  $('input').focus();
}
function hideReply() {
  state.replyTo = null;
  $('reply-bar').classList.add('hidden');
}
$('reply-cancel').addEventListener('click', hideReply);

/* ---------- send ---------- */
async function send() {
  const input = $('input');
  const text = input.value.trim();
  if (!text || !state.room || state.sending) return;
  state.sending = true;
  $('send').disabled = true;
  const reply = state.replyTo ? state.replyTo.id : null;
  input.value = '';
  autoGrow();
  hideReply();
  try {
    await api(`/rooms/${state.room.id}/messages`, { method: 'POST', body: { body: text, reply } });
    await refresh(false);
    await loadRooms();
    const box = $('messages');
    box.scrollTop = box.scrollHeight;
  } catch (err) {
    input.value = text;
    showBanner(err.message);
  } finally {
    state.sending = false;
    $('send').disabled = false;
    input.focus();
  }
}
$('send').addEventListener('click', send);
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});
function autoGrow() {
  const t = $('input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 140) + 'px';
}
$('input').addEventListener('input', autoGrow);

/* ---------- attachments ---------- */
$('attach').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f || !state.room) return;
  const caption = $('input').value.trim();
  renderAttach({ name: f.name, uploading: true });
  try {
    const q = `?name=${encodeURIComponent(f.name)}&mime=${encodeURIComponent(f.type || 'application/octet-stream')}&caption=${encodeURIComponent(caption.slice(0, 900))}`;
    const res = await fetch(`/api/rooms/${state.room.id}/upload${q}`, {
      method: 'POST',
      headers: { 'x-wasla-code': state.code, 'content-type': 'application/octet-stream' },
      body: f,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'الرفع فشل');
    $('input').value = '';
    autoGrow();
    renderAttach(null);
    await refresh(false);
    await loadRooms();
  } catch (err) {
    renderAttach(null);
    showBanner(err.message);
  }
});
$('att-cancel').addEventListener('click', () => renderAttach(null));
function renderAttach(att) {
  const bar = $('attach-bar');
  if (!att) { bar.classList.add('hidden'); $('att-preview').innerHTML = ''; return; }
  bar.classList.remove('hidden');
  $('att-preview').innerHTML = `<div class="fname">بيرفع ${esc(att.name)}…</div>`;
}

/* ---------- polling ---------- */
function startPoll() {
  stopPoll();
  state.poll = setInterval(async () => {
    try { await refresh(false); } catch {}
  }, 3000);
}
function stopPoll() {
  if (state.poll) clearInterval(state.poll);
  state.poll = null;
}

$('refresh').addEventListener('click', async () => {
  hideBanner();
  try { await loadRooms(); await refresh(true); } catch {}
});
$('back').addEventListener('click', () => {
  $('app').classList.remove('open');
  stopPoll();
});

/* ---------- theme ---------- */
function applyTheme(mode) {
  document.documentElement.dataset.theme = mode;
  localStorage.setItem('wasla_theme', mode);
  const icon = mode === 'dark' ? '☀️' : '🌙';
  ['theme', 'theme2'].forEach((id) => { const el = $(id); if (el) el.textContent = icon; });
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', mode === 'dark' ? '#202c33' : '#075e54');
}
function toggleTheme() {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
}
['theme', 'theme2'].forEach((id) => { const el = $(id); if (el) el.addEventListener('click', toggleTheme); });
applyTheme(localStorage.getItem('wasla_theme') || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));

/* ---------- start ---------- */
(async function init() {
  if (!state.code) return;
  try {
    const res = await api('/login', { method: 'POST', body: { code: state.code } });
    state.me = res.me || state.me;
    state.roomId = res.roomId;
    await boot();
  } catch {
    logout();
  }
})();
