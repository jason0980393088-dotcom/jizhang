// 記帳 App：拍單據 → Claude 讀 → 自己確認 → 寫入 Google 試算表
// 金鑰、網址、連線密碼只存在這支手機（localStorage），不會放進程式碼。
import Anthropic from './vendor/anthropic.js';

const VER = '1.0.0';
const DEFAULT_CATS = ['海鮮', '肉類', '蔬菜', '酒水飲料', '乾貨調味', '其他食材', '百貨耗材', '餐具', '修繕'];
const DOC_TYPES = ['銷貨單', '統一發票', '收據', '對帳單', '其他'];
const PRICE = { 'claude-sonnet-5-5': [2, 10], 'claude-opus-5-5': [4, 20] }; // 美元／百萬 token
const USD_TWD = 32;
const READ_PARALLEL = 3;
const WRITE_BATCH = 4;

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (n === null || n === undefined || n === '' || isNaN(n)) ? '—' : '$' + Math.round(Number(n)).toLocaleString('en-US');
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
const PAGES = { home: '記帳', review: '確認單據', write: '寫入試算表', settings: '設定' };
function route() {
  const p = (location.hash || '#home').slice(1);
  const page = PAGES[p] ? p : 'home';
  for (const k of Object.keys(PAGES)) $('#page-' + k).hidden = k !== page;
  $('#title').textContent = page === 'home' ? (store.get('info', {}).name || '記帳') : PAGES[page];
  $('#btn-back').hidden = page === 'home';
  $('#btn-settings').hidden = page === 'settings';
  if (page === 'home') renderHome();
  if (page === 'review') renderReview();
  if (page === 'write') renderWrite();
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
  const reading = p.filter(it => it.status === 'reading').length;
  $('#n-reading').textContent = reading ? `其中 ${reading} 張讀取中…` : (p.length ? '按這裡開始確認' : '');
  $('#n-confirmed').textContent = confirmed().length;

  const info = store.get('info', null);
  const box = $('#month-box');
  if (info && info.recorded) {
    const now = new Date();
    const m = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}`;
    const rows = info.recorded.filter(r => r.month === m);
    const total = rows.reduce((a, r) => a + (num(r.amount) || 0), 0);
    box.innerHTML = `<b>${m} 本月</b>　已記 ${rows.length} 張，進貨 ${money(total)}`;
  } else box.innerHTML = '';

  const h = store.get('history', []);
  $('#history').innerHTML = h.length
    ? h.slice(0, 15).map(r => `<li><span>${esc(r.date)}　${esc(r.vendor)}</span><span>${money(r.amount)}</span></li>`).join('')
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
  if (!c.url) { connStatus('還沒設定，請按右上角 ⚙︎', 'bad'); return null; }
  try {
    const j = await callSheet({ action: 'ping' });
    store.set('info', { name: j.name, vendors: j.vendors || [], categories: j.categories?.length ? j.categories : DEFAULT_CATS, recorded: j.recorded || [], at: Date.now() });
    connStatus(`✅ 已連線：${j.name}（${(j.vendors || []).length} 家廠商）`, 'ok');
    if (!location.hash || location.hash === '#home') { $('#title').textContent = j.name; renderHome(); }
    return j;
  } catch (e) {
    connStatus('⚠ 連不到試算表：' + e.message, 'bad');
    if (!quiet) toast('連不到試算表：' + e.message);
    return null;
  }
}

const cats = () => store.get('info', {}).categories || DEFAULT_CATS;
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
  return `你是台灣餐廳的記帳助理。使用者會給你一張進貨單據的照片（銷貨單、統一發票、收據或對帳單），請把上面的內容轉成指定格式的 JSON。

規則：
- 日期：單據上若是民國年，要換成西元（民國 115 年＝2026 年）。格式 YYYY-MM-DD。用「交易日期」或開單日期，不要用付款日。
- doc_no：單據號碼／發票號碼，照單據上原樣抄寫。
- 金額一律是數字，不要逗號或貨幣符號。total 是單據最後的「總計」。tax_included：總計是否已含稅。
- items：逐列列出每一個品項。name 寫品名規格（不要產品編號），qty 數量，unit 單位，unit_price 單價，amount 金額。數量或金額是 0 的列（例如空桶）也要列出。看不到的欄位填 null。
- handwritten：手寫的註記（例如退瓶、退貨數量、更正的數字），用一句中文說明，例如「空瓶退 10 個×2 元＝20 元，總計沒扣」。簽名、打勾不用寫。沒有就填空字串。
- vendor：如果是下面「已知廠商」之一，填清單上的簡稱。否則填簡短的名稱（去掉「股份有限公司」「有限公司」「企業社」）。vendor_full_name 填單據上的完整名稱。
- category：從指定的分類中選最適合的一個。已知廠商就用清單上的分類。
- 看不清楚或沒把握的地方，寫在 uncertain（例如「單號第 3 碼看不清楚」）。不要猜數字：看不清楚就填 null，並寫進 uncertain。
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
  if (e instanceof Anthropic.AuthenticationError) return '金鑰不對，請到 ⚙︎ 設定重新貼上';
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
    if (!cfg().key) throw new Error('還沒設定 Claude 金鑰（右上角 ⚙︎）');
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
  if (v) { d.vendor = v.name; if (v.category) d.category = v.category; }
  if (!cats().includes(d.category)) d.category = cats()[0];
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

const STATUS = { reading: ['reading', '讀取中…'], ready: ['ready', '請確認'], error: ['error', '讀取失敗'], confirmed: ['confirmed', '✅ 已確認'] };

function slideEl(it) {
  const el = document.createElement('article');
  el.className = 'slide';
  el.dataset.id = it.id;
  const [cls, label] = STATUS[it.status] || ['ready', it.status];
  const d = it.data;
  const locked = it.status === 'confirmed';
  let body = `<span class="status ${cls}">${label}</span>`;
  if (it.status === 'reading') {
    body += `<p class="muted">Claude 正在讀這張單據，大約 5–15 秒…</p>`;
  } else if (it.status === 'error' || !d) {
    body += `<ul class="warns"><li class="bad">${esc(it.error || '還沒讀')}</li></ul>
      <div class="actions"><button class="big-btn" data-act="reread">🔄 重讀</button><button class="big-btn del-btn" data-act="delete">🗑 不要</button></div>`;
  } else {
    const dis = locked ? 'disabled' : '';
    const catOpts = cats().map(c => `<option ${c === d.category ? 'selected' : ''}>${esc(c)}</option>`).join('');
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
        <label>單號<input data-field="doc_no" value="${esc(d.doc_no || '')}" ${dis}></label>
        <label>總計<input class="total" data-field="total" inputmode="decimal" value="${esc(d.total ?? '')}" ${dis}></label>
      </div>
      <table class="items"><thead><tr><th class="w-name">品項</th><th class="w-qty">數量</th><th class="w-amt num">金額</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      ${locked ? '' : '<button class="link-btn" data-act="addrow">＋ 加一行品項</button>'}
      <div class="sum-line">${sumLine(d)}</div>
      <div class="f"><label>備註（會寫進試算表）<textarea data-field="notes" ${dis}>${esc(it.notes || defaultNotes(d))}</textarea></label></div>
      <div class="actions">${locked
        ? '<button class="big-btn full" data-act="unconfirm">↩ 改回待確認</button>'
        : `<button class="big-btn ok-btn" data-act="confirm">✅ 確認</button><button class="big-btn del-btn" data-act="delete">🗑 不要</button>
           <button class="link-btn full" data-act="reread-opus">🔄 讀錯太多？用 Opus 重讀這張（約 NT$1.5）</button>`}</div>`;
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
  if (act === 'unconfirm') { it.status = 'ready'; save(it); refresh(it); return; }
  if (act === 'confirm') {
    const d = it.data, miss = [];
    if (!String(d.vendor || '').trim()) miss.push('廠商');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || '')) miss.push('日期');
    if (num(d.total) === null) miss.push('總計');
    if (miss.length) { toast('請先填：' + miss.join('、')); return; }
    const bad = checks(it).filter(([c, t]) => c === 'bad' && !t.startsWith('這批裡面'));
    if (bad.length && !confirm(bad.map(x => x[1]).join('\n') + '\n\n還是要確認這張嗎？')) return;
    if (it.notes === '' && it.data.handwritten) it.notes = defaultNotes(it.data);
    it.status = 'confirmed'; save(it); refresh(it);
    toast('✅ 已確認');
    nextPending(it);
  }
}

function nextPending(after) {
  const list = reviewList();
  const i = list.indexOf(after);
  const next = list.slice(i + 1).concat(list.slice(0, i)).find(x => ['ready', 'error'].includes(x.status));
  if (!next) { toast('這批都確認完了，回首頁按「寫入試算表」', 3500); return; }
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
    ? `<table>${rows}<tr><td><b>合計</b></td><td class="num"><b>${list.length} 張</b></td><td class="num"><b>${money(total)}</b></td></tr></table>`
    : '<p class="muted">還沒有已確認的單據。先到「要確認」那邊一張一張按 ✅。</p>';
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
          log.insertAdjacentHTML('beforeend', `<li class="ok">${r.skipped ? '⏭ 已經記過，跳過' : '✅'}　${esc(label)}</li>`);
          const h = store.get('history', []);
          h.unshift({ date: it.data.date, vendor: it.data.vendor, no: it.data.doc_no, amount: num(it.data.total), month: it.data.date.slice(0, 7).replace('-', '.') });
          store.set('history', h.slice(0, 300));
          it.status = 'written'; items.delete(it.id); await dbDel(it.id);
          if (urls.has(it.id)) { URL.revokeObjectURL(urls.get(it.id)); urls.delete(it.id); }
        } else {
          badN++;
          log.insertAdjacentHTML('beforeend', `<li class="bad">❌ ${esc(label)}：${esc(r.msg)}</li>`);
        }
      }
    } catch (e) {
      badN += batch.length;
      log.insertAdjacentHTML('beforeend', `<li class="bad">❌ 這 ${batch.length} 張沒寫進去：${esc(e.message)}（資料還在，可以再按一次）</li>`);
    }
  }
  toast(`寫入完成：成功 ${okN} 張${skipN ? `，跳過 ${skipN} 張` : ''}${badN ? `，失敗 ${badN} 張` : ''}`, 4000);
  renderWrite();
  ping(true);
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
const mockDb = () => store.get('mockSheet', { recorded: [], vendors: [] });
async function mockSheet(body) {
  await new Promise(r => setTimeout(r, 600));
  const m = mockDb();
  if (body.action === 'ping') return { ok: true, name: '示範試算表', vendors: m.vendors, categories: DEFAULT_CATS, recorded: m.recorded };
  if (body.action === 'write') {
    const results = body.slips.map(s => {
      if (m.recorded.some(r => r.vendor === s.vendor && r.no === s.no)) return { id: s.id, ok: true, skipped: true };
      m.recorded.push({ month: s.month, vendor: s.vendor, no: s.no, amount: String(s.amount) });
      if (!m.vendors.some(v => v.name === s.vendor)) m.vendors.push({ name: s.vendor, category: s.category, alias: s.vendorFullName });
      return { id: s.id, ok: true };
    });
    store.set('mockSheet', m);
    return { ok: true, results };
  }
  return { ok: false, error: 'unknown' };
}

// ───────── 開始 ─────────
async function boot() {
  $('#btn-back').onclick = () => go('home');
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
      if (it.status === 'reading') readQueue.push(it.id); // 上次沒讀完的接著讀
    }
  } catch (e) { toast('讀不到手機裡的暫存：' + e.message); }
  route();
  pumpReads();
  if (cfg().url) ping(true); else connStatus('還沒設定，請按右上角 ⚙︎', 'bad');
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot();
