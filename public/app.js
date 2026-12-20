/* Wasla AI — client */
const $ = (id) => document.getElementById(id);

const state = {
  code: localStorage.getItem('wasla_code') || '',
  me: null,
  models: [],
  humans: [],
  rooms: [],
  room: null,
  roomMembers: [],
  messages: [],
  replyTo: null,
  poll: null,
  lastKey: '',
  sending: false,
  filter: '',
  invite: null,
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
  if (res.status === 401 && path !== '/login') {
    logout();
    throw new Error('unauthorized');
  }
  if (!res.ok) throw new Error(data.error || 'حصلت مشكلة');
  return data;
}

/* ---------- auth ---------- */
async function doLogin(code) {
  const res = await api('/login', { method: 'POST', body: { code } });
  state.code = code;
  localStorage.setItem('wasla_code', code);
  state.me = res.me;
  state.models = res.models || [];
  state.humans = res.humans || [];
  if (res.needsName) {
    showNamePrompt();
  } else {
    await boot();
  }
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = $('code').value.trim();
  if (!code) return;
  $('login-btn').disabled = true;
  $('login-err').textContent = '';
  try {
    await doLogin(code);
  } catch (err) {
    $('login-err').textContent = err.message === 'unauthorized' ? 'الكود غلط' : err.message;
  } finally {
    $('login-btn').disabled = false;
  }
});

function showNamePrompt() {
  $('login').classList.add('hidden');
  $('name-modal').classList.remove('hidden');
  $('name-input').value = '';
  setTimeout(() => $('name-input').focus(), 100);
}

$('name-save').addEventListener('click', async () => {
  const name = $('name-input').value.trim();
  if (!name) { $('name-err').textContent = 'اكتب اسمك'; return; }
  $('name-save').disabled = true;
  try {
    const res = await api('/me', { method: 'POST', body: { name } });
    state.me = res.me;
    $('name-modal').classList.add('hidden');
    await boot();
  } catch (err) {
    $('name-err').textContent = err.message;
  } finally {
    $('name-save').disabled = false;
  }
});
$('name-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('name-save').click(); });

function logout() {
  localStorage.removeItem('wasla_code');
  state.code = '';
  state.me = null;
  stopPoll();
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
}

async function boot() {
  $('login').classList.add('hidden');
  $('name-modal').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('me-line').textContent = (state.me.name || '') + ' · ' + (state.me.is_owner ? 'أونر' : 'عضو');
  const data = await api('/rooms');
  state.models = data.models || state.models;
  state.humans = data.humans || state.humans;
  state.me = data.me || state.me;
  state.rooms = data.rooms || [];
  if (!state.rooms.length) {
    if (!state.me.is_owner) {
      $('room-list').innerHTML = '<div style="padding:24px;text-align:center;color:#667781;font-size:13px">مفيش غرف لسه. استنى الأونر يضيفك.</div>';
      return;
    }
    const created = await api('/rooms', { method: 'POST', body: { name: 'غرفة أحمد', members: state.models.map((m) => m.id) } });
    state.rooms = [created.room];
  }
  renderRooms();
  openRoom(state.rooms[0].id);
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
  try {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(ts));
  } catch { return ''; }
}
function dayOf(ts) {
  try {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(ts));
  } catch { return ''; }
}
function person(id) {
  return state.models.find((m) => m.id === id)
    || state.humans.find((h) => h.id === id)
    || state.roomMembers.find((m) => m.id === id)
    || { id, name: id, color: '#667781', short: '?' };
}
function avatar(p, cls = '') {
  const bg = p.color || '#667781';
  return `<div class="avatar ${cls}" style="background:${bg}">${esc(p.short || (p.name || '?')[0])}</div>`;
}

/* ---------- room list ---------- */
function renderRooms() {
  const list = $('room-list');
  const q = state.filter.trim();
  const rooms = q ? state.rooms.filter((r) => r.name.includes(q)) : state.rooms;
  list.innerHTML = rooms.map((r) => {
    const preview = r.last_body
      ? `<b>${esc(r.last_author)}:</b> ${esc(r.last_body.slice(0, 70))}`
      : 'لسه مفيش رسايل';
    const first = person(r.members[0]);
    return `<div class="room-item ${state.room && state.room.id === r.id ? 'active' : ''}" data-room="${r.id}">
      <div class="avatar group"><span class="mini">${esc(first.short || 'و')}</span></div>
      <div class="txt">
        <div class="top"><span class="nm">${esc(r.name)}</span><span class="tm">${r.last_at ? timeOf(r.last_at) : ''}</span></div>
        <div class="pv">${preview}</div>
      </div>
      ${r.pending ? `<span class="badge">${r.pending}</span>` : ''}
    </div>`;
  }).join('') || '<div style="padding:24px;text-align:center;color:#667781;font-size:13px">مفيش غرف</div>';

  list.querySelectorAll('.room-item').forEach((el) => {
    el.addEventListener('click', () => openRoom(el.dataset.room));
  });
}

$('search').addEventListener('input', (e) => {
  state.filter = e.target.value;
  renderRooms();
});

/* ---------- open room ---------- */
async function openRoom(id) {
  const room = state.rooms.find((r) => r.id === id);
  if (!room) return;
  state.room = room;
  state.replyTo = null;
  state.lastKey = '';
  state.messages = [];
  $('empty-state').classList.add('hidden');
  $('chat-inner').classList.remove('hidden');
  $('app').classList.add('open');
  hideReply();
  renderRooms();
  renderHead();
  $('messages').innerHTML = '';
  await refresh();
  startPoll();
}

function renderHead() {
  const room = state.room;
  const members = room.members.map(person);
  $('room-name').textContent = room.name;
  $('room-members').textContent = members.map((m) => m.name).join(' · ');
  $('room-av').innerHTML = members.slice(0, 3).map((m) => avatar(m)).join('');
}

/* ---------- messages ---------- */
async function refresh() {
  if (!state.room) return;
  const data = await api('/rooms/' + state.room.id);
  state.room = { ...state.room, ...data.room };
  state.roomMembers = data.members || [];
  if (data.me) state.me = data.me;
  state.messages = data.messages || [];
  const key = state.messages.map((m) => m.id + ':' + m.status + ':' + m.body.length).join('|');
  if (key !== state.lastKey) {
    state.lastKey = key;
    renderMessages();
    syncRoomPreview();
    renderHead();
  }
}

function syncRoomPreview() {
  const last = [...state.messages].reverse().find((m) => m.body);
  const pending = state.messages.filter((m) => m.status === 'pending').length;
  const r = state.rooms.find((x) => x.id === state.room.id);
  if (r) {
    if (last) { r.last_body = last.body; r.last_author = last.author_name; r.last_at = last.at; }
    r.pending = pending;
    renderRooms();
  }
}

function renderMessages() {
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  const byId = new Map(state.messages.map((m) => [m.id, m]));
  let html = '';
  let lastDay = '';
  for (const m of state.messages) {
    const day = dayOf(m.at);
    if (day !== lastDay) { html += `<div class="day">${esc(day)}</div>`; lastDay = day; }
    html += bubble(m, byId);
  }
  box.innerHTML = html;
  box.querySelectorAll('[data-reply]').forEach((b) => {
    b.addEventListener('click', () => startReply(Number(b.dataset.reply)));
  });
  box.querySelectorAll('[data-retry]').forEach((b) => {
    b.addEventListener('click', () => retry(Number(b.dataset.retry)));
  });
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

function bubble(m, byId) {
  const out = state.me && m.author_id === state.me.id;
  const p = person(m.author_id);
  const color = m.author_color || p.color;
  const quoted = m.reply_to && byId.get(m.reply_to) ? byId.get(m.reply_to) : null;
  const qColor = quoted ? (quoted.author_color || person(quoted.author_id).color) : '#128c7e';

  let inner = '';
  if (!out) inner += `<div class="who">${esc(m.author_name)}</div>`;
  if (quoted) {
    inner += `<div class="quote" style="--mc:${qColor}"><div class="qn">${esc(quoted.author_name)}</div><div class="qt">${esc(quoted.body.slice(0, 140))}</div></div>`;
  }

  if (m.status === 'pending') {
    inner += `<div class="typing"><i></i><i></i><i></i></div>`;
  } else if (m.status === 'failed') {
    inner += `<div class="failed">مردش على الرسالة <button class="retry" data-retry="${m.id}">جرّب تاني</button></div>`;
  } else {
    inner += `<div class="body">${linkify(m.body)}</div>`;
    if (m.links && m.links.length) {
      inner += `<div class="links">${m.links.map((u) => `<a href="${esc(u)}" target="_blank" rel="noopener">قرأ اللينك</a>`).join('')}</div>`;
    }
  }

  inner += `<div class="meta"><span>${timeOf(m.at)}</span>${out ? '<span class="tick">✓✓</span>' : ''}</div>`;

  return `<div class="msg ${out ? 'out' : 'in'}">
    <div class="row">
      ${out ? '' : avatar({ ...p, color }, 'sm')}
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
  $('reply-author').textContent = m.author_name;
  $('reply-text').textContent = m.body.slice(0, 120) || 'رسالة';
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
  input.value = '';
  autoGrow();
  const replyTo = state.replyTo ? state.replyTo.id : null;
  hideReply();
  try {
    await api('/rooms/' + state.room.id + '/messages', { method: 'POST', body: { text, replyTo } });
    await refresh();
    const box = $('messages');
    box.scrollTop = box.scrollHeight;
  } catch (err) {
    input.value = text;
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

async function retry(id) {
  try {
    await api('/messages/' + id + '/retry', { method: 'POST', body: {} });
    await refresh();
  } catch {}
}

/* ---------- polling ---------- */
function startPoll() {
  stopPoll();
  state.poll = setInterval(() => { refresh().catch(() => {}); }, 1400);
}
function stopPoll() {
  if (state.poll) clearInterval(state.poll);
  state.poll = null;
}

/* ---------- members ---------- */
$('open-members').addEventListener('click', openMembers);
$('members-close').addEventListener('click', () => $('members').classList.add('hidden'));

async function openMembers() {
  if (!state.room) return;
  const data = await api('/rooms/' + state.room.id + '/members');
  state.roomMembers = data.members || [];
  const me = data.me || state.me;
  $('invite-box').classList.add('hidden');
  $('invite-err').textContent = '';
  $('new-invite').classList.toggle('hidden', !me.is_owner);
  $('member-list').innerHTML = state.roomMembers.map((m) => {
    const role = m.id === me.id ? 'أنت' : m.kind === 'model' ? 'موديل' : m.is_owner ? 'أونر' : 'عضو';
    const canRemove = me.is_owner && m.id !== me.id;
    return `<div class="member-row">
      ${avatar(m, 'sm')}
      <div class="m-txt"><div class="m-name">${esc(m.name)}</div><div class="m-role">${role}</div></div>
      ${canRemove ? `<button class="ghost sm danger" data-remove="${m.id}">شيل</button>` : ''}
    </div>`;
  }).join('');
  $('member-list').querySelectorAll('[data-remove]').forEach((b) => {
    b.addEventListener('click', () => removeMember(b.dataset.remove));
  });
  $('members').classList.remove('hidden');
}

async function removeMember(id) {
  try {
    await api('/rooms/' + state.room.id + '/members/' + id, { method: 'DELETE' });
    await refresh();
    await openMembers();
    renderRooms();
  } catch (err) {
    $('invite-err').textContent = err.message;
  }
}

$('new-invite').addEventListener('click', async () => {
  if (!state.room) return;
  $('new-invite').disabled = true;
  try {
    const res = await api('/rooms/' + state.room.id + '/invites', { method: 'POST', body: {} });
    state.invite = res.invite;
    $('invite-link').value = res.invite.link;
    $('invite-code').textContent = res.invite.code;
    $('invite-box').classList.remove('hidden');
  } catch (err) {
    $('invite-err').textContent = err.message;
  } finally {
    $('new-invite').disabled = false;
  }
});

$('copy-invite').addEventListener('click', async () => {
  const v = $('invite-link').value;
  try {
    await navigator.clipboard.writeText(v);
    $('copy-invite').textContent = 'اتنسخ ✓';
    setTimeout(() => { $('copy-invite').textContent = 'نسخ'; }, 1500);
  } catch {
    $('invite-link').select();
  }
});

/* ---------- new room ---------- */
$('new-room').addEventListener('click', () => {
  if (!state.me || !state.me.is_owner) return;
  $('room-name-input').value = '';
  $('model-picks').innerHTML = state.models.map((m) => `
    <label class="pick on" data-id="${m.id}">
      <input type="checkbox" checked />
      ${avatar(m, 'sm')}
      <span class="nm">${esc(m.name)}</span>
    </label>`).join('');
  $('model-picks').querySelectorAll('.pick').forEach((p) => {
    p.addEventListener('click', (e) => {
      if (e.target.tagName !== 'INPUT') {
        const cb = p.querySelector('input');
        cb.checked = !cb.checked;
        e.preventDefault();
      }
      p.classList.toggle('on', p.querySelector('input').checked);
    });
  });
  $('modal').classList.remove('hidden');
});
$('modal-cancel').addEventListener('click', () => $('modal').classList.add('hidden'));
$('modal-create').addEventListener('click', async () => {
  const name = $('room-name-input').value.trim() || 'غرفة جديدة';
  const members = [...$('model-picks').querySelectorAll('.pick')]
    .filter((p) => p.querySelector('input').checked)
    .map((p) => p.dataset.id);
  if (!members.length) return;
  const res = await api('/rooms', { method: 'POST', body: { name, members } });
  state.rooms.unshift(res.room);
  $('modal').classList.add('hidden');
  renderRooms();
  openRoom(res.room.id);
});

/* ---------- mobile back ---------- */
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
  const joinCode = new URLSearchParams(location.search).get('code');
  if (joinCode) {
    $('code').value = joinCode;
    history.replaceState({}, '', location.pathname);
    try { await doLogin(joinCode); return; } catch (err) {
      $('login-err').textContent = err.message === 'unauthorized' ? 'اللينك مش شغال أو استخدم قبل كده' : err.message;
      return;
    }
  }
  if (!state.code) return;
  try {
    await doLogin(state.code);
  } catch {
    logout();
  }
})();
