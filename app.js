import {
  expiryStatus, needsAttention, reminderStart, reminderStage, buildReminders,
  STAGE_LABELS, todayStr, parseDay, formatDay,
} from './expiry.js';
import { parseSentence, matchItems, guessByVerb, parseMemo } from './nlp.js';

/* =========================================================
 * 存储：IndexedDB（照片以 Blob 存）
 * ========================================================= */
const DB_NAME = 'homekeeper';
const STORES = ['items', 'entries', 'reminders', 'memos'];
let dbPromise;

function openDB() {
  dbPromise ??= new Promise((resolve, reject) => {
    // v2：新增 memos 表；升级时只补建缺少的表，旧数据不动
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      for (const s of STORES) {
        if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close(); // 新版本页面要升级时让出连接
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('数据库被旧页面占用，请关闭其他打开的家管家页面后重试'));
  });
  return dbPromise;
}

async function dbRun(store, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const result = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(result?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
const dbAll = (store) => dbRun(store, 'readonly', (s) => s.getAll());
const dbPut = (store, obj) => dbRun(store, 'readwrite', (s) => s.put(obj));
const dbDel = (store, id) => dbRun(store, 'readwrite', (s) => s.delete(id));
const dbClear = (store) => dbRun(store, 'readwrite', (s) => s.clear());

/* =========================================================
 * 常量与工具
 * ========================================================= */
const CATEGORIES = {
  expense: [
    ['餐饮', '🍜'], ['交通', '🚗'], ['购物', '🛍️'], ['日用', '🧻'], ['住房', '🏠'],
    ['娱乐', '🎮'], ['医疗', '💊'], ['教育', '📚'], ['通讯', '📱'], ['其他', '📦'],
  ],
  income: [['工资', '💰'], ['奖金', '🎁'], ['红包', '🧧'], ['理财', '📈'], ['兼职', '💼'], ['其他', '📦']],
};
const CHART_COLORS = ['#2e9e61', '#3b82f6', '#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#ec4899', '#84cc16', '#f97316', '#64748b'];
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

const $ = (sel, root = document) => root.querySelector(sel);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' });
const fmtMoney = (cents) => money.format(cents / 100);
const catIcon = (kind, name) => (CATEGORIES[kind].find((c) => c[0] === name) || [null, '📦'])[1];

function fmtMD(dayStr) {
  const d = parseDay(dayStr);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}
function fmtFull(dayStr) {
  const d = parseDay(dayStr);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/** "12.5" → 1250 分；非法或 <= 0 返回 null */
function parseAmount(text) {
  const t = String(text).trim().replace(/,/g, '.').replace(/^¥/, '');
  if (!/^\d+(\.\d{0,2})?$/.test(t)) return null;
  const [int, frac = ''] = t.split('.');
  const cents = Number(int) * 100 + Number((frac + '00').slice(0, 2));
  return cents > 0 && Number.isSafeInteger(cents) ? cents : null;
}
const centsToText = (c) => (c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2));

/** 照片压缩到最长边 1024px，JPEG 0.8 */
function compressImage(file, max = 1024) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('压缩失败'))), 'image/jpeg', 0.8);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取图片')); };
    img.src = url;
  });
}

/** 照片 Blob → objectURL 缓存 */
const photoUrls = new Map();
function photoUrl(item) {
  if (!item.photo) return null;
  const cached = photoUrls.get(item.id);
  if (cached && cached.blob === item.photo) return cached.url;
  if (cached) URL.revokeObjectURL(cached.url);
  const url = URL.createObjectURL(item.photo);
  photoUrls.set(item.id, { blob: item.photo, url });
  return url;
}
function thumbHtml(item, cls = 'thumb') {
  const url = photoUrl(item);
  return `<div class="${cls}">${url ? `<img src="${url}" alt="">` : '📦'}</div>`;
}

/* =========================================================
 * 状态
 * ========================================================= */
const state = {
  tab: 'chat',
  items: [],
  entries: [],
  reminderRecords: new Map(),
  itemFilter: 'all',
  itemGroup: loadPref('hk-item-group', 'none'), // none | category | location
  groupValue: null, // null = 全部；'' = 未分类/未设置
  chat: [],      // 一句话登记的对话记录（只在内存里，刷新即清空）
  memos: [],
  memoSearch: '',
  chatDraft: '',
  search: '',
  month: todayStr().slice(0, 7), // YYYY-MM
};

// 提醒来源：物品（到期前 1 个月开始）+ 设了到期日的红包（到期前 3 天开始）
// 红包包装成和物品一样的结构，复用同一套提醒节点和已读/删除记录
const RED_PACKET_LEAD_DAYS = 3;
function reminderSources() {
  const packets = state.entries
    .filter((e) => e.kind === 'income' && e.category === '红包' && e.expiry)
    .map((e) => ({ id: e.id, expiry: e.expiry, leadDays: RED_PACKET_LEAD_DAYS, quantity: 1, usedAt: e.usedAt, name: `红包 ${fmtMoney(e.amount)}${e.note ? `（${e.note}）` : ''}`, redPacket: e }));
  return [...state.items, ...packets];
}
const reminders = () => buildReminders(reminderSources(), state.reminderRecords);
// 红包的颜色和提醒页一致：到期前 3 天内才算「快到期」（橙色），更早的显示为正常（绿色）
function redPacketStatus(expiry) {
  const st = expiryStatus(expiry);
  return st.kind === 'soon' && st.days > RED_PACKET_LEAD_DAYS ? { kind: 'normal', days: st.days } : st;
}
const findReminderSource = (id) => reminderSources().find((x) => x.id === id);

/* ---------- 用掉了 ----------
 * 有到期日的物品、有到期日的收入（红包）可以标「用掉了」：记录 usedAt，不再提醒，
 * 列表里置灰、盖「用掉了」章，排到最后；记账金额照常统计。可以恢复。 */
const isUsed = (x) => !!x?.usedAt;
const canMarkUsed = (store, x) => !!x?.expiry && (store === 'items' || x.kind === 'income');
const activeItems = () => state.items.filter((it) => !isUsed(it));
const usedStamp = '<span class="used-stamp">用掉了</span>';
const usedBtnHtml = (store, x, cls = 'small-btn') => canMarkUsed(store, x) || isUsed(x)
  ? `<button class="${cls}" data-action="mark-used" data-store="${store}" data-id="${x.id}" data-used="${isUsed(x) ? 0 : 1}">${isUsed(x) ? '恢复为没用掉' : '用掉了'}</button>`
  : '';

async function putUsed(store, id, usedAt) {
  const list = store === 'items' ? state.items : state.entries;
  const idx = list.findIndex((x) => x.id === id);
  if (idx < 0) return null;
  const { usedAt: prev, ...rest } = list[idx];
  const data = usedAt ? { ...rest, usedAt } : rest;
  await dbPut(store, data);
  list[idx] = data;
  return { data, prev };
}

async function markUsed(store, id, used) {
  const r = await putUsed(store, id, used ? new Date().toISOString() : null);
  if (!r) return;
  closeSheet();
  render();
  const name = store === 'items' ? `「${r.data.name}」` : `${r.data.category} ${fmtMoney(r.data.amount)} `;
  toast(used ? `${name}已用掉，不再提醒` : `${name}已恢复`, () => putUsed(store, id, r.prev || null));
}

function loadPref(key, fallback) { try { return localStorage.getItem(key) || fallback; } catch { return fallback; } }
function savePref(key, value) { try { localStorage.setItem(key, value); } catch { /* 无痕模式等 */ } }

/* ---------- 类型 / 位置 ---------- */
const GROUPS = {
  category: { label: '类型', empty: '未分类' },
  location: { label: '位置', empty: '未设置位置' },
};
const fieldOf = (it, field) => (it[field] || '').trim();
// 已用过的取值，按物品数从多到少
function groupValues(field) {
  const count = new Map();
  for (const it of state.items) {
    const v = fieldOf(it, field);
    if (v) count.set(v, (count.get(v) || 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'));
}

/* =========================================================
 * 渲染
 * ========================================================= */
function render() {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === state.tab));
  const views = { chat: renderChat, memos: renderMemos, items: renderItems, reminders: renderReminders, ledger: renderLedger, settings: renderSettings };
  document.body.classList.toggle('on-chat', state.tab === 'chat');
  views[state.tab]();
  updateBadge();
}

function setHeader(title, actionsHtml = '') {
  $('#title').textContent = title;
  $('#top-actions').innerHTML = actionsHtml;
}

function updateBadge() {
  const unread = reminders().filter((r) => r.unread).length;
  const badge = $('#reminder-badge');
  badge.hidden = unread === 0;
  badge.textContent = unread > 99 ? '99+' : String(unread);
  try {
    if (unread > 0) navigator.setAppBadge?.(unread)?.catch?.(() => {});
    else navigator.clearAppBadge?.()?.catch?.(() => {});
  } catch { /* 不支持就忽略 */ }
}

/* ---------- 物品 ---------- */
function renderItems() {
  setHeader('物品', `<button class="icon-btn plus" data-action="new-item" aria-label="添加物品">＋</button>`);
  const unread = reminders().filter((r) => r.unread).length;
  const filters = [['all', '全部'], ['attention', '即将到期'], ['expired', '已过期'], ['none', '无到期日'], ['used', '已用掉']];
  const views = [['none', '全部'], ['category', '按类型'], ['location', '按位置']];

  let groupChips = '';
  if (state.itemGroup !== 'none') {
    const field = state.itemGroup;
    const values = groupValues(field);
    const emptyCount = state.items.filter((it) => !fieldOf(it, field)).length;
    const keys = [...values.map(([v]) => v), ...(emptyCount ? [''] : [])];
    if (state.groupValue !== null && !keys.includes(state.groupValue)) state.groupValue = null;
    const chip = (value, label, n) => `<button class="chip ${state.groupValue === value ? 'active' : ''}" data-action="group-value"${value === null ? '' : ` data-value="${esc(value)}"`}>${esc(label)}${n != null ? `<small>${n}</small>` : ''}</button>`;
    groupChips = `<div class="chips">
      ${chip(null, '全部')}
      ${values.map(([v, n]) => chip(v, v, n)).join('')}
      ${emptyCount ? chip('', GROUPS[field].empty, emptyCount) : ''}
    </div>`;
  }

  $('#view').innerHTML = `
    <input class="search" id="search" type="search" placeholder="搜索名称、类型、位置或备注" value="${esc(state.search)}">
    ${unread > 0 ? `<button class="banner" data-action="tab" data-tab="reminders">⚠️ 有 ${unread} 条未读到期提醒<span class="arrow">›</span></button>` : ''}
    <div class="segmented three view-switch">
      ${views.map(([k, l]) => `<button class="${state.itemGroup === k ? 'active' : ''}" data-action="item-group" data-group="${k}">${l}</button>`).join('')}
    </div>
    ${groupChips}
    <div class="chips">
      ${filters.map(([k, l]) => `<button class="chip ${state.itemFilter === k ? 'active' : ''}" data-action="item-filter" data-filter="${k}">${l}</button>`).join('')}
    </div>
    <div id="item-list"></div>`;
  renderItemList();
}

const byExpiryThenName = (a, b) => (a.expiry || '9999') < (b.expiry || '9999') ? -1 : (a.expiry || '9999') > (b.expiry || '9999') ? 1 : a.name.localeCompare(b.name, 'zh');

function renderItemList() {
  const q = state.search.trim().toLowerCase();
  const field = state.itemGroup !== 'none' ? state.itemGroup : null;
  const list = state.items
    .filter((it) => {
      const s = expiryStatus(it.expiry);
      if (state.itemFilter === 'used') return isUsed(it);
      if (state.itemFilter !== 'all' && isUsed(it)) return false;
      switch (state.itemFilter) {
        case 'attention': return needsAttention(s);
        case 'expired': return s.kind === 'expired';
        case 'none': return s.kind === 'none';
        default: return true;
      }
    })
    .filter((it) => !field || state.groupValue === null || fieldOf(it, field) === state.groupValue)
    .filter((it) => !q || [it.name, it.note, it.category, it.location].some((v) => (v || '').toLowerCase().includes(q)))
    .sort((a, b) => isUsed(a) - isUsed(b) || byExpiryThenName(a, b)); // 用掉的排最后

  const box = $('#item-list');
  if (list.length === 0) {
    box.innerHTML = state.items.length === 0
      ? `<div class="empty"><div class="big">📦</div><b>还没有物品</b>点右上角 ＋ 添加第一件</div>`
      : `<div class="empty"><b>没有符合条件的物品</b></div>`;
    return;
  }

  // 按类型/位置查看且选「全部」时分组显示
  if (field && state.groupValue === null) {
    const groups = new Map();
    for (const it of list) {
      const k = fieldOf(it, field);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(it);
    }
    const order = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || groups.get(b).length - groups.get(a).length || a.localeCompare(b, 'zh'));
    box.innerHTML = order.map((k) => `
      <div class="section-title"><span>${esc(k || GROUPS[field].empty)}</span><span>${groups.get(k).length} 件</span></div>
      <div class="list">${groups.get(k).map(itemRowHtml).join('')}</div>`).join('')
      + `<p class="hint">共 ${list.length} 件，${order.length} 个${GROUPS[field].label}</p>`;
    return;
  }

  box.innerHTML = `<div class="list" style="margin-top:8px">${list.map(itemRowHtml).join('')}</div>
    <p class="hint">共 ${list.length} 件</p>`;
}

function statusBadge(s) {
  const text = {
    none: '无到期日',
    normal: `${s.days} 天后`,
    soon: `${s.days} 天后到期`,
    today: '今天到期',
    expired: `过期 ${s.days} 天`,
  }[s.kind];
  return `<span class="badge ${s.kind}">${text}</span>`;
}

function itemRowHtml(it) {
  const s = expiryStatus(it.expiry);
  const used = isUsed(it);
  return `<button class="row${used ? ' used' : ''}" data-action="edit-item" data-id="${it.id}">
    <span class="stamp-wrap">${thumbHtml(it)}${used ? usedStamp : ''}</span>
    <div class="row-main">
      <div class="row-title">${esc(it.name)}</div>
      ${it.category || it.location ? `<div class="row-tags">${it.category ? `<span class="tag">${esc(it.category)}</span>` : ''}${it.location ? `<span class="tag loc">📍${esc(it.location)}</span>` : ''}</div>` : ''}
      <div class="row-sub wrap">数量 ${it.quantity}${it.expiry ? ` · ${it.expiry}` : ''}${it.note ? ` · ${esc(it.note)}` : ''}</div>
    </div>
    ${used ? '<span class="badge used">已用掉</span>' : statusBadge(s)}
  </button>`;
}

/* =========================================================
 * 一句话登记（对话）：规则解析见 nlp.js，所有改动都要用户点按钮/保存才生效
 * ========================================================= */
const CHAT_EXAMPLES = ['买了两瓶牛奶放冰箱，保质期到下周一', '今天喝掉一瓶牛奶', '午饭花了35', '备忘：周六带孩子打疫苗'];
let chatSeq = 0;
const chatActs = new Map(); // "消息id:按钮序号" -> 回调

function chatPush(role, html, actions = [], meta = {}) {
  const id = ++chatSeq;
  actions.forEach((a, i) => chatActs.set(`${id}:${i}`, a.run));
  state.chat.push({ id, role, html, done: false, ...meta, actions: actions.map(({ label, primary, danger }) => ({ label, primary, danger })) });
  while (state.chat.length > 12) {
    const old = state.chat.shift();
    old.actions.forEach((_, i) => chatActs.delete(`${old.id}:${i}`));
  }
  drawChat();
  return id;
}

function renderChat() {
  setHeader('对话', state.chat.length ? `<button class="link-btn" data-action="chat-clear">清空</button>` : '');
  $('#view').innerHTML = `
    <div class="chat-log" id="chat-log"></div>
    <form class="chat-bar" id="chat-form" autocomplete="off">
      <input id="chat-input" type="text" enterkeyhint="send" placeholder="说一句话：登记、记账、备忘" value="${esc(state.chatDraft)}">
      <button type="submit" aria-label="发送">↑</button>
    </form>`;
  drawChat();
}

function drawChat() {
  const log = $('#chat-log');
  if (!log) return;
  if (!state.chat.length) {
    log.innerHTML = `<div class="chat-intro">
      <div class="big">💬</div>
      <b>说一句话就能搞定</b>
      <p>登记物品、减库存、记账、存备忘都可以。物品和记账识别后会让你确认，不会直接改数据；你发的每句话下面都能一键存到备忘录。点输入框后可以用键盘上的 🎤 语音输入。</p>
      <div class="chat-tip"><span>试试这样说：</span>${CHAT_EXAMPLES.map((e) => `<button class="ex" data-action="chat-example">${esc(e)}</button>`).join('')}</div>
    </div>`;
    return;
  }
  log.innerHTML = state.chat.map((m) => `<div class="msg ${m.role}"><div class="bubble">${m.html}${m.actions.length ? `<div class="msg-acts">${m.actions.map((a, i) =>
    `<button class="${a.primary ? 'primary' : ''}${a.danger ? ' danger' : ''}" data-action="chat-act" data-key="${m.id}:${i}" ${m.done ? 'disabled' : ''}>${esc(a.label)}</button>`).join('')}</div>` : ''}</div>${
    m.role === 'me' ? `<button class="to-memo" data-action="chat-memo" data-mid="${m.id}" ${m.memoId ? 'disabled' : ''}>${m.memoId ? '✓ 已存到备忘录' : '📝 存到备忘录'}</button>` : ''}</div>`).join('')
  ;
  const clearBtn = $('#top-actions');
  if (clearBtn && state.tab === 'chat' && !clearBtn.innerHTML) clearBtn.innerHTML = `<button class="link-btn" data-action="chat-clear">清空</button>`;
  if (state.tab === 'chat') requestAnimationFrame(() => window.scrollTo(0, document.body.scrollHeight));
}

function handleSentence(text) {
  text = text.trim();
  if (!text) return;
  const me = chatPush('me', esc(text), [], { raw: text });
  const memoText = parseMemo(text);
  const r = memoText ? { intent: 'memo' } : parseSentence(text);
  // 没听懂时原话留在输入框里，方便改几个字重试
  state.chatDraft = r.intent === 'unknown' ? text : '';
  const input = $('#chat-input');
  if (input) { input.value = state.chatDraft; if (r.intent !== 'unknown') input.blur(); }
  if (memoText) { memoFromChat(memoText, me); return; }
  ({ add: chatAdd, consume: chatConsume, expense: chatMoney, income: chatMoney }[r.intent] || chatUnknown)(r, me);
}

const itemLabel = (it) => `${it.name}${it.location ? ` · ${it.location}` : ''}${it.expiry ? ` · ${fmtMD(it.expiry)}到期` : ''}`;
const cancelAct = () => ({ label: '取消', run: () => {} });

function recogHtml(rows, warns = [], leftover = '') {
  return `<div class="recog">
    <div class="recog-title">🗣️ 识别结果</div>
    <div class="recog-rows">${rows.map(([k, val, cls]) => `<div class="${cls || ''}"><i>${k}</i><span>${esc(val)}</span></div>`).join('')}</div>
    ${warns.map((w) => `<p class="warn-text">⚠️ ${esc(w)}</p>`).join('')}
    ${leftover ? `<p class="recog-left">没用上的话：「${esc(leftover)}」，已放进备注</p>` : ''}
  </div>`;
}

function chatUnknown(r, me) {
  chatPush('bot', `没听懂这句话。可以这样说：<br>· 买了两瓶牛奶，放冰箱，保质期到下周一<br>· 喝掉一瓶牛奶<br>· 午饭花了35<br>· 备忘：周六带孩子打疫苗<br><span class="muted">原话还在输入框里，改几个字再发就行；也可以直接存成备忘。</span>`, [
    { label: '存到备忘录', primary: true, run: () => { memoFromChat(r.raw, me); clearDraft(r.raw); } },
    { label: '当物品手动填写', run: () => openItemForm(null, { prefill: { note: r.raw }, onSaved: addedMsg }) },
  ]);
}

function clearDraft(text) {
  if (state.chatDraft !== text) return;
  state.chatDraft = '';
  const input = $('#chat-input');
  if (input) input.value = '';
}

/* ---- 存到备忘录 ---- */
async function memoFromChat(text, msgId) {
  const msg = state.chat.find((m) => m.id === msgId);
  if (msg?.memoId) return;
  const now = new Date().toISOString();
  const memo = { id: uid(), text, pinned: false, source: 'chat', createdAt: now, updatedAt: now };
  await dbPut('memos', memo);
  state.memos.push(memo);
  if (msg) msg.memoId = memo.id;
  chatPush('bot', `📝 已存到备忘录：「${esc(text.length > 40 ? text.slice(0, 40) + '…' : text)}」`, [
    { label: '去备忘录看看', run: () => { state.tab = 'memos'; window.scrollTo(0, 0); render(); } },
  ]);
  toast('已存到备忘录', async () => {
    await dbDel('memos', memo.id);
    state.memos = state.memos.filter((x) => x.id !== memo.id);
    if (msg) msg.memoId = null;
    chatPush('bot', '↩️ 已撤销，没有存到备忘录');
  });
}

function addedMsg(it) {
  chatPush('bot', `✅ 已添加「${esc(it.name)}」× ${it.quantity}${it.location ? `，放在${esc(it.location)}` : ''}${it.expiry ? `，${fmtMD(it.expiry)}到期` : '，不设到期日'}`);
}

/* ---- 新增 ---- */
function chatAdd(r) {
  const matches = matchItems(r.name, activeItems()).slice(0, 3);
  if (!matches.length) { openAddFromSentence(r); return; }
  const n = r.qty ?? 1;
  const differs = !!r.expiry && matches.every((m) => m.expiry !== r.expiry);
  const merge = matches.map((m, i) => ({
    label: `加到 ${itemLabel(m)}（${m.quantity} → ${m.quantity + n}）`,
    primary: !differs && i === 0,
    run: () => setQty(m.id, (cur) => cur + n),
  }));
  const fresh = { label: '新建一条（新批次）', primary: differs, run: () => openAddFromSentence(r, matches[0]) };
  chatPush('bot', `已经有${matches.length > 1 ? ` ${matches.length} 条` : ''}「${esc(matches[0].name)}」了，`
    + (differs ? `你说的到期日 ${fmtMD(r.expiry)} 和已有的不一样，建议新建一条：` : '加到原来那条，还是新建一条？'),
  differs ? [fresh, ...merge, cancelAct()] : [...merge, fresh, cancelAct()]);
}

function openAddFromSentence(r, base) {
  base ??= matchItems(r.name, state.items).find((x) => x.name === r.name);
  const category = base?.category || r.type || '';
  const location = r.location || base?.location || '';
  const prefill = { name: r.name, quantity: r.qty ?? 1, category, location, note: r.leftover || '', hasExpiry: r.expiryMentioned };
  if (r.expiryMentioned) { prefill.expiry = r.expiry || ''; prefill.expiryText = r.expiryText; }

  const rows = [['名称', r.name], ['数量', r.qty == null ? '1（没说，按 1 记）' : `${r.qty}${r.unit}`, r.qty == null ? 'muted' : '']];
  if (category) rows.push(['类型', `${category}${base?.category ? '（沿用上次）' : '（按名称猜的）'}`]);
  if (location) rows.push(['位置', `${location}${!r.location ? '（沿用上次）' : ''}`]);
  if (r.expiry) rows.push(['到期', `${fmtFull(r.expiry)}（${r.expiryText}）`]);
  else if (r.expiryMentioned) rows.push(['到期', '没听懂', 'warn']);
  else rows.push(['到期', '没说，不设到期日就不会提醒', 'muted']);
  const warns = r.expiryMentioned && !r.expiry ? [`没听懂到期日「${r.expiryText}」，请在下面手动选择`] : [];

  openItemForm(null, { prefill, recognized: recogHtml(rows, warns, r.leftover), onSaved: addedMsg });
  chatPush('bot', `已打开添加表单，核对后点「保存」。`);
}

/* ---- 减少库存 ---- */
function chatConsume(r) {
  if (!r.name) {
    const cands = guessByVerb(r.verb, activeItems()).sort(byExpiryThenName).slice(0, 6);
    if (!cands.length) { chatPush('bot', '物品里还没有可以减的东西。'); return; }
    chatPush('bot', `要减哪件？<span class="muted">下次可以直接说「${esc(r.verb)}一瓶牛奶」</span>`,
      [...cands.map((it) => ({ label: `${itemLabel(it)}（剩 ${it.quantity}）`, run: () => consumeItem(it.id, r) })), cancelAct()]);
    return;
  }
  const matches = matchItems(r.name, activeItems());
  if (!matches.length) {
    chatPush('bot', `物品里没找到「${esc(r.name)}」。`, [
      { label: '按新增登记', primary: true, run: () => openAddFromSentence({ ...r, intent: 'add', expiryMentioned: false }) },
      cancelAct(),
    ]);
    return;
  }
  if (matches.length === 1) { consumeItem(matches[0].id, r); return; }
  chatPush('bot', `有 ${matches.length} 条「${esc(r.name)}」，从哪条减？`, [
    ...matches.slice(0, 6).map((it, i) => ({
      label: `${itemLabel(it)}（剩 ${it.quantity}）${i === 0 && it.expiry ? ' · 最早到期' : ''}`,
      primary: i === 0,
      run: () => consumeItem(it.id, r),
    })),
    cancelAct(),
  ]);
}

function consumeItem(id, r) {
  const it = state.items.find((x) => x.id === id);
  if (!it) { chatPush('bot', '这件物品已经不在了。'); return; }
  const who = `「${esc(it.name)}」${it.location ? `（${esc(it.location)}）` : ''}`;
  const unit = esc(r.unit || '');
  const zeroActs = [
    { label: '保留，数量记为 0（提醒补货）', primary: true, run: () => setQty(id, () => 0) },
    { label: '删除这件物品', danger: true, run: () => removeItemWithUndo(id) },
    cancelAct(),
  ];
  if (it.quantity === 0) { chatPush('bot', `${who}库存已经是 0 了。`, [zeroActs[1], cancelAct()]); return; }
  const n = r.all ? it.quantity : Math.max(1, r.qty ?? 1);
  if (n > it.quantity) {
    chatPush('bot', `${who}库存只有 ${it.quantity}${unit}，没法减 ${n}${unit}。可以改个数量再说一遍，或者直接清零：`, zeroActs);
    return;
  }
  const after = it.quantity - n;
  if (after === 0) { chatPush('bot', `${who}${r.all ? '用完' : `减 ${n}${unit} `}后是 0，要怎么处理？`, zeroActs); return; }
  chatPush('bot', `${who}${it.quantity} → <b>${after}</b>`, [
    { label: '确认', primary: true, run: () => setQty(id, (cur) => Math.max(0, cur - n)) },
    cancelAct(),
  ]);
}

async function setQty(id, fn) {
  const it = state.items.find((x) => x.id === id);
  if (!it) { chatPush('bot', '这件物品已经不在了。'); return; }
  const from = it.quantity;
  const to = Math.min(9999, fn(from));
  const data = { ...it, quantity: to, updatedAt: new Date().toISOString() };
  await dbPut('items', data);
  Object.assign(it, data);
  render();
  chatPush('bot', `✅ 「${esc(it.name)}」${from} → ${to}${to === 0 ? '，记得补货' : ''}`);
  toast(`「${it.name}」${from} → ${to}`, async () => {
    const cur = state.items.find((x) => x.id === id);
    if (!cur) return;
    const back = { ...cur, quantity: from };
    await dbPut('items', back);
    Object.assign(cur, back);
    chatPush('bot', `↩️ 已撤销，「${esc(cur.name)}」恢复为 ${from}`);
  });
}

async function removeItemWithUndo(id) {
  const it = state.items.find((x) => x.id === id);
  if (!it) { chatPush('bot', '这件物品已经不在了。'); return; }
  const rec = state.reminderRecords.get(id);
  await deleteItem(id);
  render();
  chatPush('bot', `🗑️ 已删除「${esc(it.name)}」`);
  toast(`已删除「${it.name}」`, async () => {
    await dbPut('items', it);
    state.items.push(it);
    if (rec) { await dbPut('reminders', rec); state.reminderRecords.set(id, rec); }
    chatPush('bot', `↩️ 已恢复「${esc(it.name)}」`);
  });
}

/* ---- 记账 ---- */
function chatMoney(r) {
  const kindLabel = r.intent === 'income' ? '收入' : '支出';
  const isRP = r.intent === 'income' && r.category === '红包';
  const rows = [['类型', kindLabel], r.amount ? ['金额', fmtMoney(r.amount)] : ['金额', '没说，请在下面填写', 'warn'], ['分类', r.category], ['日期', fmtFull(r.date)]];
  if (isRP) {
    if (r.expiry) rows.push(['到期', `${fmtFull(r.expiry)}（${r.expiryText}）`]);
    else if (r.expiryText) rows.push(['到期', '没听懂', 'warn']);
    else rows.push(['到期', '没说，有期限的话在下面设置', 'muted']);
  }
  if (r.note) rows.push(['备注', r.note]);
  const warns = isRP && r.expiryText && !r.expiry ? [`没听懂到期日「${r.expiryText}」，请在下面手动选择`] : [];
  openEntryForm(null, {
    prefill: {
      kind: r.intent, amount: r.amount, category: r.category, date: r.date, note: r.note,
      ...(isRP && r.expiryText ? { hasExpiry: true, expiry: r.expiry || '', expiryText: r.expiryText } : {}),
    },
    recognized: recogHtml(rows, warns),
    onSaved: (e) => chatPush('bot', `✅ 已记账：${e.kind === 'income' ? '收入' : '支出'} ${fmtMoney(e.amount)} · ${esc(e.category)}${e.expiry ? ` · ${fmtMD(e.expiry)}到期` : ''}${e.note ? ` · ${esc(e.note)}` : ''}`),
  });
  chatPush('bot', `已打开记账表单：${kindLabel}${r.amount ? ` ${fmtMoney(r.amount)}` : ''} · ${esc(r.category)}${r.expiry ? ` · ${fmtMD(r.expiry)}到期` : ''}，核对后点「保存」。`);
}

/* ---------- 备忘录 ---------- */
function fmtTime(iso) {
  const d = new Date(iso);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const day = formatDay(d);
  const today = todayStr();
  const yesterday = formatDay(new Date(Date.now() - 86400000));
  if (day === today) return `今天 ${hm}`;
  if (day === yesterday) return `昨天 ${hm}`;
  if (d.getFullYear() === new Date().getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function renderMemos() {
  setHeader('备忘录', `<button class="icon-btn plus" data-action="new-memo" aria-label="新建备忘">＋</button>`);
  $('#view').innerHTML = `
    <input class="search" id="memo-search" type="search" placeholder="搜索备忘" value="${esc(state.memoSearch)}">
    <div id="memo-list"></div>`;
  renderMemoList();
}

function renderMemoList() {
  const q = state.memoSearch.trim().toLowerCase();
  const list = state.memos
    .filter((m) => !q || m.text.toLowerCase().includes(q))
    .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));
  const box = $('#memo-list');
  if (!list.length) {
    box.innerHTML = state.memos.length
      ? `<div class="empty"><b>没有符合条件的备忘</b></div>`
      : `<div class="empty"><div class="big">📝</div><b>还没有备忘</b>点右上角 ＋ 新建，或在「对话」里说「备忘：……」</div>`;
    return;
  }
  box.innerHTML = `<div class="memo-list">${list.map((m) => `
    <button class="memo" data-action="edit-memo" data-id="${m.id}">
      <div class="memo-text">${esc(m.text)}</div>
      <div class="memo-meta">${m.pinned ? '<span class="pin">📌 置顶</span>' : ''}<span>${fmtTime(m.updatedAt)}</span>${m.source === 'chat' ? '<span>来自对话</span>' : ''}</div>
    </button>`).join('')}</div>
    <p class="hint">共 ${list.length} 条</p>`;
}

function openMemoForm(memo) {
  const isNew = !memo;
  openSheet(`
    <div class="sheet-head">
      <button class="link" data-action="close-sheet">取消</button>
      <h2>${isNew ? '新建备忘' : '编辑备忘'}</h2>
      <button class="link" id="save-memo">保存</button>
    </div>
    <div class="field-group">
      <div class="field"><textarea id="m-text" class="memo-input" placeholder="写点什么…" maxlength="2000">${esc(memo?.text)}</textarea></div>
    </div>
    <div class="field-group">
      <div class="field"><label>置顶</label>
        <span class="switch"><input type="checkbox" id="m-pin" ${memo?.pinned ? 'checked' : ''}><span></span></span>
      </div>
    </div>
    ${isNew ? '' : `<p class="hint">创建于 ${fmtTime(memo.createdAt)}${memo.source === 'chat' ? '，来自对话' : ''}</p>
    <button class="danger-btn" id="delete-memo">删除备忘</button>`}
  `, (root) => {
    const textEl = $('#m-text', root);
    const saveBtn = $('#save-memo', root);
    const sync = () => { saveBtn.disabled = !textEl.value.trim(); };
    sync();
    textEl.addEventListener('input', sync);
    if (isNew) setTimeout(() => textEl.focus(), 300);

    saveBtn.addEventListener('click', async () => {
      const text = textEl.value.trim();
      if (!text) return;
      const pinned = $('#m-pin', root).checked;
      const now = new Date().toISOString();
      // 只改了置顶不算修改时间
      const changed = !memo || memo.text !== text;
      const data = {
        ...(memo || { id: uid(), source: 'manual', createdAt: now }),
        text, pinned,
        updatedAt: changed ? now : memo.updatedAt,
      };
      await dbPut('memos', data);
      const idx = state.memos.findIndex((x) => x.id === data.id);
      if (idx >= 0) state.memos[idx] = data; else state.memos.push(data);
      closeSheet();
      render();
      toast(isNew ? '已保存' : '已更新');
    });

    $('#delete-memo', root)?.addEventListener('click', async () => {
      await dbDel('memos', memo.id);
      state.memos = state.memos.filter((x) => x.id !== memo.id);
      closeSheet();
      render();
      toast('已删除备忘', async () => {
        await dbPut('memos', memo);
        state.memos.push(memo);
      });
    });
  });
}

/* ---------- 提醒汇总 ---------- */
function renderReminders() {
  const all = reminders();
  const unread = all.filter((r) => r.unread);
  const read = all.filter((r) => !r.unread);
  setHeader('提醒', unread.length ? `<button class="icon-btn" data-action="read-all">全部已读</button>` : '');

  if (all.length === 0) {
    $('#view').innerHTML = `<div class="empty"><div class="big">🔔</div><b>暂无到期提醒</b>物品在到期前 1 个月、红包在到期前 3 天会出现在这里</div>${reminderHelp()}`;
    return;
  }
  $('#view').innerHTML = `
    ${unread.length ? `<div class="section-title">未读 ${unread.length}</div><div class="list">${unread.map(reminderHtml).join('')}</div>` : ''}
    ${read.length ? `<div class="section-title">已读 ${read.length}</div><div class="list">${read.map(reminderHtml).join('')}</div>` : ''}
    ${reminderHelp()}`;
}

function reminderHelp() {
  return `<p class="hint">· 物品到期前 1 个月开始提醒，之后在 3 周、2 周、1 周、3 天、1 天、当天和过期时各提醒一次。<br>
  · 红包到期前 3 天开始提醒，之后在 1 天、当天和过期时各提醒一次。<br>
  · 标为已读后，进入下一个节点会再次变成未读。<br>
  · 点「用掉了」后不再提醒，物品和记账里置灰显示，可在编辑页恢复。<br>
  · 删除提醒后该物品不再提醒；修改它的到期日会重新开始。删除提醒不会删除物品。<br>
  · 红包：在「记账」里给红包设了到期日才会提醒。</p>`;
}

function reminderHtml(r) {
  const { item, status, stage, unread } = r;
  const detail = status.kind === 'expired'
    ? `已过期 ${status.days} 天（${fmtMD(item.expiry)}）`
    : status.kind === 'today' ? `今天（${fmtMD(item.expiry)}）到期` : `还有 ${status.days} 天 · ${fmtMD(item.expiry)} 到期`;
  return `<div class="rem">
    <span class="rem-dot ${unread ? '' : 'read'}"></span>
    <div style="flex:1;min-width:0">
      <button class="rem-body" data-action="${item.redPacket ? 'edit-entry' : 'edit-item'}" data-id="${item.id}">
        ${item.redPacket ? '<div class="thumb">🧧</div>' : thumbHtml(item)}
        <div class="row-main">
          <div class="row-title">${esc(item.name)}${item.quantity !== 1 ? ` <span class="muted" style="font-weight:400">×${item.quantity}</span>` : ''}</div>
          <div class="rem-stage ${status.kind}">${STAGE_LABELS[stage]}</div>
          <div class="row-sub">${detail}</div>
        </div>
      </button>
      <div class="rem-actions">
        ${unread ? `<button class="small-btn primary" data-action="read-reminder" data-id="${item.id}">标为已读</button>` : ''}
        ${item.redPacket ? usedBtnHtml('entries', item.redPacket) : `${usedBtnHtml('items', item)}
        <button class="small-btn danger" data-action="delete-reminder" data-id="${item.id}">删除提醒</button>`}
      </div>
    </div>
  </div>`;
}

/* ---------- 记账 ---------- */
function monthEntries() {
  return state.entries.filter((e) => e.date.startsWith(state.month));
}

function renderLedger() {
  setHeader('记账', `<button class="icon-btn plus" data-action="new-entry" aria-label="记一笔">＋</button>`);
  const [y, m] = state.month.split('-').map(Number);
  const isCurrent = state.month === todayStr().slice(0, 7);
  const list = monthEntries();
  const income = list.filter((e) => e.kind === 'income').reduce((s, e) => s + e.amount, 0);
  const expense = list.filter((e) => e.kind === 'expense').reduce((s, e) => s + e.amount, 0);

  let html = `
    <div class="month-switch">
      <button data-action="month" data-delta="-1" aria-label="上个月">‹</button>
      <span class="label" data-action="month-now">${y}年${m}月</span>
      <button data-action="month" data-delta="1" aria-label="下个月" ${isCurrent ? 'disabled' : ''}>›</button>
    </div>
    <div class="card summary">
      <div class="muted" style="font-size:13px">本月结余</div>
      <div class="balance">${fmtMoney(income - expense)}</div>
      <div class="split">
        <div><div class="muted" style="font-size:12px">收入</div><div class="num green">${fmtMoney(income)}</div></div>
        <div><div class="muted" style="font-size:12px">支出</div><div class="num red">${fmtMoney(expense)}</div></div>
      </div>
    </div>`;

  if (expense > 0) html += expenseChart(list, expense);

  if (list.length === 0) {
    html += `<div class="empty"><div class="big">🧾</div><b>本月还没有记录</b>点右上角 ＋ 记一笔</div>`;
  } else {
    const byDay = new Map();
    for (const e of [...list].sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt))) {
      if (!byDay.has(e.date)) byDay.set(e.date, []);
      byDay.get(e.date).push(e);
    }
    for (const [day, es] of byDay) {
      const dIn = es.filter((e) => e.kind === 'income').reduce((s, e) => s + e.amount, 0);
      const dOut = es.filter((e) => e.kind === 'expense').reduce((s, e) => s + e.amount, 0);
      html += `<div class="section-title day-head">
          <span>${fmtMD(day)} 周${WEEKDAYS[parseDay(day).getDay()]}</span>
          <span>${dIn ? `收 ${fmtMoney(dIn)}　` : ''}${dOut ? `支 ${fmtMoney(dOut)}` : ''}</span>
        </div>
        <div class="list">${es.map(entryRowHtml).join('')}</div>`;
    }
  }
  $('#view').innerHTML = html;
}

function expenseChart(list, total) {
  const byCat = new Map();
  for (const e of list) if (e.kind === 'expense') byCat.set(e.category, (byCat.get(e.category) || 0) + e.amount);
  const cats = [...byCat].sort((a, b) => b[1] - a[1]);
  let offset = 0;
  const C = 2 * Math.PI * 15.9155; // ≈ 100
  const segs = cats.map(([, v], i) => {
    const len = (v / total) * C;
    const gap = cats.length > 1 ? Math.min(0.8, len / 3) : 0;
    const seg = `<circle r="15.9155" cx="18" cy="18" fill="none" stroke="${CHART_COLORS[i % CHART_COLORS.length]}" stroke-width="5"
      stroke-dasharray="${Math.max(len - gap, 0.01)} ${C}" stroke-dashoffset="${-offset}"/>`;
    offset += len;
    return seg;
  }).join('');
  return `<div class="section-title">支出构成</div>
    <div class="card chart-wrap">
      <svg class="donut" viewBox="0 0 36 36" role="img" aria-label="支出分类占比">${segs}</svg>
      <div class="legend">
        ${cats.map(([name, v], i) => {
          const p = (v / total) * 100;
          const pct = p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`;
          return `<div><i style="background:${CHART_COLORS[i % CHART_COLORS.length]}"></i>
            <span class="name">${catIcon('expense', name)} ${esc(name)}</span>
            <span class="pct">${pct}</span><span class="amt">${fmtMoney(v)}</span></div>`;
        }).join('')}
      </div>
    </div>`;
}

function entryRowHtml(e) {
  const sign = e.kind === 'income' ? '+' : '-';
  const used = isUsed(e);
  return `<button class="row${used ? ' used' : ''}" data-action="edit-entry" data-id="${e.id}">
    <span class="stamp-wrap"><span class="cat-icon ${e.kind}">${catIcon(e.kind, e.category)}</span>${used ? usedStamp : ''}</span>
    <div class="row-main">
      <div class="row-title" style="font-weight:500">${esc(e.category)}</div>
      ${e.note ? `<div class="row-sub wrap">${esc(e.note)}</div>` : ''}
      ${e.expiry ? `<div class="row-sub rp-exp">🧧 ${fmtMD(e.expiry)} ${used ? '<span class="badge used">已用掉</span>' : statusBadge(redPacketStatus(e.expiry))}</div>` : ''}
    </div>
    <span class="amount ${e.kind === 'income' ? 'green' : ''}">${sign}${fmtMoney(e.amount)}</span>
  </button>`;
}

/* ---------- 设置 ---------- */
async function renderSettings() {
  setHeader('设置');
  const standalone = window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  let persisted = '未知';
  try { persisted = (await navigator.storage?.persisted?.()) ? '是' : '否'; } catch { /* ignore */ }
  if (state.tab !== 'settings') return;
  $('#view').innerHTML = `
    <div class="section-title">数据</div>
    <div class="list">
      <div class="kv"><span>物品</span><span>${state.items.length} 件</span></div>
      <div class="kv"><span>记账</span><span>${state.entries.length} 笔</span></div>
      <div class="kv"><span>备忘</span><span>${state.memos.length} 条</span></div>
      <div class="kv"><span>已添加到主屏幕</span><span>${standalone ? '是' : '否'}</span></div>
      <div class="kv"><span>持久化存储</span><span>${persisted}</span></div>
    </div>
    <p class="hint">所有数据只保存在这台手机的浏览器存储里，不会上传。建议每隔一段时间导出一次备份（存到「文件」或发给自己）。</p>

    <div class="section-title">备份</div>
    <div class="list">
      <button class="setting-btn" data-action="export">导出备份（含照片）</button>
      <label class="setting-btn" style="display:block">导入备份…<input type="file" id="import-file" accept="application/json,.json" hidden></label>
    </div>

    <div class="section-title">安装到主屏幕</div>
    <div class="card">
      <ol class="steps">
        <li>用 <b>Safari</b> 打开本页面</li>
        <li>点底部「分享」按钮 <span style="font-size:18px">⎋</span></li>
        <li>选「添加到主屏幕」</li>
        <li>以后从桌面图标打开</li>
      </ol>
    </div>
    <p class="hint">注意：Safari 标签页和桌面图标的数据是分开存的。请先添加到主屏幕，再开始录入。</p>

    <button class="danger-btn" data-action="wipe">清空所有数据</button>
    <p class="hint" style="text-align:center">家管家 v1.0</p>`;
}

/* =========================================================
 * 弹层表单
 * ========================================================= */
let sheetCleanup = null;
function openSheet(html, onMount) {
  closeSheet();
  $('#sheet-root').innerHTML = `<div class="sheet-backdrop" data-action="close-sheet"></div><div class="sheet" role="dialog">${html}</div>`;
  document.body.style.overflow = 'hidden';
  sheetCleanup = onMount?.($('.sheet')) || null;
}
function closeSheet() {
  sheetCleanup?.();
  sheetCleanup = null;
  $('#sheet-root').innerHTML = '';
  document.body.style.overflow = '';
}

/* ---------- 物品表单 ---------- */
// opts.prefill：一句话登记识别出的值；opts.recognized：表单顶部的识别结果 HTML；opts.onSaved：保存后回调
function openItemForm(item, opts = {}) {
  const isNew = !item;
  const pre = opts.prefill || {};
  const defaultExpiry = (() => { const d = new Date(); d.setMonth(d.getMonth() + 3); return formatDay(d); })();
  const v = {
    name: item?.name ?? pre.name ?? '',
    quantity: item?.quantity ?? pre.quantity ?? 1,
    category: item?.category ?? pre.category ?? '',
    location: item?.location ?? pre.location ?? '',
    note: item?.note ?? pre.note ?? '',
    hasExpiry: isNew ? (pre.hasExpiry ?? true) : !!item.expiry,
    expiry: item?.expiry || ('expiry' in pre ? (pre.expiry || '') : defaultExpiry),
  };
  let photo = item?.photo ?? null;
  let tempUrl = null;

  openSheet(`
    <div class="sheet-head">
      <button class="link" data-action="close-sheet">取消</button>
      <h2>${isNew ? '添加物品' : '编辑物品'}</h2>
      <button class="link" id="save-item">保存</button>
    </div>
    ${opts.recognized || ''}
    <div class="photo-box">
      <div class="photo-preview" id="photo-preview"></div>
      <div class="photo-actions">
        <label>选择照片<input type="file" id="photo-input" accept="image/*" hidden></label>
        <button id="photo-remove" class="remove">移除</button>
      </div>
    </div>
    <div class="field-group">
      <div class="field"><label for="f-name">名称</label><input type="text" id="f-name" placeholder="必填" maxlength="60" value="${esc(v.name)}"></div>
      <div class="field"><label>数量</label>
        <div class="stepper">
          <button type="button" data-step="-1">−</button>
          <input type="text" inputmode="numeric" id="f-qty" value="${v.quantity}">
          <button type="button" data-step="1">＋</button>
        </div>
      </div>
    </div>
    <div class="field-group">
      <div class="field"><label for="f-category">类型</label><input type="text" id="f-category" placeholder="如 药品、食品、日用" maxlength="20" value="${esc(v.category)}"></div>
      <div class="quick" data-for="f-category"></div>
      <div class="field"><label for="f-location">位置</label><input type="text" id="f-location" placeholder="如 客厅抽屉、冰箱" maxlength="30" value="${esc(v.location)}"></div>
      <div class="quick" data-for="f-location"></div>
    </div>
    <div class="field-group">
      <div class="field"><label>设置到期日</label>
        <span class="switch"><input type="checkbox" id="f-has-expiry" ${v.hasExpiry ? 'checked' : ''}><span></span></span>
      </div>
      <div class="field" id="expiry-row"><label for="f-expiry">到期日</label><input type="date" id="f-expiry" value="${v.expiry}"></div>
    </div>
    <p class="hint" id="expiry-hint"></p>
    <div class="field-group">
      <div class="field"><textarea id="f-note" placeholder="备注：规格、购买渠道等" maxlength="300">${esc(v.note)}</textarea></div>
    </div>
    ${isNew ? '' : usedBtnHtml('items', item, 'used-btn')}
    ${isNew ? '' : `<button class="danger-btn" id="delete-item">删除物品</button>`}
  `, (root) => {
    const nameEl = $('#f-name', root);
    const qtyEl = $('#f-qty', root);
    const hasExpEl = $('#f-has-expiry', root);
    const expEl = $('#f-expiry', root);
    const saveBtn = $('#save-item', root);

    const drawPhoto = () => {
      if (tempUrl) { URL.revokeObjectURL(tempUrl); tempUrl = null; }
      if (photo) tempUrl = URL.createObjectURL(photo);
      $('#photo-preview', root).innerHTML = tempUrl ? `<img src="${tempUrl}" alt="">` : '📷';
      $('#photo-remove', root).hidden = !photo;
    };
    const sync = () => {
      const needDate = hasExpEl.checked && !expEl.value;
      saveBtn.disabled = !nameEl.value.trim() || needDate;
      $('#expiry-row', root).hidden = !hasExpEl.checked;
      $('#expiry-row', root).classList.toggle('warn', needDate);
      $('#expiry-hint', root).classList.toggle('warn-text', needDate);
      let hint = '不设到期日则不会提醒';
      if (needDate) {
        hint = pre.expiryText ? `没听懂到期日「${pre.expiryText}」，请手动选择；不需要提醒就关掉开关` : '请选择到期日；不需要提醒就关掉开关';
      } else if (hasExpEl.checked && expEl.value) {
        const start = reminderStart(expEl.value);
        hint = start <= todayStr()
          ? '已进入到期前 1 个月，保存后会出现在「提醒」页'
          : `将从 ${fmtFull(start)} 起出现在「提醒」页`;
      }
      $('#expiry-hint', root).textContent = hint;
    };
    // 类型/位置：点已用过的值快速填入
    const drawQuick = (box) => {
      const input = $('#' + box.dataset.for, root);
      const field = box.dataset.for === 'f-category' ? 'category' : 'location';
      const cur = input.value.trim();
      const values = groupValues(field).map(([v]) => v);
      box.hidden = values.length === 0;
      box.innerHTML = values.map((v) => `<button type="button" class="chip sm ${v === cur ? 'active' : ''}" data-v="${esc(v)}">${esc(v)}</button>`).join('');
    };
    root.querySelectorAll('.quick').forEach((box) => {
      const input = $('#' + box.dataset.for, root);
      drawQuick(box);
      input.addEventListener('input', () => drawQuick(box));
      box.addEventListener('click', (e) => {
        const b = e.target.closest('[data-v]');
        if (!b) return;
        input.value = input.value.trim() === b.dataset.v ? '' : b.dataset.v;
        drawQuick(box);
      });
    });

    drawPhoto();
    sync();
    nameEl.addEventListener('input', sync);
    hasExpEl.addEventListener('change', sync);
    expEl.addEventListener('change', sync);
    expEl.addEventListener('input', sync);

    root.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => {
      const v = Math.max(0, Math.min(9999, (parseInt(qtyEl.value, 10) || 0) + Number(b.dataset.step)));
      qtyEl.value = v;
    }));

    $('#photo-input', root).addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try { photo = await compressImage(file); } catch (err) { toast(err.message); }
      e.target.value = '';
      drawPhoto();
    });
    $('#photo-remove', root).addEventListener('click', () => { photo = null; drawPhoto(); });

    saveBtn.addEventListener('click', async () => {
      const name = nameEl.value.trim();
      if (!name) return;
      const expiry = hasExpEl.checked && expEl.value ? expEl.value : null;
      const now = new Date().toISOString();
      const data = {
        id: item?.id ?? uid(),
        name,
        quantity: Math.max(0, Math.min(9999, parseInt(qtyEl.value, 10) || 0)),
        expiry,
        category: $('#f-category', root).value.trim(),
        location: $('#f-location', root).value.trim(),
        note: $('#f-note', root).value.trim(),
        photo,
        ...(expiry && item?.usedAt ? { usedAt: item.usedAt } : {}), // 去掉到期日就不算用掉了
        createdAt: item?.createdAt ?? now,
        updatedAt: now,
      };
      await dbPut('items', data);
      const idx = state.items.findIndex((x) => x.id === data.id);
      if (idx >= 0) state.items[idx] = data; else state.items.push(data);
      closeSheet();
      render();
      toast(isNew ? '已添加' : '已保存');
      opts.onSaved?.(data);
    });

    $('#delete-item', root)?.addEventListener('click', async () => {
      if (!confirm(`确定删除「${item.name}」？此操作不可撤销。`)) return;
      await deleteItem(item.id);
      closeSheet();
      render();
      toast('已删除');
    });

    return () => { if (tempUrl) URL.revokeObjectURL(tempUrl); };
  });
}

async function deleteItem(id) {
  await dbDel('items', id);
  await dbDel('reminders', id);
  state.items = state.items.filter((x) => x.id !== id);
  state.reminderRecords.delete(id);
  const cached = photoUrls.get(id);
  if (cached) { URL.revokeObjectURL(cached.url); photoUrls.delete(id); }
}

/* ---------- 记账表单 ---------- */
function openEntryForm(entry, opts = {}) {
  const isNew = !entry;
  const pre = opts.prefill || {};
  let kind = entry?.kind ?? pre.kind ?? 'expense';
  let category = entry?.category ?? pre.category ?? CATEGORIES[kind][0][0];
  const defaultDate = pre.date ?? (state.month === todayStr().slice(0, 7) ? todayStr() : `${state.month}-01`);
  const amountText = entry ? centsToText(entry.amount) : pre.amount ? centsToText(pre.amount) : '';
  // 红包可设到期日
  const hasExpiry0 = entry ? !!entry.expiry : (pre.hasExpiry ?? !!pre.expiry);
  const expiry0 = entry?.expiry ?? pre.expiry ?? '';

  openSheet(`
    <div class="sheet-head">
      <button class="link" data-action="close-sheet">取消</button>
      <h2>${isNew ? '记一笔' : '编辑记录'}</h2>
      <button class="link" id="save-entry">保存</button>
    </div>
    ${opts.recognized || ''}
    <div class="segmented" id="kind-seg">
      <button data-kind="expense">支出</button>
      <button data-kind="income">收入</button>
    </div>
    <div class="field-group amount-input">
      <span>¥</span>
      <input type="text" inputmode="decimal" id="e-amount" placeholder="0.00" autocomplete="off" value="${amountText}">
    </div>
    <p class="error" id="amount-error" hidden>请输入大于 0 的金额，最多两位小数</p>
    <div class="field-label">分类</div>
    <div class="field-group"><div class="cat-grid" id="cat-grid"></div></div>
    <div id="rp-expiry" hidden>
      <div class="field-group">
        <div class="field"><label>设置到期日</label>
          <span class="switch"><input type="checkbox" id="e-has-expiry" ${hasExpiry0 ? 'checked' : ''}><span></span></span>
        </div>
        <div class="field" id="e-expiry-row"><label for="e-expiry">到期日</label><input type="date" id="e-expiry" value="${expiry0}"></div>
      </div>
      <p class="hint" id="e-expiry-hint"></p>
    </div>
    <div class="field-group">
      <div class="field"><label for="e-date">日期</label><input type="date" id="e-date" value="${entry?.date ?? defaultDate}"></div>
      <div class="field"><label for="e-note">备注</label><textarea id="e-note" class="note-input" rows="2" maxlength="100" placeholder="可选">${esc(entry?.note ?? pre.note)}</textarea></div>
    </div>
    ${isNew ? '' : usedBtnHtml('entries', entry, 'used-btn')}
    ${isNew ? '' : `<button class="danger-btn" id="delete-entry">删除这笔记录</button>`}
  `, (root) => {
    const amountEl = $('#e-amount', root);
    const saveBtn = $('#save-entry', root);

    const drawKind = () => {
      root.querySelectorAll('#kind-seg button').forEach((b) => b.classList.toggle('active', b.dataset.kind === kind));
      if (!CATEGORIES[kind].some((c) => c[0] === category)) category = CATEGORIES[kind][0][0];
      $('#cat-grid', root).innerHTML = CATEGORIES[kind].map(([n, icon]) =>
        `<button type="button" data-cat="${n}" class="${n === category ? 'active' : ''}"><i>${icon}</i>${n}</button>`).join('');
      $('#rp-expiry', root).hidden = !isRedPacket();
      sync();
    };
    const isRedPacket = () => kind === 'income' && category === '红包';
    const hasExpEl = $('#e-has-expiry', root);
    const expEl = $('#e-expiry', root);
    const pickedExpiry = () => (isRedPacket() && hasExpEl.checked && expEl.value ? expEl.value : null);
    const sync = () => {
      const ok = parseAmount(amountEl.value) !== null;
      const needDate = isRedPacket() && hasExpEl.checked && !expEl.value;
      saveBtn.disabled = !ok || needDate;
      $('#amount-error', root).hidden = ok || amountEl.value.trim() === '';
      $('#e-expiry-row', root).hidden = !hasExpEl.checked;
      $('#e-expiry-row', root).classList.toggle('warn', needDate);
      const hint = $('#e-expiry-hint', root);
      hint.classList.toggle('warn-text', needDate);
      if (needDate) {
        hint.textContent = pre.expiryText ? `没听懂到期日「${pre.expiryText}」，请手动选择；没有期限就关掉开关` : '请选择到期日；没有期限就关掉开关';
      } else if (!hasExpEl.checked) {
        hint.textContent = '有使用期限的红包可以设置到期日，到期前 3 天起会出现在「提醒」页';
      } else {
        const st = expiryStatus(expEl.value);
        hint.textContent = st.kind === 'expired' ? `已过期 ${st.days} 天` : st.kind === 'today' ? '今天到期' : `还有 ${st.days} 天到期`;
      }
    };
    hasExpEl.addEventListener('change', sync);
    expEl.addEventListener('change', sync);
    expEl.addEventListener('input', sync);
    drawKind();

    $('#kind-seg', root).addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      kind = b.dataset.kind; drawKind();
    });
    $('#cat-grid', root).addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      category = b.dataset.cat; drawKind();
    });
    amountEl.addEventListener('input', sync);
    if (isNew && !amountText) setTimeout(() => amountEl.focus(), 300);

    saveBtn.addEventListener('click', async () => {
      const amount = parseAmount(amountEl.value);
      const date = $('#e-date', root).value;
      if (amount === null || !date) return;
      const expiry = pickedExpiry();
      const data = {
        id: entry?.id ?? uid(),
        kind, category, amount, date,
        note: $('#e-note', root).value.trim(),
        ...(expiry ? { expiry } : {}),
        ...(expiry && entry?.usedAt ? { usedAt: entry.usedAt } : {}),
        createdAt: entry?.createdAt ?? new Date().toISOString(),
      };
      await dbPut('entries', data);
      const idx = state.entries.findIndex((x) => x.id === data.id);
      if (idx >= 0) state.entries[idx] = data; else state.entries.push(data);
      state.month = date.slice(0, 7);
      closeSheet();
      render();
      toast(isNew ? '已记录' : '已保存');
      opts.onSaved?.(data);
    });

    $('#delete-entry', root)?.addEventListener('click', async () => {
      if (!confirm('确定删除这笔记录？')) return;
      await dbDel('entries', entry.id);
      await dbDel('reminders', entry.id); // 红包的提醒记录一起清掉
      state.entries = state.entries.filter((x) => x.id !== entry.id);
      state.reminderRecords.delete(entry.id);
      closeSheet();
      render();
      toast('已删除');
    });
  });
}

/* =========================================================
 * 提醒操作
 * ========================================================= */
async function setReminderRecord(item, patch) {
  const prev = state.reminderRecords.get(item.id);
  const base = prev && prev.expiry === item.expiry ? prev : { id: item.id, expiry: item.expiry, readStage: -1, deleted: false };
  const rec = { ...base, ...patch };
  state.reminderRecords.set(item.id, rec);
  await dbPut('reminders', rec);
  return prev;
}
async function restoreReminderRecord(id, prev) {
  if (prev) { state.reminderRecords.set(id, prev); await dbPut('reminders', prev); }
  else { state.reminderRecords.delete(id); await dbDel('reminders', id); }
}

/* =========================================================
 * 备份
 * ========================================================= */
const blobToDataUrl = (blob) => new Promise((res, rej) => {
  const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob);
});

async function exportBackup() {
  const items = await Promise.all(state.items.map(async (it) => ({ ...it, photo: it.photo ? await blobToDataUrl(it.photo) : null })));
  const payload = {
    app: 'homekeeper', version: 1, exportedAt: new Date().toISOString(),
    items, entries: state.entries, reminders: [...state.reminderRecords.values()], memos: state.memos,
  };
  const name = `家管家备份-${todayStr()}.json`;
  const file = new File([JSON.stringify(payload)], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('文件不是有效的备份'); return; }
  if (data?.app !== 'homekeeper' || !Array.isArray(data.items) || !Array.isArray(data.entries)) { toast('文件不是家管家的备份'); return; }
  if (!confirm(`备份时间：${new Date(data.exportedAt).toLocaleString('zh-CN')}\n物品 ${data.items.length} 件，记账 ${data.entries.length} 笔，备忘 ${(data.memos || []).length} 条。\n\n导入会覆盖当前所有数据，确定继续？`)) return;

  const items = await Promise.all(data.items.map(async (it) => ({
    ...it, photo: it.photo ? await (await fetch(it.photo)).blob() : null,
  })));
  for (const s of STORES) await dbClear(s);
  for (const it of items) await dbPut('items', it);
  for (const e of data.entries) await dbPut('entries', e);
  for (const r of data.reminders || []) await dbPut('reminders', r);
  for (const m of data.memos || []) await dbPut('memos', m);
  await loadAll();
  render();
  toast('导入完成');
}

/* =========================================================
 * Toast
 * ========================================================= */
let toastTimer;
function toast(msg, undo) {
  const el = $('#toast');
  clearTimeout(toastTimer);
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button id="toast-undo">撤销</button>' : ''}`;
  el.hidden = false;
  if (undo) $('#toast-undo').onclick = async () => { el.hidden = true; await undo(); render(); };
  toastTimer = setTimeout(() => { el.hidden = true; }, undo ? 4000 : 1800);
}

/* =========================================================
 * 事件
 * ========================================================= */
const actions = {
  tab: (el) => { state.tab = el.dataset.tab; window.scrollTo(0, 0); render(); },
  'item-filter': (el) => { state.itemFilter = el.dataset.filter; renderItems(); },
  'item-group': (el) => {
    state.itemGroup = el.dataset.group;
    state.groupValue = null;
    savePref('hk-item-group', state.itemGroup);
    renderItems();
  },
  'group-value': (el) => {
    state.groupValue = el.hasAttribute('data-value') ? el.dataset.value : null;
    renderItems();
  },
  'new-item': () => openItemForm(null),
  'edit-item': (el) => openItemForm(state.items.find((x) => x.id === el.dataset.id)),
  'new-entry': () => openEntryForm(null),
  'edit-entry': (el) => openEntryForm(state.entries.find((x) => x.id === el.dataset.id)),
  'close-sheet': () => closeSheet(),
  'chat-act': (el) => {
    const key = el.dataset.key;
    const run = chatActs.get(key);
    const msg = state.chat.find((m) => m.id === Number(key.split(':')[0]));
    if (msg) { msg.done = true; msg.actions.forEach((_, i) => chatActs.delete(`${msg.id}:${i}`)); }
    drawChat();
    run?.();
  },
  'chat-example': (el) => {
    const input = $('#chat-input');
    input.value = state.chatDraft = el.textContent;
    input.focus();
  },
  'chat-clear': () => { state.chat = []; chatActs.clear(); render(); },
  'chat-memo': (el) => {
    const msg = state.chat.find((m) => m.id === Number(el.dataset.mid));
    if (msg?.raw) memoFromChat(msg.raw, msg.id);
  },
  'new-memo': () => openMemoForm(null),
  'edit-memo': (el) => openMemoForm(state.memos.find((m) => m.id === el.dataset.id)),
  month: (el) => {
    const [y, m] = state.month.split('-').map(Number);
    const d = new Date(y, m - 1 + Number(el.dataset.delta), 1);
    state.month = formatDay(d).slice(0, 7);
    renderLedger();
  },
  'month-now': () => { state.month = todayStr().slice(0, 7); renderLedger(); },
  'read-reminder': async (el) => {
    const item = findReminderSource(el.dataset.id);
    if (!item) return;
    await setReminderRecord(item, { readStage: reminderStage(item.expiry), deleted: false });
    render();
  },
  'read-all': async () => {
    for (const r of reminders().filter((x) => x.unread)) {
      await setReminderRecord(r.item, { readStage: r.stage, deleted: false });
    }
    render();
    toast('已全部标为已读');
  },
  'delete-reminder': async (el) => {
    const item = findReminderSource(el.dataset.id);
    if (!item) return;
    const prev = await setReminderRecord(item, { deleted: true });
    render();
    toast(item.redPacket ? `「${item.name}」不再提醒` : `已删除「${item.name}」的提醒`, () => restoreReminderRecord(item.id, prev));
  },
  'mark-used': (el) => markUsed(el.dataset.store, el.dataset.id, el.dataset.used === '1'),
  export: () => exportBackup().catch((e) => toast('导出失败：' + e.message)),
  wipe: async () => {
    if (!confirm('将删除所有物品、记账、备忘和提醒记录，且无法恢复。\n建议先导出备份。确定清空？')) return;
    if (!confirm('再确认一次：真的清空所有数据？')) return;
    for (const s of STORES) await dbClear(s);
    await loadAll();
    render();
    toast('已清空');
  },
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  actions[el.dataset.action]?.(el, e);
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'search') { state.search = e.target.value; renderItemList(); }
  if (e.target.id === 'chat-input') state.chatDraft = e.target.value;
  if (e.target.id === 'memo-search') { state.memoSearch = e.target.value; renderMemoList(); }
});
document.addEventListener('submit', (e) => {
  if (e.target.id !== 'chat-form') return;
  e.preventDefault();
  handleSentence($('#chat-input').value);
});
document.addEventListener('change', (e) => {
  if (e.target.id === 'import-file' && e.target.files?.[0]) {
    importBackup(e.target.files[0]).catch((err) => toast('导入失败：' + err.message));
    e.target.value = '';
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

// 跨天后回到 App 时刷新到期状态
let lastDay = todayStr();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && todayStr() !== lastDay) { lastDay = todayStr(); render(); }
});

/* =========================================================
 * 启动
 * ========================================================= */
async function loadAll() {
  const [items, entries, recs, memos] = await Promise.all(STORES.map(dbAll));
  state.items = items;
  state.entries = entries;
  state.memos = memos;
  state.reminderRecords = new Map(recs.map((r) => [r.id, r]));
}

(async () => {
  try {
    await loadAll();
  } catch (e) {
    $('#view').innerHTML = `<div class="empty"><b>无法打开本地数据库</b>${esc(e.message)}<br>请关闭「无痕浏览」后重试。</div>`;
    return;
  }
  // 对话输入框固定在 tab 栏上方。iOS 主屏幕 App 刚启动时底部安全区可能还没生效，
  // tab 栏之后会变高，所以持续监听而不是只量一次
  const syncTabbarH = () => document.documentElement.style.setProperty('--tabbar-h', `${$('#tabbar').offsetHeight}px`);
  syncTabbarH();
  if ('ResizeObserver' in window) new ResizeObserver(syncTabbarH).observe($('#tabbar'), { box: 'border-box' });
  window.addEventListener('resize', syncTabbarH);
  render();
  try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
