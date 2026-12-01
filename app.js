// 好友行事曆 — 主程式
// 架構：純前端網頁 + Firebase（登入、群組、待辦、忙碌時段）+ Google Calendar API（行程本身）

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithCredential, onAuthStateChanged, signOut,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, doc, setDoc, addDoc, updateDoc, deleteDoc, collection, query, where,
  onSnapshot, getDocs, writeBatch,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { firebaseConfig, GOOGLE_CLIENT_ID } from './firebase-config.js';
import { mergeIntervals, findFreeSlots } from './slots.js';

const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
const db = getFirestore(fbApp);

const CAL_SCOPE = 'https://www.googleapis.com/auth/calendar';
const SCOPES = `openid email profile ${CAL_SCOPE}`;
const CAL_API = 'https://www.googleapis.com/calendar/v3';
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Taipei';
const COLORS = ['#2563eb', '#16a34a', '#ea580c', '#9333ea', '#db2777', '#0891b2', '#ca8a04', '#dc2626'];
const BUSY_DAYS = 60; // 忙碌時段公開未來幾天
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;
const esc = (s = '') => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- 日期小工具 ----------
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const startOfMonth = (d) => new Date(d.getFullYear(), d.getMonth(), 1);
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const makeDate = (dateStr, timeStr) => { const d = parseDate(dateStr); const [h, m] = timeStr.split(':').map(Number); d.setHours(h, m, 0, 0); return d; };
const dayLabel = (d) => `${d.getMonth() + 1}/${d.getDate()}（${WEEK[d.getDay()]}）`;
function ago(ms) {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return '剛剛';
  if (min < 60) return `${min} 分鐘前`;
  if (min < 1440) return `${Math.round(min / 60)} 小時前`;
  return `${Math.round(min / 1440)} 天前`;
}

// ---------- 狀態 ----------
const state = {
  me: null,
  groups: [],
  todos: [],
  events: [],
  month: startOfMonth(new Date()),
  selDay: startOfDay(new Date()),
  tab: 'cal',
  unsub: [],
};

// ---------- 小提示 ----------
let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}
// 包裝按鈕動作：執行中停用按鈕、出錯就顯示訊息
async function run(btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (e) { console.error(e); toast(e.message || String(e)); } finally { if (btn) btn.disabled = false; }
}

// =====================================================================
//  Google 授權（Google Identity Services）
//  Google 給網頁的授權每小時過期；過期時跳出「點這裡繼續」，點一下就好
// =====================================================================
function gisReady() {
  return new Promise((resolve) => {
    const check = () => (window.google?.accounts?.oauth2 ? resolve() : setTimeout(check, 100));
    check();
  });
}

async function requestToken(prompt, hint) {
  await gisReady();
  return new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: GOOGLE_CLIENT_ID,
      scope: SCOPES,
      prompt,
      login_hint: hint,
      callback: (resp) => {
        if (resp.error) return reject(new Error(resp.error_description || resp.error));
        if (!google.accounts.oauth2.hasGrantedAllScopes(resp, CAL_SCOPE)) {
          return reject(new Error('登入時要勾選「Google 日曆」權限才能使用，請再登入一次'));
        }
        const tok = { value: resp.access_token, exp: Date.now() + (Number(resp.expires_in) - 60) * 1000 };
        sessionStorage.setItem('gtok', JSON.stringify(tok));
        resolve(tok.value);
      },
      error_callback: (err) => reject(new Error(err?.type === 'popup_closed' ? '登入視窗被關掉了' : (err?.message || '登入失敗，請檢查瀏覽器是否擋了彈出視窗'))),
    });
    client.requestAccessToken();
  });
}

function currentToken() {
  try {
    const t = JSON.parse(sessionStorage.getItem('gtok'));
    if (t && t.exp > Date.now()) return t.value;
  } catch { /* 忽略 */ }
  return null;
}

let reauthWaiters = [];
function ensureToken() {
  const t = currentToken();
  if (t) return Promise.resolve(t);
  // 瀏覽器規定彈出視窗一定要由使用者點擊觸發，所以先顯示按鈕
  return new Promise((resolve, reject) => {
    reauthWaiters.push({ resolve, reject });
    $('reauth').classList.remove('hidden');
  });
}
$('btnReauth').onclick = () => run($('btnReauth'), async () => {
  const t = await requestToken('', state.me?.email);
  $('reauth').classList.add('hidden');
  const waiters = reauthWaiters;
  reauthWaiters = [];
  waiters.forEach((w) => w.resolve(t));
});

// 呼叫 Google Calendar API
async function gapi(path, { method = 'GET', body, query: q, retry = true } = {}) {
  const token = await ensureToken();
  const url = new URL(CAL_API + path);
  if (q) Object.entries(q).forEach(([k, v]) => { if (v !== undefined && v !== null) url.searchParams.set(k, v); });
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && retry) {
    sessionStorage.removeItem('gtok');
    return gapi(path, { method, body, query: q, retry: false });
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(`Google 行事曆：${data?.error?.message || res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// =====================================================================
//  登入 / 登出
// =====================================================================
$('btnLogin').onclick = () => run($('btnLogin'), async () => {
  $('loginMsg').textContent = '';
  try {
    const token = await requestToken('select_account');
    await signInWithCredential(auth, GoogleAuthProvider.credential(null, token));
  } catch (e) {
    $('loginMsg').textContent = e.message;
  }
});

$('btnMe').onclick = async () => {
  if (!confirm(`目前登入：${state.me.email}\n\n要登出嗎？`)) return;
  sessionStorage.removeItem('gtok');
  await signOut(auth);
};

onAuthStateChanged(auth, async (user) => {
  state.unsub.forEach((f) => f());
  state.unsub = [];
  if (!user) {
    state.me = null;
    $('app').classList.add('hidden');
    $('login').classList.remove('hidden');
    return;
  }
  state.me = {
    uid: user.uid,
    email: (user.email || '').toLowerCase(),
    name: user.displayName || user.email,
    photo: user.photoURL || '',
  };
  try {
    await setDoc(doc(db, 'users', user.uid), { email: state.me.email, name: state.me.name, photo: state.me.photo }, { merge: true });
  } catch (e) {
    if (e.code === 'permission-denied') {
      const email = state.me.email;
      await signOut(auth);
      $('loginMsg').textContent = `${email} 不在好友名單裡，請管理者把這個 Gmail 加進名單。`;
      return;
    }
    toast(e.message);
  }
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  const av = $('btnMe');
  if (state.me.photo) { av.style.backgroundImage = `url("${state.me.photo}")`; av.textContent = ''; } else { av.textContent = state.me.name.slice(0, 1); }
  initFreeForm();
  startListeners();
  renderAll();
});

// =====================================================================
//  Firestore 即時資料
// =====================================================================
let firstGroups = true;
function startListeners() {
  const email = state.me.email;
  firstGroups = true;
  state.unsub.push(onSnapshot(
    query(collection(db, 'groups'), where('memberEmails', 'array-contains', email)),
    async (snap) => {
      state.groups = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      renderGroups(); renderScopes(); renderLegend();
      await joinGroupCalendars();
      await loadEvents();
      if (firstGroups) { firstGroups = false; publishBusy().catch((e) => console.warn('publishBusy', e)); }
    },
    (err) => toast(`讀取群組失敗：${err.message}`),
  ));
  state.unsub.push(onSnapshot(
    query(collection(db, 'todos'), where('visibleTo', 'array-contains', email)),
    (snap) => {
      state.todos = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderTodos(); renderMonth(); renderDay();
    },
    (err) => toast(`讀取待辦失敗：${err.message}`),
  ));
}

// 行事曆清單：我的主要行事曆 + 每個群組的共用行事曆
function calendars() {
  const list = [{ id: 'primary', name: '我的行事曆', color: COLORS[0], groupId: null }];
  state.groups.forEach((g, i) => {
    if (g.calendarId) list.push({ id: g.calendarId, name: g.name, color: COLORS[(i + 1) % COLORS.length], groupId: g.id });
  });
  return list;
}

// 被加進群組的人：把群組行事曆加到自己的 Google 行事曆清單（iPhone 才看得到）
async function joinGroupCalendars() {
  const key = `joinedCals:${state.me.uid}`;
  const joined = new Set(JSON.parse(localStorage.getItem(key) || '[]'));
  for (const g of state.groups) {
    if (!g.calendarId || joined.has(g.calendarId)) continue;
    if (g.ownerUid === state.me.uid) { joined.add(g.calendarId); continue; }
    try {
      await gapi('/users/me/calendarList', { method: 'POST', body: { id: g.calendarId } });
      joined.add(g.calendarId);
      toast(`已把「${g.name}」加到你的 Google 行事曆`);
    } catch (e) {
      if (e.status === 409) joined.add(g.calendarId);
      else console.warn('加入群組行事曆失敗', g.name, e);
    }
  }
  localStorage.setItem(key, JSON.stringify([...joined]));
}

// =====================================================================
//  行程
// =====================================================================
let loadSeq = 0;
async function loadEvents() {
  if (!state.me) return;
  const seq = ++loadSeq;
  const m = state.month;
  const from = new Date(m.getFullYear(), m.getMonth(), 1 - 7);
  const to = new Date(m.getFullYear(), m.getMonth() + 1, 1 + 7);
  const results = await Promise.all(calendars().map(async (cal) => {
    try {
      const items = [];
      let pageToken;
      do {
        const r = await gapi(`/calendars/${enc(cal.id)}/events`, {
          query: { timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250', pageToken },
        });
        items.push(...(r.items || []));
        pageToken = r.nextPageToken;
      } while (pageToken);
      return items.filter((ev) => ev.status !== 'cancelled' && ev.start).map((ev) => normEvent(ev, cal));
    } catch (e) {
      console.warn('讀取行程失敗', cal.name, e);
      if (cal.id === 'primary') toast(e.message);
      return [];
    }
  }));
  if (seq !== loadSeq) return; // 已經切到別的月份
  state.events = results.flat().sort((a, b) => a.start - b.start);
  renderMonth(); renderDay();
}

function normEvent(ev, cal) {
  const allDay = !!ev.start.date;
  return {
    id: ev.id,
    calId: cal.id,
    cal,
    title: ev.summary || '（無標題）',
    allDay,
    start: allDay ? parseDate(ev.start.date) : new Date(ev.start.dateTime),
    end: allDay ? parseDate(ev.end.date) : new Date(ev.end.dateTime), // 整天行程的結束日不包含
    location: ev.location || '',
    description: ev.description || '',
    creator: ev.creator?.email || '',
  };
}

function eventsOn(day) {
  const s = startOfDay(day);
  const e = addDays(s, 1);
  return state.events.filter((ev) => ev.start < e && (ev.end > s || +ev.start === +s));
}
function todosDue(day) {
  const key = ymd(day);
  return state.todos.filter((t) => t.due === key);
}

// 我的忙碌時段（只存時間，不存內容），讓群組好友可以找共同空檔
let busyTimer;
function publishBusySoon() { clearTimeout(busyTimer); busyTimer = setTimeout(() => publishBusy().catch(console.warn), 3000); }
async function publishBusy() {
  if (!state.me) return;
  const from = startOfDay(new Date());
  const to = addDays(from, BUSY_DAYS);
  const items = calendars().map((c) => ({ id: c.id === 'primary' ? state.me.email : c.id }));
  const r = await gapi('/freeBusy', { method: 'POST', body: { timeMin: from.toISOString(), timeMax: to.toISOString(), timeZone: TZ, items } });
  const all = [];
  Object.values(r.calendars || {}).forEach((c) => (c.busy || []).forEach((b) => all.push({ s: Date.parse(b.start), e: Date.parse(b.end) })));
  const busy = mergeIntervals(all);
  await setDoc(doc(db, 'users', state.me.uid), { busy, busyUpdated: Date.now(), busyUntil: to.getTime() }, { merge: true });
}

// ---------- 行程表單 ----------
let editing = null;
function openEventForm(ev, preset = {}) {
  editing = ev;
  $('eventFormTitle').textContent = ev ? '編輯行程' : '新增行程';
  const cals = calendars();
  $('evCal').innerHTML = cals.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  $('evCal').value = ev ? ev.calId : (preset.calId || 'primary');
  $('evCal').disabled = !!ev;

  let start;
  if (ev) start = ev.start;
  else if (preset.start) start = preset.start;
  else {
    const now = new Date();
    start = sameDay(state.selDay, now)
      ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1)
      : new Date(state.selDay.getFullYear(), state.selDay.getMonth(), state.selDay.getDate(), 9);
  }
  let end = ev ? ev.end : (preset.end || new Date(start.getTime() + 3600e3));
  const allDay = ev ? ev.allDay : false;
  if (allDay) end = addDays(end, -1); // 顯示成「含當天」

  $('evTitle').value = ev?.title === '（無標題）' ? '' : (ev?.title || preset.title || '');
  $('evAllDay').checked = allDay;
  $('evStartDate').value = ymd(start);
  $('evEndDate').value = ymd(end);
  $('evStartTime').value = allDay ? '09:00' : hm(start);
  $('evEndTime').value = allDay ? '10:00' : hm(end);
  $('evLoc').value = ev?.location || '';
  $('evDesc').value = ev?.description || '';
  $('evDelete').classList.toggle('hidden', !ev);
  toggleTimeInputs();
  $('eventSheet').classList.remove('hidden');
  if (!ev) setTimeout(() => $('evTitle').focus(), 50);
}
function closeEventForm() { $('eventSheet').classList.add('hidden'); editing = null; }
function toggleTimeInputs() {
  document.querySelectorAll('.time-only').forEach((el) => el.classList.toggle('hidden', $('evAllDay').checked));
}
$('evAllDay').onchange = toggleTimeInputs;
$('evCancel').onclick = closeEventForm;
$('eventSheet').onclick = (e) => { if (e.target === $('eventSheet')) closeEventForm(); };
$('evStartDate').onchange = () => { if ($('evEndDate').value < $('evStartDate').value) $('evEndDate').value = $('evStartDate').value; };

$('eventForm').onsubmit = (e) => {
  e.preventDefault();
  run($('evSave'), async () => {
    const allDay = $('evAllDay').checked;
    const sd = $('evStartDate').value;
    const ed = $('evEndDate').value;
    const body = {
      summary: $('evTitle').value.trim(),
      location: $('evLoc').value.trim(),
      description: $('evDesc').value.trim(),
    };
    if (allDay) {
      if (ed < sd) throw new Error('結束日期不能早於開始日期');
      body.start = { date: sd };
      body.end = { date: ymd(addDays(parseDate(ed), 1)) };
      // 編輯時從「有時間」改成「整天」，要把舊的時間清掉
      if (editing) {
        Object.assign(body.start, { dateTime: null, timeZone: null });
        Object.assign(body.end, { dateTime: null, timeZone: null });
      }
    } else {
      const s = makeDate(sd, $('evStartTime').value || '09:00');
      const en = makeDate(ed, $('evEndTime').value || '10:00');
      if (en <= s) throw new Error('結束時間要晚於開始時間');
      body.start = { dateTime: s.toISOString(), timeZone: TZ };
      body.end = { dateTime: en.toISOString(), timeZone: TZ };
      if (editing) { body.start.date = null; body.end.date = null; }
    }
    if (editing) {
      await gapi(`/calendars/${enc(editing.calId)}/events/${enc(editing.id)}`, { method: 'PATCH', body });
      toast('已更新');
    } else {
      await gapi(`/calendars/${enc($('evCal').value)}/events`, { method: 'POST', body });
      toast('已新增，會同步到 Google 和 iPhone 行事曆');
    }
    state.selDay = parseDate(sd);
    const sm = startOfMonth(state.selDay);
    if (+sm !== +state.month) state.month = sm;
    closeEventForm();
    await loadEvents();
    publishBusySoon();
  });
};

$('evDelete').onclick = () => run($('evDelete'), async () => {
  if (!editing || !confirm(`確定要刪除「${editing.title}」嗎？`)) return;
  await gapi(`/calendars/${enc(editing.calId)}/events/${enc(editing.id)}`, { method: 'DELETE' });
  closeEventForm();
  toast('已刪除');
  await loadEvents();
  publishBusySoon();
});

// =====================================================================
//  畫面：行事曆
// =====================================================================
function renderLegend() {
  $('legend').innerHTML = calendars().map((c) => `<span><i style="background:${c.color}"></i>${esc(c.name)}</span>`).join('')
    + '<span><i style="border:1.5px solid var(--muted)"></i>待辦期限</span>';
}

function renderMonth() {
  const m = state.month;
  $('monthLabel').textContent = `${m.getFullYear()} 年 ${m.getMonth() + 1} 月`;
  const gridStart = addDays(m, -m.getDay());
  const today = new Date();
  let html = '';
  for (let i = 0; i < 42; i++) {
    const d = addDays(gridStart, i);
    const evs = eventsOn(d);
    const tds = todosDue(d).filter((t) => !t.done);
    const cls = ['cell', d.getMonth() !== m.getMonth() && 'other', sameDay(d, today) && 'today', sameDay(d, state.selDay) && 'sel', d.getDay() === 0 && 'holiday']
      .filter(Boolean).join(' ');
    const dots = evs.slice(0, 5).map((ev) => `<i style="background:${ev.cal.color}"></i>`).join('') + (tds.length ? '<i class="todo-dot"></i>' : '');
    const minis = evs.slice(0, 3).map((ev) => `<span class="mini" style="background:${ev.cal.color}">${ev.allDay ? '' : hm(ev.start) + ' '}${esc(ev.title)}</span>`).join('')
      + tds.slice(0, 1).map((t) => `<span class="mini todo">☐ ${esc(t.title)}</span>`).join('');
    const more = evs.length + tds.length > 4 ? `<span class="mini more">還有 ${evs.length + tds.length - 4} 項</span>` : '';
    html += `<button class="${cls}" data-date="${ymd(d)}"><span class="num">${d.getDate()}</span><span class="dots">${dots}</span>${minis}${more}</button>`;
  }
  $('monthGrid').innerHTML = html;
}

$('monthGrid').onclick = (e) => {
  const cell = e.target.closest('.cell');
  if (!cell) return;
  state.selDay = parseDate(cell.dataset.date);
  if (state.selDay.getMonth() !== state.month.getMonth()) { state.month = startOfMonth(state.selDay); loadEvents(); }
  renderMonth(); renderDay();
};

function renderDay() {
  const d = state.selDay;
  $('dayTitle').textContent = `${d.getMonth() + 1} 月 ${d.getDate()} 日（${WEEK[d.getDay()]}）`;
  const evs = eventsOn(d);
  const tds = todosDue(d);
  let html = evs.map((ev) => {
    const time = ev.allDay ? '整天' : `${hm(ev.start)} – ${hm(ev.end)}${sameDay(ev.start, ev.end) ? '' : '（跨日）'}`;
    return `<div class="item clickable" data-ev="${esc(ev.calId)}|${esc(ev.id)}" style="border-left-color:${ev.cal.color}">
      <div class="body"><div class="t">${esc(ev.title)}</div>
      <div class="sub">${time} · ${esc(ev.cal.name)}${ev.location ? ' · 📍' + esc(ev.location) : ''}</div></div></div>`;
  }).join('');
  html += tds.map(todoItemHtml).join('');
  $('dayList').innerHTML = html || '<div class="empty">這天沒有行程，按右下角 ＋ 新增</div>';
}

$('dayList').onclick = (e) => {
  const it = e.target.closest('[data-ev]');
  if (!it) return;
  const [calId, id] = it.dataset.ev.split('|');
  const ev = state.events.find((x) => x.calId === calId && x.id === id);
  if (ev) openEventForm(ev);
};

$('prevMonth').onclick = () => { state.month = new Date(state.month.getFullYear(), state.month.getMonth() - 1, 1); renderMonth(); loadEvents(); };
$('nextMonth').onclick = () => { state.month = new Date(state.month.getFullYear(), state.month.getMonth() + 1, 1); renderMonth(); loadEvents(); };
$('todayBtn').onclick = () => { state.selDay = startOfDay(new Date()); state.month = startOfMonth(state.selDay); renderMonth(); renderDay(); loadEvents(); };
$('fabEvent').onclick = () => openEventForm(null);
$('btnRefresh').onclick = () => run($('btnRefresh'), async () => { await loadEvents(); await publishBusy(); toast('已更新'); });

// =====================================================================
//  畫面：待辦
// =====================================================================
function scopeName(t) {
  if (!t.groupId) return '個人';
  return state.groups.find((g) => g.id === t.groupId)?.name || '群組';
}
function todoItemHtml(t) {
  const today = ymd(new Date());
  const overdue = !t.done && t.due && t.due < today;
  const subs = [];
  if (t.due) subs.push(`<span class="${overdue ? 'overdue' : ''}">期限 ${dayLabel(parseDate(t.due))}${overdue ? '（已過期）' : ''}</span>`);
  subs.push(esc(scopeName(t)));
  if (t.groupId && t.createdBy) subs.push(`${esc(t.createdBy)} 建立`);
  if (t.done && t.doneBy) subs.push(`${esc(t.doneBy)} 完成`);
  return `<div class="item ${t.done ? 'done' : ''}" data-todo="${t.id}">
    <input type="checkbox" ${t.done ? 'checked' : ''} data-act="toggle">
    <div class="body"><div class="t">${esc(t.title)}</div><div class="sub">${subs.join(' · ')}</div></div>
    <button class="x" data-act="del" title="刪除">×</button></div>`;
}

function renderScopes() {
  const opts = '<option value="me">自己（個人）</option>' + state.groups.map((g) => `<option value="${g.id}">群組：${esc(g.name)}</option>`).join('');
  const keep = $('todoScope').value;
  $('todoScope').innerHTML = opts;
  if ([...$('todoScope').options].some((o) => o.value === keep)) $('todoScope').value = keep;

  const fKeep = $('todoFilter').value;
  $('todoFilter').innerHTML = '<option value="all">全部</option><option value="me">個人</option>'
    + state.groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
  if ([...$('todoFilter').options].some((o) => o.value === fKeep)) $('todoFilter').value = fKeep;

  const gKeep = $('freeGroup').value;
  $('freeGroup').innerHTML = state.groups.length
    ? state.groups.map((g) => `<option value="${g.id}">${esc(g.name)}（${g.memberEmails.length} 人）</option>`).join('')
    : '<option value="">（請先到「群組」建立群組）</option>';
  if ([...$('freeGroup').options].some((o) => o.value === gKeep)) $('freeGroup').value = gKeep;
}

function renderTodos() {
  const f = $('todoFilter').value || 'all';
  const list = state.todos.filter((t) => f === 'all' || (f === 'me' ? !t.groupId : t.groupId === f));
  const open = list.filter((t) => !t.done).sort((a, b) => (a.due || '9999') .localeCompare(b.due || '9999') || (a.createdAt || 0) - (b.createdAt || 0));
  const done = list.filter((t) => t.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)).slice(0, 50);
  $('todoList').innerHTML = open.map(todoItemHtml).join('') || '<div class="empty">沒有未完成的待辦 🎉</div>';
  $('doneList').innerHTML = done.map(todoItemHtml).join('');
  $('doneSummary').textContent = `已完成（${done.length}）`;
}
$('todoFilter').onchange = renderTodos;

$('todoForm').onsubmit = (e) => {
  e.preventDefault();
  const btn = e.submitter;
  run(btn, async () => {
    const title = $('todoTitle').value.trim();
    if (!title) return;
    const g = state.groups.find((x) => x.id === $('todoScope').value);
    await addDoc(collection(db, 'todos'), {
      title,
      due: $('todoDue').value || null,
      done: false,
      doneBy: null,
      doneAt: null,
      groupId: g ? g.id : null,
      visibleTo: g ? g.memberEmails : [state.me.email],
      createdBy: state.me.name,
      createdByUid: state.me.uid,
      createdAt: Date.now(),
    });
    $('todoTitle').value = '';
    $('todoDue').value = '';
  });
};

async function onTodoClick(e) {
  const it = e.target.closest('[data-todo]');
  const act = e.target.dataset.act;
  if (!it || !act) return;
  const t = state.todos.find((x) => x.id === it.dataset.todo);
  if (!t) return;
  await run(null, async () => {
    if (act === 'toggle') {
      const done = e.target.checked;
      await updateDoc(doc(db, 'todos', t.id), { done, doneBy: done ? state.me.name : null, doneAt: done ? Date.now() : null });
    } else if (act === 'del' && confirm(`刪除待辦「${t.title}」？`)) {
      await deleteDoc(doc(db, 'todos', t.id));
    }
  });
}
['todoList', 'doneList', 'dayList'].forEach((id) => $(id).addEventListener('click', onTodoClick));

// =====================================================================
//  畫面：群組
// =====================================================================
function parseEmails(text) {
  return [...new Set(text.split(/[\s,;，、]+/).map((s) => s.trim().toLowerCase()).filter((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)))];
}

async function shareCalendar(calendarId, email) {
  await gapi(`/calendars/${enc(calendarId)}/acl`, {
    method: 'POST',
    query: { sendNotifications: 'false' },
    body: { role: 'writer', scope: { type: 'user', value: email } },
  });
}

// 成員變動時，同步更新群組待辦的可見名單
async function syncGroupTodos(groupId, memberEmails) {
  const list = state.todos.filter((t) => t.groupId === groupId);
  for (let i = 0; i < list.length; i += 400) {
    const batch = writeBatch(db);
    list.slice(i, i + 400).forEach((t) => batch.update(doc(db, 'todos', t.id), { visibleTo: memberEmails }));
    await batch.commit();
  }
}

$('groupForm').onsubmit = (e) => {
  e.preventDefault();
  run(e.submitter, async () => {
    const name = $('groupName').value.trim();
    if (!name) return;
    const others = parseEmails($('groupEmails').value).filter((x) => x !== state.me.email);
    const cal = await gapi('/calendars', { method: 'POST', body: { summary: `👥 ${name}`, timeZone: TZ } });
    const failed = [];
    for (const em of others) {
      try { await shareCalendar(cal.id, em); } catch (err) { console.warn(err); failed.push(em); }
    }
    const members = [state.me.email, ...others.filter((x) => !failed.includes(x))];
    await addDoc(collection(db, 'groups'), {
      name, calendarId: cal.id, ownerUid: state.me.uid, ownerEmail: state.me.email, memberEmails: members, createdAt: Date.now(),
    });
    $('groupName').value = '';
    $('groupEmails').value = '';
    toast(failed.length ? `群組已建立，但這些信箱分享失敗：${failed.join('、')}` : `已建立群組「${name}」`);
  });
};

function renderGroups() {
  if (!state.groups.length) {
    $('groupList').innerHTML = '<div class="empty">還沒有群組。建立一個，把好友的 Gmail 加進去吧！</div>';
    return;
  }
  $('groupList').innerHTML = state.groups.map((g) => {
    const owner = g.ownerUid === state.me.uid;
    const chips = g.memberEmails.map((em) => `<span class="chip">${esc(em)}${em === g.ownerEmail ? ' 👑' : ''}${
      owner && em !== state.me.email ? `<button data-act="rm" data-email="${esc(em)}" title="移除">×</button>` : ''}</span>`).join('');
    return `<div class="card" data-group="${g.id}">
      <h3>${esc(g.name)}${owner ? '<span class="badge">我建立的</span>' : ''}</h3>
      <div class="hint">在 Google／iPhone 行事曆裡的名字：👥 ${esc(g.name)}</div>
      <div class="members">${chips}</div>
      ${owner ? `<div class="row"><input class="grow" placeholder="新增成員的 Gmail" data-input="add">
        <button class="ghost" data-act="add">加入</button></div>
        <div class="row"><span class="grow"></span><button class="danger small-btn" data-act="delgroup">刪除群組</button></div>`
      : '<div class="hint">想退出或改名，請找群組建立者（👑）。</div>'}
    </div>`;
  }).join('');
}

$('groupList').onclick = (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const card = btn.closest('[data-group]');
  const g = state.groups.find((x) => x.id === card.dataset.group);
  if (!g) return;
  run(btn, async () => {
    if (btn.dataset.act === 'add') {
      const input = card.querySelector('[data-input="add"]');
      const emails = parseEmails(input.value).filter((x) => !g.memberEmails.includes(x));
      if (!emails.length) throw new Error('請輸入正確的 Gmail（或這個人已經在群組裡）');
      for (const em of emails) await shareCalendar(g.calendarId, em);
      const members = [...g.memberEmails, ...emails];
      await updateDoc(doc(db, 'groups', g.id), { memberEmails: members });
      await syncGroupTodos(g.id, members);
      input.value = '';
      toast('已加入');
    } else if (btn.dataset.act === 'rm') {
      const em = btn.dataset.email;
      if (!confirm(`把 ${em} 移出「${g.name}」？`)) return;
      try {
        await gapi(`/calendars/${enc(g.calendarId)}/acl/${enc('user:' + em)}`, { method: 'DELETE' });
      } catch (err) { if (err.status !== 404) throw err; }
      const members = g.memberEmails.filter((x) => x !== em);
      await syncGroupTodos(g.id, members);
      await updateDoc(doc(db, 'groups', g.id), { memberEmails: members });
      toast('已移除');
    } else if (btn.dataset.act === 'delgroup') {
      if (!confirm(`確定刪除群組「${g.name}」？\n\n群組的共用行事曆、裡面的所有行程和群組待辦都會一起刪除，無法復原。`)) return;
      try {
        await gapi(`/calendars/${enc(g.calendarId)}`, { method: 'DELETE' });
      } catch (err) { if (err.status !== 404 && err.status !== 410) throw err; }
      const todos = state.todos.filter((t) => t.groupId === g.id);
      for (let i = 0; i < todos.length; i += 400) {
        const batch = writeBatch(db);
        todos.slice(i, i + 400).forEach((t) => batch.delete(doc(db, 'todos', t.id)));
        await batch.commit();
      }
      await deleteDoc(doc(db, 'groups', g.id));
      toast('群組已刪除');
    }
  });
};

// =====================================================================
//  畫面：約時間（找共同空檔）
// =====================================================================
function initFreeForm() {
  const today = startOfDay(new Date());
  if (!$('freeFrom').value) $('freeFrom').value = ymd(today);
  if (!$('freeTo').value) $('freeTo').value = ymd(addDays(today, 6));
}

let lastSlots = [];
$('btnFind').onclick = () => run($('btnFind'), async () => {
  const g = state.groups.find((x) => x.id === $('freeGroup').value);
  if (!g) throw new Error('請先建立或選擇一個群組');
  const from = parseDate($('freeFrom').value);
  const to = parseDate($('freeTo').value);
  const dayStart = $('freeStart').value || '09:00';
  const dayEnd = $('freeEnd').value || '22:00';
  const minMinutes = Number($('freeDur').value);
  if (to < from) throw new Error('結束日期不能早於開始日期');
  if (dayEnd <= dayStart) throw new Error('每天的結束時間要晚於開始時間');

  $('freeResult').innerHTML = '<div class="empty">計算中…</div>';
  await publishBusy(); // 先更新自己的

  const users = [];
  for (let i = 0; i < g.memberEmails.length; i += 30) {
    const snap = await getDocs(query(collection(db, 'users'), where('email', 'in', g.memberEmails.slice(i, i + 30))));
    snap.forEach((d) => users.push(d.data()));
  }
  const ready = users.filter((u) => u.busyUpdated);
  const missing = g.memberEmails.filter((em) => !ready.some((u) => u.email === em));
  const busy = ready.flatMap((u) => u.busy || []);
  // 資料範圍：每個人只公開到 busyUntil，之後的日子沒有資料
  const coverUntil = Math.min(...ready.map((u) => u.busyUntil || 0));

  lastSlots = findFreeSlots({ busy, from, to, dayStart, dayEnd, minMinutes, now: Date.now() });

  const info = ready.map((u) => `${esc(u.name || u.email)}：資料更新於 ${ago(u.busyUpdated)}`);
  if (missing.length) info.push(`<span class="overdue">還沒登入過、沒有算進去：${missing.map(esc).join('、')}</span>`);
  if (coverUntil && to.getTime() >= coverUntil) info.push(`<span class="overdue">${dayLabel(new Date(coverUntil))} 之後有人還沒有資料，結果可能不準</span>`);
  info.push('好友的資料是他們上次打開這個網頁時更新的。');
  $('freeInfo').innerHTML = `<div class="card">${info.map((x) => `<div>${x}</div>`).join('')}</div>`;

  if (!lastSlots.length) {
    $('freeResult').innerHTML = '<div class="empty">這段期間找不到大家都有空的時間，試試放寬條件。</div>';
    return;
  }
  let html = '';
  let lastDay = '';
  lastSlots.forEach((s, i) => {
    const st = new Date(s.s);
    const en = new Date(s.e);
    const key = ymd(st);
    if (key !== lastDay) { html += `<div class="slot-day">${dayLabel(st)}</div>`; lastDay = key; }
    const mins = Math.round((s.e - s.s) / 60000);
    const len = mins >= 60 ? `${Math.floor(mins / 60)} 小時${mins % 60 ? ` ${mins % 60} 分` : ''}` : `${mins} 分鐘`;
    html += `<div class="item slot" style="border-left-color:var(--primary)"><div class="body"><div class="t">${hm(st)} – ${hm(en)}</div>
      <div class="sub">共 ${len}</div></div><button class="ghost small-btn" data-slot="${i}">約這個時間</button></div>`;
  });
  $('freeResult').innerHTML = html;
  $('freeResult').dataset.cal = g.calendarId;
});

$('freeResult').onclick = (e) => {
  const b = e.target.closest('[data-slot]');
  if (!b) return;
  const s = lastSlots[Number(b.dataset.slot)];
  const start = new Date(s.s);
  const end = new Date(Math.min(s.e, s.s + Number($('freeDur').value) * 60000));
  openEventForm(null, { calId: $('freeResult').dataset.cal, start, end });
};

// =====================================================================
//  分頁切換
// =====================================================================
const TAB_TITLES = { cal: '行事曆', todo: '待辦', groups: '群組', free: '約時間' };
document.querySelectorAll('.tabs button').forEach((b) => {
  b.onclick = () => {
    state.tab = b.dataset.tab;
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== `tab-${state.tab}`));
    $('hdrTitle').textContent = TAB_TITLES[state.tab];
    window.scrollTo(0, 0);
  };
});

function renderAll() {
  renderLegend(); renderScopes(); renderMonth(); renderDay(); renderTodos(); renderGroups();
}

// 從背景回到前景時，順便重新整理
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.me && currentToken()) { loadEvents(); publishBusySoon(); }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
