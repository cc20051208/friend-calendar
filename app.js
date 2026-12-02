// 好友行事曆 — 主程式
// 架構：純前端網頁 + Firebase（登入、群組、待辦、忙碌時段）+ Google Calendar API（行程本身）

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithCredential, onAuthStateChanged, signOut,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc, deleteField, collection, query, where,
  onSnapshot, getDocs, writeBatch, arrayUnion,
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
const COLORS = ['#2563eb', '#16a34a', '#ea580c', '#9333ea', '#db2777', '#0891b2', '#ca8a04', '#dc2626', '#4f46e5', '#0d9488', '#be185d', '#65a30d'];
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

// ---------- 邀請連結：網址 #invite=xxxx ----------
const INVITE_DAYS = 7;
{
  const inv = new URLSearchParams(location.hash.slice(1)).get('invite');
  if (inv) {
    sessionStorage.setItem('pendingInvite', inv);
    history.replaceState(null, '', location.pathname + location.search);
  }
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
  myGroupCals: {}, // groupId -> 我在這個群組的行事曆 ID（存在 users 文件，跨裝置共用）
  subscribed: [], // 我已加進 Google 行事曆清單的「別人的」群組行事曆
  hidden: new Set(), // 隱藏的行事曆：'me'、'todo'、'g:群組ID'、'm:群組ID:成員UID'
  extraAcl: {}, // groupId -> [{ calendarId, ours: [email], pre: [email] }]：我分享進群組的行事曆，程式加過哪些權限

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
    if (sessionStorage.getItem('pendingInvite') && !$('loginMsg').textContent) {
      $('loginMsg').textContent = '📨 你收到群組邀請，用 Google 登入就會自動加入。';
    }
    return;
  }
  state.me = {
    uid: user.uid,
    email: (user.email || '').toLowerCase(),
    name: user.displayName || user.email,
    photo: user.photoURL || '',
  };
  let joinedName = null;
  const pending = sessionStorage.getItem('pendingInvite');
  if (pending) {
    sessionStorage.removeItem('pendingInvite');
    try { joinedName = await acceptInvite(pending); } catch (e) { console.warn(e); $('loginMsg').textContent = e.message; }
  }
  try {
    await setDoc(doc(db, 'users', user.uid), { email: state.me.email, name: state.me.name, photo: state.me.photo }, { merge: true });
    const mine = (await getDoc(doc(db, 'users', user.uid))).data() || {};
    state.myGroupCals = mine.groupCals || {};
    state.subscribed = mine.subscribed || [];
    state.extraAcl = mine.extraAcl || {};
    state.hidden = new Set(mine.hiddenCals || []);
  } catch (e) {
    if (e.code === 'permission-denied') {
      const email = state.me.email;
      await signOut(auth);
      $('loginMsg').textContent = `${email} 還沒有使用權限。請跟朋友要一個「邀請連結」，用那個連結打開網頁再登入。`;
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
  if (joinedName) toast(`已加入群組「${joinedName}」🎉`);
});

// 用邀請連結加入：先登記「有使用權限」，再把自己加進群組
async function acceptInvite(id) {
  const snap = await getDoc(doc(db, 'invites', id));
  if (!snap.exists()) throw new Error('這個邀請連結無效或已被停用，請跟朋友要新的。');
  const inv = snap.data();
  if (inv.expiresAt < Date.now()) throw new Error('這個邀請連結已過期，請跟朋友要新的。');
  const em = state.me.email;
  if (inv.once) {
    if (inv.usedBy && inv.usedBy !== em) throw new Error('這個邀請連結只能用一次，已經被別人用過了，請跟朋友要新的。');
    if (!inv.usedBy) await updateDoc(doc(db, 'invites', id), { usedBy: em });
  }
  const al = await getDoc(doc(db, 'allowed', em)).catch(() => null);
  if (!al?.exists()) {
    try { await setDoc(doc(db, 'allowed', em), { invite: id, at: Date.now() }); } catch (e) { console.warn('登記權限', e); }
  }
  try {
    await updateDoc(doc(db, 'groups', inv.groupId), { memberEmails: arrayUnion(em), lastInvite: id });
  } catch (e) {
    if (e.code !== 'permission-denied') throw e; // 已經是成員時會被拒絕，可以忽略
  }
  return inv.groupName || '群組';
}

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
      await syncGroupCalendars(snap.metadata.fromCache);
      await loadEvents();
      if (firstGroups) { firstGroups = false; publishBusy().catch((e) => console.warn('publishBusy', e)); } else publishBusySoon();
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

// =====================================================================
//  群組行事曆的設計：
//  每個成員在每個群組都有一個「自己的」Google 行事曆，例如「👥 籃球團（智丞）」，
//  只用「檢視」權限分享給其他成員。網頁把同群組所有人的行事曆合起來顯示。
//  → 大家都看得到全部行程，但每個人只能改自己的（Google 本身就會擋，
//    從 Google 日曆或 iPhone 也改不了別人的）。
// =====================================================================
// 每個人一個固定顏色：我永遠是第一個（藍色），其他人依照在群組裡出現的順序
function personColor(email) {
  const order = [state.me.email];
  state.groups.forEach((g) => g.memberEmails.forEach((em) => { if (!order.includes(em)) order.push(em); }));
  const i = order.indexOf(email);
  return COLORS[(i < 0 ? order.length : i) % COLORS.length];
}
function groupColor(g) {
  const i = state.groups.findIndex((x) => x.id === g.id);
  return COLORS[(i + 1) % COLORS.length];
}
function myCalForGroup(g) {
  return g?.memberCals?.[state.me.uid]?.calendarId || null;
}

// 所有要顯示的行事曆：我的主要行事曆 + 每個群組裡每位成員的行事曆
function calendars() {
  const list = [{ id: 'primary', name: '我的行事曆', color: COLORS[0], groupId: null, mine: true, who: '我' }];
  const seen = new Set(['primary', state.me.email]);
  const add = (c) => { if (!seen.has(c.id)) { seen.add(c.id); list.push(c); } };
  state.groups.forEach((g) => {
    Object.entries(g.memberCals || {}).forEach(([uid, mc]) => {
      if (!mc?.calendarId || !g.memberEmails.includes(mc.email)) return;
      const mine = uid === state.me.uid;
      const who = mine ? '我' : (mc.name || mc.email);
      add({ id: mc.calendarId, name: g.name, color: personColor(mc.email), groupId: g.id, uid, mine, who });
      // 成員分享進群組的其他 Google 行事曆（整個行事曆，只能看）
      (mc.extra || []).forEach((x) => {
        // 我把自己的主要行事曆分享進群組：在我的畫面也算進這個群組
        if (mine && x.calendarId === state.me.email) {
          const p = list[0];
          if (!p.sharedGroups) p.sharedGroups = [];
          p.sharedGroups.push(g.id);
          return;
        }
        add({ id: x.calendarId, name: g.name, color: personColor(mc.email), groupId: g.id, uid, mine, who: `${who}・${x.name}`, extra: true });
      });
    });
  });
  return list;
}
// 我可以新增行程的行事曆（我的主要行事曆 + 我在各群組的行事曆）
function writableCals() {
  return calendars().filter((c) => c.mine && !c.extra);
}
// 屬於我自己的所有行事曆 ID（算忙碌時段用）
function myOwnCalIds() {
  const ids = new Set([state.me.email, ...Object.values(state.myGroupCals)]);
  state.groups.forEach((g) => (g.memberCals?.[state.me.uid]?.extra || []).forEach((x) => ids.add(x.calendarId)));
  return [...ids];
}

async function saveMyUserDoc(fields) {
  // 用 updateDoc 整個取代欄位，刪掉的項目才會真的消失
  await updateDoc(doc(db, 'users', state.me.uid), fields);
}

// 分享進群組的行事曆：這個人是否還需要這份權限（同一個行事曆可能分享到好幾個群組）
function extraStillNeeded(calendarId, email, exceptGroupId) {
  return state.groups.some((g) => g.id !== exceptGroupId
    && g.memberEmails.includes(email)
    && (g.memberCals?.[state.me.uid]?.extra || []).some((x) => x.calendarId === calendarId));
}
// 分享「檢視」權限；如果對方本來就有權限（你自己在 Google 日曆分享過），不去動它
async function grantReaderIfNew(calendarId, email) {
  try {
    await gapi(`/calendars/${enc(calendarId)}/acl/${enc('user:' + email)}`);
    return 'pre';
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  await shareCalendar(calendarId, email, 'reader');
  return 'ours';
}
async function revokeAcl(calendarId, email) {
  try {
    await gapi(`/calendars/${enc(calendarId)}/acl/${enc('user:' + email)}`, { method: 'DELETE' });
  } catch (e) { if (e.status !== 404) throw e; }
}

let syncing = false;
let syncAgain = false;
async function syncGroupCalendars(fromCache) {
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try {
    do {
      syncAgain = false;
      await syncOnce(fromCache);
    } while (syncAgain);
  } catch (e) {
    console.warn('同步群組行事曆失敗', e);
    toast(e.message);
  } finally {
    syncing = false;
  }
}

async function syncOnce(fromCache) {
  const me = state.me;
  let myCals = { ...state.myGroupCals };
  let userDocChanged = false;

  for (const g of state.groups) {
    const ref = doc(db, 'groups', g.id);
    if (!g.memberCals) {
      if (g.ownerUid !== me.uid) continue; // 等建立者補上欄位
      await updateDoc(ref, { memberCals: {} });
      g.memberCals = {};
    }

    // 1) 確保我在這個群組有自己的行事曆
    let mc = g.memberCals[me.uid];
    if (!mc?.calendarId) {
      let calendarId = myCals[g.id];
      if (!calendarId) {
        const cal = await gapi('/calendars', { method: 'POST', body: { summary: `👥 ${g.name}（${me.name}）`, timeZone: TZ } });
        calendarId = cal.id;
        myCals[g.id] = calendarId;
        userDocChanged = true;
      }
      mc = { calendarId, email: me.email, name: me.name, sharedWith: [] };
      await updateDoc(ref, { [`memberCals.${me.uid}`]: mc });
      g.memberCals[me.uid] = mc;
    } else if (myCals[g.id] !== mc.calendarId) {
      myCals[g.id] = mc.calendarId;
      userDocChanged = true;
    }

    // 2) 用「檢視」權限分享給目前的其他成員；被移出的人收回權限
    const others = g.memberEmails.filter((em) => em !== me.email);
    const shared = new Set(mc.sharedWith || []);
    let changed = false;
    for (const em of others) {
      if (shared.has(em)) continue;
      try { await shareCalendar(mc.calendarId, em, 'reader'); shared.add(em); changed = true; } catch (e) { console.warn('分享失敗', em, e); }
    }
    for (const em of [...shared]) {
      if (others.includes(em)) continue;
      try {
        await gapi(`/calendars/${enc(mc.calendarId)}/acl/${enc('user:' + em)}`, { method: 'DELETE' });
      } catch (e) { if (e.status !== 404) { console.warn('收回權限失敗', em, e); continue; } }
      shared.delete(em);
      changed = true;
    }
    if (changed) {
      await updateDoc(ref, { [`memberCals.${me.uid}.sharedWith`]: [...shared] });
      mc.sharedWith = [...shared];
    }
  }

  // 2b) 我分享進群組的其他行事曆：給成員「檢視」權限、移除不需要的
  const extraAcl = JSON.parse(JSON.stringify(state.extraAcl || {}));
  let aclChanged = false;
  const granted = new Set(); // 這次有新開權限的群組 → 通知成員重新讀取
  for (const g of state.groups) {
    const mc = g.memberCals?.[me.uid];
    if (!mc) continue;
    const others = g.memberEmails.filter((em) => em !== me.email);
    const want = (mc.extra || []).map((x) => x.calendarId);
    const list = extraAcl[g.id] || [];
    for (const calendarId of want) {
      let rec = list.find((r) => r.calendarId === calendarId);
      if (!rec) { rec = { calendarId, ours: [], pre: [] }; list.push(rec); aclChanged = true; }
      for (const em of others) {
        if (rec.ours.includes(em) || rec.pre.includes(em)) continue;
        try {
          rec[await grantReaderIfNew(calendarId, em)].push(em);
          aclChanged = true;
          granted.add(g.id);
        } catch (e) {
          console.warn('分享行事曆失敗', em, e);
          toast(`分享行事曆給 ${em} 失敗：${e.message}`);
        }
      }
      for (const em of [...rec.ours, ...rec.pre]) {
        if (others.includes(em)) continue;
        if (rec.ours.includes(em) && !extraStillNeeded(calendarId, em, g.id)) {
          try { await revokeAcl(calendarId, em); } catch (e) { console.warn(e); continue; }
        }
        rec.ours = rec.ours.filter((x) => x !== em);
        rec.pre = rec.pre.filter((x) => x !== em);
        aclChanged = true;
      }
    }
    // 取消分享的行事曆：收回程式加過的權限
    for (const rec of [...list]) {
      if (want.includes(rec.calendarId)) continue;
      for (const em of rec.ours) {
        if (!extraStillNeeded(rec.calendarId, em, g.id)) { try { await revokeAcl(rec.calendarId, em); } catch (e) { console.warn(e); } }
      }
      list.splice(list.indexOf(rec), 1);
      aclChanged = true;
    }
    extraAcl[g.id] = list;
  }
  // 已經不在的群組：收回那個群組的分享權限
  if (!fromCache) {
    for (const gid of Object.keys(extraAcl)) {
      if (state.groups.some((g) => g.id === gid)) continue;
      for (const rec of extraAcl[gid]) {
        for (const em of rec.ours) {
          if (!extraStillNeeded(rec.calendarId, em, gid)) { try { await revokeAcl(rec.calendarId, em); } catch (e) { console.warn(e); } }
        }
      }
      delete extraAcl[gid];
      aclChanged = true;
    }
  }
  if (aclChanged) {
    state.extraAcl = extraAcl;
    await saveMyUserDoc({ extraAcl });
  }
  // 權限開好後動一下群組資料，讓其他成員的網頁自動重新讀取行程
  for (const gid of granted) {
    try { await updateDoc(doc(db, 'groups', gid), { [`memberCals.${me.uid}.aclAt`]: Date.now() }); } catch (e) { console.warn(e); }
  }

  // 2.5) 群組待辦的可見名單跟上成員變動（例如有人用邀請連結加入）
  for (const g of state.groups) {
    for (const t of state.todos.filter((x) => x.groupId === g.id)) {
      if ((t.visibleTo || []).join() === g.memberEmails.join()) continue;
      try { await updateDoc(doc(db, 'todos', t.id), { visibleTo: g.memberEmails }); } catch (e) { console.warn(e); }
    }
  }

  // 3) 我已經不在的群組（被移出或群組被刪）：刪掉我在那裡的行事曆
  if (!fromCache) {
    for (const [gid, calendarId] of Object.entries(myCals)) {
      if (state.groups.some((g) => g.id === gid)) continue;
      try { await gapi(`/calendars/${enc(calendarId)}`, { method: 'DELETE' }); } catch (e) { if (![404, 410].includes(e.status)) { console.warn(e); continue; } }
      delete myCals[gid];
      userDocChanged = true;
    }
  }

  // 4) 把別人的群組行事曆加到我的 Google 行事曆清單（iPhone 才看得到），不需要的移掉
  const want = calendars().filter((c) => !c.mine && c.groupId).map((c) => c.id);
  let subscribed = [...state.subscribed];
  for (const id of want) {
    if (subscribed.includes(id)) continue;
    try {
      await gapi('/users/me/calendarList', { method: 'POST', body: { id } });
      subscribed.push(id);
    } catch (e) {
      if (e.status === 409) subscribed.push(id);
      // 404：對方還沒打開網頁分享給我，下次再試
    }
  }
  if (!fromCache) {
    for (const id of [...subscribed]) {
      if (want.includes(id)) continue;
      try { await gapi(`/users/me/calendarList/${enc(id)}`, { method: 'DELETE' }); } catch (e) { if (![404, 410].includes(e.status)) { console.warn(e); continue; } }
      subscribed = subscribed.filter((x) => x !== id);
    }
  }
  if (subscribed.join() !== state.subscribed.join()) userDocChanged = true;

  if (userDocChanged) {
    state.myGroupCals = myCals;
    state.subscribed = subscribed;
    await saveMyUserDoc({ groupCals: myCals, subscribed });
  }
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
    canEdit: cal.mine,
  };
}

// ---------- 顯示切換 ----------
const isHidden = (key) => state.hidden.has(key);
function calVisible(cal) {
  if (cal.sharedGroups?.length) {
    // 已分享到群組的主要行事曆：「我的行事曆」或任何一個分享到的群組有顯示，就顯示
    return !isHidden('me') || cal.sharedGroups.some((gid) => !isHidden(`g:${gid}`) && !isHidden(`m:${gid}:${state.me.uid}`));
  }
  if (!cal.groupId) return !isHidden('me');
  return !isHidden(`g:${cal.groupId}`) && !isHidden(`m:${cal.groupId}:${cal.uid}`);
}
let hiddenTimer;
function saveHidden() {
  renderLegend(); renderMonth(); renderDay();
  clearTimeout(hiddenTimer);
  hiddenTimer = setTimeout(() => saveMyUserDoc({ hiddenCals: [...state.hidden] }).catch(console.warn), 800);
}
function toggleHidden(key) {
  if (state.hidden.has(key)) state.hidden.delete(key); else state.hidden.add(key);
  saveHidden();
}

function eventsOn(day) {
  const s = startOfDay(day);
  const e = addDays(s, 1);
  return state.events.filter((ev) => calVisible(ev.cal) && ev.start < e && (ev.end > s || +ev.start === +s));
}
function todosDue(day) {
  if (isHidden('todo')) return [];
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
  const items = myOwnCalIds().map((id) => ({ id }));
  const r = await gapi('/freeBusy', { method: 'POST', body: { timeMin: from.toISOString(), timeMax: to.toISOString(), timeZone: TZ, items } });
  const all = [];
  Object.values(r.calendars || {}).forEach((c) => (c.busy || []).forEach((b) => all.push({ s: Date.parse(b.start), e: Date.parse(b.end) })));
  const busy = mergeIntervals(all);
  // 忙碌時段只放在「我所在的群組」底下，只有同群組成員讀得到
  const data = { busy, busyUpdated: Date.now(), busyUntil: to.getTime(), name: state.me.name, email: state.me.email };
  for (const g of state.groups) {
    try { await setDoc(doc(db, 'groups', g.id, 'busy', state.me.uid), data); } catch (e) { console.warn('寫入忙碌時段', g.name, e); }
  }
  // 清掉舊版存在個人資料裡的忙碌時段
  if (!busyCleaned) {
    busyCleaned = true;
    updateDoc(doc(db, 'users', state.me.uid), { busy: deleteField(), busyUpdated: deleteField(), busyUntil: deleteField() }).catch(() => {});
  }
}
let busyCleaned = false;

// ---------- 行程表單 ----------
let editing = null;
function openEventForm(ev, preset = {}) {
  editing = ev;
  const readOnly = !!ev && !ev.canEdit;
  $('eventFormTitle').textContent = !ev ? '新增行程' : (readOnly ? `檢視行程（${ev.cal.who} 建立，只能看）` : '編輯行程');
  const calLabel = (c) => (c.groupId ? `👥 ${c.name}${c.mine ? '' : `（${c.who}）`}` : c.name);
  const cals = ev ? [ev.cal] : writableCals();
  $('evCal').innerHTML = cals.map((c) => `<option value="${esc(c.id)}">${esc(calLabel(c))}</option>`).join('');
  $('evCal').value = ev ? ev.calId : (cals.some((c) => c.id === preset.calId) ? preset.calId : 'primary');
  $('evCal').disabled = !!ev;
  ['evTitle', 'evAllDay', 'evStartDate', 'evStartTime', 'evEndDate', 'evEndTime', 'evLoc', 'evDesc'].forEach((id) => { $(id).disabled = readOnly; });
  $('evSave').classList.toggle('hidden', readOnly);
  $('evCancel').textContent = readOnly ? '關閉' : '取消';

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
  $('evDelete').classList.toggle('hidden', !ev || readOnly);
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
    if (editing && !editing.canEdit) throw new Error('這是別人建立的行程，只能檢視');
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
  if (!editing || !editing.canEdit) return;
  if (!confirm(`確定要刪除「${editing.title}」嗎？`)) return;
  await gapi(`/calendars/${enc(editing.calId)}/events/${enc(editing.id)}`, { method: 'DELETE' });
  closeEventForm();
  toast('已刪除');
  await loadEvents();
  publishBusySoon();
});

// =====================================================================
//  畫面：行事曆
// =====================================================================
// 圖例用：大家的名字和顏色
function people() {
  const list = [{ email: state.me.email, name: '我', color: personColor(state.me.email) }];
  state.groups.forEach((g) => Object.values(g.memberCals || {}).forEach((mc) => {
    if (mc?.email && g.memberEmails.includes(mc.email) && !list.some((p) => p.email === mc.email)) {
      list.push({ email: mc.email, name: mc.name || mc.email, color: personColor(mc.email) });
    }
  }));
  return list.length > 1 ? list : [];
}

function renderLegend() {
  const chip = (key, dot, label) => `<button class="leg ${isHidden(key) ? 'off' : ''}" data-key="${esc(key)}" title="點一下切換顯示／隱藏">
    <i style="${dot}"></i>${esc(label)}</button>`;
  // 群組裡有成員被個別隱藏時，標示「部分」
  const partial = (g) => Object.keys(g.memberCals || {}).some((uid) => isHidden(`m:${g.id}:${uid}`));
  $('legend').innerHTML = chip('me', `background:${COLORS[0]}`, '我的行事曆')
    + state.groups.map((g) => chip(`g:${g.id}`, 'display:none', `👥 ${g.name}${partial(g) && !isHidden(`g:${g.id}`) ? '（部分）' : ''}`)).join('')
    + people().map((p) => `<span class="person"><i style="background:${p.color}"></i>${esc(p.name)}</span>`).join('')
    + chip('todo', 'border:1.5px solid var(--muted)', '待辦期限')
    + (state.groups.length ? '<button class="leg more" data-act="vis">⚙ 詳細</button>' : '');
}

$('legend').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.act === 'vis') openVisibility();
  else if (b.dataset.key) toggleHidden(b.dataset.key);
};

// 詳細設定：每個群組、每位成員分開勾選
function openVisibility() {
  const row = (key, label, sub, indent) => `<label style="${indent ? 'padding-left:22px' : ''}">
    <input type="checkbox" data-key="${esc(key)}" ${isHidden(key) ? '' : 'checked'}>
    <span>${label}${sub ? `<br><small>${sub}</small>` : ''}</span></label>`;
  let html = '<p class="hint">勾選＝顯示。只影響你自己看到的畫面，不會影響別人。</p><div class="pick-list">';
  html += row('me', '<b>我的行事曆</b>', '你的 Google 主要行事曆', false);
  html += row('todo', '<b>待辦期限</b>', '有期限的待辦顯示在月曆上', false);
  state.groups.forEach((g) => {
    html += row(`g:${g.id}`, `<b>👥 ${esc(g.name)}</b>`, '整個群組', false);
    Object.entries(g.memberCals || {}).forEach(([uid, mc]) => {
      if (!g.memberEmails.includes(mc.email)) return;
      const mine = uid === state.me.uid;
      const extras = (mc.extra || []).map((x) => esc(x.name));
      const sub = `群組行程${extras.length ? `＋分享的：${extras.join('、')}` : ''}`;
      html += row(`m:${g.id}:${uid}`, `<i class="dot" style="background:${personColor(mc.email)}"></i>${mine ? '我' : esc(mc.name || mc.email)}`, sub, true);
    });
  });
  html += '</div>';
  openPick('要顯示哪些行事曆', html, '套用', async () => {
    $('pickBody').querySelectorAll('input[data-key]').forEach((i) => {
      if (i.checked) state.hidden.delete(i.dataset.key); else state.hidden.add(i.dataset.key);
    });
    saveHidden();
  });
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
      <div class="sub">${time} · ${ev.cal.sharedGroups ? `我的行事曆（已分享到 ${ev.cal.sharedGroups.map((gid) => `👥 ${esc(state.groups.find((g) => g.id === gid)?.name || '')}`).join('、')}）` : ''}${ev.cal.sharedGroups ? '' : (ev.cal.groupId ? '👥 ' : '') + esc(ev.cal.name)}${ev.cal.groupId ? `（${esc(ev.cal.who)}）` : ''}${ev.location ? ' · 📍' + esc(ev.location) : ''}</div></div>
      ${ev.canEdit ? '' : '<span class="sub" title="別人建立的，只能看">🔒</span>'}</div>`;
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

async function shareCalendar(calendarId, email, role = 'reader') {
  await gapi(`/calendars/${enc(calendarId)}/acl`, {
    method: 'POST',
    query: { sendNotifications: 'false' },
    body: { role, scope: { type: 'user', value: email } },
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
    await addDoc(collection(db, 'groups'), {
      name,
      ownerUid: state.me.uid,
      ownerEmail: state.me.email,
      memberEmails: [state.me.email],
      memberCals: {},
      createdAt: Date.now(),
    });
    // 我的群組行事曆會由 syncGroupCalendars 自動建立並分享
    $('groupName').value = '';
    toast(`已建立群組「${name}」，接著按「📨 產生邀請連結」邀請朋友`);
  });
};

function memberUidByEmail(g, email) {
  return Object.entries(g.memberCals || {}).find(([, mc]) => mc?.email === email)?.[0] || null;
}

function renderGroups() {
  if (!state.groups.length) {
    $('groupList').innerHTML = '<div class="empty">還沒有群組。建立一個，把好友的 Gmail 加進去吧！</div>';
    return;
  }
  $('groupList').innerHTML = state.groups.map((g) => {
    const owner = g.ownerUid === state.me.uid;
    const chips = g.memberEmails.map((em) => {
      const ready = !!memberUidByEmail(g, em);
      return `<span class="chip"><i class="dot" style="background:${personColor(em)}"></i>${esc(em)}${em === g.ownerEmail ? ' 👑' : ''}${ready ? '' : '<small>（還沒開過網頁）</small>'}${
        owner && em !== state.me.email ? `<button data-act="rm" data-email="${esc(em)}" title="移除">×</button>` : ''}</span>`;
    }).join('');
    return `<div class="card" data-group="${g.id}">
      <h3>👥 ${esc(g.name)}${owner ? '<span class="badge">我建立的</span>' : ''}</h3>
      <div class="hint">每個成員都有自己的「👥 ${esc(g.name)}（名字）」行事曆。大家都看得到全部行程，但只能新增、修改、刪除自己建立的。</div>
      <div class="members">${chips}</div>
      ${(() => {
        const ex = g.memberCals?.[state.me.uid]?.extra || [];
        return `<div class="hint">${ex.length ? `你分享給這個群組的行事曆：${ex.map((x) => esc(x.name)).join('、')}` : '你還沒有分享其他 Google 行事曆給這個群組。'}</div>`;
      })()}
      <div class="row wrap">
        <button class="ghost small-btn" data-act="sharecal">🔗 分享我的 Google 行事曆</button>
        <button class="ghost small-btn" data-act="copy">📥 挑行程複製進來</button>
      </div>
      ${owner ? `<button class="primary" data-act="invite">📨 產生邀請連結</button>
        <div class="row"><button class="ghost small-btn" data-act="revoke">停用這個群組的所有邀請連結</button>
        <span class="grow"></span><button class="danger small-btn" data-act="delgroup">刪除群組</button></div>`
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
    if (btn.dataset.act === 'sharecal') {
      await openShareCalendars(g);
    } else if (btn.dataset.act === 'copy') {
      await openCopyEvents(g);
    } else if (btn.dataset.act === 'invite') {
      openInviteOptions(g);
    } else if (btn.dataset.act === 'revoke') {
      if (!confirm(`停用「${g.name}」的所有邀請連結？\n已經加入的成員不受影響。`)) return;
      const snap = await getDocs(query(collection(db, 'invites'), where('createdBy', '==', state.me.uid), where('groupId', '==', g.id)));
      for (const d of snap.docs) await deleteDoc(d.ref);
      toast(`已停用 ${snap.size} 個邀請連結`);
    } else if (btn.dataset.act === 'add') {
      const input = card.querySelector('[data-input="add"]');
      const emails = parseEmails(input.value).filter((x) => !g.memberEmails.includes(x));
      if (!emails.length) throw new Error('請輸入正確的 Gmail（或這個人已經在群組裡）');
      const members = [...g.memberEmails, ...emails];
      await updateDoc(doc(db, 'groups', g.id), { memberEmails: members });
      await syncGroupTodos(g.id, members);
      input.value = '';
      toast('已加入。每個成員下次打開網頁時，會自動把自己的行事曆分享給新成員');
    } else if (btn.dataset.act === 'rm') {
      const em = btn.dataset.email;
      if (!confirm(`把 ${em} 移出「${g.name}」？\n\n他在這個群組建立的行程會一起從群組消失。`)) return;
      const members = g.memberEmails.filter((x) => x !== em);
      const uid = memberUidByEmail(g, em);
      const update = { memberEmails: members };
      if (uid) update[`memberCals.${uid}`] = deleteField();
      await updateDoc(doc(db, 'groups', g.id), update);
      await syncGroupTodos(g.id, members);
      if (uid) await deleteDoc(doc(db, 'groups', g.id, 'busy', uid)).catch(() => {});
      toast('已移除');
    } else if (btn.dataset.act === 'delgroup') {
      if (!confirm(`確定刪除群組「${g.name}」？\n\n群組待辦會一起刪除；每個成員的群組行事曆（含行程）會在他們下次打開網頁時自動刪除。無法復原。`)) return;
      const todos = state.todos.filter((t) => t.groupId === g.id);
      for (let i = 0; i < todos.length; i += 400) {
        const batch = writeBatch(db);
        todos.slice(i, i + 400).forEach((t) => batch.delete(doc(db, 'todos', t.id)));
        await batch.commit();
      }
      const busySnap = await getDocs(collection(db, 'groups', g.id, 'busy')).catch(() => null);
      for (const d of busySnap?.docs || []) await deleteDoc(d.ref).catch(() => {});
      await deleteDoc(doc(db, 'groups', g.id));
      toast('群組已刪除');
    }
  });
};

// 產生邀請連結：可選有效時間、是否只能用一次
function openInviteOptions(g) {
  const html = `<label>有效時間
      <select id="invTtl">
        <option value="1">1 小時</option>
        <option value="24" selected>1 天</option>
        <option value="168">7 天</option>
      </select></label>
    <label>可以用幾次
      <select id="invOnce">
        <option value="1" selected>只能 1 個人用（最安全，用過就失效）</option>
        <option value="0">不限人數（有效時間內誰拿到都能加入）</option>
      </select></label>
    <p class="hint">要邀請好幾個人，建議每人各產生一個「只能 1 個人用」的連結。連結外流時，按群組卡片上的「停用這個群組的所有邀請連結」。</p>`;
  openPick(`邀請朋友加入「👥 ${g.name}」`, html, '產生連結', async () => {
    const hours = Number($('invTtl').value);
    const once = $('invOnce').value === '1';
    const ref = await addDoc(collection(db, 'invites'), {
      groupId: g.id,
      groupName: g.name,
      createdBy: state.me.uid,
      createdByName: state.me.name,
      createdAt: Date.now(),
      expiresAt: Date.now() + hours * 3600000,
      once,
      usedBy: null,
    });
    closePick();
    const link = `${location.origin}${location.pathname}#invite=${ref.id}`;
    const ttl = hours >= 24 ? `${hours / 24} 天` : `${hours} 小時`;
    const desc = `${ttl}內有效${once ? '，只能 1 個人用' : ''}`;
    if (navigator.share) {
      try { await navigator.share({ title: '好友行事曆邀請', text: `${state.me.name} 邀請你加入「${g.name}」（${desc}）`, url: link }); return false; } catch { /* 取消分享就改用複製 */ }
    }
    await navigator.clipboard?.writeText(link).catch(() => {});
    prompt(`邀請連結（${desc}，已嘗試幫你複製）。傳給朋友，他打開後用 Google 登入就會加入「${g.name}」：`, link);
    return false;
  });
}

// =====================================================================
//  群組：分享整個行事曆 / 挑行程複製
// =====================================================================
let pickHandler = null;
function openPick(title, html, okText, onOk) {
  $('pickTitle').textContent = title;
  $('pickBody').innerHTML = html;
  $('pickOk').textContent = okText;
  pickHandler = onOk;
  $('pickSheet').classList.remove('hidden');
}
function closePick() { $('pickSheet').classList.add('hidden'); pickHandler = null; }
$('pickCancel').onclick = closePick;
$('pickSheet').onclick = (e) => { if (e.target === $('pickSheet')) closePick(); };
$('pickOk').onclick = () => run($('pickOk'), async () => {
  if (!pickHandler) return;
  const done = await pickHandler();
  if (done !== false) closePick();
});

// 我擁有的 Google 行事曆（不含程式建立的群組行事曆）
async function myOwnedCalendars() {
  const r = await gapi('/users/me/calendarList', { query: { minAccessRole: 'owner', maxResults: '250' } });
  const groupCalIds = new Set(Object.values(state.myGroupCals));
  return (r.items || [])
    .filter((c) => !groupCalIds.has(c.id) && !c.deleted)
    .map((c) => ({ id: c.primary ? state.me.email : c.id, name: c.primary ? '我的行事曆（主要）' : (c.summaryOverride || c.summary || c.id), primary: !!c.primary }))
    .sort((a, b) => Number(b.primary) - Number(a.primary));
}

async function openShareCalendars(g) {
  const mc = g.memberCals?.[state.me.uid];
  if (!mc) throw new Error('你在這個群組的行事曆還在建立中，請幾秒後再試');
  const cals = await myOwnedCalendars();
  const current = new Set((mc.extra || []).map((x) => x.calendarId));
  const html = `<p class="hint">勾選的行事曆，群組成員都能看到裡面<b>全部</b>的行程（只能看、不能改）。
    之後你在 Google 日曆新增或修改行程，也會自動同步。取消勾選就會停止分享。</p>
    <div class="pick-list">${cals.map((c) => `<label><input type="checkbox" value="${esc(c.id)}" data-name="${esc(c.name)}" ${current.has(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('')
    || '<div class="empty">找不到可以分享的行事曆</div>'}</div>`;
  openPick(`分享到「👥 ${g.name}」`, html, '儲存', async () => {
    const picked = [...$('pickBody').querySelectorAll('.pick-list input:checked')]
      .map((i) => ({ calendarId: i.value, name: i.dataset.name.replace('（主要）', '') }));
    await updateDoc(doc(db, 'groups', g.id), { [`memberCals.${state.me.uid}.extra`]: picked });
    toast(picked.length ? '已更新，正在分享給群組成員…' : '已停止分享');
  });
}

let copyCandidates = [];
async function openCopyEvents(g) {
  const target = myCalForGroup(g);
  if (!target) throw new Error('你在這個群組的行事曆還在建立中，請幾秒後再試');
  const cals = await myOwnedCalendars();
  const today = startOfDay(new Date());
  const html = `<label>從哪個行事曆 <select id="copySrc">${cals.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select></label>
    <div class="row">
      <label class="grow">從 <input type="date" id="copyFrom" value="${ymd(today)}"></label>
      <label class="grow">到 <input type="date" id="copyTo" value="${ymd(addDays(today, 30))}"></label>
    </div>
    <button type="button" class="ghost" id="copyLoad">列出行程</button>
    <div class="row"><label class="check"><input type="checkbox" id="copyAll"> 全選</label></div>
    <div class="pick-list" id="copyList"><div class="empty">選好範圍後按「列出行程」</div></div>
    <p class="hint">複製的是一份「副本」：之後改原本的行程，群組裡這份不會跟著變。想要自動同步，請用「🔗 分享我的 Google 行事曆」。</p>`;
  openPick(`複製行程到「👥 ${g.name}」`, html, '複製勾選的行程', async () => {
    const picked = [...$('copyList').querySelectorAll('input[data-i]:checked')].map((i) => copyCandidates[Number(i.dataset.i)]);
    if (!picked.length) throw new Error('請先勾選要複製的行程');
    let n = 0;
    for (const ev of picked) {
      const pick = (t) => (t.date ? { date: t.date } : { dateTime: t.dateTime, timeZone: t.timeZone || TZ });
      await gapi(`/calendars/${enc(target)}/events`, {
        method: 'POST',
        body: {
          summary: ev.summary || '（無標題）',
          location: ev.location || '',
          description: ev.description || '',
          start: pick(ev.start),
          end: pick(ev.end),
          extendedProperties: { private: { copiedFrom: ev.id } },
        },
      });
      n++;
    }
    toast(`已複製 ${n} 個行程到「${g.name}」`);
    await loadEvents();
    publishBusySoon();
  });
  $('copyAll').onchange = () => $('copyList').querySelectorAll('input[data-i]:not(:disabled)').forEach((i) => { i.checked = $('copyAll').checked; });
  $('copyLoad').onclick = () => run($('copyLoad'), async () => {
    const from = parseDate($('copyFrom').value);
    const to = addDays(parseDate($('copyTo').value), 1);
    if (to <= from) throw new Error('結束日期不能早於開始日期');
    const list = async (calId) => {
      const items = [];
      let pageToken;
      do {
        const r = await gapi(`/calendars/${enc(calId)}/events`, { query: { timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250', pageToken } });
        items.push(...(r.items || []));
        pageToken = r.nextPageToken;
      } while (pageToken);
      return items.filter((e) => e.status !== 'cancelled' && e.start);
    };
    const [src, existing] = await Promise.all([list($('copySrc').value), list(target)]);
    const copied = new Set(existing.map((e) => e.extendedProperties?.private?.copiedFrom).filter(Boolean));
    copyCandidates = src;
    $('copyAll').checked = false;
    $('copyList').innerHTML = src.map((e, i) => {
      const st = e.start.date ? parseDate(e.start.date) : new Date(e.start.dateTime);
      const when = e.start.date ? `${dayLabel(st)} 整天` : `${dayLabel(st)} ${hm(st)}`;
      const done = copied.has(e.id);
      return `<label><input type="checkbox" data-i="${i}" ${done ? 'disabled' : ''}>
        <span><b>${esc(e.summary || '（無標題）')}</b><br><small>${when}${done ? ' · 已複製過' : ''}</small></span></label>`;
    }).join('') || '<div class="empty">這段期間沒有行程</div>';
  });
}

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
  const snap = await getDocs(collection(db, 'groups', g.id, 'busy'));
  snap.forEach((d) => { const u = d.data(); if (g.memberEmails.includes(u.email)) users.push(u); });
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
  $('freeResult').dataset.group = g.id;
});

$('freeResult').onclick = (e) => {
  const b = e.target.closest('[data-slot]');
  if (!b) return;
  const s = lastSlots[Number(b.dataset.slot)];
  const start = new Date(s.s);
  const end = new Date(Math.min(s.e, s.s + Number($('freeDur').value) * 60000));
  const g = state.groups.find((x) => x.id === $('freeResult').dataset.group);
  openEventForm(null, { calId: myCalForGroup(g) || 'primary', start, end });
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
