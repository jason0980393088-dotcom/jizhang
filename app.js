// 記帳 App：拍單據 → Claude 讀 → 自己確認 → 寫入 Google 試算表
// 金鑰、網址、連線密碼只存在這支手機（localStorage），不會放進程式碼。
import Anthropic from './vendor/anthropic.js';

const VER = '1.2.1';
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
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}

// ───────── 首頁 ─────────
const pending = () => [...items.values()].filter(it => ['reading', 'ready', 'error'].includes(it.status));
const confirmed = () => [...items.values()].filter(it => it.status === 'confirmed');

function renderHome() {
  const p = pending();
  $('#n-review').textContent = p.length;
  $('#card-review').classList.toggle('has', p.length > 0);
  const reading = p.filter(it => it.status === 'reading').length;
  $('#n-reading').textContent = reading ? `其中 ${reading} 張讀取中…` : (p.length ? '按這裡開始確認' : '拍好的單據會先到這裡');
  const c = confirmed().length;
  $('#n-confirmed').textContent = c;
  $('#card-write').classList.toggle('has', c > 0);
  $('#n-write-hint').textContent = c ? '按這裡寫入試算表' : '確認好的會在這裡等寫入';

  const info = store.get('info', null);
  const box = $('#month-box');
  if (info && info.recorded) {
    const now = new Date();
    const m = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}`;
    const rows = info.recorded.filter(r => r.month === m);
    const total = rows.reduce((a, r) => a + (num(r.amount) || 0), 0);
    box.innerHTML = `<b>${now.getMonth() + 1} 月</b>已經記了 <span class="amt">${rows.length}</span> 張單據，進貨 <span class="amt">${money(total)}</span>`;
  } else box.innerHTML = '';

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

async function addFiles(files) {
  const list = [...files].filter(f => f.type.startsWith('image/') || /\.(heic|heif|jpe?g|png)$/i.test(f.name));
  if (!list.length) return;
  toast(`加入 ${list.length} 張，開始讀取…`);
  for (const f of list) {
    try {
      const photo = await compress(f);
      const it = { id: crypto.randomUUID(), created: Date.now(), status: 'reading', photo, data: null, notes: '', model: cfg().model };
      items.set(it.id, it);
      await save(it);
      readQueue.push(it.id);
    } catch (e) { toast('有一張照片打不開：' + e.message); }
  }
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
    required: ['doc_type', 'vendor', 'vendor_full_name', 'date', 'doc_no', 'items', 'subtotal', 'tax', 'total', 'tax_included', 'handwritten', 'category', 'uncertain'],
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
- 照片如果不是單據，doc_type 填「其他」，並在 uncertain 說明。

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
  save(it); refresh(it);
  try {
    if (!cfg().key) throw new Error('還沒設定 Claude 金鑰（右上角齒輪）');
    const data = cfg().key === 'demo' ? await mockRead() : await claudeRead(it);
    normalize(data);
    it.data = data;
    it.status = 'ready';
  } catch (e) {
    it.status = 'error';
    it.error = errText(e);
  }
  save(it); refresh(it);
}

async function claudeRead(it) {
  const b64 = await blobToB64(it.photo);
  const res = await client().beta.messages.create({
    model: it.model,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: slipSchema() } },
    system: systemPrompt(),
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } },
        { type: 'text', text: '請讀這張單據。' },
      ],
    }],
  });
  addCost(res.model || it.model, res.usage);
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
  if (d.date) {
    const m = String(d.date).match(/(\d{2,4})\D+(\d{1,2})\D+(\d{1,2})/);
    if (m) {
      let y = Number(m[1]); if (y < 1911) y += 1911;
      d.date = `${y}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }
  }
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
const keyOf = (vendor, no) => `${vendor}|${String(no || '').trim()}`;

function checks(it) {
  const d = it.data, w = [];
  if (!d) return w;
  if (d.doc_type === '其他') w.push(['bad', '看起來不是單據']);
  if (d.doc_type === '對帳單') w.push(['bad', '這是對帳單。對帳功能下一批才會做，這張先按「不要」']);
  if (!d.vendor) w.push(['bad', '沒有廠商名稱']);
  if (!d.date) w.push(['bad', '沒有日期']);
  if (d.total === null || d.total === undefined || d.total === '') w.push(['bad', '沒有總計金額']);
  if (d.doc_no) {
    const k = keyOf(d.vendor, d.doc_no);
    const info = store.get('info', {});
    const old = (info.recorded || []).find(r => keyOf(r.vendor, r.no) === k)
      || store.get('history', []).find(r => keyOf(r.vendor, r.no) === k);
    if (old) w.push(['bad', `這張已經記過了（${old.month || old.date}）`]);
    const twin = [...items.values()].find(o => o !== it && o.data && !['deleted', 'written'].includes(o.status) && keyOf(o.data.vendor, o.data.doc_no) === k);
    if (twin) w.push(['bad', '這批裡面有另一張一樣的單（拍重複了？）']);
  } else w.push(['warn', '沒有單號，系統沒辦法幫你擋重複']);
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
    if (old) old.replaceWith(slideEl(it));
    else renderReview();
    updatePager();
  }
  if (!location.hash || location.hash === '#home') renderHome();
}

const STATUS = { reading: ['reading', '讀取中…'], ready: ['ready', '請確認'], error: ['error', '讀取失敗'], confirmed: ['confirmed', '已確認'] };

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
  } else if (it.status === 'error' || !d) {
    body += `<ul class="warns"><li class="bad">${esc(it.error || '還沒讀')}</li></ul>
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
        <td>${locked ? '' : '<button class="del" data-act="delrow" aria-label="刪除這行">×</button>'}</td></tr>`).join('');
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
      <div class="f"><label>備註（會寫進試算表）<textarea data-field="notes" ${dis}>${esc(it.notes || defaultNotes(d))}</textarea></label></div>
      <div class="actions">${locked
        ? '<button class="big-btn full" data-act="unconfirm">改回待確認</button>'
        : `<button class="big-btn ok-btn" data-act="confirm">確認</button><button class="big-btn del-btn" data-act="delete">不要</button>
           <button class="link-btn full" data-act="reread-opus">讀錯太多？用 Opus 重讀這張（約 NT$1.5）</button>`}</div>`;
  }
  el.innerHTML = `<img class="photo" alt="單據照片" src="${photoUrl(it)}">
    <div class="body">${body}${it.model && d ? `<p class="muted" style="font-size:.75rem;margin:8px 0 0">由 ${it.model.includes('opus') ? 'Opus' : 'Sonnet'} 讀取</p>` : ''}</div>`;
  return el;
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
  if (!it || !it.data) return;
  const t = e.target, d = it.data;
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
    it.status = 'confirmed'; save(it); refresh(it);
    toast('已確認');
    nextPending(it);
  }
}

function nextPending(after) {
  const list = reviewList();
  const i = list.indexOf(after);
  const next = list.slice(i + 1).concat(list.slice(0, i)).find(x => ['ready', 'error'].includes(x.status));
  if (!next) { toast('這批都確認完了，回「記帳」按「已確認」寫入試算表', 3500); return; }
  const el = $('#slides').querySelector(`[data-id="${next.id}"]`);
  if (el) setTimeout(() => el.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }), 250);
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
    ? `<table>${rows}<tr class="sum"><td>合計</td><td class="num">${list.length} 張</td><td class="num">${money(total)}</td></tr></table>`
    : $('#write-log').children.length
      ? '<p>這批都寫進試算表了。</p><a class="big-btn" href="#books">去看帳</a>'
      : '<p class="muted">還沒有已確認的單據。先到「要確認」那邊一張一張按「確認」。</p>';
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

async function doWrite() {
  const list = confirmed();
  if (!list.length) return;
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
          const h = store.get('history', []);
          h.unshift({ date: it.data.date, vendor: it.data.vendor, no: it.data.doc_no, amount: num(it.data.total), month: it.data.date.slice(0, 7).replace('-', '.') });
          store.set('history', h.slice(0, 300));
          it.status = 'written'; items.delete(it.id); await dbDel(it.id);
          if (urls.has(it.id)) { URL.revokeObjectURL(urls.get(it.id)); urls.delete(it.id); }
        } else {
          badN++;
          log.insertAdjacentHTML('beforeend', `<li class="bad">沒寫進去　${esc(label)}：${esc(r.msg)}</li>`);
        }
      }
    } catch (e) {
      badN += batch.length;
      log.insertAdjacentHTML('beforeend', `<li class="bad">這 ${batch.length} 張沒寫進去：${esc(e.message)}（資料還在，可以再按一次）</li>`);
    }
  }
  toast(`寫入完成：成功 ${okN} 張${skipN ? `，跳過 ${skipN} 張` : ''}${badN ? `，失敗 ${badN} 張` : ''}`, 4000);
  renderWrite();
  booksStale();
  ping(true);
}

// ───────── 看帳 ─────────
// 試算表每個月份頁的損益表、廠商、單據，存一份在手機裡：打開先顯示存好的，背景再抓新的。
const BK_TABS = ['pl', 'vendors', 'slips', 'compare'];
const bk = { month: store.get('bkMonth', null), tab: store.get('bkTab', 'pl'), loading: false, error: '', stamped: new Set() };
const books = () => store.get('books', null);
const booksStale = () => { const b = books(); if (b) { b.fetched = 0; store.set('books', b); } };
const GROUP_LABEL = { '營業成本（食材進貨）': '食材進貨', '平台與刷卡手續費': '手續費' };
const RATIO = { '主要成本率（食材＋人事）': [0.65, 0.70], 食材成本率: [0.35, 0.38], 人事成本率: [0.35, 0.40], 租金率: [0.15, 0.18] };
const CAT_COLOR = { 海鮮: '#2B5274', 肉菜乾貨: '#B4553F', 酒水飲料: '#D9A21B', 其他食材: '#2E6A4E', 水電瓦斯: '#7F93A3',
  耗材用品: '#A9B8C2', 餐具: '#C9B48A', 修繕: '#5C6F80', 清潔衛生: '#8A6D4E' };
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
  body.innerHTML = bk.tab === 'vendors' ? renderVendors(m)
    : bk.tab === 'slips' ? renderSlips(m)
    : bk.tab === 'compare' ? renderCompare(b.months, cur)
    : renderPL(m, b.name);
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
  const land = !bk.stamped.has(m.month) && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  bk.stamped.add(m.month);
  const cost = v['營業成本合計'] || 0;
  const note = hasRev ? '' : `<p class="rc-note">營業收入要等 POS 的 PDF 上傳，利益和比例現在還不準。這個月已經記了 ${m.slips.length} 張單據，進貨 ${money(cost)}。</p>`;
  let out = `<div class="receipt-wrap"><div class="receipt">
      <div class="rc-head"><b>${esc(String(shop || '').replace(/記帳$/, ''))}</b><span>${monthName(m.month)}　損益</span></div>
      ${rows}
      <div class="rc-row rc-total ${kind}"><span class="sg">=</span><span class="nm">營業利益</span><span class="pc">${hasRev ? pc(op) : ''}</span><span class="amt">${hasRev ? fmt(op) : '—'}</span></div>
      ${note}
      <div class="stamp ${kind}${land ? ' land' : ''}" aria-label="這個月${stampTxt}">${stampTxt}</div>
    </div></div>`;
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
  return out;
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

function slipBody(s) {
  const lines = String(s.items || '').split('\n');
  if (/單號/.test(lines[0] || '')) lines.shift();
  return `${lines.join('\n').trim() ? `<pre>${esc(lines.join('\n').trim())}</pre>` : '<pre class="muted">沒有品項明細</pre>'}
    ${s.notes ? `<p class="notes">${esc(s.notes)}</p>` : ''}
    ${s.photo ? `<a href="${esc(s.photo)}" target="_blank" rel="noopener">看照片</a>` : ''}`;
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
    const body = slips.length ? slips.map(s => `<div class="slip-card"><div class="m">${esc(s.date)}　單號 ${esc(s.no || '（無）')}　<span class="amt">${money(s.amount)}</span></div>${slipBody(s)}</div>`).join('')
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

function renderSlips(m) {
  if (!m.slips.length) return noSlipsMsg(m);
  const ss = [...m.slips].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const total = ss.reduce((a, s) => a + s.amount, 0);
  return `<ul class="list">${ss.map(s => `<li><details><summary><div><div class="t">${esc(s.vendor)}</div><div class="m"><span class="amt">${esc(String(s.date).slice(5))}</span>　${esc(s.category)}${s.notes ? '　有備註' : ''}</div></div><span class="amt">${money(s.amount)}</span></summary>
    <div class="open-body"><div class="slip-card"><div class="m">單號 ${esc(s.no || '（無）')}</div>${slipBody(s)}</div></div></details></li>`).join('')}</ul>
    <p class="list-total"><span>${ss.length} 張單據</span><span>合計 <span class="amt">${money(total)}</span></span></p>`;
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

// ───────── 設定 ─────────
function renderSettings() {
  const c = cfg();
  $('#set-key').value = c.key; $('#set-url').value = c.url; $('#set-token').value = c.token; $('#set-model').value = c.model;
  $('#ver').textContent = VER;
  const cost = store.get('cost', {});
  const rows = Object.entries(cost).sort().reverse().slice(0, 3);
  $('#cost-box').innerHTML = rows.length
    ? '讀單據花費（估計）：' + rows.map(([m, v]) => `${m} ${v.n} 次 約 NT$${Math.round(v.usd * USD_TWD)}`).join('　')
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

// ───────── 示範模式（金鑰填 demo、網址填 demo 就能先試畫面） ─────────
async function mockRead() {
  await new Promise(r => setTimeout(r, 1200 + Math.random() * 1500));
  const n = Math.floor(Math.random() * 9000) + 1000;
  return {
    doc_type: '銷貨單', vendor: '範例商行', vendor_full_name: '範例商行股份有限公司', date: new Date().toISOString().slice(0, 10),
    doc_no: 'DEMO' + n, items: [
      { name: '礦泉水 1480ml', qty: 1, unit: '箱', unit_price: 170, amount: 170 },
      { name: '啤酒 610ml/12入', qty: 1, unit: '箱', unit_price: 890, amount: 890 },
      { name: '空桶', qty: 1, unit: '桶', unit_price: 0, amount: 0 },
    ], subtotal: 1060, tax: 0, total: 1060, tax_included: true,
    handwritten: '空瓶退 10 個×2 元＝20 元，總計沒扣', category: '酒水飲料', uncertain: [],
  };
}
const mockDb = () => store.get('mockSheet', { recorded: [], vendors: [], cats: [] });
async function mockSheet(body) {
  await new Promise(r => setTimeout(r, 600));
  const m = mockDb();
  m.cats = m.cats || [];
  const catGroups = DEFAULT_CATS.map(c => ({ name: c, group: FOOD_CATS.includes(c) ? '食材' : '費用' })).concat(m.cats);
  if (body.action === 'ping') return { ok: true, name: '示範試算表', vendors: m.vendors, categories: catGroups.map(c => c.name), catGroups, recorded: m.recorded };
  if (body.action === 'write') {
    const results = body.slips.map(s => {
      if (m.recorded.some(r => r.vendor === s.vendor && r.no === s.no)) return { id: s.id, ok: true, skipped: true };
      if (!catGroups.some(c => c.name === s.category)) { const c = { name: s.category, group: s.categoryGroup || '費用' }; m.cats.push(c); catGroups.push(c); }
      m.recorded.push({ month: s.month, vendor: s.vendor, no: s.no, amount: String(s.amount),
        date: s.date, category: s.category, notes: s.notes, items: s.itemsText });
      if (!m.vendors.some(v => v.name === s.vendor)) m.vendors.push({ name: s.vendor, category: s.category, alias: s.vendorFullName });
      return { id: s.id, ok: true };
    });
    store.set('mockSheet', m);
    return { ok: true, results };
  }
  if (body.action === 'books') return mockBooks(m);
  return { ok: false, error: '不認得的動作：' + body.action };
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
function mockBooks(db) {
  const slips = MOCK_SLIPS.map(([date, vendor, category, amount, items], i) => ({
    date: date.replace(/-/g, '/'), vendor, no: 'D' + (1000 + i), category, amount, notes: /手寫/.test(items) ? '⚠ 空瓶退 20 元' : '', items, photo: '', month: date.slice(0, 7).replace('-', '.'),
  }));
  (db.recorded || []).forEach(r => slips.push({ date: r.date || '', vendor: r.vendor, no: r.no, category: r.category || '其他食材', amount: Number(r.amount) || 0,
    notes: r.notes || '', items: r.items || '', photo: '', month: r.month }));
  const now = new Date(), thisM = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}`;
  const base = {
    '2026.09': { 營業收入: 498000, 薪資: 172000, 水電瓦斯: 39200, 平台與刷卡手續費: 9200, 行銷廣告: 21000, 耗材用品: 2600 },
    '2026.10': { 營業收入: 512000, 薪資: 176000, 平台與刷卡手續費: 9800, 行銷廣告: 20000, 耗材用品: 3100, 修繕: 1800, 其他食材: 98000 },
    '2026.11': { 營業收入: 0, 薪資: 0 },
  };
  if (!base[thisM]) base[thisM] = { 營業收入: 0 };
  const months0 = Object.keys(base).sort();
  const seen = {};
  slips.forEach(s => { (seen[s.vendor] = seen[s.vendor] || new Set()).add(s.month); });
  const fixed = Object.keys(seen).filter(v => seen[v].size >= 2);
  const months = months0.map(month => {
    const old = month <= '2026.09';
    const val = { ...MOCK_FIXED, ...base[month] };
    const man = old ? {} : { ...MOCK_FIXED, ...base[month] };
    const own = slips.filter(s => s.month === month);
    if (old) val['還沒拍單據的部分'] = 171000;
    own.forEach(s => { if (!old || isFood(s.category)) val[s.category] = (val[s.category] || 0) + s.amount; });
    const byV = {};
    fixed.forEach(n => { byV[n] = { name: n, category: (slips.find(s => s.vendor === n) || {}).category || '', count: 0, amount: 0, statement: null, diff: null, status: '等對帳單', fixed: true }; });
    own.forEach(s => { const x = byV[s.vendor] ||= { name: s.vendor, category: s.category, count: 0, amount: 0, statement: null, diff: null, status: '等對帳單', fixed: false }; x.count++; x.amount += s.amount; });
    if (byV['範例海產行'] && month === '2026.10') Object.assign(byV['範例海產行'], { statement: 39900, diff: 0, status: '✅ 對上了' });
    return { month, pl: mockPL(val, man, old, db.cats), vendors: Object.values(byV), slips: own };
  });
  return { ok: true, name: '示範小館', at: new Date().toISOString(), months };
}

// ───────── 開始 ─────────
async function boot() {
  $('#btn-back').onclick = () => go(lastMain);
  $('#bk-tabs').onclick = e => {
    const t = e.target.closest('[data-tab]');
    if (!t || !BK_TABS.includes(t.dataset.tab)) return;
    bk.tab = t.dataset.tab; store.set('bkTab', bk.tab); renderBooks();
  };
  const step = d => {
    const ms = (books()?.months || []).map(m => m.month).sort();
    const i = ms.indexOf(pickMonth()) + d;
    if (i < 0 || i >= ms.length) return;
    bk.month = ms[i]; store.set('bkMonth', bk.month); renderBooks();
  };
  $('#bk-prev').onclick = () => step(-1);
  $('#bk-next').onclick = () => step(1);
  $('#bk-refresh').onclick = () => loadBooks(true);
  $('#btn-settings').onclick = () => go('settings');
  $('#card-review').onclick = () => go('review');
  $('#card-write').onclick = () => go('write');
  $('#btn-do-write').onclick = doWrite;
  $('#btn-save').onclick = saveSettings;
  $('#btn-clear-written').onclick = () => { if (confirm('清掉手機上「最近寫入」的紀錄？（試算表不受影響）')) { store.set('history', []); toast('清掉了'); } };
  for (const id of ['#in-camera', '#in-album']) {
    $(id).onchange = e => { addFiles(e.target.files); e.target.value = ''; };
  }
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
      if (it.status === 'reading') readQueue.push(it.id); // 上次沒讀完的接著讀
    }
  } catch (e) { toast('讀不到手機裡的暫存：' + e.message); }
  route();
  pumpReads();
  if (cfg().url) ping(true); else connStatus('還沒設定，請按右上角齒輪', 'bad');
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot();
