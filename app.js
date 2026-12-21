// 記帳 App：拍單據 → Claude 讀 → 自己確認 → 寫入 Google 試算表
// 金鑰、網址、連線密碼只存在這支手機（localStorage），不會放進程式碼。
import Anthropic from './vendor/anthropic.js';

const VER = '1.7.2';
const DEFAULT_CATS = ['海鮮', '肉菜乾貨', '酒水飲料', '其他食材', '勞健保（公司負擔）', '租金', '水電瓦斯', '平台與刷卡手續費',
  '行銷廣告', '清潔衛生', '耗材用品', '餐具', '修繕', '網路資訊', '生財設備'];
const FOOD_CATS = ['海鮮', '肉菜乾貨', '酒水飲料', '其他食材'];
// 2026/12/11 合併前的舊分類 → 新分類
const OLD_CAT = { 肉類: '肉菜乾貨', 蔬菜: '肉菜乾貨', 乾貨調味: '肉菜乾貨', 百貨耗材: '耗材用品', '文具、運費': '耗材用品',
  水費: '水電瓦斯', 電費: '水電瓦斯', 瓦斯費: '水電瓦斯' };
// 給 Claude 選分類用的說明
const CAT_HINT = {
  海鮮: '魚、蝦、貝類等海產', 肉菜乾貨: '肉類、蔬菜、乾貨、調味料（同一家廠商）', 酒水飲料: '酒、飲料、礦泉水、啤酒桶',
  其他食材: '其他吃的：蛋、米、豆腐、冷凍食品等', '勞健保（公司負擔）': '勞保、健保、勞退的繳款單', 租金: '店租、洗碗機租金',
  水電瓦斯: '自來水、台電、瓦斯的帳單', 平台與刷卡手續費: 'LINE、Ubereats、全支付、刷卡的手續費', 行銷廣告: '廣告、網紅、印刷、LINE 推廣',
  清潔衛生: '清潔費、除蟲滅鼠、廢油回收', 耗材用品: '百貨耗材、清潔用品、垃圾袋、文具、運費', 餐具: '碗盤、杯子、筷子等餐具',
  修繕: '水電修理、設備維修', 網路資訊: '網路、電話、資訊管理', 生財設備: '買設備或器具（冰箱、機器）',
};
const DOC_TYPES = ['銷貨單', '統一發票', '收據', '繳費單', '對帳單', '其他'];
const PRICE = { 'claude-sonnet-5-5': [2, 10], 'claude-opus-5-5': [4, 20] }; // 美元／百萬 token
const USD_TWD = 32;
const READ_PARALLEL = 3;
const WRITE_BATCH = 4;

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (n === null || n === undefined || n === '' || isNaN(n)) ? '—' : (Number(n) < 0 ? '-$' : '$') + Math.abs(Math.round(Number(n))).toLocaleString('en-US');
const fmt = n => (n === null || n === undefined || n === '' || isNaN(n)) ? '—' : (Number(n) < 0 ? '-' : '') + Math.abs(Math.round(Number(n))).toLocaleString('en-US');
const icon = (n, c = '') => `<svg class="${c}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
/** 換內容時滑一下（系統設定「減少動態效果」就不動） */
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const slideIn = (el, dx = 0, dy = 0) => { if (el && el.animate && !calm.matches) el.animate([{ opacity: 0, transform: `translate(${dx}px, ${dy}px)` }, { opacity: 1, transform: 'none' }], { duration: 230, easing: 'cubic-bezier(.2, 0, 0, 1)' }); };
/** 數字變了就跳一下 */
const setNum = (el, n) => { const t = String(n); if (el.textContent === t) return; el.textContent = t; el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); };
const pad2 = n => String(n).padStart(2, '0');
const ymOf = d => `${d.getFullYear()}.${pad2(d.getMonth() + 1)}`;
/** 各種日期寫法 → YYYY-MM-DD */
const normDate = v => { const m = String(v || '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/); return m ? `${m[1]}-${pad2(m[2])}-${pad2(m[3])}` : ''; };
/** 單號比對用：去掉空白、橫線、點，英文大寫，前面的 0 不算 */
const noKey = v => String(v || '').toUpperCase().replace(/[\s\-－_／/．.]/g, '').replace(/^0+/, '');
const num = v => { if (v === null || v === undefined || v === '') return null; const n = Number(String(v).replace(/[,$\s]/g, '')); return isNaN(n) ? null : n; };

// ───────── 本機儲存 ─────────
const store = {
  get(k, d) { try { const v = localStorage.getItem('jz.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('jz.' + k, JSON.stringify(v)); },
};
const cfg = () => store.get('cfg', { key: '', url: '', token: '', model: 'claude-sonnet-5-5' });

let dbp;
function db() {
  dbp ??= new Promise((ok, bad) => {
    const r = indexedDB.open('jizhang', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('slips', { keyPath: 'id' });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => bad(r.error);
  });
  return dbp;
}
async function dbOp(mode, fn) {
  const d = await db();
  return new Promise((ok, bad) => {
    const tx = d.transaction('slips', mode);
    const req = fn(tx.objectStore('slips'));
    tx.oncomplete = () => ok(req && req.result);
    tx.onerror = () => bad(tx.error);
  });
}
const dbAll = () => dbOp('readonly', s => s.getAll());
const dbPut = it => dbOp('readwrite', s => s.put(it));
const dbDel = id => dbOp('readwrite', s => s.delete(id));

/** @type {Map<string, any>} */
const items = new Map();
const urls = new Map();
const photoUrl = it => { if (!urls.has(it.id)) urls.set(it.id, URL.createObjectURL(it.photo)); return urls.get(it.id); };
const save = it => dbPut(it).catch(e => toast('存檔失敗：' + e.message));

// ───────── 畫面切換 ─────────
const PAGES = { home: '記帳', books: '看帳', review: '確認單據', write: '寫入試算表', settings: '設定' };
const MAIN = ['home', 'books'];
let lastMain = 'home';
function route() {
  const p = (location.hash || '#home').slice(1);
  const page = PAGES[p] ? p : 'home';
  const main = MAIN.includes(page);
  const was = document.body.dataset.page;
  if (was !== page) {
    document.body.dataset.dir = !was ? 'none' : MAIN.includes(was) && main ? 'tab' : main ? 'pop' : 'push';
    document.body.dataset.page = page;
  }
  if (main) lastMain = page;
  for (const k of Object.keys(PAGES)) $('#page-' + k).hidden = k !== page;
  document.body.classList.toggle('no-tabbar', !main);
  document.querySelectorAll('.tabbar a').forEach(a => { if (a.dataset.tab === page) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  $('#title').textContent = page === 'home' ? (store.get('info', {}).name || '記帳') : PAGES[page];
  $('#btn-back').hidden = main;
  $('#btn-settings').hidden = page === 'settings';
  if (page === 'home') renderHome();
  if (page === 'books') { renderBooks(); loadBooks(); }
  if (page === 'review') renderReview();
  if (page === 'write') { if (confirmed().length) $('#write-log').innerHTML = ''; renderWrite(); }
  if (page === 'settings') renderSettings();
  window.scrollTo(0, 0);
}
const go = p => { if (location.hash === '#' + p) route(); else location.hash = p; };

function toast(msg, ms = 2600) {
  const t = $('#toast');
  ($('#dlg').open ? $('#dlg') : document.body).append(t); // 對話框開著時要放進去，不然會被蓋住
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}

// ───────── 首頁 ─────────
const pending = () => [...items.values()].filter(it => ['reading', 'waiting', 'ready', 'error'].includes(it.status));
const confirmed = () => [...items.values()].filter(it => it.status === 'confirmed');

/** 這個月畫成一條秋刀魚：一根魚骨一天，越長那天進貨越多；分上旬、中旬、下旬 */
function monthFish(rows, now, total) {
  const today = now.getDate(), days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const sum = Array(days + 1).fill(0);
  rows.forEach(r => { const d = Number(String(normDate(r.date)).slice(8)); if (d >= 1 && d <= days) sum[d] += num(r.amount) || 0; });
  const max = Math.max(...sum, 1), x = d => +(68 + (d - 1) * 8.3).toFixed(1);
  let bones = '';
  for (let d = 1; d <= days; d++) {
    const h = sum[d] > 0 ? +(5 + 14 * sum[d] / max).toFixed(1) : 0;
    if (h) bones += `<path class="bone" style="--d:${d}" d="M${x(d)} 42l4 ${-h}M${x(d)} 42l4 ${h}"/>`;
    else if (d <= today) bones += `<path class="none" d="M${x(d) + 1} 39.5v5"/>`;
  }
  const ten = [['上旬', 1, 10], ['中旬', 11, 20], ['下旬', 21, days]].map(([t, a, b]) => {
    const v = sum.slice(a, b + 1).reduce((p, c) => p + c, 0);
    return `<span class="${today >= a && today <= b ? 'now' : ''}"><b>${t}</b>${today < a ? '還沒到' : v ? money(v) : '沒有'}</span>`;
  }).join('');
  const name = '一二三四五六七八九十'[now.getMonth()] || ['十一', '十二'][now.getMonth() - 10];
  return `<span class="mo"><strong>${name}月</strong><span class="mo-sum">進貨 <b class="amt">${money(total)}</b><small>${rows.length ? `${rows.length} 張單據` : '還沒有單據'}</small></span></span>
    <span class="fish"><svg viewBox="0 0 360 84" aria-hidden="true">
      <path class="body" d="M7 46C20 37 38 21 66 20L302 20C318 21 328 33 335 39L354 22C349 35 349 49 354 62L335 46C327 55 317 63 302 64L66 64C42 63 24 55 7 46Z"/>
      <path class="wash" d="M66 57H303M286 20l10-7 5 7M286 64l10 7 5-7M151.5 26v32M234.5 26v32"/>
      <path class="line" d="M7 46L22 47M57 22C63 34 63 50 57 62"/>
      <circle class="line" cx="37" cy="38" r="5"/><circle class="dot" cx="37" cy="38" r="1.9"/>
      <path class="wash" d="M68 42H328"/><path class="line" d="M64 42H${x(today)}"/>${bones}
      <circle class="today" cx="${x(today)}" cy="42" r="3.6"/>
    </svg><span class="ten">${ten}</span></span>`;
}

function renderHome() {
  const p = pending();
  setNum($('#n-review'), p.length);
  $('#card-review').classList.toggle('has', p.length > 0);
  const reading = p.filter(it => it.status === 'reading').length;
  $('#n-reading').textContent = reading ? `其中 ${reading} 張讀取中…` : (p.length ? '按這裡開始確認' : '拍好的先到這裡');
  const c = confirmed().length;
  setNum($('#n-confirmed'), c);
  const th = p.filter(it => it.photo).slice(-3), sig = th.map(it => it.id).join();
  if ($('#thumbs').dataset.sig !== sig) { $('#thumbs').dataset.sig = sig; $('#thumbs').innerHTML = th.map(it => `<img alt="" src="${photoUrl(it)}">`).join(''); }
  for (const [id, key] of [['#report-s', '營業收入'], ['#salary-s', '薪資'], ['#insurance-s', INS]]) {
    const miss = missingMonths(key), el = $(id), up = ymOf(new Date()) > FIRST_NEW && books();
    el.innerHTML = miss.length ? `缺 ${miss.map(m => Number(m.slice(5))).join('、')} 月` : up ? `${icon('ok')}記到 ${Number(prevMonth().slice(5))} 月` : '';
    el.closest('.strip').classList.toggle('done', !miss.length && !!up);
  }
  $('#card-write').classList.toggle('has', c > 0);
  $('#n-write-hint').textContent = c ? (store.get('writeQueued', false) ? '排隊中：有網路會自動寫入' : '按這裡寫入試算表') : '確認好的在這裡等寫入';
  const rm = reminders();
  $('#remind-box').innerHTML = rm.length ? `<h2 class="sub">提醒</h2><ul class="remind">${rm.map(([c2, t]) => `<li class="${c2}">${esc(t)}</li>`).join('')}</ul>` : '';
  const cost = store.get('cost', {})[ymOf(new Date())];
  $('#cost-line').textContent = cost ? `這個月讀單據花了約 NT$${Math.round(cost.usd * USD_TWD)}（${cost.n} 次，這支手機）` : '';

  const info = store.get('info', null);
  const box = $('#month-box');
  if (info && info.recorded) {
    const now = new Date();
    const m = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}`;
    const rows = info.recorded.filter(r => r.month === m);
    const total = rows.reduce((a, r) => a + (num(r.amount) || 0), 0);
    const html = monthFish(rows, now, total);
    if (box.dataset.sig !== html) { box.dataset.sig = html; box.innerHTML = html; }
  } else { box.innerHTML = ''; box.dataset.sig = ''; }

  const h = store.get('history', []);
  $('#history').innerHTML = h.length
    ? h.slice(0, 15).map(r => `<li><span><span class="when">${esc(String(r.date || '').slice(5).replace('-', '/'))}</span>${esc(r.vendor)}</span><span class="amt">${money(r.amount)}</span></li>`).join('')
    : '<li class="muted">還沒有</li>';
}

function connStatus(text, cls) {
  const el = $('#conn-status');
  el.textContent = text; el.className = 'conn ' + (cls || '');
}

// ───────── 連線試算表 ─────────
async function callSheet(body) {
  const c = cfg();
  if (c.url === 'demo') return mockSheet(body);
  if (!c.url) throw new Error('還沒設定試算表網址');
  const r = await fetch(c.url, { method: 'POST', body: JSON.stringify({ ...body, token: c.token }) });
  if (!r.ok) throw new Error('試算表回應 ' + r.status);
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || '試算表回報錯誤');
  return j;
}

async function ping(quiet) {
  const c = cfg();
  if (!c.url) { connStatus('還沒設定，請按右上角齒輪', 'bad'); return null; }
  try {
    const j = await callSheet({ action: 'ping' });
    store.set('info', { name: j.name, vendors: j.vendors || [], categories: j.categories?.length ? j.categories : DEFAULT_CATS, catGroups: j.catGroups || [], recorded: j.recorded || [], at: Date.now() });
    connStatus(`已連線：${j.name}，${(j.vendors || []).length} 家廠商`, 'ok');
    if (!location.hash || location.hash === '#home') { $('#title').textContent = j.name; renderHome(); }
    return j;
  } catch (e) {
    connStatus('連不到試算表：' + e.message, 'bad');
    if (!quiet) toast('連不到試算表：' + e.message);
    return null;
  }
}

const cats = () => store.get('info', {}).categories || DEFAULT_CATS;
const isFood = c => { const g = (store.get('info', {}).catGroups || []).find(x => x.name === c); return g ? g.group === '食材' : FOOD_CATS.includes(c); };
const vendors = () => store.get('info', {}).vendors || [];

// ───────── 加照片 ─────────
async function compress(file) {
  let src;
  try { src = await createImageBitmap(file); }
  catch {
    src = await new Promise((ok, bad) => {
      const img = new Image();
      img.onload = () => ok(img); img.onerror = () => bad(new Error('這個檔案打不開'));
      img.src = URL.createObjectURL(file);
    });
  }
  const w = src.width, h = src.height, scale = Math.min(1, 1600 / Math.max(w, h));
  const cv = document.createElement('canvas');
  cv.width = Math.round(w * scale); cv.height = Math.round(h * scale);
  cv.getContext('2d').drawImage(src, 0, 0, cv.width, cv.height);
  return new Promise(ok => cv.toBlob(ok, 'image/jpeg', 0.85));
}

const addingHashes = new Set(); // 正在加進來、還沒存好的照片
/** 照片原始檔的指紋（同一個檔案選兩次會一樣） */
async function fileHash(f) {
  try {
    const buf = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
    return [...new Uint8Array(buf)].slice(0, 10).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch { return ''; }
}

// 一批一批照順序加（兩批同時選，第二批才查得到第一批的照片）
let addChain = Promise.resolve();
function addFiles(files) {
  const list = [...files];
  const hint = $('#in-hint').value.trim();
  addChain = addChain.then(() => addFilesNow(list, hint)).catch(e => toast('加照片失敗：' + e.message));
  return addChain;
}

const isPhoto = f => f.type.startsWith('image/') || /\.(heic|heif|jpe?g|png|webp)$/i.test(f.name);

async function addFilesNow(files, hint) {
  const list = files.filter(isPhoto);
  if (!list.length) return;
  // 同一張照片選第二次：讀之前就擋掉（不花讀取費）
  const seen = new Set([...items.values()].map(it => it.hash).filter(Boolean).concat([...addingHashes]));
  (store.get('info', {}).recorded || []).forEach(r => r.hash && seen.add(r.hash));
  store.get('history', []).forEach(r => r.hash && seen.add(r.hash));
  let dup = 0, added = 0;
  for (const f of list) {
    try {
      const hash = await fileHash(f);
      if (hash && seen.has(hash)) { dup++; continue; }
      if (hash) { seen.add(hash); addingHashes.add(hash); }
      const photo = await compress(f).finally(() => addingHashes.delete(hash));
      added++;
      const it = { id: crypto.randomUUID(), created: Date.now(), status: 'reading', photo, data: null, notes: '', model: cfg().model, hash, name: f.name || '', hint: hint || '' };
      items.set(it.id, it);
      await save(it);
      readQueue.push(it.id);
    } catch (e) { toast('有一張照片打不開：' + e.message); }
  }
  if (added && hint && $('#in-hint').value.trim() === hint) { $('#in-hint').value = ''; $('#in-hint').style.height = ''; store.set('hintDraft', ''); }
  toast(added ? `加入 ${added} 張，${hint ? '附上你打的提醒，' : ''}開始讀取…${dup ? `（${dup} 張之前加過了，跳過）` : ''}` : `這 ${dup} 張照片之前都加過了，沒有再加`, 3500);
  pumpReads();
  renderHome();
  if (location.hash === '#review') renderReview();
}

// ───────── 讀單據（Claude） ─────────
const readQueue = [];
let reading = 0;
function pumpReads() {
  while (reading < READ_PARALLEL && readQueue.length) {
    const it = items.get(readQueue.shift());
    if (!it) continue;
    reading++;
    readSlip(it).finally(() => { reading--; pumpReads(); });
  }
}

const nullable = t => ({ anyOf: [{ type: t }, { type: 'null' }] });
function slipSchema() {
  return {
    type: 'object', additionalProperties: false,
    required: ['doc_type', 'vendor', 'vendor_full_name', 'date', 'doc_no', 'items', 'subtotal', 'tax', 'total', 'tax_included', 'handwritten', 'category', 'uncertain', 'period_from', 'period_to', 'statement_lines'],
    properties: {
      doc_type: { type: 'string', enum: DOC_TYPES },
      vendor: { type: 'string' },
      vendor_full_name: { type: 'string' },
      date: nullable('string'),
      doc_no: nullable('string'),
      items: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          required: ['name', 'qty', 'unit', 'unit_price', 'amount'],
          properties: { name: { type: 'string' }, qty: nullable('number'), unit: nullable('string'), unit_price: nullable('number'), amount: nullable('number') },
        },
      },
      subtotal: nullable('number'),
      tax: nullable('number'),
      total: nullable('number'),
      tax_included: { type: 'boolean' },
      handwritten: { type: 'string' },
      category: { type: 'string', enum: cats() },
      uncertain: { type: 'array', items: { type: 'string' } },
      period_from: nullable('string'),
      period_to: nullable('string'),
      statement_lines: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          required: ['date', 'doc_no', 'amount'],
          properties: { date: nullable('string'), doc_no: nullable('string'), amount: nullable('number') },
        },
      },
    },
  };
}

function systemPrompt() {
  const vs = vendors();
  const vlist = vs.length
    ? vs.map(v => `- ${v.name}（分類：${v.category}${v.alias ? '，單據上寫：' + v.alias : ''}）`).join('\n')
    : '（目前還沒有）';
  return `你是台灣餐廳的記帳助理。使用者會給你一張單據的照片（銷貨單、統一發票、收據、繳費單或對帳單），請把上面的內容轉成指定格式的 JSON。

規則：
- 日期：單據上若是民國年，要換成西元（民國 115 年＝2026 年）。格式 YYYY-MM-DD。用「交易日期」或開單日期，不要用付款日。
- doc_no：單據號碼／發票號碼，照單據上原樣抄寫。
- 金額一律是數字，不要逗號或貨幣符號。total 是單據最後的「總計」。tax_included：總計是否已含稅。
- items：逐列列出每一個品項。name 寫品名規格（不要產品編號），qty 數量，unit 單位，unit_price 單價，amount 金額。數量或金額是 0 的列（例如空桶）也要列出。看不到的欄位填 null。
- handwritten：手寫的註記（例如退瓶、退貨數量、更正的數字），用一句中文說明，例如「空瓶退 10 個×2 元＝20 元，總計沒扣」。簽名、打勾不用寫。沒有就填空字串。
- vendor：如果是下面「已知廠商」之一，填清單上的簡稱。否則填簡短的名稱（去掉「股份有限公司」「有限公司」「企業社」）。vendor_full_name 填單據上的完整名稱。
- category：從下面的分類中選最適合的一個。已知廠商就用清單上的分類。
${cats().map(c => `  - ${c}${CAT_HINT[c] ? '：' + CAT_HINT[c] : ''}`).join('\n')}
- 看不清楚或沒把握的地方，寫在 uncertain（例如「單號第 3 碼看不清楚」）。不要猜數字：看不清楚就填 null，並寫進 uncertain。
- 水費、電費、瓦斯費、電話網路費等帳單或繳費收據，doc_type 填「繳費單」：vendor 填公司簡稱（例如台灣自來水、台電），doc_no 填這一期的帳單號碼或繳費單號；沒有就填「用戶號碼-計費期別」（例如 12345678-11511），因為用戶號碼每期都一樣，只填它會被當成重複，date 用帳單的開單日期（沒有就用計費期間的最後一天），items 列出各項費用（例如基本費、用水費、營業稅）。
- 對帳單（廠商月底寄來、列出好幾張單的總表）：doc_type 填「對帳單」，statement_lines 逐列列出上面每一張單的日期、單號、金額；period_from／period_to 填對帳期間（YYYY-MM-DD）；total 填這期應付的總額；date 填對帳單開立日期；items 給空陣列。
- 不是對帳單的單據：statement_lines 給空陣列，period_from／period_to 填 null。
- 照片如果不是單據，doc_type 填「其他」，並在 uncertain 說明。
- 使用者有時會附上「使用者的提醒」，用來解釋手寫文字或說明要注意的事。以提醒為準來判讀手寫和看不清楚的地方；提醒說金額要扣掉、加上或更正時，total 填照提醒算好的金額，並在 handwritten 用一句話寫清楚原本多少、改成多少、為什麼。提醒跟這張照片無關就不要套用。提醒跟單據明顯衝突時，在 uncertain 說明。

已知廠商：
${vlist}`;
}

function client() {
  return new Anthropic({ apiKey: cfg().key, dangerouslyAllowBrowser: true, maxRetries: 2 });
}

function blobToB64(blob) {
  return new Promise((ok, bad) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(',')[1]);
    r.onerror = () => bad(r.error);
    r.readAsDataURL(blob);
  });
}

function errText(e) {
  if (e instanceof Anthropic.AuthenticationError) return '金鑰不對，請到右上角齒輪重新貼上';
  if (e instanceof Anthropic.PermissionDeniedError) return '這把金鑰沒有權限';
  if (e instanceof Anthropic.RateLimitError) return '一次讀太多張了，等一下再按「重讀」';
  if (e instanceof Anthropic.BadRequestError) {
    if (/credit|balance/i.test(e.message)) return '額度用完了，請到 Claude 後台儲值';
    return '讀取失敗：' + e.message;
  }
  if (e instanceof Anthropic.APIConnectionError) return '網路不通，連線後按「重讀」';
  if (e instanceof Anthropic.APIError) return `Claude 回應錯誤（${e.status}）：${e.message}`;
  return e?.message || String(e);
}

async function readSlip(it, model) {
  it.status = 'reading'; it.error = ''; it.model = model || it.model || cfg().model;
  if (it.data && it.notes === defaultNotes(it.data)) it.notes = ''; // 自動帶的備註，重讀後要換新的
  save(it); refresh(it);
  try {
    if (!cfg().key) throw new Error('還沒設定 Claude 金鑰（右上角齒輪）');
    const data = cfg().key === 'demo' ? await mockRead(it) : await claudeRead(it);
    normalize(data);
    it.data = data;
    it.status = 'ready';
    if (data.doc_type === '對帳單') loadBooks(true).then(() => refresh(it));
  } catch (e) {
    if (!navigator.onLine || e instanceof Anthropic.APIConnectionError) { it.status = 'waiting'; it.error = ''; }
    else { it.status = 'error'; it.error = errText(e); }
  }
  save(it); refresh(it);
}

async function claudeRead(it) {
  return claudeReadImage(await blobToB64(it.photo), 'image/jpeg', it.model, it.hint);
}

/** 讀一張單據照片（base64）→ JSON */
async function claudeReadImage(b64, mime, model, hint) {
  const res = await client().beta.messages.create({
    model,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: slipSchema() } },
    system: systemPrompt(),
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mime || 'image/jpeg', data: b64 } },
        { type: 'text', text: '請讀這張單據。' + (hint && hint.trim() ? `\n\n使用者的提醒：\n${hint.trim()}` : '') },
      ],
    }],
  });
  addCost(res.model || model, res.usage);
  if (res.stop_reason === 'refusal') throw new Error('Claude 拒絕讀這張照片，請換一張再試');
  if (res.stop_reason === 'max_tokens') throw new Error('單據太長沒讀完，請按「用 Opus 重讀」');
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  try { return JSON.parse(text); }
  catch { throw new Error('讀到的內容格式不對，請按「重讀」'); }
}

function addCost(model, u) {
  if (!u) return;
  const [pin, pout] = PRICE[model] || PRICE['claude-opus-5-5'];
  const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.1;
  const usd = (inTok * pin + (u.output_tokens || 0) * pout) / 1e6;
  const now = new Date(), m = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}`;
  const c = store.get('cost', {});
  c[m] = c[m] || { usd: 0, n: 0 };
  c[m].usd += usd; c[m].n += 1;
  store.set('cost', c);
}

function normalize(d) {
  d.items = Array.isArray(d.items) ? d.items : [];
  d.uncertain = Array.isArray(d.uncertain) ? d.uncertain : [];
  d.statement_lines = Array.isArray(d.statement_lines) ? d.statement_lines : [];
  const fixDate = v => {
    const m = String(v || '').match(/(\d{2,4})\D+(\d{1,2})\D+(\d{1,2})/);
    if (!m) return v || null;
    let y = Number(m[1]); if (y < 1911) y += 1911;
    return `${y}-${pad2(m[2])}-${pad2(m[3])}`;
  };
  if (d.date) d.date = fixDate(d.date);
  d.period_from = d.period_from ? fixDate(d.period_from) : null;
  d.period_to = d.period_to ? fixDate(d.period_to) : null;
  d.statement_lines.forEach(x => { if (x.date) x.date = fixDate(x.date); });
  const v = vendors().find(x => x.name === d.vendor || (x.alias && x.alias === d.vendor_full_name));
  if (v) { d.vendor = v.name; if (v.category) d.category = OLD_CAT[v.category] || v.category; }
  if (OLD_CAT[d.category]) d.category = OLD_CAT[d.category];
  if (!cats().includes(d.category)) d.category = cats()[0];
}

/** 這個月損益上「分類」那一行手打的金額（看帳存的資料裡找） */
function manualOf(month, cat) {
  const m = (books()?.months || []).find(x => x.month === month);
  const r = m && (m.pl || []).find(x => x[1] === cat);
  return r ? r[3] : null;
}

// ───────── 檢查 ─────────
const keyOf = (vendor, no) => `${vendor}|${noKey(no)}`;
/** 已經記過的單：試算表（ping 帶回來的）＋這支手機寫過的 */
const recordedAll = () => {
  const out = (store.get('info', {}).recorded || []).map(r => ({ ...r, date: normDate(r.date), amount: num(r.amount) }));
  store.get('history', []).forEach(h => out.push({ ...h, date: normDate(h.date), amount: num(h.amount) }));
  return out;
};

function checks(it) {
  const d = it.data, w = [];
  if (!d) return w;
  if (d.doc_type === '其他') w.push(['bad', '看起來不是單據']);
  if (!d.vendor) w.push(['bad', '沒有廠商名稱']);
  if (!d.date) w.push(['bad', '沒有日期']);
  if (d.total === null || d.total === undefined || d.total === '') w.push(['bad', '沒有總計金額']);
  const rec = recordedAll();
  const others = [...items.values()].filter(o => o !== it && o.data && !['deleted', 'written'].includes(o.status));
  const dd = normDate(d.date), tt = num(d.total);
  const sameDay = x => x.vendor === d.vendor && dd && x.date === dd && tt !== null && x.amount !== null && Math.abs(x.amount - tt) < 1;
  if (d.doc_no) {
    const k = keyOf(d.vendor, d.doc_no);
    const old = rec.find(r => keyOf(r.vendor, r.no) === k);
    if (old) w.push(['bad', `這張已經記過了（${old.month || old.date}）`]);
    else {
      const near = rec.find(r => !noKey(r.no) && sameDay(r));
      if (near) w.push(['bad', `可能重複：${dd.slice(5).replace('-', '/')} 已經有一張「${d.vendor}」${money(tt)} 的單（那張沒有單號）`]);
    }
    const twin = others.find(o => keyOf(o.data.vendor, o.data.doc_no) === k);
    if (twin) w.push(['bad', '這批裡面有另一張一樣的單（拍重複了？）']);
  } else {
    const near = rec.find(sameDay);
    if (near) w.push(['bad', `可能重複：${dd.slice(5).replace('-', '/')} 已經記過一張「${d.vendor}」${money(tt)}${near.no ? '（單號 ' + near.no + '）' : ''}`]);
    const twin = others.find(o => sameDay({ vendor: o.data.vendor, date: normDate(o.data.date), amount: num(o.data.total) }));
    if (twin) w.push(['bad', '這批裡面有另一張同廠商、同日期、同金額的單（拍重複了？）']);
    if (!near && !twin) w.push(['warn', '沒有單號：系統用「廠商＋日期＋金額」幫你擋重複']);
  }
  const amts = d.items.map(x => num(x.amount));
  if (d.items.length && amts.every(a => a !== null) && num(d.total) !== null) {
    const s = amts.reduce((a, b) => a + b, 0);
    const diff = Math.round(num(d.total) - s);
    if (Math.abs(diff) >= 1 && !(num(d.tax) && Math.abs(diff - num(d.tax)) < 1)) {
      w.push(['warn', `品項加起來 ${money(s)}，總計是 ${money(d.total)}，差 ${money(diff)}`]);
    }
  }
  if (d.handwritten) w.push(['warn', '手寫：' + d.handwritten]);
  d.uncertain.forEach(u => w.push(['warn', '不確定：' + u]));
  if (d.vendor && !vendors().some(v => v.name === d.vendor)) w.push(['warn', `新廠商「${d.vendor}」，確認後會加進設定，分類請選對`]);
  if (d.category && !cats().includes(d.category)) w.push(['warn', `新分類「${d.category}」，寫入時試算表每個月都會加一行（放在${d.catGroup === '食材' ? '食材成本' : '營運費用'}）`]);
  const man = d.date && d.category ? manualOf(d.date.slice(0, 7).replace('-', '.'), d.category) : null;
  if (man) w.push(['warn', `這個月「${d.category}」已經手打了 ${money(man)}，這張會再加上去。同一筆錢不要算兩次`]);
  return w;
}

// ───────── 確認頁 ─────────
const reviewList = () => [...items.values()].filter(it => !['deleted', 'written'].includes(it.status)).sort((a, b) => a.created - b.created);

function renderReview() {
  const list = reviewList();
  const box = $('#slides');
  const want = list.map(it => it.id);
  // 移除不在清單上的
  [...box.children].forEach(el => { if (!want.includes(el.dataset.id)) el.remove(); });
  // 依序放好
  list.forEach((it, i) => {
    let el = box.querySelector(`[data-id="${it.id}"]`);
    if (!el) el = slideEl(it);
    if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
  });
  $('#review-empty').hidden = list.length > 0;
  updatePager();
}

function updatePager() {
  const box = $('#slides');
  const n = box.children.length;
  const i = n ? Math.round(box.scrollLeft / Math.max(1, box.clientWidth)) : -1;
  const left = pending().length;
  $('#pager-text').textContent = n ? `第 ${i + 1} / ${n} 張　還有 ${left} 張要確認` : '0 / 0';
}

function refresh(it) {
  if (location.hash === '#review') {
    const old = $('#slides').querySelector(`[data-id="${it.id}"]`);
    if (old) { // 換掉內容，但停在原本捲到的地方
      const el = slideEl(it), y = old.scrollTop, y2 = old.querySelector('.body').scrollTop;
      old.replaceWith(el); el.scrollTop = y; el.querySelector('.body').scrollTop = y2;
    }
    else renderReview();
    updatePager();
  }
  if (!location.hash || location.hash === '#home') renderHome();
}

const STATUS = { reading: ['reading', '讀取中…'], waiting: ['reading', '等網路'], ready: ['ready', '請確認'], error: ['error', '讀取失敗'], confirmed: ['confirmed', '已確認'] };

/** 確認頁：打字告訴 Claude 再讀一次 */
function tellBox(it) {
  const opus = (it.model || '').includes('opus');
  return `<details class="tell" ${it.hint ? 'open' : ''}><summary>${icon('say', 'ic-s')}讀錯了？打字告訴 Claude 再讀一次</summary>
    <div class="tell-in"><textarea data-field="hint" rows="2" maxlength="500" aria-label="要提醒 Claude 的事" placeholder="例如：手寫的 20 是退瓶的錢，總計要扣掉">${esc(it.hint || '')}</textarea>
    <div class="tell-btns"><button class="small-btn" data-act="reread">重讀（約 NT$${opus ? 1.5 : 0.5}）</button>${opus ? '' : '<button class="small-btn" data-act="reread-opus">用 Opus 重讀，比較準（約 NT$1.5）</button>'}</div>
    <p class="tell-note">重讀會換掉你在這張改過的內容。</p></div></details>`;
}

function slideEl(it) {
  const el = document.createElement('article');
  el.className = 'slide';
  el.dataset.id = it.id;
  const [cls, label] = STATUS[it.status] || ['ready', it.status];
  const d = it.data;
  const locked = it.status === 'confirmed';
  let body = `<span class="status ${cls}">${label}</span>`;
  if (it.status === 'reading') {
    body += `<p class="read-wait">Claude 正在讀這張單據，大約 5–15 秒…</p>`;
  } else if (it.status === 'waiting') {
    body += `<p class="read-wait">現在沒有網路。照片先存在手機裡，有網路會自動讀，不用再拍。</p>
      <div class="actions"><button class="big-btn" data-act="reread">現在重讀</button><button class="big-btn del-btn" data-act="delete">不要</button></div>`;
  } else if (d && d.doc_type === '對帳單') {
    body = statementBody(it);
  } else if (it.status === 'error' || !d) {
    body += `<ul class="warns"><li class="bad">${esc(it.error || '還沒讀')}</li></ul>
      <div class="f"><label>要提醒 Claude 的事（可以不填）<textarea data-field="hint" rows="2" maxlength="500">${esc(it.hint || '')}</textarea></label></div>
      <div class="actions"><button class="big-btn" data-act="reread">重讀</button><button class="big-btn del-btn" data-act="delete">不要</button></div>`;
  } else {
    const dis = locked ? 'disabled' : '';
    const custom = d.category && !cats().includes(d.category);
    const typing = d._newCat || custom;
    const catOpts = cats().map(c => `<option ${c === d.category ? 'selected' : ''}>${esc(c)}</option>`).join('')
      + (custom ? `<option selected>${esc(d.category)}</option>` : '')
      + `<option value="__new" ${typing && !d.category ? 'selected' : ''}>＋ 自己打新的分類</option>`;
    const g = d.catGroup === '食材' ? '食材' : '費用';
    const newBox = typing && !locked ? `<div class="full cat-new"><label>新分類的名稱<input data-field="catnew" value="${esc(d.category || '')}" placeholder="例如：外燴、清潔工具"></label>
        <div class="cat-group">放在：<button type="button" data-act="catgroup" data-g="食材" aria-pressed="${g === '食材'}">食材成本</button><button type="button" data-act="catgroup" data-g="費用" aria-pressed="${g === '費用'}">營運費用</button></div></div>` : '';
    const vOpts = vendors().map(v => `<option value="${esc(v.name)}">`).join('');
    const rows = d.items.map((x, i) => `<tr data-i="${i}">
        <td><input data-item="name" value="${esc(x.name)}" ${dis}></td>
        <td><input data-item="qtyunit" value="${esc([x.qty ?? '', x.unit ?? ''].join(' ').trim())}" ${dis}></td>
        <td><input class="num" data-item="amount" inputmode="decimal" value="${esc(x.amount ?? '')}" ${dis}></td>
        <td>${locked ? '' : '<button class="del" data-act="delrow" aria-label="刪除這行">' + icon('x') + '</button>'}</td></tr>`).join('');
    body += `<ul class="warns">${checks(it).map(([c, t]) => `<li class="${c}">${esc(t)}</li>`).join('')}</ul>
      <div class="f grid2">
        <label class="full">廠商<input data-field="vendor" list="vl-${it.id}" value="${esc(d.vendor)}" ${dis}><datalist id="vl-${it.id}">${vOpts}</datalist></label>
        <label>日期<input type="date" data-field="date" value="${esc(d.date || '')}" ${dis}></label>
        <label>分類<select data-field="category" ${dis}>${catOpts}</select></label>
        ${newBox}
        <label>單號<input data-field="doc_no" value="${esc(d.doc_no || '')}" ${dis}></label>
        <label>總計<input class="total" data-field="total" inputmode="decimal" value="${esc(d.total ?? '')}" ${dis}></label>
      </div>
      <table class="items"><thead><tr><th class="w-name">品項</th><th class="w-qty">數量</th><th class="w-amt num">金額</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      ${locked ? '' : '<button class="link-btn" data-act="addrow">＋ 加一行品項</button>'}
      <div class="sum-line">${sumLine(d)}</div>
      <div class="f"><label>備註（會寫進試算表）<textarea data-field="notes" ${dis}>${esc(it.notes || defaultNotes(d))}</textarea></label></div>${locked ? '' : tellBox(it)}
      <div class="actions">${locked
        ? '<button class="big-btn full" data-act="unconfirm">改回待確認</button>'
        : `<button class="big-btn ok-btn" data-act="confirm">確認</button><button class="big-btn del-btn" data-act="delete">不要</button>`}</div>`;
  }
  const by = it.model && d ? `<p class="muted read-by">由 ${it.model.includes('opus') ? 'Opus' : 'Sonnet'} 讀取</p>` : '';
  const k = by ? body.lastIndexOf('<div class="actions">') : -1; // 放在按鈕前面，按鈕才會貼在最下面
  el.innerHTML = `<div class="shot ${it.status === 'reading' ? 'reading' : ''}"><img class="photo" alt="單據照片，按一下放大" src="${photoUrl(it)}">${locked ? `<span class="stamp${it._stamp ? ' land' : ''}" aria-hidden="true">確認</span>` : ''}</div>
    <div class="body">${k < 0 ? body + by : body.slice(0, k) + by + body.slice(k)}</div>`;
  return el;
}

// ───────── 對帳單：跟試算表裡這家廠商的單一張一張比 ─────────
const lastDayOf = ym => { const [y, m] = ym.split('.').map(Number); return `${y}-${pad2(m)}-${pad2(new Date(y, m, 0).getDate())}`; };
const stmtMonth = d => d._month || (d.period_to || d.date || '').slice(0, 7).replace('-', '.') || ymOf(new Date());

function stmtCompare(d) {
  const b = books();
  if (!b || !d.vendor) return null;
  const mon = stmtMonth(d);
  const from = d.period_from || mon.replace('.', '-') + '-01';
  const to = d.period_to || lastDayOf(mon);
  const slips = b.months.flatMap(m => m.slips.map(s => ({ ...s, month: m.month, d: normDate(s.date) })))
    .filter(s => s.vendor === d.vendor && s.d >= from && s.d <= to);
  const used = new Set();
  const lines = d.statement_lines.map(x => {
    const a = num(x.amount);
    let i = noKey(x.doc_no) ? slips.findIndex((s, j) => !used.has(j) && noKey(s.no) === noKey(x.doc_no)) : -1;
    if (i < 0) i = slips.findIndex((s, j) => !used.has(j) && s.d === normDate(x.date) && a !== null && Math.abs(s.amount - a) < 1);
    if (i >= 0) used.add(i);
    const s = i >= 0 ? slips[i] : null;
    return { x, s, ok: !!s && a !== null && Math.abs(s.amount - a) < 1 };
  });
  return { from, to, lines, extra: slips.filter((s, j) => !used.has(j)), sheetSum: slips.reduce((t, s) => t + s.amount, 0) };
}

function statementBody(it) {
  const d = it.data;
  const mon = stmtMonth(d);
  const c = stmtCompare(d);
  const vOpts = vendors().map(v => `<option value="${esc(v.name)}">`).join('');
  const line = (x, extra) => `<li><span class="amt">${esc(String(x.date || '').slice(5).replace('-', '/') || '—')}</span>　${esc(x.doc_no || x.no || '（無單號）')}<span class="amt">${money(x.amount)}</span>${extra || ''}</li>`;
  let cmp;
  if (!d.vendor) cmp = '<p class="muted">先填廠商名稱，才能比對。</p>';
  else if (!c) cmp = '<p class="muted">還沒讀到帳本，按下面的「重新比對」。</p>';
  else {
    const miss = c.lines.filter(l => !l.s), diff = c.lines.filter(l => l.s && !l.ok), ok = c.lines.filter(l => l.ok);
    const stTotal = num(d.total);
    const gap = stTotal === null ? null : Math.round(stTotal - c.sheetSum);
    cmp = `<div class="stmt-sum">
        <div><b>對帳單</b><span class="amt">${money(stTotal)}</span><small>${c.lines.length} 張</small></div>
        <div><b>試算表</b><span class="amt">${money(c.sheetSum)}</span><small>${c.lines.filter(l => l.s).length + c.extra.length} 張</small></div>
        <div><b>差</b><span class="amt ${gap ? 'bad' : 'good'}">${gap === null ? '—' : money(gap)}</span><small>${gap ? '要查' : '對上了'}</small></div>
      </div>
      <p class="muted stmt-period">比對期間 ${esc(c.from.replace(/-/g, '/'))}～${esc(c.to.replace(/-/g, '/'))}</p>
      ${miss.length ? `<p class="stmt-h bad">漏拍：對帳單有、試算表沒有（${miss.length} 張）</p><ul class="stmt-list">${miss.map(l => line(l.x)).join('')}</ul>` : ''}
      ${diff.length ? `<p class="stmt-h warn">金額不一樣（${diff.length} 張）</p><ul class="stmt-list">${diff.map(l => line(l.x, `<small>試算表記 ${money(l.s.amount)}</small>`)).join('')}</ul>` : ''}
      ${c.extra.length ? `<p class="stmt-h warn">試算表有、對帳單沒有（${c.extra.length} 張）</p><ul class="stmt-list">${c.extra.map(s => line({ date: s.d, no: s.no, amount: s.amount })).join('')}</ul>` : ''}
      ${ok.length ? `<details class="stmt-ok"><summary>對上了 ${ok.length} 張</summary><ul class="stmt-list">${ok.map(l => line(l.x)).join('')}</ul></details>` : ''}
      ${!c.lines.length ? '<p class="muted">Claude 沒有從對帳單讀到一張一張的明細，只能比總額。</p>' : ''}`;
  }
  return `<span class="status ready">對帳單</span>
    <div class="f grid2">
      <label class="full">廠商<input data-sfield="vendor" list="vl-${it.id}" value="${esc(d.vendor)}"><datalist id="vl-${it.id}">${vOpts}</datalist></label>
      <label>記在哪個月<input type="month" data-sfield="month" value="${esc(mon.replace('.', '-'))}"></label>
      <label>對帳單總額<input class="total" data-sfield="total" inputmode="decimal" value="${esc(d.total ?? '')}"></label>
    </div>
    <div class="stmt">${cmp}</div>
    <p class="muted stmt-note">對帳單不會變成一張單據，只會把總額記在試算表「進貨（照廠商）」這家的「對帳單金額」，照片也會存起來。漏拍的單請另外拍進來。</p>${tellBox(it)}
    <div class="actions">
      <button class="big-btn ok-btn" data-act="stmt-save">記下對帳單金額</button><button class="big-btn del-btn" data-act="delete">不要</button>
      <button class="link-btn full" data-act="stmt-refresh">重新比對（抓最新的帳）</button>
    </div>`;
}

async function saveStatement(it) {
  const d = it.data, c = stmtCompare(d);
  if (!String(d.vendor || '').trim()) { toast('請先填廠商'); return; }
  if (num(d.total) === null) { toast('請先填對帳單總額'); return; }
  const miss = c ? c.lines.filter(l => !l.s).length : 0;
  const note = c ? `對帳單 ${c.lines.length} 張；漏拍 ${miss} 張；試算表同期間 ${money(c.sheetSum)}` : '';
  try {
    toast('記錄中…');
    await callSheet({ action: 'statement', month: stmtMonth(d), vendor: d.vendor.trim(), amount: num(d.total), category: (vendors().find(v => v.name === d.vendor) || {}).category || '',
      period: c ? `${c.from.replace(/-/g, '/')}～${c.to.replace(/-/g, '/')}` : '', note, photo: { mime: 'image/jpeg', data: await blobToB64(it.photo) } });
    it.status = 'deleted'; items.delete(it.id); await dbDel(it.id);
    toast(miss ? `記好了。還有 ${miss} 張漏拍，記得補拍` : '對帳單金額記好了', 3500);
    booksStale(); ping(true);
    renderReview(); renderHome();
  } catch (e) { toast('沒記進去：' + e.message, 4000); }
}

const defaultNotes = d => d && d.handwritten ? '⚠ 手寫：' + d.handwritten : '';
function sumLine(d) {
  const amts = d.items.map(x => num(x.amount)).filter(a => a !== null);
  return d.items.length ? `${d.items.length} 個品項，加起來 ${money(amts.reduce((a, b) => a + b, 0))}` : '沒有品項';
}

function slideOf(target) {
  const el = target.closest('.slide');
  return el ? items.get(el.dataset.id) : null;
}

function updateChecks(it, el) {
  el.querySelector('.warns').innerHTML = checks(it).map(([c, t]) => `<li class="${c}">${esc(t)}</li>`).join('');
  el.querySelector('.sum-line').textContent = sumLine(it.data);
}

let saveTimer;
function onEdit(e) {
  const it = slideOf(e.target);
  if (!it) return;
  if (e.target.dataset.field === 'hint') { it.hint = e.target.value; if (e.type === 'change') save(it); return; } // 沒讀成功的單也可以打
  if (!it.data) return;
  const t = e.target, d = it.data;
  if (t.dataset.sfield) {
    if (t.dataset.sfield === 'vendor') d.vendor = t.value.trim();
    if (t.dataset.sfield === 'total') d.total = num(t.value);
    if (t.dataset.sfield === 'month' && /^\d{4}-\d{2}$/.test(t.value)) d._month = t.value.replace('-', '.');
    save(it);
    if (e.type === 'change') refresh(it);
    return;
  }
  if (t.dataset.field) {
    const f = t.dataset.field;
    if (f === 'notes') it.notes = t.value;
    else if (f === 'total') d.total = num(t.value);
    else if (f === 'catnew') d.category = t.value.trim();
    else if (f === 'category') {
      if (e.type !== 'change') return;
      d._newCat = t.value === '__new';
      d.category = d._newCat ? '' : t.value;
      if (!d._newCat && cats().includes(d.category)) delete d.catGroup;
      save(it); refresh(it);
      if (d._newCat) $('#slides').querySelector(`[data-id="${it.id}"] [data-field=catnew]`)?.focus();
      return;
    }
    else d[f] = t.value;
    if (f === 'vendor') { const v = vendors().find(x => x.name === t.value); if (v && v.category) { d.category = v.category; t.closest('.slide').querySelector('[data-field=category]').value = v.category; } }
  } else if (t.dataset.item) {
    const row = d.items[Number(t.closest('tr').dataset.i)];
    if (t.dataset.item === 'name') row.name = t.value;
    if (t.dataset.item === 'amount') row.amount = num(t.value);
    if (t.dataset.item === 'qtyunit') { const m = t.value.trim().match(/^([\d.]+)?\s*(.*)$/); row.qty = m && m[1] ? Number(m[1]) : null; row.unit = m ? m[2] || null : null; }
  } else return;
  updateChecks(it, t.closest('.slide'));
  clearTimeout(saveTimer); saveTimer = setTimeout(() => save(it), 400);
}

async function onAct(e) {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const it = slideOf(b);
  if (!it) return;
  const act = b.dataset.act;
  if (act === 'reread') { readSlip(it); return; }
  if (act === 'reread-opus') { readSlip(it, 'claude-opus-5-5'); return; }
  if (act === 'stmt-save') { saveStatement(it); return; }
  if (act === 'stmt-refresh') { toast('抓最新的帳…'); await loadBooks(true); refresh(it); return; }
  if (act === 'delete') {
    if (!confirm('這張不要了？（照片也會刪掉）')) return;
    it.status = 'deleted'; items.delete(it.id); await dbDel(it.id);
    renderReview(); renderHome(); return;
  }
  if (act === 'addrow') { it.data.items.push({ name: '', qty: null, unit: null, unit_price: null, amount: null }); save(it); refresh(it); return; }
  if (act === 'delrow') { it.data.items.splice(Number(b.closest('tr').dataset.i), 1); save(it); refresh(it); return; }
  if (act === 'catgroup') { it.data.catGroup = b.dataset.g; save(it); refresh(it); return; }
  if (act === 'unconfirm') { it.status = 'ready'; save(it); refresh(it); return; }
  if (act === 'confirm') {
    const d = it.data, miss = [];
    if (!String(d.vendor || '').trim()) miss.push('廠商');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || '')) miss.push('日期');
    if (num(d.total) === null) miss.push('總計');
    if (!String(d.category || '').trim()) miss.push('分類');
    if (miss.length) { toast('請先填：' + miss.join('、')); return; }
    const bad = checks(it).filter(([c, t]) => c === 'bad' && !t.startsWith('這批裡面'));
    if (bad.length && !confirm(bad.map(x => x[1]).join('\n') + '\n\n還是要確認這張嗎？')) return;
    if (it.notes === '' && it.data.handwritten) it.notes = defaultNotes(it.data);
    it.status = 'confirmed'; save(it);
    it._stamp = true; refresh(it); delete it._stamp;
    nextPending(it);
  }
}

function nextPending(after) {
  const list = reviewList();
  const i = list.indexOf(after);
  const next = list.slice(i + 1).concat(list.slice(0, i)).find(x => ['ready', 'error'].includes(x.status) && x.data?.doc_type !== '對帳單');
  if (!next) { toast('這批都確認完了，回「記帳」按「已確認」寫入試算表', 3500); return; }
  const el = $('#slides').querySelector(`[data-id="${next.id}"]`);
  if (el) setTimeout(() => el.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }), 520); // 等印章蓋好
}

// ───────── 寫入 ─────────
function renderWrite() {
  const list = confirmed();
  const groups = {};
  list.forEach(it => {
    const m = (it.data.date || '').slice(0, 7).replace('-', '.');
    const k = m + '　' + it.data.vendor;
    groups[k] = groups[k] || { n: 0, sum: 0 };
    groups[k].n++; groups[k].sum += num(it.data.total) || 0;
  });
  const rows = Object.entries(groups).sort().map(([k, g]) => `<tr><td>${esc(k)}</td><td class="num">${g.n} 張</td><td class="num">${money(g.sum)}</td></tr>`).join('');
  const total = list.reduce((a, it) => a + (num(it.data.total) || 0), 0);
  $('#write-summary').innerHTML = list.length
    ? `<div class="wr-card receipt-wrap"><div class="receipt"><div class="rc-head"><b>進貨單</b><span>確認沒問題就寫進試算表</span></div><table>${rows}<tr class="sum"><td>合計</td><td class="num">${list.length} 張</td><td class="num">${money(total)}</td></tr></table></div></div>`
    : $('#write-log').children.length
      ? `<div class="wr-card receipt-wrap done"><div class="receipt"><div class="rc-head"><b>進貨單</b><span>這批都寫進試算表了</span></div><div class="stamp gain land" aria-hidden="true">入帳</div></div></div><a class="big-btn primary" href="#books">去看帳</a>`
      : '<p class="wr-empty">還沒有已確認的單據。<br>先到「要確認」那邊一張一張按「確認」。</p>';
  $('#btn-do-write').hidden = !list.length && $('#write-log').children.length > 0;
  $('#btn-do-write').disabled = !list.length;
  $('#btn-do-write').textContent = list.length ? `寫入試算表（${list.length} 張）` : '寫入試算表';
}

function itemsText(d) {
  const lines = [`${(d.date || '').replace(/-/g, '/')}　單號 ${d.doc_no || '（無）'}`];
  d.items.forEach(x => lines.push(`• ${x.name}　${[x.qty ?? '', x.unit ?? ''].join(' ').trim()}　${money(x.amount)}`));
  lines.push(`總計 ${money(d.total)}${d.tax_included === false ? '（未稅）' : '（含稅）'}`);
  if (d.handwritten) lines.push('⚠ 手寫：' + d.handwritten);
  return lines.join('\n');
}

async function doWrite(auto) {
  const list = confirmed();
  if (!list.length) { store.set('writeQueued', false); return; }
  if (doWrite.busy) return;
  if (!navigator.onLine && cfg().url !== 'demo') {
    store.set('writeQueued', true);
    toast('現在沒有網路：先排隊，有網路會自動寫入（App 要開著）', 4000);
    renderWrite(); renderHome();
    return;
  }
  doWrite.busy = true;
  try { await doWriteNow(auto); } finally { doWrite.busy = false; }
}

async function doWriteNow(auto) {
  const list = confirmed();
  let netFail = false;
  const btn = $('#btn-do-write');
  btn.disabled = true;
  const log = $('#write-log');
  log.innerHTML = '';
  let okN = 0, skipN = 0, badN = 0;
  for (let i = 0; i < list.length; i += WRITE_BATCH) {
    const batch = list.slice(i, i + WRITE_BATCH);
    btn.textContent = `寫入中… ${Math.min(i + WRITE_BATCH, list.length)} / ${list.length}`;
    const slips = await Promise.all(batch.map(async it => ({
      id: it.id,
      month: it.data.date.slice(0, 7).replace('-', '.'),
      date: it.data.date.replace(/-/g, '/'),
      vendor: it.data.vendor.trim(),
      vendorFullName: it.data.vendor_full_name || '',
      no: (it.data.doc_no || '').trim(),
      category: it.data.category,
      categoryGroup: cats().includes(it.data.category) ? undefined : (it.data.catGroup === '食材' ? '食材' : '費用'),
      amount: num(it.data.total) || 0,
      notes: it.notes || '',
      itemsText: itemsText(it.data),
      hash: it.hash || '',
      photo: { mime: 'image/jpeg', data: await blobToB64(it.photo) },
    })));
    try {
      const j = await callSheet({ action: 'write', slips });
      for (const r of j.results) {
        const it = items.get(r.id);
        if (!it) continue;
        const label = `${it.data.date}　${it.data.vendor}　${money(it.data.total)}`;
        if (r.ok) {
          r.skipped ? skipN++ : okN++;
          log.insertAdjacentHTML('beforeend', `<li class="ok">${r.skipped ? '已經記過，跳過　' : '寫好了　'}${esc(label)}</li>`);
          // 這支手機記下當初確認的內容，總檢查時拿來跟試算表比
          const h = store.get('history', []);
          h.unshift({ date: it.data.date, vendor: it.data.vendor.trim(), no: (it.data.doc_no || '').trim(), amount: num(it.data.total), month: it.data.date.slice(0, 7).replace('-', '.'),
            category: it.data.category, notes: it.notes || '', hash: it.hash || '', at: Date.now(), skipped: !!r.skipped });
          store.set('history', h.slice(0, 1500));
          it.status = 'written'; items.delete(it.id); await dbDel(it.id);
          if (urls.has(it.id)) { URL.revokeObjectURL(urls.get(it.id)); urls.delete(it.id); }
        } else {
          badN++;
          log.insertAdjacentHTML('beforeend', `<li class="bad">沒寫進去　${esc(label)}：${esc(r.msg)}</li>`);
        }
      }
    } catch (e) {
      badN += batch.length;
      const net = !navigator.onLine || e instanceof TypeError;
      if (net) netFail = true;
      log.insertAdjacentHTML('beforeend', `<li class="bad">這 ${batch.length} 張沒寫進去：${esc(net ? '網路斷了' : e.message)}（資料還在${net ? '，有網路會自動再寫' : '，可以再按一次'}）</li>`);
    }
  }
  store.set('writeQueued', netFail && confirmed().length > 0);
  toast(`${auto ? '有網路了，自動寫入：' : '寫入完成：'}成功 ${okN} 張${skipN ? `，跳過 ${skipN} 張` : ''}${badN ? `，失敗 ${badN} 張` : ''}`, 4000);
  renderWrite();
  booksStale();
  ping(true);
}

// ───────── 看帳 ─────────
// 試算表每個月份頁的損益表、廠商、單據，存一份在手機裡：打開先顯示存好的，背景再抓新的。
const BK_TABS = ['pl', 'vendors', 'slips', 'check', 'compare'];
const bk = { month: store.get('bkMonth', null), tab: store.get('bkTab', 'pl'), loading: false, error: '', stamped: new Set(), q: '' };
const books = () => store.get('books', null);
const booksStale = () => { const b = books(); if (b) { b.fetched = 0; store.set('books', b); } };
const GROUP_LABEL = { '營業成本（食材進貨）': '食材進貨', '平台與刷卡手續費': '手續費' };
const RATIO = { '主要成本率（食材＋人事）': [0.65, 0.70], 食材成本率: [0.35, 0.38], 人事成本率: [0.35, 0.40], 租金率: [0.15, 0.18] };
const CAT_COLOR = { 海鮮: 'var(--c-sea)', 肉菜乾貨: 'var(--c-veg)', 酒水飲料: 'var(--c-sake)', 其他食材: 'var(--c-etc)', 水電瓦斯: 'var(--c-util)',
  耗材用品: 'var(--c-use)', 餐具: 'var(--c-dish)', 修繕: 'var(--c-fix)', 清潔衛生: 'var(--c-clean)' };
const level = (name, x) => { const t = RATIO[name]; return !t || x === null ? '' : x <= t[0] ? 'good' : x <= t[1] ? 'warn' : 'bad'; };
const pctTxt = x => (x === null || x === undefined || isNaN(x)) ? '—' : (x * 100).toFixed(1) + '%';
const monthName = m => `${m.slice(0, 4)} 年 ${Number(m.slice(5))} 月`;

async function loadBooks(force) {
  const b = books();
  if (bk.loading || (!force && b && Date.now() - (b.fetched || 0) < 60000)) return;
  if (!cfg().url) { renderBooks(); return; }
  bk.loading = true; bk.error = ''; renderBookFoot();
  try {
    const j = await callSheet({ action: 'books' });
    j.fetched = Date.now();
    store.set('books', j);
  } catch (e) {
    bk.error = /不認得的動作/.test(e.message) ? '試算表的連線程式還是舊版，要重新部署一次' : e.message;
  }
  bk.loading = false;
  if (location.hash === '#books') renderBooks();
}

function parsePL(pl) {
  const v = {}, groups = [];
  let g = null;
  for (const [a, b, c, manual] of pl || []) {
    if (a && !b) { g = { name: a, label: GROUP_LABEL[a] || a, items: [], total: null }; groups.push(g); continue; }
    if (!b) continue;
    v[b] = c;
    if (!g || g.name === '重要比例' || g.name === '營業收入') continue;
    if (b.endsWith('合計') && b !== '營業費用合計') g.total = b;
    else if (!['毛利', '營業費用合計', '營業利益'].includes(b)) g.items.push({ name: b, value: c, manual: manual ?? null });
  }
  return { v, groups };
}

function pickMonth() {
  const ms = (books()?.months || []).map(m => m.month).sort();
  if (bk.month && ms.includes(bk.month)) return bk.month;
  const withRev = (books()?.months || []).filter(m => (parsePL(m.pl).v['營業收入'] || 0) > 0).map(m => m.month).sort();
  return withRev.pop() || ms[ms.length - 1] || null;
}

function renderBookFoot() {
  const b = books();
  const t = b && b.fetched ? new Date(b.fetched) : null;
  $('#bk-updated').textContent = bk.loading ? '更新中…'
    : bk.error ? '沒更新到：' + bk.error
    : t ? `更新於 ${t.getMonth() + 1}/${t.getDate()} ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}` : '';
  $('#bk-updated').className = bk.error ? 'bad' : '';
  $('#bk-refresh').hidden = bk.loading;
}

function renderBooks() {
  renderBookFoot();
  const b = books();
  const body = $('#bk-body');
  document.querySelectorAll('#bk-tabs button').forEach(x => x.setAttribute('aria-selected', String(x.dataset.tab === bk.tab)));
  $('#bk-tabs').style.setProperty('--i', BK_TABS.indexOf(bk.tab));
  if (!b || !b.months?.length) {
    $('#bk-month').textContent = '看帳';
    $('#bk-prev').disabled = $('#bk-next').disabled = true;
    body.innerHTML = !cfg().url
      ? `<div class="bk-msg"><b>還沒連上試算表</b>到右上角齒輪設定好，這裡就會出現每個月的帳。</div>`
      : bk.error ? `<div class="bk-msg"><b>讀不到帳本</b>${esc(bk.error)}</div>`
      : `<div class="bk-msg"><b>讀取帳本中…</b>第一次大約要 5 秒。</div>`;
    return;
  }
  const ms = b.months.map(m => m.month).sort();
  const cur = pickMonth();
  bk.month = cur;
  const i = ms.indexOf(cur);
  $('#bk-month').innerHTML = `<span class="amt">${cur.slice(0, 4)}</span> 年 <span class="amt">${Number(cur.slice(5))}</span> 月`;
  $('#bk-prev').disabled = i <= 0;
  $('#bk-next').disabled = i >= ms.length - 1;
  const m = b.months.find(x => x.month === cur);
  if (bk.tab === 'slips' && $('#bk-q') && body.dataset.tab === 'slips') { renderSearchResults(); return; } // 打字時不要整頁重畫
  body.dataset.tab = bk.tab;
  body.innerHTML = bk.tab === 'vendors' ? renderVendors(m)
    : bk.tab === 'slips' ? renderSlips(m)
    : bk.tab === 'check' ? renderCheck(m)
    : bk.tab === 'compare' ? renderCompare(b.months, cur)
    : renderPL(m, b.name);
  if (bk.tab === 'slips') renderSearchResults();
  if (bk.tab === 'compare') { const w = body.querySelector('.cmp-wrap'); const now = w && w.querySelector('th.now'); if (now) w.scrollLeft = now.offsetLeft - w.clientWidth / 2; }
}

function plRow(sg, name, val, cls = '', pc = '') {
  return `<div class="rc-row ${cls}"><span class="sg">${sg}</span><span class="nm">${esc(name)}</span><span class="pc">${pc}</span><span class="amt">${fmt(val)}</span></div>`;
}

function renderPL(m, shop) {
  const { v, groups } = parsePL(m.pl);
  const rev = v['營業收入'];
  const hasRev = rev > 0;
  const pc = x => hasRev && x ? pctTxt(x / rev) : '';
  let rows = plRow('+', '營業收入', hasRev ? rev : null, 'sub-total first', hasRev ? '' : '還沒上傳');
  for (const g of groups) {
    if (g.name === '營業收入' || g.name === '重要比例') continue;
    const total = g.total ? v[g.total] : g.items.reduce((a, x) => a + (x.value || 0), 0);
    const shown = g.items.filter(x => x.value);
    if (shown.length) {
      rows += `<details class="rc-g"><summary>${plRow('−', g.label, total, '', pc(total))}</summary><div class="rc-items">${
        g.items.length === 1 ? plItem(shown[0], m, true) : shown.map(x => plItem(x, m)).join('')
      }</div></details>`;
    } else rows += plRow('−', g.label, total || 0, 'zero');
    if (g.total === '營業成本合計') rows += plRow('=', '毛利', hasRev ? v['毛利'] : null, 'sub-total', pc(v['毛利']));
  }
  const op = v['營業利益'];
  const kind = !hasRev ? 'open' : op < 0 ? 'loss' : 'gain';
  const stampTxt = { open: '進行中', loss: '虧損', gain: '有賺' }[kind];
  const land = !bk.stamped.has(m.month); // 每個月份第一次打開才「印出來」＋蓋章
  bk.stamped.add(m.month);
  const cost = v['營業成本合計'] || 0;
  const note = hasRev ? '' : `<p class="rc-note">營業收入要等 POS 的 PDF 上傳，利益和比例現在還不準。這個月已經記了 ${m.slips.length} 張單據，進貨 ${money(cost)}。</p>`;
  let out = `<div class="pl-grid${land ? ' print-in' : ''}"><div class="receipt-wrap"><div class="receipt${land ? ' print' : ''}">
      <div class="rc-head"><b>${esc(String(shop || '').replace(/記帳$/, ''))}</b><span>${monthName(m.month)}　損益</span></div>
      ${rows}
      <div class="rc-row rc-total ${kind}"><span class="sg">=</span><span class="nm">營業利益</span><span class="pc">${hasRev ? pc(op) : ''}</span><span class="amt">${hasRev ? fmt(op) : '—'}</span></div>
      ${note}
      <div class="stamp ${kind}${land ? ' land' : ''}" aria-label="這個月${stampTxt}">${stampTxt}</div>
    </div></div>
    <div class="pl-side"><div class="tools">
      <button class="small-btn" data-tool="revenue">${icon('upload')}${hasRev ? '更新' : '上傳'}營收檔</button>
      <button class="small-btn" data-tool="salary">${icon('pay')}帶入薪資</button>
      <button class="small-btn" data-tool="insurance">${icon('shield')}記勞健保</button>
      <button class="small-btn" data-tool="export">${icon('share')}匯出給會計</button>
    </div>`;
  if (hasRev) {
    const prime = v['主要成本率（食材＋人事）'];
    const lv = level('主要成本率（食材＋人事）', prime);
    const rate = (label, key, hint) => {
      const x = v[key];
      return `<div><b>${label}</b><span class="amt ${level(key, x)}">${pctTxt(x)}</span><small>${hint}</small></div>`;
    };
    out += `<section class="ratios">
      <div class="meter">
        <div class="meter-top"><b>主要成本（食材＋人事）</b><span class="amt ${lv}">${pctTxt(prime)}</span></div>
        <div class="meter-bar" role="img" aria-label="主要成本 ${pctTxt(prime)}，目標 65% 以下"><i class="bg-${lv || 'good'}" style="width:${Math.min(100, Math.max(0, (prime || 0) * 100))}%"></i><span class="goal" style="left:65%"></span></div>
        <div class="meter-foot"><span>每賺 100 元，有 ${Math.round((prime || 0) * 100)} 元花在食材和人事</span><span>目標 65%</span></div>
      </div>
      <div class="rates">${rate('食材', '食材成本率', '建議 35% 以下')}${rate('人事', '人事成本率', '建議 35% 以下')}${rate('租金', '租金率', '建議 15% 以下')}</div>
    </section>`;
  }
  return out + '</div></div>';
}

/** 損益裡的一行：點開看是哪些單據、手打了多少 */
function plItem(x, m, flat) {
  const label = esc(x.name) + (x.name === '還沒拍單據的部分' ? '<br><span class="hint">會計師的總數減掉已記的單據</span>' : '');
  const ss = m.slips.filter(s => s.category === x.name).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const lines = [];
  if (x.manual) lines.push(['手打／每月固定', x.manual]);
  ss.forEach(s => lines.push([`${String(s.date).slice(5)}　${s.vendor}`, s.amount]));
  if (!lines.length) return `<div class="row"><span>${flat ? '這個月的總數（沒有單據明細）' : label}</span><span class="amt">${fmt(x.value)}</span></div>`;
  if (flat) return (x.manual === null && ss.length ? '<div class="row"><span class="hint">這個月用會計師的數字，下面的單據只列出來，沒有加進去</span></div>' : '')
    + lines.map(([t, a]) => `<div class="row"><span>${esc(t)}</span><span class="amt">${fmt(a)}</span></div>`).join('');
  const note = x.manual === null && ss.length ? '<div class="row"><span>這個月用會計師的數字，下面的單據只列出來，沒有加進去</span></div>' : '';
  return `<details><summary class="row"><span class="nm">${label}</span><span class="amt">${fmt(x.value)}</span></summary><div class="sub">${note}${
    lines.map(([t, a]) => `<div class="row"><span>${esc(t)}</span><span class="amt">${fmt(a)}</span></div>`).join('')}</div></details>`;
}

function slipBody(s, month) {
  const lines = String(s.items || '').split('\n');
  if (/單號/.test(lines[0] || '')) lines.shift();
  const acts = month && s.row ? `<div class="slip-acts">${s.photo ? `<a href="${esc(s.photo)}" target="_blank" rel="noopener">看照片</a>` : ''}
      <button class="small-btn" data-slip-edit data-m="${esc(month)}" data-row="${esc(s.row)}">改這張</button>
      <button class="small-btn danger" data-slip-del data-m="${esc(month)}" data-row="${esc(s.row)}">刪掉</button></div>`
    : (s.photo ? `<a href="${esc(s.photo)}" target="_blank" rel="noopener">看照片</a>` : '');
  return `${lines.join('\n').trim() ? `<pre>${esc(lines.join('\n').trim())}</pre>` : '<pre class="muted">沒有品項明細</pre>'}
    ${s.notes ? `<p class="notes">${esc(s.notes)}</p>` : ''}
    ${acts}`;
}

function noSlipsMsg(m) {
  const { v } = parsePL(m.pl);
  if (v['舊資料（未分類）']) return `<div class="bk-msg"><b>這個月只有會計師給的總數</b>沒有一張一張的單據，可以看「損益」。</div>`;
  return `<div class="bk-msg"><b>這個月還沒有單據</b>拍好、確認、寫入之後，就會出現在這裡。<a class="big-btn primary" href="#home">去拍單據</a></div>`;
}

function renderVendors(m) {
  if (!m.vendors.length) return noSlipsMsg(m);
  const vs = [...m.vendors].sort((a, b) => b.amount - a.amount);
  const total = vs.reduce((a, x) => a + x.amount, 0);
  const byCat = {};
  vs.forEach(x => { byCat[x.category] = (byCat[x.category] || 0) + x.amount; });
  const cats = Object.entries(byCat).filter(([, a]) => a > 0).sort((a, b) => b[1] - a[1]);
  const bar = total > 0 ? `<div class="cat-bar" role="img" aria-label="各分類占比">${cats.map(([c, a]) => `<span style="width:${a / total * 100}%;background:${CAT_COLOR[c] || '#7F93A3'}"></span>`).join('')}</div>
    <div class="cat-legend">${cats.map(([c, a]) => `<span><i style="background:${CAT_COLOR[c] || '#7F93A3'}"></i>${esc(c)} <span class="amt">${Math.round(a / total * 100)}%</span></span>`).join('')}</div>` : '';
  const li = x => {
    const slips = m.slips.filter(s => s.vendor === x.name).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const st = x.statement !== null && x.statement !== undefined ? `<p class="m">對帳單 <span class="amt">${money(x.statement)}</span>　${esc(x.status.replace(/^[✅⚠]\s*/, ''))}</p>` : '';
    const body = slips.length ? slips.map(s => `<div class="slip-card"><div class="m">${esc(s.date)}　單號 ${esc(s.no || '（無）')}　<span class="amt">${money(s.amount)}</span></div>${slipBody(s, m.month)}</div>`).join('')
      : '<p class="m">這個月還沒有這家的單據</p>';
    return `<li><details><summary><div><div class="t">${esc(x.name)}</div><div class="m">${esc(x.category)}　${x.count ? x.count + ' 張' : '還沒有單'}</div></div><span class="amt">${money(x.amount)}</span></summary>
      <div class="open-body">${st}${body}</div></details></li>`;
  };
  const fx = vs.filter(x => x.fixed), ot = vs.filter(x => !x.fixed);
  const lists = fx.length
    ? `<p class="vgroup">固定廠商</p><ul class="list">${fx.map(li).join('')}</ul>${ot.length ? `<p class="vgroup">其他廠商</p><ul class="list">${ot.map(li).join('')}</ul>` : ''}`
    : `<ul class="list">${vs.map(li).join('')}</ul>`;
  return `${bar}${lists}
  <p class="list-total"><span>${vs.length} 家廠商</span><span>合計 <span class="amt">${money(total)}</span></span></p>`;
}

function renderSlips() {
  return `<div class="search"><input type="search" id="bk-q" value="${esc(bk.q)}" placeholder="找廠商、品名、單號、金額" autocomplete="off" enterkeyhint="search"></div>
    <div id="slip-results"></div>`;
}

function renderCompare(months, cur) {
  const ms = [...months].sort((a, b) => a.month.localeCompare(b.month));
  const data = ms.map(m => { const { v } = parsePL(m.pl); return { m: m.month, v, rev: (v['營業收入'] || 0) > 0 }; });
  const ROWS = [
    ['營業收入', d => d.rev ? d.v['營業收入'] : null],
    ['食材進貨', d => d.v['營業成本合計']],
    ['毛利', d => d.rev ? d.v['毛利'] : null],
    ['人事', d => d.v['人事合計']],
    ['營業費用', d => d.v['營業費用合計']],
    ['營業利益', d => d.rev ? d.v['營業利益'] : null, 'key'],
    ['主要成本', d => d.rev ? d.v['主要成本率（食材＋人事）'] : null, 'key', true],
  ];
  const head = data.map(d => `<th class="${d.m === cur ? 'now' : ''}" scope="col">${Number(d.m.slice(5))} 月</th>`).join('');
  const body = ROWS.map(([label, get, cls, pct]) => `<tr class="${cls || ''}"><td>${label}</td>${data.map(d => {
    const x = get(d);
    const c = pct ? level('主要成本率（食材＋人事）', x) : (x < 0 ? 'neg' : '');
    return `<td class="amt ${c} ${d.m === cur ? 'now' : ''}">${pct ? pctTxt(x) : fmt(x)}</td>`;
  }).join('')}</tr>`).join('');
  return `<div class="cmp-wrap"><table class="cmp"><thead><tr><th scope="col">項目</th>${head}</tr></thead><tbody>${body}</tbody></table></div>
    <p class="cmp-note">「—」是營業收入還沒上傳的月份，利益先不算。主要成本目標 65% 以下。</p>`;
}

// ───────── 提醒：該來的單還沒來、營收薪資還沒上 ─────────
const mIdx = m => { const [y, mm] = m.split('.').map(Number); return y * 12 + mm - 1; };
const mName = i => `${Math.floor(i / 12)}.${pad2(i % 12 + 1)}`;
const FIRST_NEW = '2026.10'; // 從這個月開始一張一張記

function reminders(onlyMonth) {
  const b = books();
  if (!b || !b.months?.length) return [];
  const out = [];
  const now = new Date(), day = now.getDate();
  const cur = ymOf(now), prev = ymOf(new Date(now.getFullYear(), now.getMonth() - 1, 1));
  const targets = onlyMonth ? [onlyMonth] : [...(day <= 10 ? [prev] : []), ...(day >= 20 ? [cur] : [])];
  const seen = {};
  b.months.forEach(m => m.slips.forEach(s => { (seen[s.vendor] = seen[s.vendor] || new Set()).add(m.month); }));
  for (const T of targets) {
    if (T < FIRST_NEW) continue;
    const ti = mIdx(T);
    Object.entries(seen).forEach(([v, set]) => {
      if (set.has(T)) return;
      const ms = [...set].map(mIdx).filter(i => i < ti).sort((a, c) => a - c);
      if (ms.length < 2) return;
      const gaps = ms.slice(1).map((x, i) => x - ms[i]);
      const cnt = {}; gaps.forEach(g => { cnt[g] = (cnt[g] || 0) + 1; });
      const step = Number(Object.entries(cnt).sort((a, c) => c[1] - a[1] || a[0] - c[0])[0][0]);
      const last = ms[ms.length - 1];
      if (last + step <= ti) out.push(['warn', `${Number(T.slice(5))} 月還沒有「${v}」的單（通常${step === 1 ? '每個月' : `每 ${step} 個月`}一張，上一張在 ${Number(mName(last).slice(5))} 月）`]);
    });
    const m = b.months.find(x => x.month === T);
    const v = m ? parsePL(m.pl).v : {};
    const past = T < cur;
    if ((past && (T !== prev || day >= 3)) || (onlyMonth && past)) {
      if (!(v['營業收入'] > 0)) out.push(['bad', `${Number(T.slice(5))} 月的營業收入還沒上傳（首頁按「營收」）`]);
    }
    if ((past && (T !== prev || day >= 8)) || (onlyMonth && past)) {
      if (!(v['薪資'] > 0)) out.push(['bad', `${Number(T.slice(5))} 月的薪資還沒帶入（首頁按「薪資」）`]);
    }
  }
  return out;
}

/** 過完了、但還沒有這個數字的月份（從開始一張一張記的那個月算起） */
function missingMonths(key) {
  const b = books(), out = [];
  if (!b || !b.months?.length) return out;
  for (let i = mIdx(FIRST_NEW), end = mIdx(ymOf(new Date())); i < end; i++) if (!(plOf(mName(i), key) > 0)) out.push(mName(i));
  return out;
}

// ───────── 對話框 ─────────
let dlgHandlers = {};
function openDlg(title, html, handlers) {
  $('#dlg-title').textContent = title;
  $('#dlg-body').innerHTML = html;
  dlgHandlers = handlers || {};
  const d = $('#dlg');
  if (!d.open) { if (d.showModal) d.showModal(); else d.setAttribute('open', ''); }
}
function setDlg(html, handlers) { $('#dlg-body').innerHTML = html; if (handlers) dlgHandlers = handlers; }
function closeDlg() { const d = $('#dlg'); if (d.close) d.close(); else d.removeAttribute('open'); dlgHandlers = {}; }
const dlgVal = k => { const el = $('#dlg-body').querySelector(`[data-e="${k}"]`); return el ? el.value : ''; };
const busyHtml = t => `<p class="dlg-busy">${esc(t)}</p>`;

// ───────── 改、刪已經寫入的單 ─────────
function findSlip(month, row) {
  const m = (books()?.months || []).find(x => x.month === month);
  return m ? m.slips.find(x => String(x.row) === String(row)) : null;
}

function editSlip(month, row) {
  const s = findSlip(month, row);
  if (!s) { toast('找不到這張，請按「重新整理」'); return; }
  const catOpts = [...new Set([...cats(), s.category])].map(c => `<option ${c === s.category ? 'selected' : ''}>${esc(c)}</option>`).join('');
  openDlg('改這張單', `<div class="f grid2">
      <label class="full">廠商<input data-e="vendor" list="dlg-vl" value="${esc(s.vendor)}"><datalist id="dlg-vl">${vendors().map(v => `<option value="${esc(v.name)}">`).join('')}</datalist></label>
      <label>日期<input type="date" data-e="date" value="${esc(normDate(s.date))}"></label>
      <label>分類<select data-e="category">${catOpts}</select></label>
      <label>單號<input data-e="no" value="${esc(s.no)}"></label>
      <label>金額<input class="total" data-e="amount" inputmode="decimal" value="${esc(s.amount)}"></label>
      <label class="full">備註<textarea data-e="notes">${esc(s.notes)}</textarea></label>
      <label class="full">品項（試算表單號上的附註）<textarea data-e="items" rows="6">${esc(s.items)}</textarea></label>
    </div>
    <p class="muted dlg-note">改日期換到別的月份，會自動搬到那個月。</p>
    <div class="actions"><button class="big-btn ok-btn" data-dlg="save">儲存</button><button class="big-btn" data-dlg="close">取消</button></div>`, {
    save: async btn => {
      const date = dlgVal('date'), vendor = dlgVal('vendor').trim(), amount = num(dlgVal('amount'));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !vendor || amount === null) { toast('日期、廠商、金額都要填'); return; }
      btn.disabled = true; btn.textContent = '儲存中…';
      const slip = { month: date.slice(0, 7).replace('-', '.'), date: date.replace(/-/g, '/'), vendor, no: dlgVal('no').trim(),
        category: dlgVal('category'), amount, notes: dlgVal('notes'), itemsText: dlgVal('items') };
      try {
        await callSheet({ action: 'update', old: { month, row: s.row, vendor: s.vendor, no: s.no, amount: s.amount, date: s.date }, slip });
        // 這支手機的紀錄也跟著改，總檢查才不會說「不一樣」
        const h = store.get('history', []);
        const k = h.findIndex(x => x.month === month && x.vendor === s.vendor && (noKey(s.no) ? noKey(x.no) === noKey(s.no) : Math.abs((x.amount || 0) - s.amount) < 1));
        if (k >= 0) { Object.assign(h[k], { date, vendor, no: slip.no, amount, month: slip.month, category: slip.category, notes: slip.notes }); store.set('history', h); }
        closeDlg(); toast('改好了');
        await loadBooks(true); ping(true);
      } catch (e) { btn.disabled = false; btn.textContent = '儲存'; toast('沒改到：' + e.message, 4000); }
    },
  });
}

async function deleteSlip(month, row) {
  const s = findSlip(month, row);
  if (!s) { toast('找不到這張，請按「重新整理」'); return; }
  if (!confirm(`刪掉這張？\n${s.date}　${s.vendor}　${money(s.amount)}\n\n試算表裡這一列會刪掉，照片會留在雲端硬碟。`)) return;
  try {
    toast('刪除中…');
    await callSheet({ action: 'delete', old: { month, row: s.row, vendor: s.vendor, no: s.no, amount: s.amount, date: s.date } });
    const h = store.get('history', []);
    const k = h.findIndex(x => x.month === month && x.vendor === s.vendor && (noKey(s.no) ? noKey(x.no) === noKey(s.no) : Math.abs((x.amount || 0) - s.amount) < 1));
    if (k >= 0) { h.splice(k, 1); store.set('history', h); }
    toast('刪掉了');
    await loadBooks(true); ping(true);
  } catch (e) { toast('沒刪到：' + e.message, 4000); }
}

// ───────── 搜尋（全部月份） ─────────
function searchSlips(q) {
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const all = (books()?.months || []).flatMap(m => m.slips.map(s => ({ ...s, month: m.month })));
  return all.filter(s => {
    const hay = [s.vendor, s.no, s.category, s.items, s.notes, s.date, normDate(s.date), String(Math.round(s.amount)), fmt(s.amount)].join(' ').toLowerCase();
    return words.every(w => hay.includes(w.replace(/,/g, '')) || hay.includes(w));
  }).sort((a, b) => normDate(b.date).localeCompare(normDate(a.date))).slice(0, 150);
}

function slipListHtml(ss, withMonth) {
  return `<ul class="list">${ss.map(s => `<li><details><summary><div><div class="t">${esc(s.vendor)}</div><div class="m"><span class="amt">${esc(withMonth ? normDate(s.date).replace(/-/g, '/') : String(s.date).slice(5))}</span>　${esc(s.category)}${s.notes ? '　有備註' : ''}</div></div><span class="amt">${money(s.amount)}</span></summary>
    <div class="open-body"><div class="slip-card"><div class="m">單號 ${esc(s.no || '（無）')}</div>${slipBody(s, s.month)}</div></div></details></li>`).join('')}</ul>`;
}

function renderSearchResults() {
  const box = $('#slip-results');
  if (!box) return;
  const m = (books()?.months || []).find(x => x.month === bk.month);
  const res = searchSlips(bk.q);
  if (!res) {
    if (!m || !m.slips.length) { box.innerHTML = m ? noSlipsMsg(m) : ''; return; }
    const ss = [...m.slips].map(s => ({ ...s, month: m.month })).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    box.innerHTML = slipListHtml(ss) + `<p class="list-total"><span>${ss.length} 張單據</span><span>合計 <span class="amt">${money(ss.reduce((a, s) => a + s.amount, 0))}</span></span></p>`;
    return;
  }
  box.innerHTML = res.length
    ? slipListHtml(res, true) + `<p class="list-total"><span>全部月份找到 ${res.length} 張${res.length >= 150 ? '（只列前 150 張）' : ''}</span><span>合計 <span class="amt">${money(res.reduce((a, s) => a + s.amount, 0))}</span></span></p>`
    : `<div class="bk-msg"><b>找不到「${esc(bk.q)}」</b>可以打廠商、品名、單號或金額，空格隔開可以一次找好幾個字。</div>`;
}

// ───────── 總檢查 ─────────
const CHECKS = {
  cat: '每張單的分類都有算進損益表', date: '單據日期都在這個月', dup: '沒有重複的單', photo: '每張單都有照片',
  items: '品項加起來等於金額', phone: '試算表跟當初確認的一模一樣', pl: '損益表每一項＝手打＋單據',
  vendor: '廠商表的張數、金額對得上', stmt: '對帳單金額對得上',
};

/** 品項附註裡每一行「• 品名 … $金額」加起來；有看不到金額的就回 null */
function itemsSum(text) {
  const lines = String(text || '').split('\n').filter(l => /^\s*•/.test(l));
  if (!lines.length) return null;
  let sum = 0;
  for (const l of lines) {
    const m = l.match(/(-?)\$([\d,]+(?:\.\d+)?)\s*$/);
    if (!m) return null;
    sum += (m[1] ? -1 : 1) * Number(m[2].replace(/,/g, ''));
  }
  return sum;
}

function auditMonth(m) {
  const is = [];
  const add = (type, lvl, text, s) => is.push({ type, lvl, text, s });
  const plNames = new Set(m.pl.map(r => r[1]).filter(Boolean));
  const slips = m.slips;
  slips.forEach(s => {
    if (!plNames.has(s.category)) add('cat', 'bad', `分類「${s.category}」在損益表上沒有這一行，這張的金額沒有算進去`, s);
    const dm = normDate(s.date).slice(0, 7).replace('-', '.');
    if (dm && dm !== m.month) add('date', 'warn', `日期是 ${s.date}，卻記在 ${Number(m.month.slice(5))} 月`, s);
    if (!s.photo) add('photo', 'warn', '沒有照片', s);
    const sum = itemsSum(s.items);
    if (sum !== null && Math.abs(sum - s.amount) >= 1 && Math.abs(sum * 1.05 - s.amount) >= 2) add('items', 'warn', `品項加起來 ${money(sum)}，金額記 ${money(s.amount)}`, s);
  });
  const groupBy = (arr, key) => { const o = {}; arr.forEach(s => { const k = key(s); if (k) (o[k] = o[k] || []).push(s); }); return Object.values(o).filter(a => a.length > 1); };
  groupBy(slips, s => noKey(s.no) ? keyOf(s.vendor, s.no) : '').forEach(a => a.slice(1).forEach(s => add('dup', 'bad', `重複：「${s.vendor}」單號 ${s.no} 記了 ${a.length} 次`, s)));
  groupBy(slips, s => !noKey(s.no) ? `${s.vendor}|${normDate(s.date)}|${Math.round(s.amount)}` : '').forEach(a => a.slice(1).forEach(s => add('dup', 'warn', `可能重複：同廠商、同日期、同金額，而且都沒有單號（${a.length} 張）`, s)));
  // 跟這支手機當初確認的內容比
  let matched = 0;
  const used = new Set();
  store.get('history', []).filter(h => h.month === m.month && !h.skipped).forEach(h => {
    const ok = x => !used.has(x);
    const s = (h.hash && slips.find(x => ok(x) && x.hash === h.hash))
      || (noKey(h.no) && slips.find(x => ok(x) && x.vendor === h.vendor && noKey(x.no) === noKey(h.no)))
      || slips.find(x => ok(x) && x.vendor === h.vendor && normDate(x.date) === normDate(h.date) && Math.abs(x.amount - (h.amount || 0)) < 1);
    if (!s) { add('phone', 'bad', `這支手機寫入過「${h.vendor}」${money(h.amount)}（${h.date}），試算表裡找不到`); return; }
    used.add(s); matched++;
    const d = [];
    if (normDate(s.date) !== normDate(h.date)) d.push(`日期 ${normDate(h.date).slice(5)} → ${normDate(s.date).slice(5)}`);
    if (s.vendor !== h.vendor) d.push(`廠商 ${h.vendor} → ${s.vendor}`);
    if (noKey(s.no) !== noKey(h.no)) d.push(`單號 ${h.no || '（無）'} → ${s.no || '（無）'}`);
    if (Math.abs(s.amount - (h.amount || 0)) >= 1) d.push(`金額 ${money(h.amount)} → ${money(s.amount)}`);
    if (h.category && s.category !== h.category) d.push(`分類 ${h.category} → ${s.category}`);
    if (d.length) add('phone', 'warn', `試算表跟當初確認的不一樣：${d.join('、')}`, s);
  });
  // 損益表：手打＋單據
  parsePL(m.pl).groups.forEach(g => g.items.forEach(x => {
    if (x.manual === null || x.manual === undefined) return;
    const sum = slips.filter(s => s.category === x.name).reduce((a, s) => a + s.amount, 0);
    const exp = (x.manual || 0) + sum;
    if (Math.abs((x.value || 0) - exp) >= 1) add('pl', 'bad', `損益表「${x.name}」是 ${money(x.value)}，手打 ${money(x.manual)}＋單據 ${money(sum)}＝${money(exp)}，對不上`);
  }));
  m.vendors.forEach(v => {
    const ss = slips.filter(s => s.vendor === v.name);
    const amt = ss.reduce((a, s) => a + s.amount, 0);
    if (ss.length !== v.count || Math.abs(amt - v.amount) >= 1) add('vendor', 'warn', `廠商表「${v.name}」寫 ${v.count} 張 ${money(v.amount)}，單據清單是 ${ss.length} 張 ${money(amt)}`);
    if (v.statement !== null && v.statement !== undefined && Math.abs(v.statement - v.amount) >= 1) add('stmt', 'warn', `「${v.name}」對帳單 ${money(v.statement)}，單據加起來 ${money(v.amount)}，差 ${money(v.statement - v.amount)}`);
  });
  return { is, matched };
}

const rr = { month: null, running: false, done: 0, total: 0, results: [], cost0: 0 };

function slipLine(s) {
  return `<span class="chk-slip">${esc(normDate(s.date).slice(5).replace('-', '/'))}　${esc(s.vendor)}　<span class="amt">${money(s.amount)}</span></span>
    <span class="chk-acts"><button class="small-btn" data-slip-edit data-m="${esc(s.month)}" data-row="${esc(s.row)}">改這張</button>${s.photo ? `<a class="small-btn" href="${esc(s.photo)}" target="_blank" rel="noopener">看照片</a>` : ''}</span>`;
}

function renderCheck(m) {
  const slips = m.slips.map(s => ({ ...s, month: m.month }));
  const mm = { ...m, slips };
  const { is, matched } = auditMonth(mm);
  const rm = reminders(m.month);
  const nBad = is.filter(x => x.lvl === 'bad').length, nWarn = is.length - nBad;
  const head = !slips.length && !is.length
    ? `<div class="chk-head ok"><b>這個月還沒有單據</b><span>有單據之後再來檢查</span></div>`
    : is.length
      ? `<div class="chk-head ${nBad ? 'bad' : 'warn'}"><b>${nBad ? `${nBad} 個要處理` : ''}${nBad && nWarn ? '、' : ''}${nWarn ? `${nWarn} 個要看一下` : ''}</b><span>檢查了 ${slips.length} 張單據、損益表、廠商表</span></div>`
      : `<div class="chk-head ok"><b>都對上了</b><span>${slips.length} 張單據、損益表、廠商表都一致</span></div>`;
  const list = Object.entries(CHECKS).map(([k, label]) => {
    const n = is.filter(x => x.type === k).length;
    const extra = k === 'phone' ? `<small>比對了這支手機寫入的 ${matched} 張</small>` : '';
    return `<li class="${n ? 'no' : 'yes'}">${icon(n ? 'alert' : 'ok')}<div>${label}${n ? `<b>（${n}）</b>` : ''}${extra}</div></li>`;
  }).join('');
  const issues = is.length ? `<ul class="chk-issues">${is.map(x => `<li class="${x.lvl}"><p>${esc(x.text)}</p>${x.s ? slipLine(x.s) : ''}</li>`).join('')}</ul>` : '';
  const withPhoto = slips.filter(s => s.photo);
  const flagged = withPhoto.filter(s => is.some(x => x.s && x.s.row === s.row));
  const per = cfg().model.includes('opus') ? 1.5 : 0.5;
  const rrHtml = `<section class="rr" id="rr-box">${rrInner(m.month)}</section>`;
  return `${head}
    <ul class="chk-list">${list}</ul>
    ${issues}
    ${rm.length ? `<h3 class="bk-h">提醒</h3><ul class="remind">${rm.map(([c, t]) => `<li class="${c}">${esc(t)}</li>`).join('')}</ul>` : ''}
    <h3 class="bk-h">重新讀照片再比一次</h3>
    <p class="muted rr-note">讓 Claude 再看一次照片，跟試算表逐張比廠商、日期、單號、金額。每張約 NT$${per}，要花錢，所以要按了才會做。</p>
    <div class="rr-btns">
      <button class="big-btn" data-rr="all" ${withPhoto.length ? '' : 'disabled'}>全部 ${withPhoto.length} 張（約 NT$${Math.ceil(withPhoto.length * per)}）</button>
      ${flagged.length ? `<button class="big-btn" data-rr="flagged">只重讀上面有問題的 ${flagged.length} 張（約 NT$${Math.ceil(flagged.length * per)}）</button>` : ''}
    </div>
    ${rrHtml}`;
}

function rrInner(month) {
  if (rr.month !== month || (!rr.running && !rr.results.length)) return '';
  const bad = rr.results.filter(r => r.diffs.length);
  const cost = (store.get('cost', {})[ymOf(new Date())]?.usd || 0) - rr.cost0;
  return `<p class="rr-prog">${rr.running ? `重讀中… ${rr.done} / ${rr.total}` : `重讀完了：${rr.total} 張，${bad.length ? `${bad.length} 張不一樣` : '全部一樣'}`}　<span class="muted">花了約 NT$${Math.round(cost * USD_TWD)}</span></p>
    ${bad.length ? `<ul class="chk-issues">${bad.map(r => `<li class="${r.err ? 'bad' : 'warn'}"><p>${esc(r.diffs.join('、'))}</p>${slipLine(r.s)}</li>`).join('')}</ul>` : ''}`;
}

async function rereadMonth(m, onlyFlagged) {
  if (rr.running) return;
  const slips = m.slips.map(s => ({ ...s, month: m.month })).filter(s => s.photo);
  const { is } = auditMonth({ ...m, slips: m.slips.map(s => ({ ...s, month: m.month })) });
  const list = onlyFlagged ? slips.filter(s => is.some(x => x.s && x.s.row === s.row)) : slips;
  if (!list.length) return;
  if (!cfg().key) { toast('還沒設定 Claude 金鑰'); return; }
  const per = cfg().model.includes('opus') ? 1.5 : 0.5;
  if (!confirm(`重新讀 ${list.length} 張照片，大約花 NT$${Math.ceil(list.length * per)}。要開始嗎？`)) return;
  Object.assign(rr, { month: m.month, running: true, done: 0, total: list.length, results: [], cost0: store.get('cost', {})[ymOf(new Date())]?.usd || 0 });
  const paint = () => { const box = $('#rr-box'); if (box && bk.month === m.month && bk.tab === 'check') box.innerHTML = rrInner(m.month); };
  paint();
  const queue = [...list];
  const worker = async () => {
    while (queue.length) {
      const s = queue.shift();
      const diffs = [];
      let err = false;
      try {
        let data;
        if (cfg().key === 'demo') data = await mockRead();
        else {
          const j = await callSheet({ action: 'photo', url: s.photo });
          data = await claudeReadImage(j.data, j.mime, cfg().model);
        }
        normalize(data);
        const v = vendors().find(x => x.name === data.vendor || (x.alias && x.alias === data.vendor_full_name));
        const rv = v ? v.name : data.vendor;
        if (rv && rv !== s.vendor) diffs.push(`照片上的廠商是「${rv}」，試算表記「${s.vendor}」`);
        if (data.date && normDate(data.date) !== normDate(s.date)) diffs.push(`照片日期 ${normDate(data.date).replace(/-/g, '/')}，試算表 ${normDate(s.date).replace(/-/g, '/')}`);
        if (noKey(data.doc_no) && noKey(data.doc_no) !== noKey(s.no)) diffs.push(`照片單號 ${data.doc_no}，試算表 ${s.no || '（無）'}`);
        if (num(data.total) !== null && Math.abs(num(data.total) - s.amount) >= 1) diffs.push(`照片總計 ${money(data.total)}，試算表 ${money(s.amount)}`);
      } catch (e) { err = true; diffs.push('讀不到：' + (e.message || e)); }
      rr.results.push({ s, diffs, err });
      rr.done++;
      paint();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  rr.running = false;
  paint();
}

// ───────── 上傳營收、薪資檔：自己認種類和月份（CSV 在手機上直接算，其他的請 Claude 讀） ─────────
const reportSchema = {
  type: 'object', additionalProperties: false,
  required: ['kind', 'month', 'period_from', 'period_to', 'gross_sales', 'net_sales', 'tax', 'breakdown', 'people', 'salary_total', 'uncertain'],
  properties: {
    kind: { type: 'string', enum: ['revenue', 'salary', 'slip', 'other'] },
    month: nullable('string'), period_from: nullable('string'), period_to: nullable('string'),
    gross_sales: nullable('number'), net_sales: nullable('number'), tax: nullable('number'),
    breakdown: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'amount'], properties: { name: { type: 'string' }, amount: nullable('number') } } },
    people: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'amount'], properties: { name: { type: 'string' }, amount: nullable('number') } } },
    salary_total: nullable('number'),
    uncertain: { type: 'array', items: { type: 'string' } },
  },
};

async function claudeReadReport(name, content) {
  const res = await client().beta.messages.create({
    model: cfg().model, max_tokens: 8000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: reportSchema } },
    system: '你是台灣餐廳的記帳助理。使用者會給你一份檔案，可能是 POS 系統匯出的營收報表，也可能是員工薪資表。請判斷是哪一種、是哪個月份，找出整個月的數字，轉成指定格式的 JSON。',
    messages: [{ role: 'user', content: [
      content,
      { type: 'text', text: `檔名：${name}
請讀這份檔案：
- kind：營收報表填 revenue，薪資表填 salary，進貨的單據（銷貨單、統一發票、收據、繳費單、對帳單）填 slip，都不是填 other。
- month：內容涵蓋的月份，格式 YYYY.MM（民國年要換成西元）。跨月就填大部分天數所在的月份。內容沒寫月份就填 null，不要用檔名猜。
- period_from／period_to：內容的起訖日期 YYYY-MM-DD，沒有就填 null。
- gross_sales：（營收）含稅的營業額總計，已經扣掉折扣、退貨、作廢。
- net_sales：（營收）未稅的銷售額，有寫才填，沒寫填 null。tax：營業稅，有寫才填。
- breakdown：（營收）依付款方式或通路列出的金額（例如現金、信用卡、外送），有的才列。
- people：（薪資）每個人的姓名和應發金額（還沒扣勞健保、代扣之前的）。salary_total：應發金額合計。
- 不適用的欄位填 null 或空的清單。看不清楚或有疑問的地方寫進 uncertain，不要猜數字。` },
    ] }],
  });
  addCost(res.model || cfg().model, res.usage);
  if (res.stop_reason === 'refusal') throw new Error('Claude 拒絕讀這份檔案');
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  try { return JSON.parse(text); } catch { throw new Error('讀到的內容格式不對，請再試一次'); }
}

const monTxt = m => `${m.slice(0, 4)} 年 ${Number(m.slice(5))} 月`;
const isMon = m => /^20\d{2}\.(0[1-9]|1[0-2])$/.test(m || '');
const prevMonth = () => { const n = new Date(); return ymOf(new Date(n.getFullYear(), n.getMonth() - 1, 1)); };

/** CSV 的字：UTF-8、Big5（舊的 Excel）、UTF-16 都認得 */
async function fileText(f) {
  const b = new Uint8Array(await f.arrayBuffer());
  if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder('utf-16be').decode(b);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return new TextDecoder('big5').decode(b); }
}

function parseCsv(text) {
  const head = text.slice(0, 3000);
  const sep = [',', '\t', ';'].map(s => [s, head.split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else q = false;
    } else if (c === '"' && !cell.trim()) { q = true; cell = ''; }
    else if (c === sep) { row.push(cell.trim()); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim()); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell.trim()); rows.push(row); }
  return rows.filter(r => r.some(x => x));
}

/** 檔名裡的月份：10月報、2026-10、202610、115年10月、十月。沒寫年就是 { y: null } */
function nameMonth(name) {
  const s = String(name).normalize('NFKC').replace(/\.[a-z0-9]{2,5}$/i, '');
  let m = s.match(/(?:^|\D)(20\d{2})\s*[年.\-_/ ]?\s*(1[0-2]|0?[1-9])(?=月|\D|$|[0-3]\d(?:\D|$))/);
  if (m) return { y: Number(m[1]), m: Number(m[2]) };
  m = s.match(/(?:^|\D)(1[1-4]\d)\s*[年.\-_/]\s*(1[0-2]|0?[1-9])(?=\D|$)/) || s.match(/(?:^|\D)(1[1-4]\d)(0[1-9]|1[0-2])(?=\D|$)/);
  if (m) return { y: Number(m[1]) + 1911, m: Number(m[2]) };
  m = s.match(/(?:^|\D)(1[0-2]|0?[1-9])\s*月/);
  if (m) return { y: null, m: Number(m[1]) };
  m = s.match(/(十[一二]?|[一二三四五六七八九])\s*月/);
  if (m) return { y: null, m: m[1][0] === '十' ? 10 + ' 一二'.indexOf(m[1][1] || ' ') : ' 一二三四五六七八九'.indexOf(m[1]) };
  return null;
}
/** 只有月沒有年：當成最近一次的那個月 */
const guessYear = m => { const n = new Date(); return `${n.getFullYear() - (m > n.getMonth() + 1 ? 1 : 0)}.${pad2(m)}`; };

/** 認得的 CSV 直接算；不認得回 null（交給 Claude） */
function readKnownCsv(rows) {
  const find = (r, ...names) => { for (const n of names) { const i = r.indexOf(n); if (i >= 0) return i; } return -1; };
  for (let h = 0; h < Math.min(rows.length, 15); h++) {
    const r = rows[h], body = rows.slice(h + 1);
    // POS 月報：每天一列，最下面一列總計
    const cDate = find(r, '銷售日期', '營業日期', '交易日期', '日期'), cGross = find(r, '營業額'), cNet = find(r, '營業淨額'), cTax = find(r, '稅額');
    if (cDate >= 0 && cGross >= 0) {
      const by = {};
      let bad = 0;
      for (const x of body) {
        const d = normDate(x[cDate]);
        if (!d) continue;
        const g = num(x[cGross]), n = cNet >= 0 ? num(x[cNet]) : null;
        if (g === null || (cNet >= 0 && n === null)) { bad++; continue; }
        const k = d.slice(0, 7).replace('-', '.');
        const o = by[k] = by[k] || { gross: 0, net: cNet >= 0 ? 0 : null, tax: 0, from: d, to: d, days: new Set() };
        o.gross += g; if (n !== null) o.net += n; if (cTax >= 0) o.tax += num(x[cTax]) || 0;
        if (d < o.from) o.from = d; if (d > o.to) o.to = d;
        if (o.days.has(d)) o.dup = true;
        o.days.add(d);
      }
      const ks = Object.keys(by).filter(isMon);
      if (!ks.length) return null;
      const warns = bad ? [`有 ${bad} 天的金額看不懂，沒有算進去`] : [];
      const t = body.find(x => /^(總計|合計)$/.test(x[cDate] || x[0] || ''));
      if (t && num(t[cGross]) !== null) {
        const sum = (k) => ks.reduce((a, m) => a + (by[m][k] || 0), 0);
        const off = Math.abs(num(t[cGross]) - sum('gross')) >= 1 || (cNet >= 0 && num(t[cNet]) !== null && Math.abs(num(t[cNet]) - sum('net')) >= 1);
        if (off) warns.push(`每天加起來（含稅 ${fmt(sum('gross'))}）跟檔案的總計 ${fmt(t[cGross])} 對不起來`);
      }
      const months = {};
      ks.forEach(k => { const o = by[k]; months[k] = { gross: o.gross, net: o.net, tax: cTax >= 0 ? o.tax : null, from: o.from, to: o.to, days: o.days.size, dup: !!o.dup, breakdown: [] }; });
      return { kind: 'revenue', months, warns };
    }
    // 打卡系統的「月結」：一個人一列
    const cYm = find(r, '年月', '月份'), cName = find(r, '姓名', '員工姓名', '員工'), cPay = find(r, '應發金額', '應發合計', '應發薪資', '總計');
    if (cName >= 0 && cPay >= 0) {
      const cType = find(r, '薪制'), months = {};
      for (const x of body) {
        if (!x[cName] || /^(總計|合計|小計)$/.test(x[cName]) || /^(總計|合計|小計)$/.test(x[0])) continue;
        const ym = cYm >= 0 ? String(x[cYm] || '').match(/(20\d{2})\D*(1[0-2]|0?[1-9])(?!\d)/) : null;
        if (cYm >= 0 && !ym) continue;
        const k = ym ? `${ym[1]}.${pad2(ym[2])}` : '';
        (months[k] = months[k] || { people: [] }).people.push({ name: x[cName], type: cType >= 0 ? x[cType] || '' : '', amount: num(x[cPay]) });
      }
      if (!Object.keys(months).length) return null;
      Object.values(months).forEach(o => { o.total = o.people.reduce((a, p) => a + (p.amount || 0), 0); });
      return { kind: 'salary', months, warns: [] };
    }
  }
  return null;
}

/** Claude 讀的結果整理成跟 CSV 一樣的樣子 */
function fromClaude(d) {
  const from = normDate(d.period_from), to = normDate(d.period_to);
  const k = isMon(d.month) ? d.month : (to ? to.slice(0, 7).replace('-', '.') : '');
  const warns = d.uncertain.map(u => '不確定：' + u);
  if (d.kind === 'salary') {
    const people = d.people.map(p => ({ name: p.name, type: '', amount: num(p.amount) }));
    const sum = people.reduce((a, p) => a + (p.amount || 0), 0), t = num(d.salary_total);
    if (people.length && t !== null && Math.abs(t - sum) >= 1) warns.push(`每個人加起來 ${fmt(sum)}，跟檔案的合計 ${fmt(t)} 對不起來`);
    if (!people.length && t === null) return { kind: 'other' };
    return { kind: 'salary', months: { [k]: { people, total: t !== null ? t : sum } }, warns };
  }
  if (d.kind !== 'revenue') return { kind: d.kind === 'slip' ? 'slip' : 'other' };
  return { kind: 'revenue', warns, months: { [k]: { gross: num(d.gross_sales), net: num(d.net_sales), tax: num(d.tax), from, to, breakdown: d.breakdown } } };
}

/** 檔名＋內容 → 月份，和一句怎麼判斷的 */
function pickReportMonth(rep, name, fallback) {
  const inside = Object.keys(rep.months).filter(isMon).sort();
  const f = nameMonth(name);
  const hit = f && inside.find(k => Number(k.slice(5)) === f.m && (!f.y || Number(k.slice(0, 4)) === f.y));
  const many = inside.length > 1 ? `這份檔案有 ${inside.map(k => Number(k.slice(5)) + ' 月').join('、')}，要記別的月份就改上面的月份` : '';
  if (hit) return { month: hit, why: '檔名和內容都是這個月', warn: many };
  if (inside.length) {
    const best = rep.kind === 'revenue' ? [...inside].sort((a, b) => (rep.months[b].days || 0) - (rep.months[a].days || 0))[0] : inside[inside.length - 1];
    if (f) return { month: best, why: '照檔案內容', warn: `檔名寫 ${f.y ? f.y + ' 年 ' : ''}${f.m} 月，但內容是 ${monTxt(best)}，請看一下有沒有拿錯檔案` };
    return { month: best, why: '照檔案內容', warn: many };
  }
  if (f) return { month: f.y ? `${f.y}.${pad2(f.m)}` : guessYear(f.m), why: '內容沒寫月份，照檔名', warn: '' };
  return { month: fallback || prevMonth(), why: '', warn: '檔名和內容都看不出是哪個月，請自己選月份' };
}

async function analyzeReport(f, fallback) {
  if (f.size > 25 * 1024 * 1024) throw new Error('檔案太大（超過 25MB）');
  const pdf = /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
  if (!pdf && /\.(xlsx?|numbers|ods|docx?|jpe?g|png|heic|zip)$/i.test(f.name)) throw new Error('只收 CSV 和 PDF，請把檔案另存成其中一種再上傳');
  const text = pdf ? '' : await fileText(f);
  let rep = pdf ? null : readKnownCsv(parseCsv(text));
  if (!rep) {
    if (!pdf && (!text.trim() || text.includes('\u0000'))) throw new Error('這個檔案是空的，或不是 CSV');
    if (!cfg().key) throw new Error('這份要請 Claude 讀，但還沒設定 Claude 金鑰');
    rep = fromClaude(cfg().key === 'demo' ? await mockReport(f.name) : await claudeReadReport(f.name,
      pdf ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: await blobToB64(f) } }
        : { type: 'text', text: '檔案內容（CSV）：\n' + text.slice(0, 150000) }));
  }
  if (rep.kind === 'slip') throw new Error('這份是進貨單據，不是報表。單據請用照片加進來');
  if (rep.kind === 'other') throw new Error('看起來不是營收報表，也不是薪資表');
  return { ...rep, file: f, pdf, ...pickReportMonth(rep, f.name, fallback) };
}

let booksChain = Promise.resolve();
const reloadBooks = () => { booksChain = booksChain.then(() => loadBooks(true)).then(() => { if (!location.hash || location.hash === '#home') renderHome(); }); };
const plOf = (month, key) => { const m = (books()?.months || []).find(x => x.month === month); return m ? parsePL(m.pl).v[key] || 0 : 0; };

function pickReportFiles(fallback) {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.multiple = true;
  inp.accept = '.csv,.pdf,text/csv,text/comma-separated-values,application/pdf,application/vnd.ms-excel,text/plain';
  inp.onchange = () => { if (inp.files && inp.files.length) reportFlow([...inp.files], fallback); };
  inp.click();
}

/** 「選檔案」：照片當單據讀，其他的當營收、薪資檔認 */
function takeFiles(files) {
  const all = [...files], pic = all.filter(isPhoto), rest = all.filter(f => !isPhoto(f));
  if (pic.length) addFiles(pic);
  if (rest.length) reportFlow(rest);
}

async function reportFlow(files, fallback) {
  openDlg('上傳營收、薪資', busyHtml('讀檔案中…'));
  const reps = [], bad = [];
  for (const [i, f] of files.entries()) {
    setDlg(busyHtml(`讀第 ${i + 1} 份，共 ${files.length} 份：${f.name}${/\.pdf$/i.test(f.name) ? '（PDF 要 10–30 秒）' : ''}`));
    try { reps.push(await analyzeReport(f, fallback)); } catch (e) { bad.push(`${f.name}：${errText(e)}`); }
    if (!$('#dlg').open) return;
  }
  reps.sort((a, b) => a.month.localeCompare(b.month));
  const done = [], wrote = {};
  const badHtml = bad.length ? `<ul class="warns">${bad.map(t => `<li class="bad">讀不到 ${esc(t)}</li>`).join('')}</ul>` : '';
  const finish = () => {
    if (done.length === 1 && !bad.length) { closeDlg(); toast(`${done[0]} 記好了`, 3500); return; }
    if (!done.length && !bad.length) { closeDlg(); return; }
    $('#dlg-title').textContent = '上傳營收、薪資';
    setDlg(`${badHtml}${done.length ? `<ul class="warns">${done.map(t => `<li class="ok-li">${esc(t)} 記好了</li>`).join('')}</ul>` : ''}
      <div class="actions"><button class="big-btn full" data-dlg="close">關掉</button></div>`, {});
  };
  const show = i => {
    if (i >= reps.length) { finish(); return; }
    const rep = reps[i], last = i === reps.length - 1, isRev = rep.kind === 'revenue', key = isRev ? '營業收入' : '薪資';
    $('#dlg-title').textContent = `上傳${isRev ? '營收' : '薪資'}${reps.length > 1 ? `（${i + 1}／${reps.length}）` : ''}`;
    const paint = month => {
      const auto = month === rep.month;
      const d = rep.months[month] || rep.months[rep.month] || Object.values(rep.months)[0];
      const warns = [];
      if (auto && rep.warn) warns.push(['', rep.warn]);
      if (!auto && !rep.months[month] && Object.keys(rep.months).some(isMon)) warns.push(['bad', `檔案裡沒有 ${monTxt(month)} 的資料，下面是 ${monTxt(rep.month)} 的數字`]);
      rep.warns.forEach(w => warns.push(['', w]));
      const old = wrote[month + key] ?? plOf(month, key);
      let main, opts = [];
      if (isRev) {
        if (d.net !== null) opts.push(['net', '未稅（營業淨額）', d.net]);
        if (d.gross !== null) opts.push(['gross', '含稅（營業額）', d.gross]);
        const want = store.get('revPick', 'net'), sel = opts.some(o => o[0] === want) ? want : opts[0]?.[0];
        const sep = plOf('2026.09', '營業收入'); // 會計師給的 9 月數字，從帳本讀，不寫在程式裡
        if (d.dup) warns.push(['bad', '有同一天出現兩次，金額可能重複算了']);
        if (d.days) {
          const all = Number(lastDayOf(month).slice(8));
          if (rep.months[month] && d.days < all) warns.push(['', `這份只有 ${d.days} 天（${d.from.slice(5).replace('-', '/')}～${d.to.slice(5).replace('-', '/')}），${Number(month.slice(5))} 月有 ${all} 天，還沒滿一個月`]);
        }
        main = `<p class="rv-h">要記哪一個數字？</p>
          <div class="rv-opts">${opts.map(([k, label, v]) => `<label class="rv-opt"><input type="radio" name="rv" value="${k}" ${k === sel ? 'checked' : ''}><span>${label}</span><b class="amt">${money(v)}</b></label>`).join('')}
            <label class="rv-opt"><input type="radio" name="rv" value="own" ${opts.length ? '' : 'checked'}><span>自己打</span><input class="amt" data-e="own" inputmode="decimal" placeholder="金額"></label>
          </div>
          ${opts.length === 2 ? `<p class="muted dlg-note">損益表的營業收入通常是未稅的。不確定的話，可以上傳 9 月的報表，跟會計師的${sep > 0 ? ` ${fmt(sep)} ` : '數字'}比比看。這次選的，下次會先幫你選好。</p>` : ''}
          ${d.breakdown.length ? `<table class="rv-bd">${d.breakdown.map(x => `<tr><td>${esc(x.name)}</td><td class="amt">${money(x.amount)}</td></tr>`).join('')}</table>` : ''}`;
      } else {
        const zero = d.people.filter(p => !p.amount);
        if (zero.length) warns.push(['bad', `${zero.map(p => p.name).join('、')} 沒有金額，合計沒算到`]);
        main = `<table class="rv-bd">${d.people.map(p => `<tr><td>${esc(p.name)}<small>${esc(p.type)}</small></td><td class="amt">${money(p.amount)}</td></tr>`).join('')}
            <tr class="sum"><td>合計${d.people.length ? ` ${d.people.length} 人` : ''}</td><td class="amt">${money(d.total)}</td></tr></table>
          <p class="muted dlg-note">只記「應發金額」。勞健保在首頁另外記。</p>`;
      }
      const picked = () => {
        const pick = isRev ? $('#dlg-body').querySelector('input[name=rv]:checked')?.value : '';
        return [pick, !isRev ? d.total : pick === 'own' ? num(dlgVal('own')) : opts.find(o => o[0] === pick)?.[2] ?? null];
      };
      if (old > 0) warns.push(['bad', '']); // 內容由 mark() 填
      const mark = () => { // 換選未稅、含稅時，跟帳上的數字重新比一次
        const same = sameAmt(old, picked()[1]), li = $('#dlg-body .warns')?.lastElementChild, b = $('#dlg-body').querySelector('[data-dlg=save]');
        if (old > 0) {
          li.className = same ? 'ok-li' : 'bad';
          li.textContent = same ? `${Number(month.slice(5))} 月的${key}已經是 ${money(old)}，一樣，不用再寫` : `${Number(month.slice(5))} 月的${key}現在是 ${money(old)}，寫入會蓋掉`;
        }
        b.textContent = same ? (last ? '不用寫，關掉' : '不用寫，看下一份') : `寫入${key}`;
        $('#dlg-body').querySelector('[data-dlg=skip]').hidden = same;
        b.classList.toggle('full', same);
      };
      setDlg(`<p class="muted dlg-note rp-file">${esc(rep.file.name)}</p>
        <div class="f grid2"><label class="full">月份${auto && rep.why ? `<small class="rp-why">${esc(rep.why)}</small>` : ''}<input type="month" data-e="month" value="${esc(month.replace('.', '-'))}"></label></div>
        ${warns.length ? `<ul class="warns">${warns.map(([c, t]) => `<li class="${c}">${esc(t)}</li>`).join('')}</ul>` : ''}
        ${main}
        <div class="actions"><button class="big-btn ok-btn" data-dlg="save">寫入${key}</button><button class="big-btn" data-dlg="skip">${reps.length > 1 ? '跳過這份' : '取消'}</button></div>`, {
        input: e => { if (e.target.dataset.e === 'own') { const r = $('#dlg-body').querySelector('input[name=rv][value=own]'); if (r) r.checked = true; mark(); } },
        change: e => {
          if (e.target.dataset.e === 'month') { const m2 = e.target.value.replace('-', '.'); if (isMon(m2)) paint(m2); return; }
          if (e.target.dataset.e === 'own') { const r = $('#dlg-body').querySelector('input[name=rv][value=own]'); if (r) r.checked = true; }
          mark();
        },
        skip: () => show(i + 1),
        save: async btn => {
          const m2 = dlgVal('month').replace('-', '.');
          const [pick, amount] = picked();
          if (m2 === month && sameAmt(old, amount)) { show(i + 1); return; }
          if (!isMon(m2) || amount === null) { toast('月份和金額都要有'); return; }
          btn.disabled = true; btn.textContent = '寫入中…';
          try {
            if (isRev) {
              const note = ['POS 營收報表' + (d.from ? `（${d.from}～${d.to || ''}）` : ''), d.gross !== null ? '含稅 ' + fmt(d.gross) : '', d.net !== null ? '未稅 ' + fmt(d.net) : '',
                ...d.breakdown.map(x => `${x.name} ${fmt(x.amount)}`)].filter(Boolean).join('\n');
              await callSheet({ action: 'revenue', month: m2, amount, note, file: { data: await blobToB64(rep.file), name: rep.file.name, type: rep.pdf ? 'pdf' : 'csv' } });
              if (pick !== 'own') store.set('revPick', pick);
            } else await callSheet({ action: 'salaryFile', month: m2, amount, name: rep.file.name, people: d.people.map(p => ({ name: p.name, amount: p.amount || 0 })) });
          } catch (e) { btn.disabled = false; btn.textContent = `寫入${key}`; toast('沒寫進去：' + e.message, 4000); return; }
          wrote[m2 + key] = amount;
          done.push(`${Number(m2.slice(5))} 月${key} ${money(amount)}`);
          reloadBooks();
          if (!$('#dlg').open) return;
          if (!last) toast(done[done.length - 1] + ' 記好了，看下一份');
          show(i + 1);
        },
      });
      mark();
    };
    paint(rep.month);
  };
  show(0);
}

// ───────── 薪資：從打卡系統帶入（沒給月份就自動挑最近一個算好的月份） ─────────
async function salaryFlow(month) {
  openDlg(month ? `帶入 ${Number(month.slice(5))} 月薪資` : '帶入薪資', busyHtml('讀取打卡系統的月結…'));
  let j;
  const miss = month ? '' : missingMonths('薪資').pop() || ''; // 沒指定月份：先開還沒記的那個月
  try {
    j = await callSheet({ action: 'salary', month: month || miss });
    if (miss && j.connected && !j.people.length) j = await callSheet({ action: 'salary', month: '' }); // 打卡沒有那個月 → 最近算好的月份
  }
  catch (e) { setDlg(`<p class="bad">${esc(e.message)}</p><div class="actions"><button class="big-btn full" data-dlg="close">關掉</button></div>`); return; }
  if (!$('#dlg').open) return;
  if (!j.connected) {
    setDlg(`${j.error ? `<ul class="warns"><li class="bad">${esc(j.error)}</li></ul>` : ''}
      <p>還沒連到打卡系統。把打卡系統的 Google 試算表網址貼在下面就好，只要貼一次。</p>
      <p class="muted dlg-note">打卡和記帳要在同一個 Google 帳號；不同帳號的話，要先把打卡的試算表「共用」給記帳的帳號（檢視者就可以）。</p>
      <div class="f"><label>打卡系統試算表的網址<input data-e="link" placeholder="https://docs.google.com/spreadsheets/d/…"></label></div>
      <div class="actions"><button class="big-btn ok-btn" data-dlg="link">連線</button><button class="big-btn" data-dlg="close">取消</button></div>`, {
      link: async btn => {
        const link = dlgVal('link').trim();
        if (!/spreadsheets\/d\//.test(link)) { toast('要貼 Google 試算表的網址'); return; }
        btn.disabled = true; btn.textContent = '連線中…';
        try { await callSheet({ action: 'salary', month: month || '', link }); salaryFlow(month); }
        catch (e) { btn.disabled = false; btn.textContent = '連線'; toast(e.message, 4000); }
      },
    });
    return;
  }
  const mon = j.month || month;
  if (!mon) { setDlg('<p>打卡系統還沒有任何月結（每個月 1 號才會算上個月）。</p><div class="actions"><button class="big-btn full" data-dlg="close">關掉</button></div>'); return; }
  $('#dlg-title').textContent = `帶入 ${Number(mon.slice(5))} 月薪資`;
  const list = [...new Set([...(j.months || []), mon])].sort().reverse();
  const picker = `<div class="f"><label>月份<small class="rp-why">點這裡可以換月份</small><select data-e="month">${list.map(m => `<option value="${esc(m)}" ${m === mon ? 'selected' : ''}>${esc(monTxt(m))}${plOf(m, '薪資') > 0 ? '（記過了）' : '（還沒記）'}</option>`).join('')}</select></label></div>`;
  const change = e => { if (e.target.dataset.e === 'month') salaryFlow(e.target.value); };
  if (!j.people.length) {
    setDlg(`${picker}<p>打卡系統還沒有 ${Number(mon.slice(5))} 月的月結（每個月 1 號才會算上個月）。</p><div class="actions"><button class="big-btn full" data-dlg="close">關掉</button></div>`, { change });
    return;
  }
  const oldSal = plOf(mon, '薪資'), same = sameAmt(oldSal, j.total), next = same && list.find(m => m !== mon && !(plOf(m, '薪資') > 0) && missingMonths('薪資').includes(m)), zero = j.people.filter(p => !p.amount);
  setDlg(`${picker}<table class="rv-bd">${j.people.map(p => `<tr><td>${esc(p.name)}<small>${esc(p.type)}</small></td><td class="amt">${money(p.amount)}</td></tr>`).join('')}
      <tr class="sum"><td>合計 ${j.people.length} 人</td><td class="amt">${money(j.total)}</td></tr></table>
    <ul class="warns">
      ${zero.length ? `<li class="bad">${esc(zero.map(p => p.name).join('、'))} 沒有金額，合計沒算到</li>` : ''}
      ${mon >= ymOf(new Date()) ? '<li>這個月還沒過完，數字還會變</li>' : ''}
      ${j.approved ? `<li class="ok-li">老闆已經確認（${esc(j.approved.by)} ${esc(j.approved.at)}）</li>` : '<li>老闆還沒確認這個月的薪資，數字之後可能會改</li>'}
      ${same ? `<li class="ok-li">${Number(mon.slice(5))} 月薪資已經記好了，金額一樣，不用再寫</li>` : oldSal > 0 ? `<li class="bad">損益表的薪資現在是 ${money(oldSal)}，寫入會蓋掉</li>` : ''}
    </ul>
    <p class="muted dlg-note">只帶入「應發金額」。勞健保在首頁另外記。</p>
    <div class="actions">${next ? `<button class="big-btn ok-btn" data-dlg="next">換記 ${Number(next.slice(5))} 月</button><button class="big-btn" data-dlg="close">關掉</button>` : same ? '<button class="big-btn ok-btn full" data-dlg="close">關掉</button>' : `<button class="big-btn ok-btn" data-dlg="save">寫入薪資 ${money(j.total)}</button><button class="big-btn" data-dlg="close">取消</button>`}</div>`, {
    change,
    next: () => salaryFlow(next),
    save: async btn => {
      btn.disabled = true; btn.textContent = '寫入中…';
      try {
        await callSheet({ action: 'salary', month: mon, write: true });
        closeDlg(); toast(`${Number(mon.slice(5))} 月薪資記好了：${money(j.total)}`, 3500);
        reloadBooks();
      } catch (e) { btn.disabled = false; btn.textContent = `寫入薪資 ${money(j.total)}`; toast('沒寫進去：' + e.message, 4000); }
    },
  });
}

// ───────── 勞健保：打繳款單上的金額 ─────────
const sameAmt = (a, b) => a > 0 && b !== null && Math.abs(a - b) < 1; // 帳上已經是這個數字，不用再寫
const INS = '勞健保（公司負擔）';
const INS_PARTS = [['labor', '勞保'], ['health', '健保'], ['pension', '勞退'], ['self', '員工自己付的']];
/** 那個月記了多少：手打的、拍單據的分開 */
function insNow(month) {
  const m = (books()?.months || []).find(x => x.month === month);
  const row = m && (m.pl || []).find(x => x[1] === INS), ss = m ? m.slips.filter(s => s.category === INS) : [];
  const adds = !row || (row[3] !== null && row[3] !== undefined); // 舊月份只放一個數字，不加單據
  return { typed: row ? Number(adds ? row[3] : row[2]) || 0 : 0, slips: adds ? ss.reduce((a, s) => a + s.amount, 0) : 0, n: adds ? ss.length : 0 };
}

function insuranceFlow(month) {
  month = month || missingMonths(INS).pop() || prevMonth();
  const last = store.get('insLast', null);
  const field = ([k, t]) => `<label>${t}${k === 'self' ? '<small class="in-l">從薪水扣掉的</small>' : ''}<input data-e="${k}" inputmode="numeric" autocomplete="off" placeholder="0"></label>`;
  const read = () => Object.fromEntries(INS_PARTS.map(([k]) => [k, num(dlgVal(k)) || 0]));
  const sum = p => p.labor + p.health + p.pension - p.self;
  const paint = () => {
    const m = dlgVal('month').replace('-', '.'), p = read(), t = sum(p), any = INS_PARTS.some(([k]) => p[k]);
    const now = isMon(m) ? insNow(m) : { typed: 0, slips: 0, n: 0 }, w = [];
    if (t < 0) w.push(['bad', '員工自己付的比繳款單還多，請看一下有沒有打反']);
    const same = sameAmt(now.typed, t);
    if (now.typed > 0) w.push(same ? ['ok-li', `${Number(m.slice(5))} 月的勞健保已經是 ${money(now.typed)}，一樣，不用再寫`] : ['bad', `${Number(m.slice(5))} 月的勞健保現在是 ${money(now.typed)}，寫入會蓋掉`]);
    if (now.n) w.push(['', `這個月拍過 ${now.n} 張勞健保的單據，共 ${money(now.slips)}。這裡打的會再加上去，同一筆不要算兩次`]);
    $('#ins-sum').textContent = money(Math.max(0, t));
    $('#ins-warn').innerHTML = w.map(([c, x]) => `<li class="${c}">${esc(x)}</li>`).join('');
    $('#ins-again')?.toggleAttribute('hidden', any);
    const b = $('#dlg-body').querySelector('[data-dlg=save]');
    b.disabled = !(t > 0) || !isMon(m) || same;
    b.textContent = same ? '不用再寫' : t > 0 ? `寫入勞健保 ${money(t)}` : '寫入勞健保';
  };
  openDlg('記勞健保', `<div class="f grid2">
      <label class="full">哪個月的保費<input type="month" data-e="month" value="${month.replace('.', '-')}"></label>
      ${INS_PARTS.map(field).join('')}
    </div>
    ${last ? `<button class="small-btn full-btn" id="ins-again" data-dlg="again">跟上次一樣（公司負擔 ${money(sum(last))}）</button>` : ''}
    <p class="ins-total"><span>公司負擔</span><b class="amt" id="ins-sum">$0</b></p>
    <ul class="warns" id="ins-warn"></ul>
    <p class="muted dlg-note">照三張繳款單的總額打。單子上包含員工自己付的那份，薪資已經算過了，所以要扣掉。</p>
    <div class="actions"><button class="big-btn ok-btn" data-dlg="save" disabled>寫入勞健保</button><button class="big-btn" data-dlg="close">取消</button></div>`, {
    input: paint, change: paint,
    again: () => { INS_PARTS.forEach(([k]) => { $(`#dlg-body [data-e=${k}]`).value = last[k] || ''; }); paint(); },
    save: async btn => {
      const m = dlgVal('month').replace('-', '.'), p = read(), t = sum(p);
      btn.disabled = true; btn.textContent = '寫入中…';
      try {
        await callSheet({ action: 'insurance', month: m, amount: t, parts: INS_PARTS.map(([k, name]) => ({ name, amount: k === 'self' ? -p[k] : p[k] })) });
        store.set('insLast', p);
        closeDlg(); toast(`${Number(m.slice(5))} 月勞健保記好了：${money(t)}`, 3500);
        reloadBooks();
      } catch (e) { paint(); toast('沒寫進去：' + e.message, 4000); }
    },
  });
  paint();
}

// ───────── 匯出給會計 ─────────
function exportFlow(month) {
  openDlg(`匯出 ${Number(month.slice(5))} 月給會計`, `<p>會在雲端硬碟「單據照片／${esc(month)}」資料夾裡放好：</p>
    <ul class="dlg-steps"><li>這個月的損益和單據（PDF）</li><li>單據清單（Excel 打得開的 CSV）</li><li>原本就在裡面的每一張單據照片</li></ul>
    <p class="muted dlg-note">再按一次會換成最新的版本。</p>
    <div class="actions"><button class="big-btn ok-btn" data-dlg="go">開始匯出</button><button class="big-btn" data-dlg="close">取消</button></div>`, {
    go: async () => {
      setDlg(busyHtml('匯出中，大約 10–40 秒…'));
      try {
        const j = await callSheet({ action: 'export', month });
        setDlg(`<p class="good"><b>匯出好了</b>：${j.slips} 張單據、${j.photos} 張照片</p>
          <div class="ex-links">
            <a class="big-btn primary" href="${esc(j.folder)}" target="_blank" rel="noopener">打開資料夾</a>
            <a class="big-btn" href="${esc(j.pdf)}" target="_blank" rel="noopener">看 PDF</a>
            <a class="big-btn" href="${esc(j.csv)}" target="_blank" rel="noopener">看單據清單</a>
          </div>
          <p class="muted dlg-note">要給會計：在雲端硬碟對這個資料夾按「共用」加入會計的 Email；或對資料夾按「下載」，會打包成一個壓縮檔，再傳給會計。</p>
          <div class="actions"><button class="big-btn full" data-dlg="close">關掉</button></div>`);
      } catch (e) { setDlg(`<p class="bad">沒匯出：${esc(e.message)}</p><div class="actions"><button class="big-btn full" data-dlg="close">關掉</button></div>`); }
    },
  });
}

// ───────── 設定 ─────────
function renderSettings() {
  const c = cfg();
  $('#set-key').value = c.key; $('#set-url').value = c.url; $('#set-token').value = c.token; $('#set-model').value = c.model;
  $('#ver').textContent = VER;
  const cost = store.get('cost', {});
  const rows = Object.entries(cost).sort().reverse().slice(0, 12);
  $('#cost-box').innerHTML = rows.length
    ? '<b>讀單據花費（估計，只算這支手機）</b><br>' + rows.map(([m, v]) => `${m}　${v.n} 次　約 NT$${Math.round(v.usd * USD_TWD)}`).join('<br>')
    : '';
}

async function saveSettings() {
  const c = {
    key: $('#set-key').value.trim(), url: $('#set-url').value.trim(),
    token: $('#set-token').value.trim(), model: $('#set-model').value,
  };
  store.set('cfg', c);
  const msg = $('#set-msg');
  msg.className = 'msg'; msg.textContent = '測試中…';
  const out = [];
  let good = true;
  if (!c.key) { out.push('⚠ 還沒填 Claude 金鑰'); good = false; }
  else if (c.key !== 'demo') {
    try { await client().models.retrieve(c.model); out.push('✅ Claude 金鑰可以用'); }
    catch (e) { out.push('❌ ' + errText(e)); good = false; }
  } else out.push('🧪 示範模式（不會真的讀）');
  const j = await ping(true);
  if (j) out.push(`✅ 試算表連上了：${j.name}`); else { out.push('❌ ' + $('#conn-status').textContent.replace(/^⚠ /, '')); good = false; }
  msg.className = 'msg ' + (good ? 'ok' : 'bad');
  msg.innerHTML = out.map(esc).join('<br>');
}

// 示範帳本：數字都是假的，只用來看畫面
const MOCK_ROWS = [
  ['營業收入', ['營業收入']],
  ['營業成本（食材進貨）', [...FOOD_CATS, '還沒拍單據的部分'], '營業成本合計'],
  ['人事', ['薪資', '勞健保（公司負擔）'], '人事合計'],
  ['租金', ['租金'], '租金合計'],
  ['水電瓦斯', ['水電瓦斯'], '水電瓦斯合計'],
  ['平台與刷卡手續費', ['平台與刷卡手續費'], '手續費合計'],
  ['行銷', ['行銷廣告'], '行銷合計'],
  ['營運雜支', ['清潔衛生', '耗材用品', '餐具', '修繕', '網路資訊'], '營運雜支合計'],
  ['設備', ['生財設備', '設備折舊'], '設備合計'],
];
const NOT_FED = ['營業收入', '還沒拍單據的部分', '薪資', '設備折舊'];
function mockPL(val, man, old, extra) {
  const pl = [], v = { ...val }, exp = [];
  for (const [head, items0, total] of MOCK_ROWS) {
    const food = head === '營業成本（食材進貨）';
    const add = food || head === '營運雜支' ? (extra || []).filter(c => (c.group === '食材') === food).map(c => c.name) : [];
    const items = items0.concat(add);
    pl.push([head, '', null, null]);
    items.forEach(n => pl.push(['', n, v[n] ?? 0, NOT_FED.includes(n) || (old && !food) ? null : (man[n] || 0)]));
    if (total) {
      v[total] = items.reduce((a, n) => a + (v[n] || 0), 0);
      pl.push(['', total, v[total], null]);
      if (total === '營業成本合計') { v['毛利'] = (v['營業收入'] || 0) - v[total]; pl.push(['', '毛利', v['毛利'], null]); }
      else exp.push(v[total]);
    }
  }
  v['營業費用合計'] = exp.reduce((a, b) => a + b, 0);
  v['營業利益'] = v['毛利'] - v['營業費用合計'];
  const r = v['營業收入'] || 0, d = x => r ? x / r : 0;
  pl.push(['', '營業費用合計', v['營業費用合計'], null], ['', '營業利益', v['營業利益'], null], ['重要比例', '', null, null],
    ['', '食材成本率', d(v['營業成本合計']), null], ['', '人事成本率', d(v['人事合計']), null],
    ['', '主要成本率（食材＋人事）', d(v['營業成本合計'] + v['人事合計']), null], ['', '租金率', d(v['租金合計']), null], ['', '營業利益率', d(v['營業利益']), null]);
  return pl;
}
const MOCK_FIXED = { 租金: 44000, 行銷廣告: 12000, 清潔衛生: 5000, 設備折舊: 200 };
// ───────── 示範模式（金鑰填 demo、網址填 demo 就能先試畫面） ─────────
async function mockRead(it) {
  await new Promise(r => setTimeout(r, 1200 + Math.random() * 1500));
  const n = Math.floor(Math.random() * 9000) + 1000;
  const base = { period_from: null, period_to: null, statement_lines: [], uncertain: [], handwritten: '', subtotal: null, tax: 0, tax_included: true };
  if (it && /stmt|對帳/i.test(it.name || '')) {
    return { ...base, doc_type: '對帳單', vendor: '範例海產行', vendor_full_name: '範例海產行有限公司', date: '2026-11-01', doc_no: null, items: [],
      total: 41100, category: '海鮮', period_from: '2026-10-01', period_to: '2026-10-31',
      statement_lines: [{ date: '2026-10-03', doc_no: 'D1000', amount: 18600 }, { date: '2026-10-18', doc_no: 'D1003', amount: 21300 }, { date: '2026-10-25', doc_no: 'D1090', amount: 1200 }] };
  }
  if (it && /bill|水費/i.test(it.name || '')) {
    return { ...base, doc_type: '繳費單', vendor: '範例自來水', vendor_full_name: '範例自來水公司', date: new Date().toISOString().slice(0, 10), doc_no: null,
      items: [{ name: '基本費', qty: null, unit: null, unit_price: null, amount: 252 }, { name: '用水費', qty: 160, unit: '度', unit_price: null, amount: 1100 }],
      total: 1352, category: '水電瓦斯' };
  }
  return {
    ...base, doc_type: '銷貨單', vendor: '範例商行', vendor_full_name: '範例商行股份有限公司', date: new Date().toISOString().slice(0, 10),
    doc_no: 'DEMO' + n, items: [
      { name: '礦泉水 1480ml', qty: 1, unit: '箱', unit_price: 170, amount: 170 },
      { name: '啤酒 610ml/12入', qty: 1, unit: '箱', unit_price: 890, amount: 890 },
      { name: '空桶', qty: 1, unit: '桶', unit_price: 0, amount: 0 },
    ], subtotal: 1060, total: 1060,
    handwritten: it && it.hint ? '（示範）照你的提醒讀：' + it.hint : '空瓶退 10 個×2 元＝20 元，總計沒扣', category: '酒水飲料',
  };
}
async function mockReport(name) {
  await new Promise(r => setTimeout(r, 1200));
  const f = nameMonth(name), month = f ? (f.y ? `${f.y}.${pad2(f.m)}` : guessYear(f.m)) : prevMonth();
  return { kind: 'revenue', month, period_from: month.replace('.', '-') + '-01', period_to: lastDayOf(month), gross_sales: 537600, net_sales: 512000, tax: 25600,
    breakdown: [{ name: '現金', amount: 301200 }, { name: '信用卡', amount: 160400 }, { name: 'Ubereats', amount: 76000 }], people: [], salary_total: null, uncertain: [] };
}
const MOCK_SLIPS = [
  ['2026-10-03', '範例海產行', '海鮮', 18600, '• 白蝦 2 公斤　$1,400\n• 透抽 3 公斤　$2,100\n• 鮭魚切片 5 公斤　$15,100\n總計 $18,600（含稅）'],
  ['2026-10-05', '範例商號', '肉菜乾貨', 12350, '• 梅花豬 8 公斤　$4,800\n• 高麗菜 6 顆　$540\n• 醬油 6 瓶　$1,080\n• 雜菜一批　$5,930\n總計 $12,350（含稅）'],
  ['2026-10-12', '範例酒商', '酒水飲料', 12400, '• 啤酒 610ml/12入 8 箱　$7,120\n• 生啤酒 19 公升 2 桶　$5,000\n• 空桶 2 桶　$0\n總計 $12,400（含稅）\n⚠ 手寫：空瓶退 10 個×2 元＝20 元，總計沒扣'],
  ['2026-10-18', '範例海產行', '海鮮', 21300, '• 鯖魚 6 公斤　$3,300\n• 生蠔 4 公斤　$6,000\n• 鮭魚切片 4 公斤　$12,000\n總計 $21,300（含稅）'],
  ['2026-10-20', '範例自來水', '水電瓦斯', 1462, '• 基本費　$252\n• 用水費 166 度　$1,127\n• 水源保育費　$83\n總計 $1,462'],
  ['2026-10-22', '範例電力', '水電瓦斯', 38200, '• 電費 9 月–10 月　$38,200\n總計 $38,200'],
  ['2026-11-02', '範例海產行', '海鮮', 19800, '• 白蝦 3 公斤　$2,100\n• 鮭魚切片 6 公斤　$17,700\n總計 $19,800（含稅）'],
  ['2026-11-06', '範例商號', '肉菜乾貨', 10900, '• 雞腿排 10 片　$4,400\n• 青蔥 2 公斤　$360\n• 雜貨一批　$6,140\n總計 $10,900（含稅）'],
];
const mockDb = () => {
  const m = store.get('mockSheet', { recorded: [], vendors: [], cats: [] });
  if (!m.seeded) {
    m.recorded = MOCK_SLIPS.map(([date, vendor, category, amount, items], i) => ({ month: date.slice(0, 7).replace('-', '.'), date: date.replace(/-/g, '/'), vendor,
      no: 'D' + (1000 + i), category, amount: String(amount), notes: /手寫/.test(items) ? '⚠ 空瓶退 20 元' : '', items, photo: 'https://drive.google.com/file/d/demo-photo-' + i }))
      .concat(m.recorded || []);
    m.seeded = 1; m.stmts = {}; m.rev = {}; m.sal = {};
  }
  return m;
};
/** 示範資料裡某個月、某一列 → recorded 的第幾筆 */
function mockFind(m, month, row) {
  let k = 0;
  for (let i = 0; i < m.recorded.length; i++) {
    if (m.recorded[i].month !== month) continue;
    if (100 + k === Number(row)) return i;
    k++;
  }
  return -1;
}
async function mockSheet(body) {
  await new Promise(r => setTimeout(r, 600));
  const m = mockDb();
  m.cats = m.cats || [];
  const catGroups = DEFAULT_CATS.map(c => ({ name: c, group: FOOD_CATS.includes(c) ? '食材' : '費用' })).concat(m.cats);
  const done = x => { store.set('mockSheet', m); return x; };
  if (body.action === 'ping') return done({ ok: true, name: '示範試算表', vendors: m.vendors, categories: catGroups.map(c => c.name), catGroups, recorded: m.recorded });
  if (body.action === 'write') {
    const results = body.slips.map(s => {
      if (m.recorded.some(r => r.vendor === s.vendor && ((s.no && noKey(r.no) === noKey(s.no)) || (s.hash && r.hash === s.hash)))) return { id: s.id, ok: true, skipped: true };
      if (!catGroups.some(c => c.name === s.category)) { const c = { name: s.category, group: s.categoryGroup || '費用' }; m.cats.push(c); catGroups.push(c); }
      m.recorded.push({ month: s.month, vendor: s.vendor, no: s.no, amount: String(s.amount), hash: s.hash || '',
        date: s.date, category: s.category, notes: s.notes, items: s.itemsText, photo: 'https://drive.google.com/file/d/demo-new' });
      if (!m.vendors.some(v => v.name === s.vendor)) m.vendors.push({ name: s.vendor, category: s.category, alias: s.vendorFullName });
      return { id: s.id, ok: true };
    });
    return done({ ok: true, results });
  }
  if (body.action === 'books') return done(mockBooks(m));
  if (body.action === 'update' || body.action === 'delete') {
    const i = mockFind(m, body.old.month, body.old.row);
    if (i < 0) return { ok: false, error: '找不到這張單（可能剛被改過），請按「重新整理」再試一次' };
    if (body.action === 'delete') m.recorded.splice(i, 1);
    else {
      const s = body.slip, r = m.recorded[i];
      const moved = s.month !== r.month;
      Object.assign(r, { month: s.month, date: s.date, vendor: s.vendor, no: s.no, category: s.category, amount: String(s.amount), notes: s.notes, items: s.itemsText });
      if (moved) { m.recorded.splice(i, 1); m.recorded.push(r); }
    }
    return done({ ok: true });
  }
  if (body.action === 'statement') { m.stmts[body.month + '|' + body.vendor] = body.amount; return done({ ok: true }); }
  if (body.action === 'revenue') { m.rev[body.month] = body.amount; return done({ ok: true }); }
  if (body.action === 'salaryFile') { m.sal[body.month] = body.amount; return done({ ok: true }); }
  if (body.action === 'insurance') { (m.ins = m.ins || {})[body.month] = body.amount; return done({ ok: true }); }
  if (body.action === 'photo') return { ok: true, mime: 'image/jpeg', data: '' };
  if (body.action === 'salary') {
    if (body.link) m.salaryLink = body.link;
    if (!m.salaryLink) return done({ ok: true, connected: false });
    const people = [{ name: '範例甲', type: '月薪', amount: 36000 }, { name: '範例乙', type: '月薪', amount: 33000 }, { name: '範例丙', type: '時薪', amount: 18450 }];
    const total = people.reduce((a, p) => a + p.amount, 0);
    const month = body.month || prevMonth();
    if (body.write) m.sal[month] = total;
    return done({ ok: true, connected: true, month, months: [prevMonth()], people, total, approved: month < ymOf(new Date()) ? { by: '老闆', at: '12/03 10:00' } : null, written: !!body.write });
  }
  if (body.action === 'export') return { ok: true, folder: '#', pdf: '#', csv: '#', photos: 6, slips: m.recorded.filter(r => r.month === body.month).length };
  return { ok: false, error: '不認得的動作：' + body.action };
}
function mockBooks(db) {
  const pos = {};
  const slips = (db.recorded || []).map(r => {
    pos[r.month] = (pos[r.month] || 0) + 1;
    return { row: 99 + pos[r.month], date: r.date || '', vendor: r.vendor, no: r.no, category: r.category || '其他食材', amount: Number(r.amount) || 0,
      notes: r.notes || '', items: r.items || '', photo: r.photo || '', hash: r.hash || '', month: r.month };
  });
  const now = new Date(), thisM = ymOf(now);
  const base = {
    '2026.09': { 營業收入: 498000, 薪資: 172000, 水電瓦斯: 39200, 平台與刷卡手續費: 9200, 行銷廣告: 21000, 耗材用品: 2600 },
    '2026.10': { 營業收入: 512000, 薪資: 176000, 平台與刷卡手續費: 9800, 行銷廣告: 20000, 耗材用品: 3100, 修繕: 1800, 其他食材: 98000 },
    '2026.11': { 營業收入: 0, 薪資: 0 },
  };
  if (!base[thisM]) base[thisM] = { 營業收入: 0 };
  Object.entries(db.rev || {}).forEach(([k, v]) => { (base[k] = base[k] || {}).營業收入 = v; });
  Object.entries(db.sal || {}).forEach(([k, v]) => { (base[k] = base[k] || {}).薪資 = v; });
  Object.entries(db.ins || {}).forEach(([k, v]) => { (base[k] = base[k] || {})[INS] = v; });
  const months0 = Object.keys(base).sort();
  const seen = {};
  slips.forEach(s => { (seen[s.vendor] = seen[s.vendor] || new Set()).add(s.month); });
  const fixed = Object.keys(seen).filter(v => seen[v].size >= 2);
  const months = months0.map(month => {
    const old = month <= '2026.09';
    const val = { ...MOCK_FIXED, ...base[month] };
    const man = old ? {} : { ...MOCK_FIXED, ...base[month] };
    delete man['營業收入']; delete man['薪資'];
    const own = slips.filter(s => s.month === month);
    if (old) val['還沒拍單據的部分'] = 171000;
    own.forEach(s => { if (!old || isFood(s.category)) val[s.category] = (val[s.category] || 0) + s.amount; });
    const byV = {};
    fixed.forEach(n => { byV[n] = { name: n, category: (slips.find(s => s.vendor === n) || {}).category || '', count: 0, amount: 0, statement: null, diff: null, status: '等對帳單', fixed: true }; });
    own.forEach(s => { const x = byV[s.vendor] ||= { name: s.vendor, category: s.category, count: 0, amount: 0, statement: null, diff: null, status: '等對帳單', fixed: false }; x.count++; x.amount += s.amount; });
    Object.values(byV).forEach(x => {
      const st = (db.stmts || {})[month + '|' + x.name];
      if (st !== undefined) Object.assign(x, { statement: st, diff: st - x.amount, status: Math.abs(st - x.amount) < 1 ? '✅ 對上了' : '⚠ 金額不同' });
    });
    return { month, pl: mockPL(val, man, old, db.cats), vendors: Object.values(byV), slips: own };
  });
  return { ok: true, name: '示範小館', at: new Date().toISOString(), months };
}

// ───────── 開始 ─────────
async function boot() {
  document.body.classList.add('hello'); setTimeout(() => document.body.classList.remove('hello'), 1800); // 開 App 時魚骨一根一根長出來
  $('#btn-back').onclick = () => go(lastMain);
  $('#bk-tabs').onclick = e => {
    const t = e.target.closest('[data-tab]');
    if (!t || !BK_TABS.includes(t.dataset.tab)) return;
    const d = BK_TABS.indexOf(t.dataset.tab) - BK_TABS.indexOf(bk.tab);
    bk.tab = t.dataset.tab; store.set('bkTab', bk.tab); renderBooks();
    if (d) slideIn($('#bk-body'), d > 0 ? 24 : -24);
  };
  const step = d => {
    const ms = (books()?.months || []).map(m => m.month).sort();
    const i = ms.indexOf(pickMonth()) + d;
    if (i < 0 || i >= ms.length) return;
    bk.month = ms[i]; store.set('bkMonth', bk.month); renderBooks();
    slideIn($('#bk-body'), d * 24); slideIn($('#bk-month'), d * 12);
  };
  $('#bk-prev').onclick = () => step(-1);
  $('#bk-next').onclick = () => step(1);
  $('#bk-refresh').onclick = () => loadBooks(true);
  $('#bk-body').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    const mon = bk.month;
    if (b.hasAttribute('data-slip-edit')) { e.preventDefault(); editSlip(b.dataset.m, b.dataset.row); return; }
    if (b.hasAttribute('data-slip-del')) { e.preventDefault(); deleteSlip(b.dataset.m, b.dataset.row); return; }
    if (b.dataset.tool === 'revenue') pickReportFiles(mon);
    if (b.dataset.tool === 'salary') salaryFlow(mon);
    if (b.dataset.tool === 'insurance') insuranceFlow(mon);
    if (b.dataset.tool === 'export') exportFlow(mon);
    if (b.dataset.rr) { const m = (books()?.months || []).find(x => x.month === mon); if (m) rereadMonth(m, b.dataset.rr === 'flagged'); }
  });
  $('#bk-body').addEventListener('input', e => {
    if (e.target.id !== 'bk-q') return;
    bk.q = e.target.value;
    clearTimeout(bk._qt); bk._qt = setTimeout(renderSearchResults, 150);
  });
  $('#dlg').addEventListener('click', e => {
    const b = e.target.closest('[data-dlg]');
    if (!b) return;
    const act = b.dataset.dlg;
    if (act === 'close') { closeDlg(); return; }
    if (dlgHandlers[act]) dlgHandlers[act](b);
  });
  $('#dlg').addEventListener('input', e => { if (dlgHandlers.input) dlgHandlers.input(e); });
  $('#dlg').addEventListener('change', e => { if (dlgHandlers.change) dlgHandlers.change(e); });
  // 有網路了：等網路的單據接著讀、排隊的接著寫
  window.addEventListener('online', () => {
    let n = 0;
    for (const it of items.values()) if (it.status === 'waiting') { it.status = 'reading'; readQueue.push(it.id); n++; refresh(it); }
    if (n) { toast(`有網路了，接著讀 ${n} 張`); pumpReads(); }
    if (store.get('writeQueued', false) && confirmed().length) doWrite(true);
  });
  $('#btn-settings').onclick = () => go('settings');
  $('#card-review').onclick = () => go('review');
  $('#card-write').onclick = () => go('write');
  $('#btn-report').onclick = () => pickReportFiles();
  $('#btn-salary').onclick = () => salaryFlow();
  $('#btn-insurance').onclick = () => insuranceFlow();
  $('#month-box').onclick = () => { bk.month = ymOf(new Date()); store.set('bkMonth', bk.month); bk.tab = 'slips'; store.set('bkTab', bk.tab); go('books'); };
  $('#btn-do-write').onclick = () => doWrite(false);
  $('#btn-save').onclick = saveSettings;
  $('#btn-clear-written').onclick = () => { if (confirm('清掉手機上「最近寫入」的紀錄？（試算表不受影響）')) { store.set('history', []); toast('清掉了'); } };
  for (const id of ['#in-camera', '#in-album']) {
    $(id).onchange = e => { addFiles(e.target.files); e.target.value = ''; };
  }
  $('#in-file').onchange = e => { takeFiles(e.target.files); e.target.value = ''; };
  $('#in-hint').value = store.get('hintDraft', '');
  const growHint = () => { const t = $('#in-hint'); if (CSS.supports('field-sizing', 'content')) return; t.style.height = 'auto'; t.style.height = t.scrollHeight + 2 + 'px'; };
  if (store.get('hintDraft', '')) requestAnimationFrame(growHint);
  $('#in-hint').oninput = e => { growHint(); store.set('hintDraft', e.target.value); }; // 開相機時頁面可能重載，打的字先存著
  const slides = $('#slides');
  slides.addEventListener('input', onEdit);
  slides.addEventListener('change', onEdit);
  slides.addEventListener('click', e => {
    if (e.target.classList.contains('photo')) { $('#viewer-img').src = e.target.src; $('#viewer').hidden = false; return; }
    onAct(e);
  });
  slides.addEventListener('scroll', () => { clearTimeout(slides._t); slides._t = setTimeout(updatePager, 80); });
  $('#viewer-close').onclick = () => { $('#viewer').hidden = true; };
  window.addEventListener('hashchange', route);

  try {
    for (const it of await dbAll()) {
      items.set(it.id, it);
      if (it.data && OLD_CAT[it.data.category]) { it.data.category = OLD_CAT[it.data.category]; save(it); } // 合併前讀的單
      if (it.status === 'reading' || (it.status === 'waiting' && navigator.onLine)) { it.status = 'reading'; readQueue.push(it.id); } // 上次沒讀完的接著讀
    }
  } catch (e) { toast('讀不到手機裡的暫存：' + e.message); }
  route();
  pumpReads();
  if (cfg().url) {
    ping(true).then(() => {
      if (store.get('writeQueued', false) && confirmed().length && navigator.onLine) doWrite(true);
      loadBooks().then(() => { if (!location.hash || location.hash === '#home') renderHome(); }); // 首頁的提醒要用
    });
  } else connStatus('還沒設定，請按右上角齒輪', 'bad');
  $('#ver-home').textContent = `版本 ${VER}`;
  if ('serviceWorker' in navigator && location.protocol === 'https:') autoUpdate();
}

// ───────── 自動更新：背景抓好新版就換上；手上有事的話先跳一條「有新版」讓人自己按 ─────────
function autoUpdate() {
  const sw = navigator.serviceWorker;
  let had = !!sw.controller, touched = false, ready = false, busyAdd = false;
  const atHome = () => ['', '#home', '#books'].includes(location.hash);
  const free = () => atHome() && !touched && !$('#dlg').open && !reading && !readQueue.length;
  const swap = () => { if (free()) location.reload(); else $('#new-ver').hidden = false; };
  addEventListener('pointerdown', () => { touched = true; }, true);
  $('#new-ver').onclick = async () => {
    if (busyAdd) return;
    if (reading || readQueue.length) { toast('單據還在讀，讀完再按一次'); return; }
    busyAdd = true; await addChain; location.reload();
  };
  sw.addEventListener('controllerchange', () => {
    if (!had) { had = true; return; } // 第一次安裝，不是更新
    ready = true; swap();
  });
  sw.register('sw.js', { updateViaCache: 'none' }).then(reg => {
    if (had) reg.update().catch(() => {}); // 每次打開都問一次有沒有新版
    document.addEventListener('visibilitychange', () => { // 從背景切回來時再問一次有沒有新版
      if (document.visibilityState !== 'visible') return;
      if (ready) swap(); else reg.update().catch(() => {});
    });
  }).catch(() => {});
}

boot();
