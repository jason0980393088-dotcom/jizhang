// 記帳 App：拍單據 → Claude 讀 → 自己確認 → 寫入 Google 試算表
// 金鑰、網址、連線密碼只存在這支手機（localStorage），不會放進程式碼。
import Anthropic from './vendor/anthropic.js';

const VER = '1.14.1';
const DEFAULT_CATS = ['海鮮', '肉菜乾貨', '酒水飲料', '其他食材', '勞健保（公司負擔）', '租金', '水電瓦斯網路', '清潔耗材', '行銷廣告', '平台與刷卡手續費', '設備修繕'];
const FOOD_CATS = ['海鮮', '肉菜乾貨', '酒水飲料', '其他食材'];
// 2026/12/11 合併前的舊分類 → 新分類
const OLD_CAT = { 肉類: '肉菜乾貨', 蔬菜: '肉菜乾貨', 乾貨調味: '肉菜乾貨', 百貨耗材: '清潔耗材', '文具、運費': '清潔耗材', 清潔衛生: '清潔耗材', 耗材用品: '清潔耗材', 餐具: '清潔耗材',
  水費: '水電瓦斯網路', 電費: '水電瓦斯網路', 瓦斯費: '水電瓦斯網路', 水電瓦斯: '水電瓦斯網路', 網路資訊: '水電瓦斯網路', 修繕: '設備修繕', 生財設備: '設備修繕' };
/** 合併前的分類名稱換成現在的（試算表還沒有新名稱就先照舊） */
const newCat = c => OLD_CAT[c] && cats().includes(OLD_CAT[c]) ? OLD_CAT[c] : c;
// 給 Claude 選分類用的說明
const CAT_HINT = {
  海鮮: '魚、蝦、貝類等海產', 肉菜乾貨: '肉類、蔬菜、乾貨、調味料（同一家廠商）', 酒水飲料: '酒、飲料、礦泉水、啤酒桶',
  其他食材: '其他吃的：蛋、米、豆腐、冷凍食品等', '勞健保（公司負擔）': '勞保、健保、勞退的繳款單', 租金: '店租、洗碗機租金',
  水電瓦斯網路: '自來水、台電、瓦斯的帳單，網路、電話、資訊管理', 清潔耗材: '清潔費、除蟲滅鼠、廢油回收、百貨耗材、清潔用品、垃圾袋、文具、運費，碗盤、杯子、筷子等餐具',
  平台與刷卡手續費: 'LINE、Ubereats、全支付、刷卡的手續費', 行銷廣告: '廣告、網紅、印刷、LINE 推廣', 設備修繕: '水電修理、設備維修，買設備或器具（冰箱、機器）',
};
const DOC_TYPES = ['銷貨單', '統一發票', '收據', '繳費單', '對帳單', '其他'];
const SONNET = 'claude-sonnet-5-6', OPUS = 'claude-opus-5-6';
const NEWER = { 'claude-sonnet-5-5': SONNET, 'claude-opus-5-5': OPUS }; // 以前存的設定、單據換成新版
const PRICE = { [SONNET]: [2, 10], [OPUS]: [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-sonnet-5': [2, 10], 'claude-opus-5-5': [4, 20] }; // 美元／百萬 token
const USD_TWD = 32;
const PER = { [SONNET]: 0.0185, [OPUS]: 0.045, report: 0.03 }; // 讀一張大約多少美元；讀過幾張後改用實際平均
const SPARE = 1.2; // 預估多抓兩成（總單、長單比較貴）
const READ_PARALLEL = 3;
const WRITE_BATCH = 25; // 只送金額，照片另外傳
const BILLING = 'https://platform.claude.com/spending/billing';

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
/** 單號比對用。「日期＋流水號」的單號，流水號前面的 0 不算：銷貨單 1150101020 和總單 115010100020 是同一張（後端 單號鍵_ 要一樣） */
const noKey = v => {
  const t = String(v || '').toUpperCase().replace(/[\s\-－_／/．.]/g, '').replace(/^0+/, '');
  const m = t.match(/^((?:1\d{2}|20\d{2})(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))(\d{1,8})$/);
  return m ? `${m[1]}#${Number(m[2])}` : t;
};
/** 試算表的負數會顯示成 (220)：括號＝負的 */
const num = v => { if (v === null || v === undefined || v === '') return null; const t = String(v).replace(/[,$\s]/g, ''), m = t.match(/^[(（](\d[\d.]*)[)）]$/), n = m ? -m[1] : Number(t); return isNaN(n) ? null : n; };

// ───────── 本機儲存 ─────────
const store = {
  get(k, d) { try { const v = localStorage.getItem('jz.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('jz.' + k, JSON.stringify(v)); },
};
const cfg = () => { const c = store.get('cfg', { key: '', url: '', token: '', model: SONNET }); c.model = NEWER[c.model] || c.model || SONNET; return c; };

let dbp;
function db() {
  dbp ??= new Promise((ok, bad) => {
    const r = indexedDB.open('jizhang', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('slips', { keyPath: 'id' });
    r.onsuccess = () => { r.result.onclose = () => { dbp = null; }; ok(r.result); };
    r.onerror = () => bad(r.error);
  });
  return dbp;
}
const waitMs = ms => new Promise(r => setTimeout(r, ms));
/** iPhone 有時存檔會一直沒回應（連線斷了、空間不夠）：等太久就當失敗，不要讓後面的事跟著卡住 */
async function dbTry(mode, fn) {
  let timer;
  const slow = new Promise((_, bad) => { timer = setTimeout(() => bad(new Error('手機存檔沒有回應')), mode === 'readonly' ? 15000 : 6000); });
  try {
    return await Promise.race([slow, db().then(d => new Promise((ok, bad) => {
      const tx = d.transaction('slips', mode);
      const req = fn(tx.objectStore('slips'));
      tx.oncomplete = () => ok(req && req.result);
      tx.onerror = tx.onabort = () => bad(tx.error || new Error('手機存檔中斷'));
    }))]);
  } finally { clearTimeout(timer); }
}
async function dbOp(mode, fn) {
  try { return await dbTry(mode, fn); }
  catch (e) { if (e?.name === 'QuotaExceededError') throw new Error('手機空間不夠'); dbp = null; return dbTry(mode, fn); } // 重新連一次再試
}
const dbAll = () => dbOp('readonly', s => s.getAll());
const gone = new Set(); // 刪掉的不要被晚到的存檔救回來
const dbPut = it => dbOp('readwrite', s => gone.has(it.id) ? null : s.put(it));
const dbDel = id => { gone.add(id); syncDrop(id); return dbDrop(id); };
const dbDrop = id => { gone.add(id); return dbOp('readwrite', s => s.delete(id)).catch(e => toast('存檔失敗：' + e.message)); }; // 只刪這台的

/** @type {Map<string, any>} */
const items = new Map();
const urls = new Map();
const NO_PHOTO = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><text x="200" y="155" text-anchor="middle" font-family="sans-serif" font-size="20" fill="#9FB0D8">照片下載中…</text></svg>');
const photoUrl = it => { if (!it.photo) return NO_PHOTO; if (!urls.has(it.id)) urls.set(it.id, URL.createObjectURL(it.photo)); return urls.get(it.id); };
const save = it => { it.dirty = 1; syncSoon(); return dbPut(it).catch(e => toast('存檔失敗：' + e.message)); };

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
  if (page === 'review') renderReview('first');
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
const pending = () => { const rec = recordedAll(); return [...items.values()].filter(it => ['reading', 'waiting', 'error'].includes(it.status) || (it.status === 'ready' && !dupOf(it, rec))); };
const dups = () => { const rec = recordedAll(); return [...items.values()].filter(it => it.status === 'ready' && dupOf(it, rec)); };
const photosLeft = () => [...items.values()].filter(it => it.status === 'photo');
const confirmed = () => [...items.values()].filter(it => it.status === 'confirmed');

/** 一個月畫成一條秋刀魚：一根魚骨一天，越長那天進貨越多；分上旬、中旬、下旬。month 是 2026.12 這種 */
let homeMonth = null; // null＝這個月
function monthFish(rows, month, total, first) {
  const now = new Date(), cur = ymOf(now), [yy, mm] = month.split('.').map(Number);
  const days = new Date(yy, mm, 0).getDate(), today = month === cur ? now.getDate() : days;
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
    return `<span class="${month === cur && today >= a && today <= b ? 'now' : ''}"><b>${t}</b>${today < a ? '還沒到' : v ? money(v) : '沒有'}</span>`;
  }).join('');
  const name = '一二三四五六七八九十'[mm - 1] || ['十一', '十二'][mm - 11];
  return `<div class="mo"><div class="mo-nav"><button class="icon-btn" data-hm="-1" aria-label="上個月" ${month <= first ? 'disabled' : ''}>${icon('back')}</button><strong>${name}月${yy === now.getFullYear() ? '' : `<small>${yy}</small>`}</strong><button class="icon-btn" data-hm="1" aria-label="下個月" ${month >= cur ? 'disabled' : ''}>${icon('next')}</button></div>
      <span class="mo-sum">進貨 <b class="amt">${money(total)}</b><small>${rows.length ? `${rows.length} 張單據` : '還沒有單據'}</small></span></div>
    <button class="fish" data-hm="open" aria-label="看${mm}月的單據"><svg viewBox="0 0 360 84" aria-hidden="true">
      <path class="body" d="M7 46C20 37 38 21 66 20L302 20C318 21 328 33 335 39L354 22C349 35 349 49 354 62L335 46C327 55 317 63 302 64L66 64C42 63 24 55 7 46Z"/>
      <path class="wash" d="M66 57H303M286 20l10-7 5 7M286 64l10 7 5-7M151.5 26v32M234.5 26v32"/>
      <path class="line" d="M7 46L22 47M57 22C63 34 63 50 57 62"/>
      <circle class="line" cx="37" cy="38" r="5"/><circle class="dot" cx="37" cy="38" r="1.9"/>
      <path class="wash" d="M68 42H328"/><path class="line" d="M64 42H${x(today)}"/>${bones}
      ${month === cur ? `<circle class="today" cx="${x(today)}" cy="42" r="3.6"/>` : ''}
    </svg><span class="ten">${ten}</span></button>`;
}

function renderHome() {
  const p = pending();
  setNum($('#n-review'), p.length);
  $('#card-review').classList.toggle('has', p.length > 0);
  const reading = p.filter(it => it.status === 'reading').length;
  const dup = dups().length, dupT = dup ? `${dup} 張記過的已跳過` : '';
  $('#n-reading').textContent = reading ? `其中 ${reading} 張讀取中…` : (p.length ? '按這裡開始確認' : dupT || '拍好的先到這裡');
  const c = confirmed().length;
  setNum($('#n-confirmed'), c);
  const th = p.filter(it => it.photo).slice(-3), sig = th.map(it => it.id).join();
  if ($('#thumbs').dataset.sig !== sig) { $('#thumbs').dataset.sig = sig; $('#thumbs').innerHTML = th.map(it => `<img alt="" src="${photoUrl(it)}">`).join(''); }
  for (const [id, key] of [['#report-s', '營業收入'], ['#salary-s', '薪資'], ['#insurance-s', INS]]) {
    const miss = missingMonths(key), el = $(id), up = ymOf(new Date()) > FIRST_NEW && books();
    el.innerHTML = miss.length ? `缺 ${miss.map(m => Number(m.slice(5))).join('、')} 月` : up ? `${icon('ok')}記到 ${Number(prevMonth().slice(5))} 月` : '';
    el.closest('.strip').classList.toggle('done', !miss.length && !!up);
  }
  renderFixed();
  renderPlain();
  $('#card-write').classList.toggle('has', c > 0);
  const left = photosLeft().length;
  $('#n-write-hint').textContent = doWrite.busy ? '寫入中，可以離開' : c ? (store.get('writeQueued', false) ? '排隊中：會自動寫入' : '按這裡寫入試算表') : left ? `都寫好了，還有 ${left} 張照片在傳` : '確認好的在這裡等寫入';
  renderSync();
  renderCredit();
  renderLockGone();
  const rm = reminders();
  $('#remind-box').innerHTML = rm.length ? `<h2 class="sub">提醒</h2><ul class="remind">${rm.map(([c2, t]) => `<li class="${c2}">${esc(t)}</li>`).join('')}</ul>` : '';
  const cost = store.get('cost', {})[ymOf(new Date())];
  $('#cost-line').textContent = cost ? `這個月讀單據花了約 NT$${Math.round(cost.usd * USD_TWD)}（${cost.n} 次，這支手機）` : '';

  const info = store.get('info', null);
  const box = $('#month-box');
  if (info && info.recorded) {
    const cur = ymOf(new Date()), m = homeMonth || cur;
    const first = [cur, ...info.recorded.map(x => x.month), ...(books()?.months || []).map(x => x.month)].filter(Boolean).sort()[0];
    const rows = info.recorded.filter(x => x.month === m);
    const html = monthFish(rows, m, rows.reduce((a, x) => a + (num(x.amount) || 0), 0), first);
    if (box.dataset.sig !== html) { box.dataset.sig = html; box.innerHTML = html; }
  } else { box.innerHTML = ''; box.dataset.sig = ''; }

  const h = store.get('history', []);
  $('#history').innerHTML = h.length
    ? h.slice(0, 15).map(r => `<li><span><span class="when">${esc(String(r.date || '').slice(5).replace('-', '/'))}</span>${esc(r.vendor)}</span><span class="amt">${money(r.amount)}</span></li>`).join('')
    : '<li class="muted">還沒有</li>';
}

// ───────── Claude 餘額：Claude 沒有開放查餘額，填一次官網上的數字，之後照每次讀單的花費往下扣 ─────────
const creditLeft = () => { if (store.get('creditOut', false)) return 0; const c = store.get('info', {})?.credit; return c ? Math.max(0, c.base - c.used - store.get('creditPend', 0)) : null; };
const per = k => { const p = store.get('per', {})[k]; return p && p.n >= 3 ? p.usd / p.n : PER[k] || PER[NEWER[k]] || PER[OPUS]; };
const usdTxt = u => `US$${u.toFixed(2)}`, twd = u => `約 NT$${Math.round(u * USD_TWD).toLocaleString()}`;
const shotsOf = it => it.pages && it.pages.length > 1 ? it.pages.length : 1;
/** 已經加進來、還沒讀完的照片要花的錢 */
const pendingUsd = () => [...items.values()].filter(it => it.status === 'reading' || it.status === 'waiting').reduce((a, it) => a + shotsOf(it) * per(it.model) * SPARE, 0) + incoming * per(cfg().model) * SPARE;
/** 還差多少美元（夠就是 0；沒填過餘額就沒得比，不擋） */
const shortBy = usd => { const left = creditLeft(); return left === null ? 0 : Math.max(0, usd * SPARE + pendingUsd() - left); };

/** 花錢之前先看餘額夠不夠。不夠：什麼都不做，跳出差多少；加值完按一下就從 again 接著做 */
async function afford(usd, what, again) {
  if (!shortBy(usd)) return true;
  try { setCredit((await callSheet({ action: 'credit' })).credit); } catch { /* 沒網路就照手上的數字 */ } // 可能在別台加值過了
  if (!shortBy(usd)) { renderCredit(); return true; }
  shortDlg(usd, what, again);
  return false;
}
async function withCredit(usd, what, go) { if (await afford(usd, what, () => withCredit(usd, what, go))) go(); }
function shortDlg(usd, what, again) {
  const left = creditLeft() || 0, busy = pendingUsd(), need = usd * SPARE, gap = Math.ceil(shortBy(usd) * 100) / 100;
  const row = (t, u, c = '') => `<div class="${c}"><dt>${t}</dt><dd><span class="amt">${usdTxt(u)}</span><small>${twd(u)}</small></dd></div>`;
  openDlg('餘額不夠，先停下來', `<p class="short-lead">${esc(what)}先停住了，什麼都沒動，也沒有花錢。</p>
    <dl class="short">${row('這次預估', need)}${busy ? row('前面還在讀的', busy) : ''}${row('現在餘額', left)}${row('還差', gap, 'gap')}</dl>
    <a class="big-btn" href="${BILLING}" target="_blank" rel="noopener">去加值（一次最少 US$5）</a>
    <div class="f"><label>加值好了，這次加了多少？（US$）<input class="total" data-e="top" inputmode="decimal" placeholder="例如 10"></label></div>
    <div class="top-chips">${[5, 10, 20, 50].map(n => `<button class="small-btn" data-dlg="chip" data-n="${n}">${n}</button>`).join('')}</div>
    <p class="muted dlg-note">金額是預估，已經多抓兩成。畫面要是跳掉了，再選一次照片就好，不會重複。</p>
    <div class="actions"><button class="big-btn ok-btn" data-dlg="top">${again ? '加好了，繼續' : '加好了'}</button><button class="big-btn" data-dlg="close">先不要</button></div>`, {
    chip: b => { $('#dlg-body [data-e="top"]').value = b.dataset.n; },
    top: async btn => {
      const n = num(dlgVal('top').replace(/[^\d.]/g, ''));
      if (!n) { toast('請填這次加了多少'); return; }
      btn.disabled = true;
      try { await saveCredit((creditLeft() || 0) + n); } catch (e) { btn.disabled = false; toast('沒存到：' + e.message, 4000); return; }
      closeDlg(); toast('餘額更新好了'); if (again) again();
    },
  });
}
/** 餘額改成 n，並把先前因為沒錢讀不成的接著讀 */
async function saveCredit(n) {
  const j = await callSheet({ action: 'credit', set: Math.round(n * 1e4) / 1e4 });
  store.set('creditPend', 0); store.set('creditOut', false); setCredit(j.credit);
  for (const it of items.values()) {
    if (it.status !== 'error' || !it.noCredit || shortBy(shotsOf(it) * per(it.model))) continue;
    it.status = 'reading'; it.error = ''; it.noCredit = false; readQueue.push(it.id); refresh(it);
  }
  pumpReads(); renderHome();
}
function renderCredit() {
  const left = creditLeft(), out = left === 0, c = store.get('info', {})?.credit;
  const low = out || (left !== null && left < 2);
  $('#credit').className = 'credit' + (low ? ' low' : '');
  $('#credit').innerHTML = `<span><b>Claude 餘額</b>${out ? '用完了' : left === null ? '還沒填' : `約 <span class="amt">US$${left.toFixed(2)}</span>`}<small>${
    out ? '加值後就能繼續讀單據' : left === null ? '到官網看一次，填進來就會自動扣' : `${twd(left)}，大概還能讀 ${Math.floor(left / per(cfg().model) / SPARE).toLocaleString()} 張（${esc(new Date(c.at).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' }))} 填的，之後照花費扣）`}</small></span>
    <span class="credit-acts"><button class="small-btn" data-credit>${left === null ? '填餘額' : '改數字'}</button><a class="small-btn pay" href="${BILLING}" target="_blank" rel="noopener">加值</a></span>`;
}
function creditFlow() {
  const left = creditLeft();
  openDlg('Claude 餘額', `<ol class="dlg-steps"><li>按「打開官網」，登入後看畫面上的餘額（Credit balance）</li><li>把數字填在下面，單位是美元</li></ol>
    <a class="big-btn" href="${BILLING}" target="_blank" rel="noopener">打開官網</a>
    <div class="f"><label>餘額（US$）<input class="total" data-e="credit" inputmode="decimal" placeholder="例如 12.50" value="${left === null ? '' : left.toFixed(2)}"></label></div>
    <p class="muted dlg-note">加值之後也來這裡改一次。只算這個 App 讀單據花的錢，是估計的。</p>
    <div class="actions"><button class="big-btn ok-btn" data-dlg="save">存起來</button><button class="big-btn" data-dlg="close">取消</button></div>`, {
    save: async btn => {
      const n = num(dlgVal('credit').replace(/[^\d.]/g, ''));
      if (n === null) { toast('請填數字'); return; }
      btn.disabled = true;
      try { await saveCredit(n); closeDlg(); toast('存好了'); }
      catch (e) { btn.disabled = false; toast('沒存到：' + e.message, 4000); }
    },
  });
}
const setCredit = c => {
  const i = store.get('info', null); if (i) { i.credit = c; store.set('info', i); }
  if (c && Date.parse(c.at) > Number(store.get('creditOut', false))) store.set('creditOut', false); // 用完之後有人更新過餘額
};
/** Claude 說沒錢了：以它為準，餘額歸零，別台也看得到 */
function creditGone() {
  if (store.get('creditOut', false)) return;
  store.set('creditOut', Date.now());
  callSheet({ action: 'credit', set: 0 }).then(j => { store.set('creditPend', 0); setCredit(j.credit); }).catch(() => {});
}
let creditTimer;
/** 這台裝置花的錢報給試算表那邊加總，每台看到的餘額才會一樣 */
async function flushCredit() {
  const usd = store.get('creditPend', 0);
  if (!(usd > 0) || flushCredit.busy || !cfg().url || !navigator.onLine) return;
  flushCredit.busy = true;
  try { const j = await callSheet({ action: 'credit', add: usd }); store.set('creditPend', Math.max(0, store.get('creditPend', 0) - usd)); setCredit(j.credit); if (atHome()) renderCredit(); }
  catch { /* 下次再報 */ } finally { flushCredit.busy = false; }
}
const atHome = () => !location.hash || location.hash === '#home';

function connStatus(text, cls) {
  const el = $('#conn-status');
  el.textContent = text; el.className = 'conn ' + (cls || '');
}

// ───────── 連線試算表 ─────────
/** keep：離開 App 也要送到（送的內容要小，照片不行） */
async function callSheet(body, keep) {
  const c = cfg();
  if (c.url === 'demo') { const j = await mockSheet(body); if (!j.ok) throw new Error(j.error); return j; }
  if (!c.url) throw new Error('還沒設定試算表網址');
  const text = JSON.stringify({ ...body, token: c.token });
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), callSheet.wait || ({ export: 300000, attach: 150000 }[body.action] || 90000)); // 太久沒回應就當斷線，等一下自動再送
  let j;
  try {
    const r = await fetch(c.url, { method: 'POST', body: text, keepalive: !!keep && new Blob([text]).size < 60000, signal: stop.signal });
    if (!r.ok) throw new Error('試算表回應 ' + r.status);
    j = await r.json();
  } catch (e) { throw stop.signal.aborted ? new TypeError('試算表太久沒回應') : e; }
  finally { clearTimeout(timer); }
  if (!j.ok) throw new Error(j.error || '試算表回報錯誤');
  return j;
}

async function ping(quiet) {
  const c = cfg();
  if (!c.url) { connStatus('還沒設定，請按右上角齒輪', 'bad'); return null; }
  try {
    const asked = Date.now(), j = await callSheet({ action: 'ping' });
    store.set('info', { name: j.name, vendors: j.vendors || [], categories: j.categories?.length ? j.categories : DEFAULT_CATS, catGroups: j.catGroups || [], recorded: j.recorded || [], credit: j.credit || null, fixed: j.fixed || null, stmts: j.stmts || [], asked, at: Date.now() });
    if (j.cleared > store.get('cleared', 0)) { store.set('history', store.get('history', []).filter(h => (h.at || 0) > j.cleared)); store.set('cleared', j.cleared); booksStale(); }
    if (j.cleared > store.get('purged', 0) && !doWrite.busy) await purge(j.cleared);
    connStatus(`已連線：${j.name}，${(j.vendors || []).length} 家廠商`, 'ok');
    if (!location.hash || location.hash === '#home') { $('#title').textContent = j.name; renderHome(); }
    if (location.hash === '#review') renderReview();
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
const catOfVendor = n => vendors().find(v => v.name === n)?.category || '';

// ───────── 加照片 ─────────
const PHOTO_MAX = 2000; // 總單、一張拍兩張單時字很小
async function compress(file) {
  let src;
  try { src = await createImageBitmap(file); }
  catch {
    src = await new Promise((ok, bad) => {
      const img = new Image(), url = URL.createObjectURL(file), end = fn => () => { URL.revokeObjectURL(url); fn(); };
      img.onload = end(() => ok(img)); img.onerror = end(() => bad(new Error('這個檔案打不開')));
      img.src = url;
    }).catch(async e => { if (await isHeic(file)) return null; throw e; });
    if (!src) return heicToJpeg(file);
  }
  const w = src.width, h = src.height, scale = Math.min(1, PHOTO_MAX / Math.max(w, h));
  const cv = document.createElement('canvas');
  cv.width = Math.round(w * scale); cv.height = Math.round(h * scale);
  cv.getContext('2d').drawImage(src, 0, 0, cv.width, cv.height);
  src.close?.(); // 一次加很多張時，手機記憶體才夠
  return new Promise((ok, bad) => cv.toBlob(b => b ? ok(b) : bad(new Error('這張照片轉不出來')), 'image/jpeg', 0.85));
}

// iPhone 的 HEIC：iPhone、iPad、Safari 自己打得開；電腦的 Chrome 不行，才載入轉檔元件（另外開一條執行緒，畫面不會卡）
const isHeic = async f => /hei[cf]/i.test(f.type) || /^ftyp(hei|hev|mif|msf)/.test(new TextDecoder('latin1').decode(await f.slice(4, 12).arrayBuffer()));
let heicWorker, heicN = 0;
const heicJobs = new Map();
async function heicToJpeg(file) {
  if (!heicWorker) {
    const stop = () => { heicWorker.terminate(); heicWorker = null; heicJobs.forEach(j => j.bad(new Error('HEIC 轉檔元件載不下來，請檢查網路再選一次'))); heicJobs.clear(); };
    heicWorker = new Worker(`heic.js?v=${VER}`);
    heicWorker.onerror = stop;
    heicWorker.onmessage = ({ data }) => { const j = heicJobs.get(data.id); heicJobs.delete(data.id); if (j) data.blob ? j.ok(data.blob) : j.bad(new Error(data.error)); };
  }
  const buf = await file.arrayBuffer(), id = ++heicN;
  return new Promise((ok, bad) => { heicJobs.set(id, { ok, bad }); heicWorker.postMessage({ id, buf, max: PHOTO_MAX }, [buf]); });
}

/** 上面那條「處理第幾張」。沒有 n 就收起來 */
function adding(text, i, n) {
  const el = $('#adding');
  el.hidden = !n;
  if (!n) return;
  el.querySelector('span').textContent = `${text}　${i}／${n}`;
  el.querySelector('i').style.transform = `scaleX(${i / n})`;
}
/** 打不開的照片：名字留在首頁，按「知道了」才消失 */
let badPhotos = [];
function renderBadPhotos() {
  $('#add-bad').innerHTML = badPhotos.length ? `<div class="add-bad"><b>${badPhotos.length} 張照片打不開，沒有加進來</b><p>${badPhotos.map(esc).join('、')}</p><button class="small-btn" type="button">知道了</button></div>` : '';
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
function addFiles(files, again) {
  const list = [...files];
  const hint = $('#in-hint').value.trim();
  addChain = addChain.then(() => addFilesNow(list, hint, again || (() => addFiles(list)))).catch(e => toast('加照片失敗：' + e.message));
  return addChain;
}

const shotOf = h => String(h || '').split('#')[0]; // 一張照片有兩張單時，第二張的指紋是「…#2」
let lastCreated = 0, incoming = 0; // incoming＝選好了、還沒處理完的張數，算餘額時要先留給它們
const isPhoto = f => f.type.startsWith('image/') || /\.(heic|heif|jpe?g|png|webp)$/i.test(f.name);

/** 回 false＝餘額不夠，一張都沒加 */
async function addFilesNow(files, hint, again) {
  const list = files.filter(isPhoto);
  if (!list.length) return true;
  // 同一張照片選第二次：讀之前就擋掉（不花讀取費）
  const seen = new Set([...items.values()].flatMap(it => [it.hash, ...(it.gone || []), ...(it.pages || []).map(p => p.hash)]).filter(Boolean).map(shotOf).concat([...addingHashes]));
  store.get('lockGone', []).forEach(x => x.hash.forEach(h => seen.add(shotOf(h)))); // 9 月以前、已經清掉的，不用再花錢讀
  (store.get('info', {}).recorded || []).forEach(r => r.hash && seen.add(shotOf(r.hash)));
  freshHistory().forEach(r => r.hash && seen.add(shotOf(r.hash)));
  let dup = 0, added = 0;
  const fresh = [], bad = [];
  adding('看一下照片', 0, list.length); // 選完馬上有反應
  await waitMs(30);
  for (const [i, f] of list.entries()) {
    const hash = await fileHash(f);
    adding('看一下照片', i + 1, list.length);
    if (hash && seen.has(hash)) { dup++; continue; }
    if (hash) seen.add(hash);
    fresh.push([f, hash]);
  }
  if (fresh.length && !await afford(fresh.length * per(cfg().model), `這 ${fresh.length} 張照片`, again)) { adding(); return false; }
  incoming += fresh.length;
  for (const [i, [f, hash]] of fresh.entries()) {
    adding('處理照片', i + 1, fresh.length);
    try {
      if (hash) addingHashes.add(hash);
      const photo = await compress(f).finally(() => addingHashes.delete(hash));
      added++;
      const it = { id: crypto.randomUUID(), created: lastCreated = Math.max(Date.now(), lastCreated + 1), status: 'reading', photo, data: null, notes: '', model: cfg().model, hash, name: f.name || '', hint: hint || '', dev: DEV };
      if (hash && store.get('lockKeep', []).includes(hash)) it.lockKeep = true; // 使用者說過不是 9 月以前的
      items.set(it.id, it);
      await save(it);
      readQueue.push(it.id); pumpReads(); // 好一張就先讀一張，不用等全部
      if (atHome()) renderHome(); else if (location.hash === '#review') renderReview();
    } catch (e) { bad.push(f.name || '沒有檔名的照片'); console.warn(f.name, e); }
    finally { incoming--; }
  }
  adding();
  if (bad.length) { badPhotos = badPhotos.concat(bad); renderBadPhotos(); }
  if (added && hint && $('#in-hint').value.trim() === hint) { $('#in-hint').value = ''; $('#in-hint').style.height = ''; store.set('hintDraft', ''); }
  const badT = bad.length ? `，${bad.length} 張打不開` : '';
  toast(added ? `加入 ${added} 張${hint ? '，附上你打的提醒' : ''}${dup ? `，${dup} 張之前加過了，跳過` : ''}${badT}` : dup ? `${dup} 張照片之前加過了，沒有再加${badT}` : `${bad.length} 張照片都打不開`, bad.length ? 6000 : 3500);
  pumpReads();
  renderHome();
  if (location.hash === '#review') renderReview();
  return true;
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
  const str = { type: 'string' }, n = nullable('number'), t = nullable('string');
  const slip = {
    type: 'object', additionalProperties: false,
    required: ['doc_type', 'vendor', 'vendor_full_name', 'date', 'fee_month', 'doc_no', 'page_no', 'page_total', 'part', 'amounts', 'tax', 'total', 'handwritten', 'category', 'only_supplies', 'uncertain', 'period_from', 'period_to', 'statement_lines'],
    properties: {
      doc_type: { type: 'string', enum: DOC_TYPES }, vendor: str, vendor_full_name: str, date: t, fee_month: t, doc_no: t,
      page_no: n, page_total: n, part: { type: 'string', enum: ['full', 'top', 'rest'] },
      amounts: { type: 'array', items: { type: 'number' } }, tax: n, total: n, handwritten: str,
      category: { type: 'string', enum: cats() }, only_supplies: { type: 'boolean' }, uncertain: { type: 'array', items: str }, period_from: t, period_to: t,
      statement_lines: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['kind', 'date', 'doc_no', 'amount'],
        properties: { kind: { type: 'string', enum: ['進貨', '退空瓶', '其他'] }, date: t, doc_no: t, amount: n } } },
    },
  };
  return { type: 'object', additionalProperties: false, required: ['slips'], properties: { slips: { type: 'array', items: slip } } };
}

function systemPrompt() {
  const vs = vendors();
  const vlist = vs.length
    ? vs.map(v => `- ${v.name}（分類：${v.category}${v.alias ? '，單據上寫：' + v.alias : ''}）`).join('\n')
    : '（目前還沒有）';
  return `你是台灣餐廳的記帳助理。使用者會給你一張照片，上面有單據（銷貨單、出貨單、統一發票、收據、繳費單或對帳單），請把內容轉成指定格式的 JSON。

一張照片有幾張單據：
- 先數照片裡有幾張「完整要記的單據」，每一張放一筆在 slips，由上到下、由左到右。兩張不同單號的單據就是兩筆，不要把金額加在一起，也不要漏掉。
- 只露出一角、被壓在下面、蓋在別張底下的單據不要記。
- 同一張照片裡，同一個單號的第 1 頁和第 2 頁合成一筆。

長單據分頁：
- page_total 是這張單總共幾頁，page_no 是照片上的第幾頁。頁次的寫法每家不同，「2－ 1」「2－ 2」是總共 2 頁的第 1 頁、第 2 頁；「1－ 1」是只有一頁；「1/3」是 3 頁的第 1 頁。只寫一個頁碼、看不出總頁數時，page_total 填 null。沒寫頁次就都填 null。只拍到其中一頁、這頁沒印總計，都是正常的，不要寫進 uncertain。
- part：整張都在照片裡，或有印完整表頭（廠商、單號）的分頁，填 full。單據太長只拍到上半截、下面被切掉，填 top。照片上只有下半截、看不到廠商和單號，填 rest。
- total 只填整張單最後的總計（合計金額、總計、應付）。這一頁沒印總計就填 null，不要自己把品項加起來當總計。

規則：
- 日期：民國年要換成西元（民國 115 年＝2026 年）。格式 YYYY-MM-DD。用「交易日期」「單據日期」或開單日期，不要用付款日。
- fee_month：單據上清楚印著這筆費用是「哪一個月」的，才填那個月，格式 YYYY-MM。例如科目寫「11月清潔費」、列帳年月 1151101-1151130，就填 2026-11，就算開單日是 10 月 31 日。只看費用的名稱或計費期間，不要用開單日、繳款期限、收款章的日期去推。計費期間跨到兩個月（例如水費、電費）、一般進貨單、發票、對帳單，或沒有寫，都填 null。
- doc_no：單據號碼／發票號碼，照單據上原樣抄寫，每一碼都要看清楚。有幾碼被污漬、摺痕蓋住時，只抄看得到的，並在 uncertain 寫「單號被蓋住」。
- 金額一律是數字，不要逗號或貨幣符號。
- amounts：這一頁每一個品項的「金額」欄，照順序只列數字，不要品名。看不清楚的那一列跳過，並寫在 uncertain。金額欄本來就空白的（例如只寫「1包」的贈品）直接跳過，不要自己用單價推算，也不要寫進 uncertain。
- 退空瓶、退空籃、退空桶：一般單據右邊的退瓶欄（手寫退幾個空瓶、空籃）不要管，不要寫進 handwritten 或 uncertain，也不要從 total 扣掉。退瓶的錢只看對帳單。
- handwritten：會影響金額的手寫字才寫（例如更正數量、劃掉一項、改過的總計），用一句中文說明。簽名、打勾、看不出意思的數字都不要寫。沒有就填空字串。
- vendor：如果是下面「已知廠商」之一，填清單上的簡稱。否則填簡短的名稱（去掉「股份有限公司」「有限公司」「企業社」）。vendor_full_name 填單據上的完整名稱。看不到就填空字串。
- category：從下面的分類中選最適合的一個。已知廠商就用清單上的分類。
${cats().map(c => `  - ${c}${CAT_HINT[c] ? '：' + CAT_HINT[c] : ''}`).join('\n')}
- only_supplies：看品項明細，買的全部都是不能吃的耗材、日用品（例如電池、垃圾袋、清潔劑、衛生紙、瓦斯罐）才填 true。只要有一樣是吃的、喝的或調味料，或是看不到品項、看不出是什麼，就填 false。印花、點數、折扣、購物袋不算品項。
- 看不清楚或沒把握的地方，寫在 uncertain（例如「單號第 3 碼看不清楚」）。不要猜數字：看不清楚就填 null，並寫進 uncertain。一切正常就給空陣列。
- 水費、電費、瓦斯費、電話網路費等帳單或繳費收據，doc_type 填「繳費單」：vendor 填公司簡稱（例如台灣自來水、台電），doc_no 填這一期的帳單號碼或繳費單號；沒有就填「用戶號碼-計費期別」（例如 12345678-11511），因為用戶號碼每期都一樣，只填它會被當成重複，date 用帳單的開單日期（沒有就用計費期間的最後一天）。
- 對帳單、總單（廠商列出好幾張單號和金額的總表，例如「客戶對帳單」）：doc_type 填「對帳單」。statement_lines 一行一行照抄，不要漏：日期、單號、金額（有稅就用含稅的應收金額）。金額是負的就填負數。kind：退空箱、退空瓶、退桶、退籃填「退空瓶」，一般進貨填「進貨」，其他加減項填「其他」。period_from／period_to 填帳款期間（YYYY-MM-DD）；total 填這期應付的總額；date 填列印或開立日期；amounts 給空陣列。
- 不是對帳單的單據：statement_lines 給空陣列，period_from／period_to 填 null。
- 照片裡沒有單據時，給一筆 doc_type「其他」，並在 uncertain 說明。
- 使用者有時會附上「使用者的提醒」，用來解釋手寫文字或說明要注意的事。以提醒為準來判讀；提醒說金額要扣掉、加上或更正時，total 填照提醒算好的金額，並在 handwritten 用一句話寫清楚原本多少、改成多少、為什麼。提醒跟這張照片無關就不要套用。提醒跟單據明顯衝突時，在 uncertain 說明。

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
    if (/credit|balance/i.test(e.message)) { creditGone(); return 'Claude 額度用完了。加值後回首頁按「改數字」更新餘額，就會自己接著讀'; }
    return '讀取失敗：' + e.message;
  }
  if (e instanceof Anthropic.APIConnectionError) return '網路不通，連線後按「重讀」';
  if (e instanceof Anthropic.APIError) return `Claude 回應錯誤（${e.status}）：${e.message}`;
  return e?.message || String(e);
}

async function readSlip(it, model) {
  it.status = 'reading'; it.error = ''; it.model = model || NEWER[it.model] || it.model || cfg().model;
  if (it.data && it.notes === defaultNotes(it.data)) it.notes = ''; // 自動帶的備註，重讀後要換新的
  save(it); refresh(it);
  try {
    if (!cfg().key) throw new Error('還沒設定 Claude 金鑰（右上角齒輪）');
    await needPhotos(it);
    if (it.pages && it.pages.length > 1) { // 接起來的單：每一頁各讀一次再合
      for (const p of it.pages) p.data = sameSlip(await claudeRead(it, p.photo), p.data);
      it.data = joinData(it.pages);
    } else {
      const list = await claudeRead(it, it.photo);
      const old = it.data;
      it.data = old && it.shot ? sameSlip(list, old) : list[0];
      it.pages = null;
      if (list.length > 1 && !it.shot) { // 一張照片有好幾張單 → 拆成好幾筆
        it.shot = 1;
        for (let k = 1; k < list.length; k++) {
          const x = { ...it, id: crypto.randomUUID(), srev: 0, created: it.created + k / 1000, hash: it.hash ? `${it.hash}#${k + 1}` : '', data: list[k], notes: '', status: 'ready', shot: k + 1 };
          items.set(x.id, x); await save(x);
        }
      }
    }
    it.status = 'ready'; it.tries = 0; store.set('creditOut', false);
  } catch (e) {
    if (!navigator.onLine || e instanceof Anthropic.APIConnectionError) { it.status = 'waiting'; it.error = ''; it.tries = (it.tries || 0) + 1; if (it.tries < 4) setTimeout(resume, 4000); }
    else { it.status = 'error'; it.error = errText(e); it.noCredit = it.error.startsWith('Claude 額度用完'); }
  }
  await save(it); refresh(it);
  for (const x of [...items.values()].filter(x => x === it || (it.shot === 1 && x.shot > 1 && !x.lock1 && x.hash && shotOf(x.hash) === shotOf(it.hash)))) await lockCheck(x);
  await joinAll();
  if (location.hash === '#review') renderReview();
}

// ───────── 9 月以前的單：再讀一次，兩次都是就自動清掉 ─────────
/** 鎖定以前的單回「日期」，不是就回空字串 */
function lockSig(it) {
  const y = yearIssue(it);
  return y?.kind === 'lock' ? y.fee || (isStmt(it) ? normDate(it.data.period_to) || datesOf(it.data).sort().pop() : y.from) : '';
}
/** 第一次讀到：排隊再讀一次。第二次日期也一樣：清掉。兩次不一樣就留著給使用者看 */
async function lockCheck(it) {
  const sig = items.has(it.id) && !it.lockKeep && (!it.dev || it.dev === DEV) && !it.data?._ed?.date && !it.data?._ed?.fee_month ? lockSig(it) : '';
  if (!sig || it.lock1 === sig) { if (sig) await dropLocked(it, sig); return; }
  const first = !it.lock1;
  it.lock1 = sig; await save(it);
  if (first && !store.get('creditOut', false)) { it.status = 'reading'; await save(it); refresh(it); readQueue.push(it.id); pumpReads(); }
}
async function dropLocked(it, sig) {
  const d = it.data, L = store.get('lockGone', []);
  L.unshift({ id: it.id, hash: [...new Set([it.hash, ...(it.gone || []), ...(it.pages || []).map(p => p.hash)].filter(Boolean))], day: sig, vendor: d.vendor || '', amount: num(d.total) });
  store.set('lockGone', L.slice(0, 200));
  if (urls.has(it.id)) { URL.revokeObjectURL(urls.get(it.id)); urls.delete(it.id); }
  hold.delete(it.id); items.delete(it.id); await dbDel(it.id);
  toast('讀了兩次都是 9 月以前的單，自動清掉了', 3500);
  if (atHome()) renderHome();
}
/** 以前讀過、還卡在「已鎖定」的，也補讀第二次 */
async function lockSweep() { for (const it of [...items.values()]) if (it.status === 'ready' && !it.lock1) await lockCheck(it); }
let lockOpen = false;
function renderLockGone() {
  const L = store.get('lockGone', []);
  $('#lock-box').innerHTML = !L.length ? '' : `<details class="lock-gone" ${lockOpen ? 'open' : ''}><summary>9 月以前的單，自動清掉 ${L.length} 張</summary>
    <ul>${L.map(x => `<li><span><span class="amt">${esc(slashDay(x.day))}</span>　${esc(x.vendor || '（沒有廠商）')}</span><span class="amt">${x.amount === null ? '' : money(x.amount)}</span><button type="button" data-lock="${x.id}">不是 9 月以前</button></li>`).join('')}</ul>
    <button type="button" class="link" data-lock="clear">清空這份紀錄</button></details>`;
}

$('#lock-box').addEventListener('toggle', e => { lockOpen = e.target.open; }, true);
$('#lock-box').addEventListener('click', e => {
  const id = e.target.closest('[data-lock]')?.dataset.lock, L = store.get('lockGone', []), x = L.find(y => y.id === id);
  if (id === 'clear') { if (!confirm('清空這份紀錄？之後再選到這些照片，會重新讀')) return; store.set('lockGone', []); }
  else if (x) {
    store.set('lockKeep', [...new Set([...store.get('lockKeep', []), ...x.hash.map(shotOf)])].slice(-200));
    store.set('lockGone', L.filter(y => y.id !== id && !y.hash.some(h => x.hash.map(shotOf).includes(shotOf(h)))));
    toast('請再選一次這張照片，這次會留給你看', 5000);
  } else return;
  renderLockGone();
});

/** 重讀時照片上有好幾張單：挑原本那一張 */
const sameSlip = (list, d) => (d && noKey(d.doc_no) && list.find(x => noKey(x.doc_no) === noKey(d.doc_no))) || list[0];

async function claudeRead(it, photo) {
  const j = cfg().key === 'demo' ? await mockRead(it) : await claudeReadImage(await blobToB64(photo), 'image/jpeg', it.model, it.hint);
  const list = (j.slips || []).filter(Boolean);
  if (!list.length) throw new Error('照片上看不到單據，請重拍一張');
  list.forEach(normalize);
  return list;
}

// ───────── 太長分開拍的單：自動接起來 ─────────
const pageOf = it => ({ photo: it.photo, pk: it.pk, pf: it.pf, hash: it.hash || '', data: it.data });
const pagesOf = it => it.pages && it.pages.length ? it.pages : [pageOf(it)];
const pageNos = it => [...new Set(pagesOf(it).flatMap(p => p.data.seen || [p.data.page_no]).filter(Boolean))];
const isStmt = it => it.data?.doc_type === '對帳單';
const lineKey = x => `${normDate(x.date)}|${noKey(x.doc_no)}|${num(x.amount)}`;

/** 好幾頁合成一張：廠商、單號、日期用第一個看得到的，總計用最後一頁印的 */
function joinData(pages, keep) {
  const ds = pages.map(p => p.data), first = k => ds.map(d => d[k]).find(v => v !== null && v !== undefined && v !== ''), last = k => ds.map(d => d[k]).filter(v => v !== null && v !== undefined && v !== '').pop() ?? null;
  const no = ds.map(d => d.doc_no).filter(v => rawNo(v)).sort((a, b) => rawNo(b).length - rawNo(a).length)[0] || null; // 有一頁的單號被污漬蓋到：用完整的那個
  const seen = new Set(), lines = ds.flatMap(d => d.statement_lines).filter(x => { const k = lineKey(x); if (seen.has(k)) return false; seen.add(k); return true; });
  const d = { ...ds[0], doc_type: first('doc_type'), vendor: first('vendor') || '', vendor_full_name: first('vendor_full_name') || '', date: first('date') || null, fee_month: first('fee_month') || null, doc_no: no,
    category: (ds.find(x => x.vendor) || ds[0]).category, only_supplies: ds.every(x => x.only_supplies === true), total: last('total'), tax: last('tax'), period_from: first('period_from') || null, period_to: last('period_to'),
    page_total: Math.max(0, ...ds.map(x => x.page_total || 0)) || null, part: ds.some(x => x.part === 'top') && !ds.some(x => x.part === 'rest') && last('total') === null ? 'top' : 'full',
    cut: ds.some(x => x.cut || x.part !== 'full'), amounts: ds.flatMap(x => x.amounts), handwritten: [...new Set(ds.map(x => x.handwritten).filter(Boolean))].join('；'), uncertain: [...new Set(ds.flatMap(x => no && rawNo(x.doc_no) !== rawNo(no) ? x.uncertain.filter(u => !/單號/.test(u)) : x.uncertain))], statement_lines: lines };
  for (const k of Object.keys(keep?._ed || {})) d[k] = keep[k]; // 使用者改過的欄位不要蓋掉
  if (keep?._ed) d._ed = keep._ed;
  return normalize(d);
}

/** 照片上下接成一張（同一張照片只放一次） */
async function stitch(pages) {
  const got = new Set(), bs = pages.filter(p => { const k = p.hash ? shotOf(p.hash) : p; if (got.has(k)) return false; got.add(k); return true; }).map(p => p.photo);
  if (bs.length < 2) return bs[0];
  const im = await Promise.all(bs.map(b => createImageBitmap(b)));
  let w = Math.min(1600, Math.max(...im.map(i => i.width))), h = im.reduce((a, i) => a + i.height * w / i.width, 0);
  const k = Math.min(1, Math.sqrt(12e6 / (w * h))); w = Math.round(w * k);
  const cv = document.createElement('canvas'); cv.width = w; cv.height = Math.round(h * k);
  let y = 0; for (const i of im) { const ih = i.height * w / i.width; cv.getContext('2d').drawImage(i, 0, y, w, ih); y += ih; }
  return new Promise(ok => cv.toBlob(b => ok(b || bs[0]), 'image/jpeg', 0.85));
}

const rawNo = v => String(v || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
/** 兩張拍到的是同一張單的不同頁（不是同一頁拍兩次）。頁碼有時會讀錯，品項金額大多不一樣也算 */
function otherPage(a, b) {
  if (Math.max(a.data.page_total || 0, b.data.page_total || 0) < 2) return false;
  const p = pageNos(a), q = pageNos(b);
  if (p.length && q.length && !p.some(n => q.includes(n))) return true;
  const m = a.data.amounts, rest = [...b.data.amounts], small = Math.min(m.length, rest.length);
  if (!small) return false;
  const hit = m.filter(x => { const i = rest.indexOf(x); if (i < 0) return false; rest.splice(i, 1); return true; }).length;
  return hit < small / 2;
}
/** 單號對不起來，但其他都說是同一張：廠商、日期、總頁數一樣，頁碼一張接一張，總價也一樣（或其中一頁沒印總價、單號只是少幾碼） */
function smudged(a, b) {
  const x = a.data, y = b.data, p = pageNos(a), q = pageNos(b), t = num(x.total), u = num(y.total), m = rawNo(x.doc_no), n = rawNo(y.doc_no);
  if (!x.vendor || x.vendor !== y.vendor || !normDate(x.date) || normDate(x.date) !== normDate(y.date)) return false;
  if (!(x.page_total > 1) || x.page_total !== y.page_total || !p.length || !q.length || p.some(k => q.includes(k))) return false;
  if (t !== null && u !== null) return near(t, u);
  return (t !== null || u !== null) && Math.min(m.length, n.length) >= 6 && Math.abs(m.length - n.length) <= 3 && (m.startsWith(n) || n.startsWith(m));
}
const sameOrBlank = (a, b) => !a || !b || a === b;
/** 同一張總單拍了兩次：回要留的那張。每一筆的日期、金額都要一樣；一張比較完整就留完整的 */
function stmtTwin(a, b) {
  const x = a.data, y = b.data, key = d => d.statement_lines.map(l => `${normDate(l.date)}|${num(l.amount)}`), p = key(x), q = key(y);
  if (!p.length || !q.length || !sameOrBlank(x.vendor, y.vendor) || !sameOrBlank(x.period_from, y.period_from) || !sameOrBlank(x.period_to, y.period_to)) return null;
  if (Math.min(p.length, q.length) < 3 && !(x.vendor && y.vendor && x.period_from && y.period_from)) return null; // 筆數太少又看不到是誰的，不敢說一樣
  if (num(x.total) !== null && num(y.total) !== null && !near(num(x.total), num(y.total))) return null;
  const within = (s, l) => { const r = [...l]; return s.every(k => { const i = r.indexOf(k); if (i < 0) return false; r.splice(i, 1); return true; }); };
  return within(q, p) ? a : within(p, q) ? b : null;
}

/** a 在前、b 在後，是不是同一張單的不同頁 */
function samePaper(a, b) {
  const x = a.data, y = b.data;
  if (!x || !y || isStmt(a) !== isStmt(b) || x.doc_type === '其他' || y.doc_type === '其他') return false;
  if (x.vendor && y.vendor && x.vendor !== y.vendor) return false;
  if (!isStmt(a) && x.date && y.date && normDate(x.date) !== normDate(y.date)) return false; // 日期、單號都要對得上
  const newPage = !pageNos(b).some(n => pageNos(a).includes(n)) || otherPage(a, b);
  if (isStmt(a)) return (x.vendor && y.vendor ? true : !!(x.vendor || y.vendor) && !!x.period_from && newPage) && (x.period_from || '') === (y.period_from || '') && (x.period_to || '') === (y.period_to || '')
    && y.statement_lines.length > 0 && !y.statement_lines.some(l => x.statement_lines.some(m => lineKey(l) === lineKey(m)));
  if (!noKey(x.doc_no) || noKey(x.doc_no) !== noKey(y.doc_no)) return smudged(a, b);
  const paged = Math.max(x.page_total || 0, y.page_total || 0) > 1, half = (num(x.total) === null) !== (num(y.total) === null);
  return half || (newPage && paged); // 一張有總價、一張沒有：不管第幾頁，都是同一張單
}

/** 不記細項，所以一般單據只要有總價的那一頁：其他頁（照片也）不留。總單每一頁都有要記的單號，不能丟 */
function keepTotalPage(it) {
  if (isStmt(it) || !it.pages || it.pages.length < 2) return false;
  const ok = [...it.pages].reverse().filter(x => num(x.data.total) !== null && x.data.vendor && noKey(x.data.doc_no));
  const p = ok.find(x => rawNo(x.data.doc_no) === rawNo(it.data.doc_no)) || ok[0]; // 單號看得清楚的那頁優先
  if (!p) return false; // 還沒看到總價，或有總價的那張看不到單號：先都留著
  const seen = pageNos(it);
  it.gone = [...(it.gone || []), ...it.pages.filter(x => x !== p).map(x => x.hash)].filter(Boolean); // 同一張照片再選一次，不用重讀
  Object.assign(it, { photo: p.photo, pk: p.pk, pf: p.pf, hash: p.hash, pages: null });
  Object.assign(it.data, { seen, page_no: p.data.page_no });
  return true;
}

async function joinInto(host, it) {
  await needPhotos(host); await needPhotos(it);
  const pages = pagesOf(host).concat(pagesOf(it)).map((p, i) => [p, i]).sort((a, b) => (a[0].data.page_no || 99) - (b[0].data.page_no || 99) || a[1] - b[1]).map(x => x[0]);
  const before = num(host.data.total), nos = pageNos(host), again = !pageNos(it).length || pageNos(it).some(n => nos.includes(n));
  host.v = (host.v || 0) + 1; // 換了照片和內容，卡片要重畫
  host.pages = pages; host.data = joinData(pages, host.data); host.gone = [...(host.gone || []), ...(it.gone || [])];
  if (again) host.data.cut = true; // 同一頁拍兩次，品項金額會重複，就不拿來核對總價
  if (!keepTotalPage(host)) host.photo = await stitch(pages);
  if (host.status === 'confirmed' && num(host.data.total) !== before) host.status = 'ready';
  if (urls.has(host.id)) { URL.revokeObjectURL(urls.get(host.id)); urls.delete(host.id); }
  items.delete(it.id); await save(host); await dbDel(it.id);
  refresh(host);
}

let joinChain = Promise.resolve();
const joinAll = () => (joinChain = joinChain.then(joinNow).catch(e => console.warn('接頁失敗', e)));
async function joinNow() {
  await keepOne();
  await joinPages();
  await keepOne(); // 分頁單接好以後，才看得出是同一張
}
/** 廠商、單號、金額都一樣的，自動只留一張。每台都留最早加入的那張，才不會兩台各清掉一張、變成都沒有 */
const editing = it => { const s = document.activeElement?.closest?.('.slide'); return !!s && s.dataset.id === it.id && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName); };
async function keepOne() {
  if (doWrite.busy) return;
  const first = [];
  let n = 0;
  for (const it of [...items.values()].sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1))) {
    const d = it.data, k = d && noKey(d.doc_no);
    if (!d || it.noJoin || !['ready', 'confirmed'].includes(it.status) || editing(it)) continue;
    if (isStmt(it)) { // 總單拍兩次
      const o = first.find(x => isStmt(x) && stmtTwin(x, it));
      if (!o) { first.push(it); continue; }
      const full = stmtTwin(o, it), part = full === o ? it : o, same = part.data.statement_lines.length === full.data.statement_lines.length;
      if (full === it) first[first.indexOf(o)] = it;
      for (const f of ['vendor', 'vendor_full_name', 'period_from', 'period_to', 'total']) if (full.data[f] === null || full.data[f] === '' || full.data[f] === undefined) { full.data[f] = part.data[f]; if (f === 'vendor' && full.data.vendor) full.data.category = part.data.category; }
      await dropTwin(full, part, same); n++;
      continue;
    }
    if (!k || !d.vendor || num(d.total) === null) continue;
    const keep = first.find(o => !isStmt(o) && o.data.vendor === d.vendor && noKey(o.data.doc_no) === k && near(num(o.data.total), num(d.total)));
    if (!keep) { first.push(it); continue; }
    if (otherPage(keep, it)) continue; // 同一張單的第 1、2 頁（每頁都印總價）：不是重複，交給 joinPages 接起來
    await dropTwin(keep, it, true); n++;
  }
  if (!n) return;
  if (location.hash === '#review') renderReview(); else if (atHome()) renderHome(); else if (location.hash === '#write') renderWrite();
  toast(`重複的 ${n} 張自動清掉了，一樣的只留一張`, 3500);
}
/** 清掉 it、留 keep。same＝內容一樣，it 已經確認或改過就照它的 */
async function dropTwin(keep, it, same) {
  const d = it.data;
  if (same && keep.status === 'ready' && (it.status === 'confirmed' || (d._ed && !keep.data._ed))) { // 要清掉的那張已經確認或改過：照它的
    Object.assign(keep, { data: d, notes: it.notes, status: it.status, yearOk: it.yearOk, force: it.force, v: (keep.v || 0) + 1 });
    if (it.queued) keep.queued = true;
  }
  keep.gone = [...new Set([...(keep.gone || []), ...(it.gone || []), it.hash, ...(it.pages || []).map(p => p.hash)])].filter(Boolean); // 同一張照片再選一次，不用重讀
  if (urls.has(it.id)) { URL.revokeObjectURL(urls.get(it.id)); urls.delete(it.id); }
  hold.delete(it.id); items.delete(it.id);
  await save(keep); await dbDel(it.id);
}
async function joinPages() {
  for (const it of reviewList()) {
    if (!items.has(it.id) || !['ready', 'confirmed'].includes(it.status) || it.noJoin || !it.data) continue;
    const done = it.status === 'confirmed'; // 兩頁都按過確認：總價一樣才接，不然會記兩次
    if (done && (doWrite.busy || it.queued)) continue;
    const list = reviewList(), at = list.indexOf(it);
    const mine = o => !o.dev || o.dev === DEV; // 兩張都是別台拍的，讓那一台接
    let host = list.find(o => o !== it && !o.noJoin && ['ready', 'confirmed'].includes(o.status) && (mine(o) || mine(it)) && (!done || (o.status === 'confirmed' && !o.queued && !isStmt(o) && near(num(o.data.total), num(it.data.total)))) && samePaper(o, it));
    // 看不到表頭的下半截：接到前一張（前一張要是還沒有總計的）
    const prev = list[at - 1];
    if (!host && !done && mine(it) && it.data.part === 'rest' && !noKey(it.data.doc_no) && prev && prev.status === 'ready' && !prev.noJoin && prev.data && !isStmt(prev) && num(prev.data.total) === null) host = prev;
    if (host) await (host.created <= it.created || host.status === 'confirmed' ? joinInto(host, it) : joinInto(it, host));
  }
}

/** 接錯了：拆回一頁一張 */
async function splitPages(it) {
  try { await needPhotos(it); } catch (e) { toast('照片還沒下載好：' + e.message, 4000); return; }
  const pages = it.pages;
  for (let k = 1; k < pages.length; k++) {
    const x = { ...it, id: crypto.randomUUID(), created: it.created + k / 1000, photo: pages[k].photo, pk: pages[k].pk, pf: pages[k].pf, srev: 0, hash: pages[k].hash, data: pages[k].data, pages: null, notes: '', status: 'ready', noJoin: true };
    items.set(x.id, x); await save(x);
  }
  Object.assign(it, { photo: pages[0].photo, pk: pages[0].pk, pf: pages[0].pf, hash: pages[0].hash, data: pages[0].data, pages: null, status: 'ready', noJoin: true });
  if (urls.has(it.id)) { URL.revokeObjectURL(urls.get(it.id)); urls.delete(it.id); }
  await save(it); refresh(it); renderReview();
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
        { type: 'text', text: `請讀這張照片上的單據。今天是 ${dayStr(new Date())}（民國 ${new Date().getFullYear() - 1911} 年），單據大多是最近幾個月的，年份請看清楚；單據上沒寫年份，就用離今天最近、已經過了的那一年。` + (hint && hint.trim() ? `\n\n使用者的提醒：\n${hint.trim()}` : '') },
      ],
    }],
  });
  learnPer(model, addCost(res.model || model, res.usage));
  if (res.stop_reason === 'refusal') throw new Error('Claude 拒絕讀這張照片，請換一張再試');
  if (res.stop_reason === 'max_tokens') throw new Error('單據太長沒讀完，請按「用 Opus 重讀」');
  if (res.stop_reason === 'schema_enforcement_failed') throw new Error('讀到的內容格式不對，請按「重讀」');
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  try { return JSON.parse(text); }
  catch { throw new Error('讀到的內容格式不對，請按「重讀」'); }
}

/** 記住實際平均一張多少錢，之後預估用（舊的慢慢淡掉） */
function learnPer(k, usd) {
  if (!usd) return;
  const p = store.get('per', {}), o = p[k] || { usd: 0, n: 0 }, f = o.n >= 40 ? 0.5 : 1;
  p[k] = { usd: o.usd * f + usd, n: o.n * f + 1 }; store.set('per', p);
}
function addCost(model, u) {
  if (!u) return 0;
  const [pin, pout] = PRICE[model] || PRICE[OPUS];
  const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.1;
  const usd = (inTok * pin + (u.output_tokens || 0) * pout) / 1e6;
  const now = new Date(), m = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}`;
  const c = store.get('cost', {});
  c[m] = c[m] || { usd: 0, n: 0 };
  c[m].usd += usd; c[m].n += 1;
  store.set('cost', c);
  store.set('creditPend', store.get('creditPend', 0) + usd);
  clearTimeout(creditTimer); creditTimer = setTimeout(flushCredit, 5000);
  return usd;
}

/** 單據上的店名對到已經有的廠商：一模一樣、單據名稱一樣，或只是少寫、多寫後面幾個字（只對得到一家才算） */
function findVendor(name, full) {
  const vs = vendors(), n = String(name || '').trim(), hit = vs.find(x => x.name === n) || vs.find(x => x.alias && x.alias === full);
  if (hit || n.length < 2) return hit;
  const like = vs.filter(x => x.name.startsWith(n) || (x.name.length > 2 && n.startsWith(x.name)));
  return like.length === 1 ? like[0] : undefined;
}
const FOOD_ETC = '其他食材', supplies = () => cats().find(c => /耗材/.test(c));

function normalize(d) {
  if (Array.isArray(d.items)) { d.amounts = d.items.map(x => num(x.amount)).filter(a => a !== null); delete d.items; } // 舊版讀的單：細項不要了
  d.amounts = Array.isArray(d.amounts) ? d.amounts : [];
  d.uncertain = Array.isArray(d.uncertain) ? d.uncertain : [];
  d.statement_lines = Array.isArray(d.statement_lines) ? d.statement_lines : [];
  const fixDate = v => {
    const m = String(v || '').match(/(\d{2,4})\D+(\d{1,2})\D+(\d{1,2})/);
    if (!m) return v || null;
    let y = Number(m[1]); if (y < 1911) y += 1911;
    return `${y}-${pad2(m[2])}-${pad2(m[3])}`;
  };
  if (d.date) d.date = fixDate(d.date);
  const fee = String(d.fee_month || '').match(/^(\d{2,4})\D+(\d{1,2})$/), fy = fee ? Number(fee[1]) + (Number(fee[1]) < 1911 ? 1911 : 0) : 0;
  d.fee_month = fee && isMon(`${fy}.${pad2(fee[2])}`) && d.doc_type !== '對帳單' ? `${fy}.${pad2(fee[2])}` : null;
  if (d.fee_month && !d._ed?.fee_month && d.date && Math.abs(mIdx(d.fee_month) - mIdx(monOf(normDate(d.date)))) > 3) d.fee_month = null; // 差太多，多半是讀錯
  d.period_from = d.period_from ? fixDate(d.period_from) : null;
  d.period_to = d.period_to ? fixDate(d.period_to) : null;
  d.statement_lines.forEach(x => { if (x.date) x.date = fixDate(x.date); });
  const v = findVendor(d.vendor, d.vendor_full_name);
  if (v) { d.vendor = v.name; if (v.category && !d._ed?.category) d.category = newCat(v.category); }
  if (d.category === FOOD_ETC && d.only_supplies === true && !d._ed?.category && supplies()) d.category = supplies(); // 什麼都賣的店：這張只買耗材
  d.category = newCat(d.category);
  if (!cats().includes(d.category) && !d._newCat && !d.catGroup) d.category = cats()[0];
  return d;
}

/** 這個月損益上「分類」那一行手打的金額（看帳存的資料裡找） */
function manualOf(month, cat) {
  const m = (books()?.months || []).find(x => x.month === month);
  const r = m && (m.pl || []).find(x => x[1] === cat);
  return r ? r[3] : null;
}

// ───────── 每月固定費用 ─────────
/** 每項的 list 是 [{from, amount}]：從哪個月開始是多少錢，0＝取消（試算表後端存的） */
const fixedList = () => store.get('info', {})?.fixed || null;
const fixedOf = name => (fixedList() || []).find(x => x.name === name) || null;
const fixedAt = (x, month) => x.list.reduce((a, y) => y.from <= month ? y.amount : a, 0);
const monOf = date => /^\d{4}-\d{2}/.test(date || '') ? date.slice(0, 7).replace('-', '.') : '';
/** 這張單記到哪個月：單子上寫明是哪個月的費用就照那個月，沒寫照單據日期 */
const slipMonth = d => d.fee_month || monOf(normDate(d.date));
/** 費用的月份跟單據日期不同月 */
const feeOff = d => !!d.fee_month && !!d.date && d.fee_month !== monOf(normDate(d.date));
const monShort = m => (m.slice(0, 4) === String(new Date().getFullYear()) ? '' : `${m.slice(0, 4)} 年 `) + `${Number(m.slice(5))} 月`;
/** 這張單就是某個月的固定費用（分類、金額都一樣）→ 回那個月。月底開下個月的單也算 */
function fixedHit(d) {
  const x = fixedOf(d.category), t = num(d.total), m = slipMonth(d);
  if (!x || !(t > 0) || !m) return '';
  return (d.fee_month ? [m] : [m, mName(mIdx(m) + 1)]).find(y => y >= FIRST_NEW && near(fixedAt(x, y), t)) || '';
}
/** 分類是固定費用、但金額不一樣 → 回那個月固定的金額 */
function fixedClash(d) {
  const x = fixedOf(d.category), m = slipMonth(d);
  return x && m >= FIRST_NEW && num(d.total) !== null && !fixedHit(d) ? fixedAt(x, m) : 0;
}

function renderFixed() {
  const L = fixedList(), box = $('#fixed-box'), cur = ymOf(new Date());
  const html = !L ? '' : `<h2 class="sub">固定費用<small>每個月自動算，按一下可以改</small></h2><ul class="fixed">${L.map(x => {
    const now = fixedAt(x, cur), past = x.list.filter(y => y.from <= cur && y.from > '0000.00').pop(), next = x.list.filter(y => y.from > cur);
    const t = [];
    if (!now && !past && next.length) { /* 還沒開始，下面會寫從哪個月起 */ }
    else if (!now) t.push(past ? `${monShort(past.from)}起取消，有單子才記` : '沒有固定金額，有單子才記');
    else if (past) t.push(`${monShort(past.from)}起是這個價錢`);
    next.forEach(y => t.push(`<b>${monShort(y.from)}起${y.amount ? (now || past ? '改 ' : '') + money(y.amount) : '取消'}</b>`));
    return `<li><button data-fixed="${esc(x.name)}" class="${now ? '' : 'off'}"><span class="fx-n">${esc(x.name)}${t.length ? `<small>${t.join('<br>')}</small>` : ''}</span><span class="${now ? 'amt' : 'fx-off'}">${now ? money(now) : !past && next.length ? '還沒開始' : '已取消'}</span>${icon('next')}</button></li>`;
  }).join('')}<li><button data-fixed-add class="fx-add">${icon('plus')}<span class="fx-n">新增固定項目</span></button></li></ul>`;
  if (box.dataset.sig !== html) { box.dataset.sig = html; box.innerHTML = html; }
}

function fixedFlow(name, opt = {}) {
  const x = fixedOf(name);
  if (!x) return;
  const cur = ymOf(new Date()), now = fixedAt(x, cur), pages = (books()?.months || []).map(m => m.month).filter(m => m >= FIRST_NEW).sort();
  const lastPage = [...pages, cur].sort().pop(), next = x.list.filter(y => y.from > lastPage);
  const start = opt.month && opt.month >= FIRST_NEW ? opt.month : cur, opts = [];
  for (let i = mIdx(FIRST_NEW), end = Math.max(mIdx(cur), mIdx(start)) + 12; i <= end; i++) opts.push(mName(i));
  let stop = !!opt.stop;
  const amount = () => stop ? 0 : num(dlgVal('amount').replace(/[^\d.]/g, ''));
  const paint = () => {
    const from = dlgVal('from'), a = amount(), ok = a !== null && (stop || a > 0);
    $('#fx-amt').hidden = stop;
    $('#dlg-body').querySelectorAll('[data-dlg=price],[data-dlg=stop]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.dlg === 'stop') === stop)));
    // 列出每個月會變成多少：已經開始記的月份，加上從那個月開始
    const ms = [...new Set([...pages, cur, from])].sort(), txt = v => v ? money(v) : '不算';
    const rows = ms.map(m => { const o = fixedAt(x, m), n = m >= from && ok ? a : o; return `<li class="${o !== n ? 'chg' : ''}"><span>${monShort(m)}${m === from && ok ? '<em>從這個月開始</em>' : ''}</span><span class="amt">${o !== n ? `<s>${txt(o)}</s> ${txt(n)}` : txt(o)}</span></li>`; });
    if (ok) rows.push(`<li class="chg"><span>之後每個月</span><span class="amt">${txt(a)}</span></li>`);
    $('#fx-list').innerHTML = rows.join('');
    const drop = x.list.filter(y => y.from > from), w = [];
    if (ok && drop.length) w.push(['warn', `原本排好的「${drop.map(y => `${monShort(y.from)}起${y.amount ? money(y.amount) : '取消'}`).join('、')}」會拿掉`]);
    const same = ok && !drop.length && ms.every(m => m < from || near(fixedAt(x, m), a));
    $('#fx-warn').innerHTML = w.map(([c, t]) => `<li class="${c}">${esc(t)}</li>`).join('');
    const b = $('#dlg-body').querySelector('[data-dlg=save]');
    b.disabled = !ok || same;
    b.textContent = same ? '跟現在一樣' : !ok ? '先打新的金額' : stop ? `${monShort(from)}起取消` : `${monShort(from)}起改成 ${money(a)}`;
  };
  const send = async (btn, body, msg) => {
    btn.disabled = true; btn.textContent = '寫入中…';
    try {
      const j = await callSheet({ action: 'fixed', name, ...body }), i = store.get('info', null);
      if (i) { i.fixed = j.fixed; store.set('info', i); }
      closeDlg(); toast(msg, 3500);
      if (location.hash === '#review') renderReview(); else renderHome();
      reloadBooks();
    } catch (e) { paint(); toast('沒改到：' + e.message, 4000); }
  };
  openDlg(`固定費用：${name}`, `<p class="fx-now">現在 <b class="amt">${now ? money(now) : '已取消'}</b></p>
    ${next.map(y => `<div class="fx-next"><span>已排好：${monShort(y.from)}起${y.amount ? '改 ' + money(y.amount) : '取消'}</span><button class="small-btn" data-dlg="drop" data-from="${y.from}">不改了</button></div>`).join('')}
    <div class="cat-group"><button type="button" data-dlg="price">改價錢</button><button type="button" data-dlg="stop">取消</button></div>
    <div class="f grid2">
      <label class="full">從哪個月開始<select data-e="from">${opts.map(m => `<option value="${m}" ${m === start ? 'selected' : ''}>${monTxt(m)}${m === cur ? '（這個月）' : ''}</option>`).join('')}</select></label>
      <label class="full" id="fx-amt">新的金額（每個月）<input class="total" data-e="amount" inputmode="decimal" autocomplete="off" placeholder="${now || ''}"></label>
    </div>
    <ul class="fx-list" id="fx-list"></ul>
    <ul class="warns" id="fx-warn"></ul>
    <p class="muted dlg-note">取消之後不會再自動算，拍到單子才記。沒取消的，拍到一樣金額的單子會自動跳過。</p>
    <div class="actions"><button class="big-btn ok-btn" data-dlg="save" disabled></button><button class="big-btn" data-dlg="close">不改</button></div>
    ${!now && !next.length ? '<button class="link-btn full" data-dlg="remove">不用了，從清單拿掉</button>' : ''}`, {
    remove: btn => send(btn, { remove: true }, `${name}從清單拿掉了`),
    input: paint, change: paint,
    price: () => { stop = false; paint(); }, stop: () => { stop = true; paint(); },
    drop: btn => send(btn, { drop: btn.dataset.from }, `拿掉了，${name}維持原本的`),
    save: btn => { const from = dlgVal('from'), a = amount(); send(btn, { from, amount: a }, stop ? `${name}：${monShort(from)}起取消` : `${name}：${monShort(from)}起 ${money(a)}`); },
  });
  paint();
}

/** 新增一個每個月固定的項目：名稱、金額、從哪個月開始 */
function fixedAdd() {
  const cur = ymOf(new Date()), used = (fixedList() || []).map(x => x.name), pages = (books()?.months || []).filter(m => m.month >= FIRST_NEW);
  const sug = cats().filter(c => !isFood(c) && !used.includes(c) && c !== INS), opts = [];
  for (let i = mIdx(FIRST_NEW); i <= mIdx(cur) + 12; i++) opts.push(mName(i));
  const nm = () => dlgVal('name').trim(), amt = () => num(dlgVal('amount').replace(/[^\d.]/g, ''));
  const paint = () => {
    const n = nm(), a = amt(), from = dlgVal('from'), dup = used.includes(n), ok = n && !dup && a > 0;
    $('#dlg-body').querySelectorAll('[data-dlg=pick]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.n === n)));
    const w = [], hit = pages.filter(m => m.month >= from && m.slips.some(s => s.category === n));
    if (dup) w.push(['bad', `「${n}」已經在清單裡了，回首頁按它就能改`]);
    if (ok) hit.forEach(m => w.push(['warn', `${monShort(m.month)}已經有「${n}」的單子 ${money(m.slips.filter(s => s.category === n).reduce((t, s) => t + s.amount, 0))}，固定費用會再加上去。如果是同一筆，請從下個月開始`]));
    if (ok && !hit.length) w.push(['ok-li', `${monShort(from)}起，每個月自動算 ${money(a)}`]);
    $('#fx-warn').innerHTML = w.map(([c, t]) => `<li class="${c}">${esc(t)}</li>`).join('');
    const b = $('#dlg-body').querySelector('[data-dlg=save]');
    b.disabled = !ok; b.textContent = !n ? '先打名稱' : dup ? '已經有了' : !(a > 0) ? '先打金額' : `新增「${n}」`;
  };
  openDlg('新增固定項目', `<div class="f grid2">
      <label class="full">名稱<input data-e="name" maxlength="20" autocomplete="off" placeholder="例如：保全、清潔費"></label>
      ${sug.length ? `<div class="full fx-sug" role="group" aria-label="常用的名稱">${sug.map(c => `<button type="button" class="small-btn" data-dlg="pick" data-n="${esc(c)}" aria-pressed="false">${esc(c)}</button>`).join('')}</div>` : ''}
      <label class="full">金額（每個月）<input class="total" data-e="amount" inputmode="decimal" autocomplete="off"></label>
      <label class="full">從哪個月開始<select data-e="from">${opts.map(m => `<option value="${m}" ${m === cur ? 'selected' : ''}>${monTxt(m)}${m === cur ? '（這個月）' : ''}</option>`).join('')}</select></label>
    </div>
    <ul class="warns" id="fx-warn"></ul>
    <p class="muted dlg-note">之後拍到同一類、一樣金額的單子會自動跳過，不會重複算。</p>
    <div class="actions"><button class="big-btn ok-btn" data-dlg="save" disabled></button><button class="big-btn" data-dlg="close">不新增</button></div>`, {
    input: paint, change: paint,
    pick: b => { $('#dlg-body').querySelector('[data-e=name]').value = b.dataset.n; paint(); },
    save: async btn => {
      const name = nm(), from = dlgVal('from'), amount = amt();
      btn.disabled = true; btn.textContent = '寫入中…';
      try {
        const j = await callSheet({ action: 'fixed', add: true, name, from, amount }), i = store.get('info', null);
        if (i) { i.fixed = j.fixed; store.set('info', i); }
        closeDlg(); toast(`新增了：${name} ${money(amount)}，${monShort(from)}起`, 3500);
        renderHome(); reloadBooks(); ping(true);
      } catch (e) { paint(); toast('沒新增到：' + e.message, 4500); }
    },
  });
  paint();
}

// ───────── 沒單據的支出：手續費、計程車這種，填一填直接記進試算表（跟單據放在同一張清單，不用照片） ─────────
const FEE = '平台與刷卡手續費'; // 各平台加在一起，一個月記一筆總數（使用者自己加）
/** 那個月已經記過的手續費 */
const feeDone = m => plainRows().filter(s => s.month === m && s.category === FEE);
const NO_SLIP = '沒有單據';
/** 指紋 n- 開頭的就是沒單據的 */
const noSlip = s => /^n-/.test(s.hash || '');
const plainRows = () => (books()?.months || []).filter(m => m.month >= FIRST_NEW).flatMap(m => m.slips.filter(noSlip).map(s => ({ ...s, month: m.month })));
/** 哪幾個月的手續費還沒記 */
const feeMiss = () => cats().includes(FEE) ? missingMonths(FEE) : [];

function renderPlain() {
  const box = $('#plain-box'), miss = feeMiss(), from = prevMonth();
  const L = plainRows().filter(s => s.month >= from).sort((a, b) => b.month.localeCompare(a.month) || normDate(b.date).localeCompare(normDate(a.date)));
  const html = !books() ? '' : `<h2 class="sub">沒單據的支出<small>手續費、計程車這種</small></h2><ul class="fixed">${
    miss.length ? `<li><button data-plain-fee="${miss[0]}"><span class="fx-n">${FEE}</span><span class="fx-miss">缺 ${miss.map(m => Number(m.slice(5))).join('、')} 月</span>${icon('next')}</button></li>` : ''}${
    L.map(s => `<li><button data-plain="${esc(s.row)}" data-m="${esc(s.month)}"><span class="fx-n">${esc(s.vendor)}<small>${monShort(s.month)}${s.category === s.vendor ? '' : `　${esc(s.category)}`}</small></span><span class="amt">${money(s.amount)}</span>${icon('next')}</button></li>`).join('')
  }<li><button data-plain-add class="fx-add">${icon('plus')}<span class="fx-n">記一筆</span></button></li></ul>`;
  if (box.dataset.sig !== html) { box.dataset.sig = html; box.innerHTML = html; }
}

/** 那個月的哪一天：這個月就今天，過完的月份就最後一天 */
const dayIn = m => m === ymOf(new Date()) ? dayStr(new Date()) : dayStr(new Date(Number(m.slice(0, 4)), Number(m.slice(5)), 0));

/** opt.month、opt.category：先幫忙選好；old：改以前記的那一筆 */
function plainFlow(opt = {}, old = null) {
  const cur = ymOf(new Date()), ms = [];
  for (let i = mIdx(FIRST_NEW); i <= mIdx(cur); i++) ms.push(mName(i));
  const m0 = old ? old.month : opt.month || cur;
  if (!ms.includes(m0)) ms.push(m0);
  const sug = [...new Set([...(cats().includes(FEE) ? [FEE] : []), ...plainRows().reverse().map(s => s.vendor)])].slice(0, 10);
  const catList = [...new Set([...cats().filter(c => c !== INS), ...(old ? [old.category] : [])])];
  const el = k => $('#dlg-body').querySelector(`[data-e="${k}"]`), nm = () => dlgVal('name').trim(), amt = () => num(dlgVal('amount').replace(/[^\d.]/g, ''));
  const name0 = old ? old.vendor : opt.category === FEE ? FEE : '';
  let id = '', sent = '', ownCat = !!old, ownMon = !!(old || opt.month), busy = false;
  const guess = n => /手續費/.test(n) && cats().includes(FEE) ? FEE : catOfVendor(n);
  const paint = () => {
    const n = nm(), a = amt(), m = dlgVal('month'), c = dlgVal('category'), day = dlgVal('date'), w = [];
    $('#dlg-body').querySelectorAll('[data-dlg=pick]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.n === n)));
    const okDay = /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= firstDay() && ms.includes(monOf(day)), ok = n && a > 0 && c && okDay;
    if (day && !okDay) w.push(['bad', day < firstDay() ? LOCKED : '日期還沒到，請看一下']);
    const fee = !old && c === FEE && okDay ? feeDone(m) : [];
    if (fee.length) w.push(['warn', `${monShort(m)}的手續費已經記過 ${money(fee.reduce((t, r) => t + num(r.amount), 0))}，這筆會再加上去。要改總數的話，在首頁或看帳按那一筆改`]);
    else if (n && okDay && !old) recordedAll().filter(r => r.vendor === n && monOf(r.date) === m).forEach(r => w.push(['warn', `${monShort(m)}已經記過「${n}」${money(r.amount)}（${slashDay(r.date).slice(5)}），這筆會再加上去`]));
    const x = c && fixedOf(c), f = x && okDay ? fixedAt(x, m) : 0, man = c && okDay && !x ? manualOf(m, c) : 0;
    if (f) w.push(['warn', `「${c}」每個月固定已經算 ${money(f)}，這筆會再加上去。同一筆錢不要算兩次`]);
    if (man) w.push(['warn', `${monShort(m)}「${c}」已經手打了 ${money(man)}，這筆會再加上去。同一筆錢不要算兩次`]);
    $('#fx-warn').innerHTML = w.map(([k, t]) => `<li class="${k}">${esc(t)}</li>`).join('');
    const b = $('#dlg-body').querySelector('[data-dlg=save]'), more = $('#dlg-body').querySelector('[data-dlg=more]');
    b.disabled = !ok || busy; if (more) more.disabled = !ok || busy;
    b.textContent = !n ? '先填項目' : !(a > 0) ? '先填金額' : !c ? '先選分類' : !okDay ? '日期要改' : old ? '儲存' : `記到 ${monShort(m)}：${money(a)}`;
  };
  const save = async (btn, more) => {
    if (busy) return;
    const n = nm(), amount = amt(), day = dlgVal('date'), month = monOf(day), category = dlgVal('category'), memo = dlgVal('notes').trim();
    if (!old && recordedAll().some(r => r.vendor === n && r.date === day && near(r.amount, amount)) && !confirm(`${slashDay(day)} 已經記過「${n}」${money(amount)}。\n\n還是要再記一筆嗎？`)) return;
    const fee = !old && category === FEE ? feeDone(month) : [];
    if (fee.length && !confirm(`${monShort(month)}的手續費已經記過 ${money(fee.reduce((t, r) => t + num(r.amount), 0))}。\n\n還是要再加 ${money(amount)} 上去嗎？`)) return;
    const slip = { month, date: slashDay(day), vendor: n, no: old ? old.no : '', category, amount, notes: [NO_SLIP, memo].filter(Boolean).join('；') };
    busy = true; paint(); btn.textContent = '寫入中…';
    try {
      const h = store.get('history', []);
      if (old) {
        await callSheet({ action: 'update', old: { month: old.month, row: old.row, vendor: old.vendor, no: old.no, amount: old.amount, date: old.date }, slip });
        const r = h.find(x => x.hash === old.hash);
        if (r) { Object.assign(r, slip, { date: day }); store.set('history', h); }
        closeDlg(); toast('改好了');
      } else {
        id = id || 'n-' + crypto.randomUUID().slice(0, 13); // 斷線再按一次，同一筆不會記兩次
        const sig = JSON.stringify(slip), first = sent || sig; sent = first;
        const res = (await callSheet({ action: 'write', slips: [{ ...slip, id, hash: id }] })).results[0];
        if (!res.ok) throw new Error(res.msg);
        const real = JSON.parse(res.skipped ? first : sig); // 前一次其實有寫到：以寫進去的那筆為準
        h.unshift({ ...real, date: normDate(real.date), hash: id, at: Date.now() });
        store.set('history', h.slice(0, 1500));
        // 首頁先顯示，等一下再跟試算表對
        const b = books(), bm = b?.months?.find(x => x.month === real.month);
        if (bm && res.row) {
          bm.slips.push({ ...real, row: res.row, photo: '', hash: id });
          const r = (bm.pl || []).find(x => x[1] === real.category); if (r) r[2] = (Number(r[2]) || 0) + real.amount;
          store.set('books', b);
        }
        id = ''; sent = '';
        const off = res.skipped && first !== sig;
        toast(off ? `剛剛那次其實已經記進去了：${real.vendor} ${money(real.amount)}。要改的話，在首頁按那一筆` : `記好了：${monShort(real.month)} ${real.vendor} ${money(real.amount)}`, off ? 6000 : 3000);
        if (more && !off) { el('name').value = ''; el('amount').value = ''; el('notes').value = ''; busy = false; paint(); el('name').focus(); } else closeDlg();
      }
      if (atHome()) renderHome();
      reloadBooks(); ping(true);
    } catch (e) { busy = false; if (btn.dataset.dlg === 'more') btn.textContent = '記下來，再記一筆'; paint(); toast(`${old ? '沒改到' : '沒記到'}：${e instanceof TypeError ? '連線中斷，再按一次就好，不會重複記' : e.message}`, 4500); return; }
    if (more && $('#dlg').open) btn.textContent = '記下來，再記一筆';
  };
  openDlg(old ? '改這一筆' : '記沒單據的支出', `<div class="f grid2">
      <label class="full">項目<input data-e="name" maxlength="30" autocomplete="off" placeholder="例如：計程車" value="${esc(name0)}"></label>
      ${old ? '' : `<div class="full fx-sug" role="group" aria-label="常用的項目">${sug.map(c => `<button type="button" class="small-btn" data-dlg="pick" data-n="${esc(c)}" aria-pressed="false">${esc(c)}</button>`).join('')}</div>`}
      <label class="full">金額<input class="total" data-e="amount" inputmode="decimal" autocomplete="off" value="${esc(old ? old.amount : '')}"></label>
      <label>哪個月的<select data-e="month">${ms.map(m => `<option value="${m}" ${m === m0 ? 'selected' : ''}>${monTxt(m)}</option>`).join('')}</select></label>
      <label>日期<input type="date" data-e="date" min="${firstDay()}" max="${dayStr(new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0))}" value="${esc(old ? normDate(old.date) : dayIn(m0))}"></label>
      <label class="full">分類<select data-e="category"><option value="">請選分類</option>${catList.map(c => `<option ${c === (old ? old.category : opt.category) ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
      <label class="full">備註（可以不填）<input data-e="notes" maxlength="200" autocomplete="off" value="${esc(old ? String(old.notes || '').replace(/^沒有單據(；|$)/, '') : '')}"></label>
    </div>
    <ul class="warns" id="fx-warn"></ul>
    <div class="actions"><button class="big-btn ok-btn" data-dlg="save" disabled></button><button class="big-btn" data-dlg="close">${old ? '不改' : '不記了'}</button></div>
    ${old ? '<button class="link-btn full" data-dlg="del">刪掉這一筆</button>' : '<button class="link-btn full" data-dlg="more" disabled>記下來，再記一筆</button>'}`, {
    input: e => {
      if (e.target.dataset.e === 'name' && !ownCat) { const c = guess(nm()); if (catList.includes(c)) el('category').value = c; else if (!opt.category) el('category').value = ''; }
      paint();
    },
    change: e => {
      const k = e.target.dataset.e;
      if (k === 'category') ownCat = true;
      if (k === 'month') { ownMon = true; el('date').value = dayIn(dlgVal('month')); }
      if (k === 'date') { ownMon = true; const m = monOf(dlgVal('date')); if (ms.includes(m)) el('month').value = m; }
      paint();
    },
    pick: b => {
      const n = b.dataset.n, c = guess(n), p = prevMonth();
      el('name').value = n;
      if (catList.includes(c)) { el('category').value = c; ownCat = false; }
      // 手續費都是月底過後才知道：上個月還沒記，就先幫忙選上個月
      if (!ownMon && c === FEE && ms.includes(p) && !recordedAll().some(r => r.vendor === n && monOf(r.date) === p)) { el('month').value = p; el('date').value = dayIn(p); }
      paint(); el('amount').focus();
    },
    save: b => save(b, false), more: b => save(b, true),
    del: () => { closeDlg(); deleteSlip(old.month, old.row); },
  });
  paint();
  if (name0 && !old) el('amount').focus();
}

// ───────── 檢查 ─────────
const keyOf = (vendor, no) => `${vendor}|${noKey(no)}`;
/** 已經記過的單：試算表（ping 帶回來的）＋這支手機寫過的 */
/** 使用者把試算表的單據整批清掉、重新拍：那之前的寫入紀錄不留，不然「最近寫入」和總檢查會一直提到已經刪掉的單 */
const CLEARED = Date.parse('2026-12-22T20:02:12+08:00');
if (store.get('cleared', 0) < CLEARED) { store.set('history', store.get('history', []).filter(h => (h.at || 0) > CLEARED)); store.set('cleared', CLEARED); }
/** 記過沒有以試算表為準：這支手機的紀錄，只有「試算表還沒回報到的」才算（剛寫完、沒網路）。在試算表刪掉的單，就可以重新拍、重新記 */
const freshHistory = () => { const t = store.get('info', {}).asked || 0; return store.get('history', []).filter(h => (h.at || 0) >= t); };
const recordedAll = () => {
  const out = (store.get('info', {}).recorded || []).map(r => ({ ...r, date: normDate(r.date), amount: num(r.amount), k: noKey(r.no) }));
  const n = out.length;
  freshHistory().forEach(h => {
    const x = { ...h, date: normDate(h.date), amount: num(h.amount), k: noKey(h.no) };
    if (!out.slice(0, n).some(r => r.vendor === x.vendor && (x.k ? r.k === x.k : !r.k && r.date === x.date && r.amount === x.amount))) out.push(x);
  });
  return out;
};
const near = (a, b) => a !== null && b !== null && Math.abs(a - b) < 1;

// ───────── 年份檢查：年份怪怪的先停下來問，不寫進試算表 ─────────
const dayStr = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const firstDay = () => FIRST_NEW.replace('.', '-') + '-01'; // 這天以前鎖定了
const lastDay = () => { const d = new Date(); d.setDate(d.getDate() + 31); return dayStr(d); }; // 月底開下個月的單，還算正常
/** 同一個月日，最近的那一年。鎖定以前的回空字串 */
function bestYear(day) {
  for (let y = new Date().getFullYear() + 1; y >= 2026; y--) { const x = y + day.slice(4); if (x <= lastDay()) return x >= firstDay() ? x : ''; }
  return '';
}
const datesOf = d => (d.doc_type === '對帳單' ? [...d.statement_lines.map(x => normDate(x.date)), normDate(d.period_to), normDate(d.period_from)] : [normDate(d.date)]).filter(Boolean);
/** 沒問題回 null。year＝年份可能讀錯（keep：照原本的也記得進去）；lock＝9 月以前，已經鎖定 */
function yearIssue(it) {
  const d = it.data;
  if (!d || it.status !== 'ready') return null;
  const all = datesOf(d), off = all.filter(x => { const b = bestYear(x); return b && b !== x; });
  if (off.length && it.yearOk !== off.join()) return { kind: 'year', from: off[0], to: bestYear(off[0]), sig: off.join(), keep: off.every(x => x >= firstDay() && x <= lastDay()) };
  if (!isStmt(it) && d.fee_month) return d.fee_month < FIRST_NEW ? { kind: 'lock', from: all[0] || '', fee: d.fee_month } : null; // 9/30 開的 10 月帳單可以記
  if (all.length && all.every(x => x < firstDay())) return { kind: 'lock', from: all[0] };
  return null;
}
/** 整張單的年份一起改（總單的每一行、期間也是） */
function shiftYear(d, from, to) {
  const f = v => { const x = normDate(v); return x && x.slice(0, 4) === from.slice(0, 4) ? to.slice(0, 4) + x.slice(4) : v; };
  if (d.date) d.date = f(d.date);
  if (d.period_from) d.period_from = f(d.period_from);
  if (d.period_to) d.period_to = f(d.period_to);
  if (d.fee_month) d.fee_month = mName(mIdx(d.fee_month) + (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12);
  d.statement_lines.forEach(x => { if (x.date) x.date = f(x.date); });
}
const slashDay = x => x.replace(/-/g, '/');
const yearHtml = y => `<span class="status ready">${y.kind === 'lock' ? '9 月以前，已鎖定' : '年份對嗎？'}</span><div class="clash">${y.kind === 'lock'
  ? `<p>${y.fee ? `這是 ${monTxt(y.fee)}的費用` : `日期是 ${slashDay(y.from)}`}。2026 年 9 月以前已經鎖定，這張不能記。</p><p class="muted">${y.fee ? '月份' : '日期'}讀錯的話，重讀一次或在下面改。</p>`
  : `<p>日期讀到 ${slashDay(y.from)}，是 ${slashDay(y.to)} 嗎？</p><p class="muted">還沒寫進試算表。兩個都不對的話，重讀一次或在下面改日期。</p>`}</div>`;
const yearActions = y => y.kind === 'lock' ? '<div class="actions"><button class="big-btn del-btn full" data-act="delete">不要</button></div>'
  : `<div class="actions pick"><button class="big-btn" data-act="year-fix">改成<b class="amt">${y.to.slice(0, 4)} 年</b></button>${y.keep ? `<button class="big-btn" data-act="year-keep">沒錯，就是<b class="amt">${y.from.slice(0, 4)} 年</b></button>` : '<button class="big-btn del-btn" data-act="delete">不要</button>'}</div>`;

/** 一定是重複的 → 回原因（自動跳過，不用確認）；不確定的回空字串，交給 checks 提醒 */
function dupOf(it, rec) {
  const d = it.data;
  if (!d || it.force || !['ready'].includes(it.status)) return '';
  if (isStmt(it)) {
    if (!d.vendor || !d.statement_lines.length) return '';
    const plan = stmtPlan(it, rec);
    if (stmtFull(d, plan) && !stmtKnown(d) && normDate(d.period_to) >= firstDay()) return ''; // 每一筆都記過了，也要確認一次，才會記住這期總單、標出沒有的
    return plan.every(p => p.state === 'done' || p.state === 'locked') && plan.some(p => p.state === 'done') ? '這張總單上的每一筆都記過了' : '';
  }
  const k = noKey(d.doc_no), t = num(d.total), day = normDate(d.date);
  const fm = fixedHit(d);
  if (fm) return `${monShort(fm)}的固定費用「${d.category}」${money(t)} 已經算進去了`;
  if (!k || !d.vendor) return '';
  const same = (amount, date) => t === null ? !day || !date || date === day : near(amount, t); // 沒看到總價的，日期也要一樣才算
  const all = rec || recordedAll(), old = all.find(r => r.k === k && r.vendor === d.vendor);
  if (old && t !== null && !near(old.amount, t)) { // 單據跟總單金額不同、試算表已經照總單記：不用再問
    const s = onStmt(d);
    if (s && !s.none && near(s.amount, old.amount)) return `已經照總單記 ${money(old.amount)}（這張寫 ${money(t)}）`;
  }
  if (old && same(old.amount, old.date)) return `${Number(String(old.month || old.date).slice(5, 7))} 月已經記過這張了`;
  if (!old && day && t !== null) { // 廠商總單上的單號有時跟單據不一樣：總單補記過同一天、同金額的，就是同一張。同一天有好幾筆一樣的，一筆只抵一張
    const peers = [...items.values()].filter(o => o !== it && o.data && !isStmt(o) && ['ready', 'confirmed'].includes(o.status) && o.data.vendor === d.vendor && normDate(o.data.date) === day && near(num(o.data.total), t)).map(o => ({ k: noKey(o.data.doc_no), created: o.created }));
    const rows = all.filter(r => /#L\d/.test(r.hash || '') && r.vendor === d.vendor && r.date === day && near(r.amount, t) && !peers.some(p => p.k === r.k));
    const ahead = new Set(peers.filter(p => p.k !== k && p.created < it.created && !all.some(r => r.k === p.k && r.vendor === d.vendor)).map(p => p.k)).size;
    if (rows[ahead]) return `總單已經記過這張了（同一天、同金額，總單上的單號是 ${rows[ahead].no || '沒寫'}）`;
  }
  const twin = [...items.values()].find(o => o !== it && o.data && !isStmt(o) && ['ready', 'confirmed'].includes(o.status) && o.created < it.created && o.data.vendor === d.vendor && noKey(o.data.doc_no) === k && same(num(o.data.total), normDate(o.data.date)));
  return twin && !it.noJoin ? '同一張拍了兩次，留前面那張就好' : '';
}

/** 同一家、同一個單號，金額不一樣：回另外那張（記過的 r，或這批裡的 o），讓使用者在卡片上直接選 */
function clashOf(it, rec) {
  const d = it.data;
  if (!d || isStmt(it) || it.status !== 'ready') return null;
  const k = noKey(d.doc_no), t = num(d.total);
  if (!k || !d.vendor || t === null) return null;
  const r = (rec || recordedAll()).find(x => x.vendor === d.vendor && x.k === k);
  if (r) return r.amount !== null && !near(r.amount, t) ? { r, amount: r.amount, date: r.date } : null;
  const o = [...items.values()].find(x => x !== it && x.data && !isStmt(x) && ['ready', 'confirmed'].includes(x.status) && x.data.vendor === d.vendor && noKey(x.data.doc_no) === k && num(x.data.total) !== null && !near(num(x.data.total), t));
  return o ? { o, amount: num(o.data.total), date: normDate(o.data.date) } : null;
}
const clashSig = (it, rec) => { const c = clashOf(it, rec); return c ? `${c.o ? c.o.id : 'r'}|${c.amount}|${num(it.data.total)}` : ''; };
/** 記過的那張在帳本裡的那一列（有列號、照片網址） */
const bookRow = r => (books()?.months || []).find(m => m.month === r.month)?.slips.find(s => s.vendor === r.vendor && noKey(s.no) === noKey(r.no) && near(s.amount, num(r.amount)));

function checks(it) {
  const d = it.data, w = [];
  if (!d) return w;
  if (d.doc_type === '其他') w.push(['bad', '看起來不是單據']);
  const got = Math.max(pagesOf(it).length, d.seen?.length || 0), want = d.page_total || 1;
  if (d.part === 'rest' && !noKey(d.doc_no)) w.push(['bad', '這是一張長單的下半截，找不到上半截。補拍上半截，或按下面的「接到前一張」']);
  else if (num(d.total) === null && (want > got || d.part === 'top')) w.push(['bad', `${want > got ? `這張有 ${want} 頁，只拍到 ${got} 頁` : '只拍到上半截'}，還沒看到總價。再拍有總價的那頁就好，會自動換成那頁`]);
  if (!d.vendor) w.push(['bad', '沒有廠商名稱']);
  if (!d.date) w.push(['bad', '沒有日期']);
  if (num(d.total) === null && want <= got && d.part !== 'top') w.push(['bad', '沒有總計金額']);
  const rec = recordedAll(), k = noKey(d.doc_no);
  const others = [...items.values()].filter(o => o !== it && o.data && !isStmt(o) && ['ready', 'confirmed'].includes(o.status));
  const dd = normDate(d.date), tt = num(d.total);
  const sameDay = x => x.vendor === d.vendor && dd && x.date === dd && near(x.amount, tt);
  const old = k && rec.find(r => r.vendor === d.vendor && r.k === k);
  const twin = k && others.find(o => o.data.vendor === d.vendor && noKey(o.data.doc_no) === k);
  if (clashOf(it, rec)) { /* 卡片上直接選，不用另外提醒 */ }
  else if (old) w.push(['bad', `這張已經記過了（${old.month || old.date}）`]);
  else if (twin) { if (it.noJoin || twin.noJoin) w.push(['bad', '這批裡面有另一張一樣的單（拍重複了？）']); } // 其他的 keepOne 會自動只留一張
  else {
    const n = rec.find(sameDay), m = others.find(o => sameDay({ vendor: o.data.vendor, date: normDate(o.data.date), amount: num(o.data.total) }) && !(k && noKey(o.data.doc_no)));
    if (n) w.push(['bad', `可能重複：${dd.slice(5).replace('-', '/')} 已經記過一張「${d.vendor}」${money(tt)}${n.no ? '（單號 ' + n.no + '）' : '（那張沒有單號）'}`]);
    if (m) w.push(['bad', '這批裡面有另一張同廠商、同日期、同金額的單（拍重複了？）']);
    if (!k && !n && !m) w.push(['warn', '沒有單號：系統用「廠商＋日期＋金額」幫你擋重複']);
  }
  if (d.amounts.length && tt !== null && !d.cut && want <= got && !d.handwritten) {
    const s = d.amounts.reduce((a, b) => a + b, 0), diff = Math.round(tt - s);
    if (Math.abs(diff) >= 1 && !(num(d.tax) && Math.abs(diff - num(d.tax)) < 1)) w.push(['warn', `單子上的金額一筆一筆加起來是 ${money(s)}，總計讀到 ${money(tt)}，差 ${money(diff)}，請看一下照片`]);
  }
  const st = onStmt(d);
  if (st?.none) w.push(['bad', '總單上沒有這張。那期的總單已經記過了，上面找不到這個單號，也沒有同一天、同金額的']);
  else if (st && tt !== null && !near(st.amount, tt)) w.push(['warn', `總單上這張是 ${money(st.amount)}，會照總單記，備註寫原本的 ${money(tt)}`]);
  if (feeOff(d)) w.push(['warn', `這是 ${monShort(d.fee_month)}的費用，記到 ${monShort(d.fee_month)}（單據日期 ${slashDay(normDate(d.date)).slice(5)}）`]);
  if (d.handwritten) w.push(['warn', '手寫：' + d.handwritten]);
  // 分頁的事由上面的判斷講，接好了就不用再提
  d.uncertain.filter(u => !(want > 1 && /頁/.test(u))).forEach(u => w.push(['warn', '不確定：' + u]));
  if (d.vendor && !vendors().some(v => v.name === d.vendor)) w.push(['warn', `新廠商「${d.vendor}」，確認後會加進設定，分類請選對`]);
  if (d.category && !cats().includes(d.category)) w.push(['warn', `新分類「${d.category}」，寫入時試算表每個月都會加一行（放在${d.catGroup === '食材' ? '食材成本' : '營運費用'}）`]);
  const fx = fixedClash(d), man = !fx && d.date && d.category && !fixedOf(d.category) ? manualOf(slipMonth(d), d.category) : null;
  if (fx) w.push(['bad', `「${d.category}」每個月固定算 ${money(fx)}，跟這張不一樣。這張確認後會再加上去。如果這項以後要照單子記，先按下面的「不固定了，照單子記」`]);
  if (it.force && fixedHit(d)) w.push(['bad', `${monShort(fixedHit(d))}的固定費用「${d.category}」已經算了 ${money(d.total)}，這張確認後會再加一次`]);
  if (man) w.push(['warn', `這個月「${d.category}」已經手打了 ${money(man)}，這張會再加上去。同一筆錢不要算兩次`]);
  return w;
}

// ───────── 確認頁 ─────────
const reviewList = () => [...items.values()].filter(it => !['deleted', 'written', 'photo'].includes(it.status)).sort((a, b) => a.created - b.created);

/** 這張卡片是照什麼判斷畫的。記過了沒、總單對到哪些，會因為別張單或試算表更新而變，變了就要重畫 */
const slideSig = (it, rec) => [it.status, it.rv || 0, it.data && !['reading', 'waiting'].includes(it.status) ? JSON.stringify(isStmt(it) ? [stmtKnown(it.data), offStmt(it, rec)] : onStmt(it.data)) : '', JSON.stringify(fixedList() || 0), JSON.stringify(yearIssue(it)), clashSig(it, rec), it.v || 0, dupOf(it, rec), it.data && isStmt(it) ? stmtPlan(it, rec).map(p => p.state).join() + [...items.values()].filter(o => ['reading', 'waiting'].includes(o.status)).length : ''].join('|');

/** 剛蓋章的那張先留在原位，蓋好才收到後面 */
const hold = new Set();
/** 0＝還沒確認，排最前面；1＝還在讀；2＝已確認；3＝記過了，不用管 */
const rankOf = (it, rec) => hold.has(it.id) ? 0 : it.status === 'confirmed' ? 2 : ['reading', 'waiting'].includes(it.status) ? 1 : it.status === 'ready' && dupOf(it, rec) ? 3 : 0;
/** 現在看到的是哪一張 */
function curSlide() {
  const box = $('#slides'), b = box.getBoundingClientRect(), mid = b.left + b.width / 2;
  let best = null, d = Infinity;
  for (const el of box.children) { const q = el.getBoundingClientRect(), x = Math.abs(q.left + q.width / 2 - mid); if (x < d) { d = x; best = el; } }
  return best;
}
const slideX = el => { const b = $('#slides').getBoundingClientRect(), q = el.getBoundingClientRect(); return q.left + q.width / 2 - b.left - b.width / 2; };

/** go：'first'＝剛打開這頁；'next'＝這張弄好了。兩種都直接停在還沒確認的那張；沒給就停在原本看的那張 */
function renderReview(go) {
  const rec = recordedAll(), rank = new Map(reviewList().map(it => [it, rankOf(it, rec)]));
  const list = [...rank.keys()].sort((a, b) => rank.get(a) - rank.get(b) || a.created - b.created);
  const box = $('#slides'), cur = curSlide(), curId = cur?.dataset.id, pos = Math.max(0, [...box.children].indexOf(cur)), off = cur ? slideX(cur) : 0;
  const want = list.map(it => it.id);
  // 移除不在清單上的
  [...box.children].forEach(el => { if (!want.includes(el.dataset.id)) el.remove(); });
  // 依序放好
  list.forEach((it, i) => {
    let el = box.querySelector(`[data-id="${it.id}"]`);
    if (!el) el = slideEl(it);
    else if (el.dataset.sig !== slideSig(it, rec) && !(el.contains(document.activeElement) && document.activeElement.matches('input, textarea, select'))) el = swapSlide(el, it);
    if (box.children[i] === el) return;
    if (box.children[i + 1] === el) box.append(box.children[i]); // 前一張收到後面，其他的不用動（正在打字的才不會斷）
    else box.insertBefore(el, box.children[i] || null);
  });
  $('#review-empty').hidden = list.length > 0;
  if (list.length) {
    const at = list.findIndex(it => it.id === curId), todo = list.filter(it => rank.get(it) === 0).length; // 還沒確認的都在最前面：0 ～ todo-1
    const stay = at >= 0 && !go && !(rank.get(list[at]) === 1 && todo); // 看著「讀取中」的，有別張讀好了就換過去
    const start = go === 'first' ? 0 : pos;
    const to = stay ? at : todo ? (start < todo ? start : 0) : list.some(it => rank.get(it) === 1) ? 0 : Math.max(at, 0);
    const el = box.children[to], dx = slideX(el) - (stay ? off : 0);
    if (Math.abs(dx) > 1) box.scrollLeft += dx;
    if (cur && list[to].id !== curId && go !== 'first') slideIn(el, 24);
  }
  updatePager(rec);
}

/** 換掉卡片內容，但停在原本捲到的地方 */
function swapSlide(old, it) {
  const el = slideEl(it), y = old.querySelector('.body').scrollTop;
  old.replaceWith(el); el.querySelector('.body').scrollTop = y;
  return el;
}

// ───────── 照片直接放大縮小：兩指捏、放大後一指拖、點兩下放大或還原（電腦用滾輪捏合、滑鼠拖） ─────────
const zooms = new Map(); // 每張放大到哪裡，卡片重畫也不會跑掉
function zoomable(shot, key) {
  const img = shot.querySelector('.photo'), MAX = 6;
  let z = zooms.get(key) || { s: 1, x: 0, y: 0 }, last = null, tap = null;
  const draw = () => {
    const W = shot.clientWidth, H = shot.clientHeight;
    z.s = Math.min(MAX, Math.max(1, z.s));
    if (W && H) { // 不要拖出照片外面
      const k = img.naturalWidth ? Math.min(W / img.naturalWidth, H / img.naturalHeight) : 0, w = k ? img.naturalWidth * k : W, h = k ? img.naturalHeight * k : H;
      const fit = (p, box, len) => { const o = (box - len) / 2; return len * z.s <= box ? (box - len * z.s) / 2 - o * z.s : Math.min(-o * z.s, Math.max(box - (o + len) * z.s, p)); };
      z.x = z.s === 1 ? 0 : fit(z.x, W, w); z.y = z.s === 1 ? 0 : fit(z.y, H, h);
    }
    img.style.transform = z.s === 1 ? '' : `translate(${z.x}px, ${z.y}px) scale(${z.s})`;
    shot.classList.toggle('zoomed', z.s > 1);
    z.s > 1 ? zooms.set(key, z) : zooms.delete(key);
  };
  const at = (cx, cy) => { const b = shot.getBoundingClientRect(); return [cx - b.left, cy - b.top]; };
  /** 以 (px, py) 為中心放大到 s 倍 */
  const zoomTo = (s, px, py) => { s = Math.min(MAX, Math.max(1, s)); z.x = px - (px - z.x) * s / z.s; z.y = py - (py - z.y) * s / z.s; z.s = s; draw(); };
  const smooth = () => { img.classList.add('ease'); setTimeout(() => img.classList.remove('ease'), 260); };
  const toggle = (px, py) => { smooth(); zoomTo(z.s > 1 ? 1 : 2.5, px, py); };
  const read = ts => { const [x, y] = at(ts[0].clientX, ts[0].clientY); if (ts.length < 2) return { n: 1, x, y }; const [u, v] = at(ts[1].clientX, ts[1].clientY); return { n: 2, x: (x + u) / 2, y: (y + v) / 2, d: Math.max(1, Math.hypot(x - u, y - v)) }; };
  shot.addEventListener('touchstart', e => {
    if (e.target.closest('button')) return;
    last = read(e.touches);
    tap = e.touches.length === 1 ? { ...last, t: Date.now(), prev: tap } : null;
    if (last.n === 2 && e.cancelable) e.preventDefault();
  }, { passive: false });
  shot.addEventListener('touchmove', e => {
    if (!last) return;
    const p = read(e.touches);
    if (tap && Math.hypot(p.x - tap.x, p.y - tap.y) > 10) tap = null;
    if (p.n !== last.n) { last = p; return; }
    if (p.n === 1 && z.s === 1) return; // 沒放大時，左右滑還是換下一張
    if (e.cancelable) e.preventDefault();
    z.x += p.x - last.x; z.y += p.y - last.y;
    if (p.n === 2) zoomTo(z.s * p.d / last.d, p.x, p.y); else draw();
    last = p;
  }, { passive: false });
  const end = e => {
    if (e.touches.length) { last = read(e.touches); return; }
    last = null;
    if (z.s > 1 && z.s < 1.08) { smooth(); z.s = 1; draw(); }
    if (!tap || Date.now() - tap.t > 300) { tap = null; return; }
    const p = tap.prev;
    if (e.type === 'touchend' && p && tap.t - p.t < 350 && Math.hypot(p.x - tap.x, p.y - tap.y) < 40) { if (e.cancelable) e.preventDefault(); toggle(tap.x, tap.y); tap = null; } else tap.prev = null;
  };
  shot.addEventListener('touchend', end); shot.addEventListener('touchcancel', end);
  shot.addEventListener('dblclick', e => { if (!e.target.closest('button')) toggle(...at(e.clientX, e.clientY)); });
  shot.addEventListener('wheel', e => { if (!e.ctrlKey && z.s === 1) return; e.preventDefault(); if (e.ctrlKey) zoomTo(z.s * Math.exp(-e.deltaY / 120), ...at(e.clientX, e.clientY)); else { z.x -= e.deltaX; z.y -= e.deltaY; draw(); } }, { passive: false });
  shot.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse' || e.button || z.s === 1 || e.target.closest('button')) return;
    e.preventDefault(); shot.setPointerCapture(e.pointerId);
    let x = e.clientX, y = e.clientY;
    const mv = m => { z.x += m.clientX - x; z.y += m.clientY - y; x = m.clientX; y = m.clientY; draw(); };
    shot.addEventListener('pointermove', mv); shot.addEventListener('lostpointercapture', () => shot.removeEventListener('pointermove', mv), { once: true });
  });
  shot.querySelector('.fit').onclick = () => { smooth(); zoomTo(1, 0, 0); };
  img.onload = draw; new ResizeObserver(draw).observe(shot);
  draw();
}

function updatePager(rec = recordedAll()) {
  const list = reviewList().map(it => rankOf(it, rec)), n = k => list.filter(x => x === k).length;
  const it = items.get(curSlide()?.dataset.id), todo = n(0) - hold.size;
  const here = !it ? '' : hold.has(it.id) ? '' : ['', '', '這張確認好了　', '這張記過了　'][rankOf(it, rec)];
  $('#pager-text').textContent = !list.length ? '' : here + ([todo > 0 ? `還有 ${todo} 張要確認` : '', n(1) ? `${n(1)} 張在讀` : ''].filter(Boolean).join('，') || '都確認完了');
}

function refresh(it) {
  if (location.hash === '#review') {
    const old = $('#slides').querySelector(`[data-id="${it.id}"]`);
    if (old) swapSlide(old, it);
    renderReview();
  }
  if (!location.hash || location.hash === '#home') renderHome();
}

const STATUS = { reading: ['reading', '讀取中…'], waiting: ['reading', '等網路'], ready: ['ready', '請確認'], error: ['error', '讀取失敗'], confirmed: ['confirmed', '已確認'] };

/** 確認頁：打字告訴 Claude 再讀一次 */
function tellBox(it) {
  const opus = (it.model || '').includes('opus');
  return `<details class="tell" ${it.hint ? 'open' : ''}><summary>${icon('say', 'ic-s')}讀錯了？打字告訴 Claude 再讀一次</summary>
    <div class="tell-in"><textarea data-field="hint" rows="2" maxlength="500" aria-label="要提醒 Claude 的事" placeholder="例如：這張其實是兩張單，右邊那張也要記">${esc(it.hint || '')}</textarea>
    <div class="tell-btns"><button class="small-btn" data-act="reread">重讀（約 NT$${opus ? 1.5 : 0.5}）</button>${opus ? '' : '<button class="small-btn" data-act="reread-opus">用 Opus 重讀，比較準（約 NT$1.5）</button>'}</div>
    <div class="tell-btns"><button class="small-btn" data-act="as-${isStmt(it) ? 'slip' : 'stmt'}">${isStmt(it) ? '這不是總單，重讀' : '這是總單，重讀'}</button>${pagesOf(it).length > 1 ? '<button class="small-btn" data-act="split">接錯了，拆開</button>' : ''}</div>
    <p class="tell-note">重讀會換掉你在這張改過的內容。</p></div></details>`;
}

/** 「記到哪個月」可以選的：10 月起到下個月，加上現在的這一個 */
function feeOpts(d) {
  const now = slipMonth(d), ms = new Set([now].filter(isMon)), end = mIdx(ymOf(new Date())) + 1;
  for (let i = mIdx(FIRST_NEW); i <= end; i++) ms.add(mName(i));
  return (now ? '' : '<option value="" selected>先填日期</option>') + [...ms].sort().map(m => `<option value="${m}" ${m === now ? 'selected' : ''}>${monTxt(m)}</option>`).join('');
}

function slideEl(it) {
  const el = document.createElement('article');
  el.className = 'slide';
  el.dataset.id = it.id;
  el.dataset.sig = slideSig(it);
  const [cls, label] = STATUS[it.status] || ['ready', it.status];
  const d = it.data;
  const locked = it.status === 'confirmed';
  const pn = d && it.pages ? it.pages.length : 1;
  let body = `<span class="status ${cls}">${label}</span>${pn > 1 ? `<span class="status joined">${pn} 頁接成一張</span>` : d?.seen?.length > 1 ? `<span class="status joined">${d.seen.length} 頁，只留有總價那頁</span>` : it.shot ? `<span class="status joined">這張照片的第 ${it.shot} 張單</span>` : ''}`;
  if (it.status === 'reading') {
    body += `<p class="read-wait">Claude 正在讀這張單據，大約 5–15 秒…</p>`;
  } else if (it.status === 'waiting') {
    body += `<p class="read-wait">現在沒有網路。照片先存在手機裡，有網路會自動讀，不用再拍。</p>
      <div class="actions"><button class="big-btn" data-act="reread">現在重讀</button><button class="big-btn del-btn" data-act="delete">不要</button></div>`;
  } else if (d && it.status === 'ready' && dupOf(it)) {
    const n = dups().length;
    body = `<span class="status confirmed">${!isStmt(it) && fixedHit(d) ? '固定費用，自動跳過' : '記過了，自動跳過'}</span><p class="dup-why">${esc(dupOf(it))}</p>
      <dl class="dup-dl"><dt>廠商</dt><dd>${esc(d.vendor)}</dd><dt>日期</dt><dd>${esc((d.date || '').replace(/-/g, '/') || '—')}</dd>${isStmt(it) ? '' : `<dt>單號</dt><dd>${esc(d.doc_no || '—')}</dd>`}<dt>金額</dt><dd class="amt">${money(d.total)}</dd></dl>
      <p class="muted">不會再記一次，不用按確認。</p>
      <div class="actions"><button class="big-btn" data-act="drop-dup">清掉這張</button><button class="big-btn" data-act="force">讀錯了，我要改</button>${n > 1 ? `<button class="link-btn full" data-act="drop-dups">記過的 ${n} 張都清掉</button>` : ''}</div>`;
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
    const yi = yearIssue(it), cl = locked || yi ? null : clashOf(it);
    if (yi) body = yearHtml(yi);
    if (cl) body = `<span class="status ready">單號一樣，金額不一樣</span>${clashHtml(it, cl)}`;
    body += `<ul class="warns">${checks(it).map(([c, t]) => `<li class="${c}">${esc(t)}</li>`).join('')}</ul>
      <div class="f grid2">
        <label class="full">廠商<input data-field="vendor" list="vl-${it.id}" value="${esc(d.vendor)}" ${dis}><datalist id="vl-${it.id}">${vOpts}</datalist></label>
        <label>單據日期<input type="date" data-field="date" value="${esc(d.date || '')}" ${dis}></label>
        <label>記到哪個月<select data-field="fee_month" ${dis}>${feeOpts(d)}</select></label>
        <label class="full">分類<select data-field="category" ${dis}>${catOpts}</select></label>
        ${newBox}
        <label>單號<input data-field="doc_no" value="${esc(d.doc_no || '')}" ${dis}></label>
        <label>總計<input class="total" data-field="total" inputmode="decimal" value="${esc(d.total ?? '')}" ${dis}></label>
      </div>
      <div class="f"><label>備註（會寫進試算表）<textarea data-field="notes" ${dis}>${esc(it.notes || defaultNotes(d))}</textarea></label></div>${locked ? '' : tellBox(it)}
      ${!locked && d.part === 'rest' && !noKey(d.doc_no) ? '<button class="big-btn full" data-act="join-prev">接到前一張</button>' : ''}
      ${!locked && fixedClash(d) ? '<button class="big-btn full" data-act="unfix">不固定了，照單子記</button>' : ''}
      ${yi ? yearActions(yi) : `<div class="actions${cl ? ' pick' : ''}">${locked
        ? '<button class="big-btn full" data-act="unconfirm">改回待確認</button>'
        : cl ? `<button class="big-btn" data-act="pick-old">用${cl.o ? '另一張' : '之前的'}<b class="amt">${money(cl.amount)}</b></button><button class="big-btn" data-act="pick-this">用這張<b class="amt">${money(d.total)}</b></button>`
        : `<button class="big-btn ok-btn" data-act="confirm">確認</button><button class="big-btn del-btn" data-act="delete">不要</button>`}</div>`}`;
  }
  const by = it.model && d ? `<p class="muted read-by">由 ${it.model.includes('opus') ? 'Opus' : 'Sonnet'} 讀取</p>` : '';
  const k = by ? body.lastIndexOf('<div class="actions') : -1; // 放在按鈕前面，按鈕才會貼在最下面
  el.innerHTML = `<div class="shot ${it.status === 'reading' ? 'reading' : ''}"><img class="photo" alt="單據照片，兩指可以放大" draggable="false" src="${photoUrl(it)}"><button class="fit" type="button">看整張</button>${locked ? `<span class="stamp${it._stamp ? ' land' : ''}" aria-hidden="true">確認</span>` : ''}</div>
    <div class="body">${k < 0 ? body + by : body.slice(0, k) + by + body.slice(k)}</div>`;
  zoomable(el.querySelector('.shot'), it.id + '|' + (it.v || 0));
  return el;
}

// ───────── 對帳單：跟試算表裡這家廠商的單一張一張比 ─────────
const lastDayOf = ym => { const [y, m] = ym.split('.').map(Number); return `${y}-${pad2(m)}-${pad2(new Date(y, m, 0).getDate())}`; };

/** 總單一行一行對：done 記過了、batch 這批有拍、diff 單號一樣金額不同、new 還沒記 */
// 以總單為準：試算表後端記住每期總單有哪些單（info.stmts），金額照總單、總單上沒有的標出來
const NOT_ON = '⚠ 總單上沒有';
/** 每一張單對到總單的第幾行（沒有就 -1）：先比單號，再比同一天、同金額。一行只抵一張（後端 比總單_ 要一樣） */
function matchLines(slips, lines) {
  const used = new Set(), out = slips.map(() => -1);
  const pass = hit => slips.forEach((s, i) => {
    if (out[i] >= 0) return;
    const j = lines.findIndex((x, n) => !used.has(n) && hit(s, x));
    if (j >= 0) { used.add(j); out[i] = j; }
  });
  pass((s, x) => noKey(s.no) && noKey(s.no) === noKey(x[0]));
  pass((s, x) => s.date === x[1] && near(s.amount, x[2]));
  return out;
}
const stmts = () => store.get('info', {})?.stmts || [];
/** 這張總單可不可以拿來當標準：期間有讀到，而且每一筆加起來等於總額（少拍一頁、讀錯一行都不會等於） */
const stmtFull = (d, plan) => !!d.period_from && !!d.period_to && num(d.total) !== null && plan.length > 0 && plan.every(p => p.a !== null && p.dt) && near(num(d.total), Math.round(plan.reduce((t, p) => t + p.a, 0) * 100) / 100);
/** 這期總單已經記住了 */
const stmtKnown = d => stmts().some(x => x.vendor === d.vendor && x.to === normDate(d.period_to) && x.full);
/** 這張單在記過的總單上是哪一筆：{amount}；那期總單有拍齊、上面卻沒有：{none:true}；沒有總單可以比：null */
function onStmt(d) {
  const no = noKey(d.doc_no), day = normDate(d.date), t = num(d.total), S = stmts().filter(x => x.vendor === d.vendor);
  if (!S.length || !day) return null;
  for (const x of S) {
    const l = x.lines.find(y => no && noKey(y[0]) === no) || (t !== null && x.lines.find(y => y[1] === day && near(y[2], t)));
    if (l) return { amount: l[2] };
  }
  return S.some(x => x.full && day >= x.from && day <= x.to) ? { none: true } : null;
}
/** 這張總單的期間裡，試算表記過的、這批拍的，哪些不在總單上 */
function offStmt(it, rec) {
  const d = it.data, a = normDate(d.period_from), b = normDate(d.period_to);
  if (!d.vendor || !a || !b) return [];
  const lines = d.statement_lines.map(x => [x.doc_no || '', normDate(x.date), num(x.amount)]);
  const all = (rec || recordedAll()).filter(r => r.vendor === d.vendor).map(r => ({ no: r.no || '', date: r.date, amount: r.amount, k: r.k }));
  const batch = [...items.values()].filter(o => o !== it && o.data && !isStmt(o) && ['ready', 'confirmed'].includes(o.status) && o.data.vendor === d.vendor)
    .map(o => ({ no: o.data.doc_no || '', date: normDate(o.data.date), amount: num(o.data.total), k: noKey(o.data.doc_no), batch: true }))
    .filter(o => !all.some(r => (o.k && r.k === o.k) || (r.date === o.date && near(r.amount, o.amount))));
  const L = [...all, ...batch].filter(x => x.date >= a && x.date <= b && x.date >= firstDay()), m = matchLines(L, lines);
  return L.filter((x, i) => m[i] < 0).sort((x, y) => x.date.localeCompare(y.date));
}

function stmtPlan(it, rec) {
  const d = it.data, used = new Set(), usedB = new Set();
  const rs = (rec || recordedAll()).filter(r => r.vendor === d.vendor);
  const batch = [...items.values()].filter(o => o !== it && o.data && !isStmt(o) && ['ready', 'confirmed'].includes(o.status) && o.data.vendor === d.vendor);
  const out = d.statement_lines.map((x, i) => ({ x, i, a: num(x.amount), k: noKey(x.doc_no), dt: normDate(x.date), state: '' }));
  const pass = (list, set, hit, state) => out.forEach(p => {
    if (p.state) return;
    const i = list.findIndex((r, j) => !set.has(j) && hit(p, r));
    if (i >= 0) { set.add(i); p.s = list[i]; p.state = typeof state === 'function' ? state(p, list[i]) : state; }
  });
  pass(rs, used, (p, r) => p.k && r.k === p.k, (p, r) => near(r.amount, p.a) || (p.x._keep !== undefined && near(p.x._keep, r.amount)) ? 'done' : 'diff');
  pass(rs, used, (p, r) => r.date === p.dt && near(r.amount, p.a), 'done');
  const b = batch.map(o => ({ k: noKey(o.data.doc_no), date: normDate(o.data.date), amount: num(o.data.total) }));
  pass(b, usedB, (p, r) => (p.k && r.k === p.k) || (r.date === p.dt && near(r.amount, p.a)), 'batch');
  out.forEach(p => { if (!p.state) p.state = p.a === null || !p.dt ? 'unclear' : p.dt < firstDay() ? 'locked' : p.a === 0 ? 'done' : 'new'; });
  return out;
}
/** 帳款期間剛好在同一個月裡，才能跟試算表那個月的廠商合計比 */
const stmtFill = d => !!d.period_from && !!d.period_to && d.period_from.slice(0, 7) === d.period_to.slice(0, 7);

function statementBody(it) {
  const d = it.data, locked = it.status === 'confirmed', dis = locked ? 'disabled' : '';
  const vOpts = vendors().map(v => `<option value="${esc(v.name)}">`).join('');
  const plan = stmtPlan(it), of = (...s) => plan.filter(p => s.includes(p.state)), sum = a => a.reduce((t, p) => t + (p.a || 0), 0);
  const neu = of('new'), done = of('done', 'batch'), diff = of('diff'), un = of('unclear');
  // 使用者不用自己算：進貨、退空瓶各加好，減完直接跟總單上印的總額比
  const back = plan.filter(p => p.x.kind === '退空瓶'), other = plan.filter(p => p.x.kind === '其他'), buy = plan.filter(p => !back.includes(p) && !other.includes(p));
  const all = sum(plan), t = num(d.total), gap = t === null ? null : Math.round(t - all);
  const months = [...new Set(plan.map(p => p.dt.slice(0, 7)).filter(Boolean))].sort();
  const row = (name, list) => list.length ? `<div><dt>${name}<small>${list.length} 筆</small></dt><dd class="amt">${money(sum(list))}</dd></div>` : '';
  const TAG = { locked: '已鎖定', done: '記過了', batch: '這批有拍', diff: '金額不同', unclear: '看不清楚' };
  const full = stmtFull(d, plan), off = offStmt(it), DIFF = full ? '照總單改' : '金額不同';
  const line = p => `<li class="${p.state}"><span class="amt">${esc(p.dt.slice(5).replace('-', '/') || '—')}</span><span class="no">${esc(p.x.doc_no || '（無單號）')}</span>${p.x.kind === '退空瓶' ? '<b class="back">退瓶</b>' : ''}${TAG[p.state] ? `<b>${p.state === 'diff' ? DIFF : TAG[p.state]}</b>` : ''}<span class="amt">${p.a === null ? '—' : money(p.a)}</span>${p.state === 'diff' && full ? `<small>試算表原本是 ${money(p.s.amount)}，確認後改成 ${money(p.a)}</small>` : p.state === 'diff' ? `<small>試算表記的是 ${money(p.s.amount)}，要用哪一個？</small>${locked ? '' : `<span class="line-pick"><button class="small-btn" data-act="line-old" data-i="${p.i}">留試算表 ${money(p.s.amount)}</button><button class="small-btn" data-act="line-this" data-i="${p.i}">用總單 ${money(p.a)}</button></span>`}` : ''}</li>`;
  const reading = [...items.values()].filter(o => ['reading', 'waiting'].includes(o.status)).length, yi = yearIssue(it), lk = of('locked');
  return `${yi ? yearHtml(yi) : ''}<span class="status ${locked ? 'confirmed' : 'ready'}">${locked ? '總單，已確認' : '總單'}</span>${it.pages ? `<span class="status joined">${it.pages.length} 頁接成一張</span>` : ''}
    <ul class="warns">${!d.vendor ? '<li class="bad">先在下面填廠商名稱，才能比對</li>' : ''}${!plan.length ? '<li class="bad">沒有讀到一筆一筆的明細，請重讀或重拍</li>' : ''}${!yi && lk.length ? `<li class="warn">有 ${lk.length} 筆是 2026 年 9 月以前的，已經鎖定，不會記</li>` : ''}${un.length ? `<li class="bad">有 ${un.length} 筆看不清楚，不會記：請重讀或自己補</li>` : ''}${diff.length ? full ? `<li class="warn">有 ${diff.length} 筆金額不一樣，會照總單改</li>` : `<li class="bad">有 ${diff.length} 筆單號一樣、金額不一樣，在下面選要用哪一個</li>` : ''}${reading ? `<li class="warn">還有 ${reading} 張單據在讀，等讀完再確認比較準</li>` : ''}</ul>
    <div class="stmt">
      <p class="stmt-who"><b>${esc(d.vendor)}</b>${d.period_from ? `<span class="muted">${esc(d.period_from.replace(/-/g, '/'))}～${esc((d.period_to || '').replace(/-/g, '/'))}</span>` : ''}</p>
      <dl class="stmt-calc">
        ${row('進貨', buy)}${row('退空瓶', back)}${row('其他', other)}
        <div class="sum"><dt>算出來</dt><dd class="amt">${money(all)}</dd></div>
        ${gap === null ? '<div class="no"><dt>總單上的總額沒讀到，請對照片</dt></div>' : gap ? `<div class="no"><dt>總單印的是 ${money(t)}，差 ${money(gap)}<small>可能有一行讀錯，請對照片</small></dt></div>` : `<div class="ok"><dt>${icon('ok')}跟總單的總額一樣</dt></div>`}
      </dl>
      ${months.length > 1 ? `<p class="muted stmt-note">${months.map(m => `${Number(m.slice(5))} 月 ${money(sum(plan.filter(p => p.dt.startsWith(m))))}`).join('、')}（退瓶已經扣掉）</p>` : ''}
      ${!off.length ? '' : full ? `<div class="stmt-off"><p><b>總單上沒有</b><span>${off.length} 筆，共 <span class="amt">${money(off.reduce((a, x) => a + (x.amount || 0), 0))}</span></span></p>
        <ul>${off.map(x => `<li><span class="amt">${esc(slashDay(x.date).slice(5))}</span><span class="no">${esc(x.no || '（無單號）')}${x.batch ? '（這批拍的）' : ''}</span><span class="amt">${money(x.amount)}</span></li>`).join('')}</ul>
        <small>確認後，這幾筆的備註會寫「${NOT_ON}」。不會自動刪，要刪的話到「看帳」的單據按「刪掉」。</small></div>`
      : `<p class="muted stmt-note">試算表有 ${off.length} 筆不在這張總單上。總單的總額還沒對上（可能少拍一頁），先不標。</p>`}
      <p class="stmt-h">照總單的順序<small>${[neu.length ? `這次補記 ${neu.length} 筆` : '', done.length ? `跳過 ${done.length} 筆` : ''].filter(Boolean).join('，')}</small></p>
      <ul class="stmt-list">${plan.map(line).join('')}</ul>
    </div>
    <div class="f grid2">
      <label class="full">廠商<input data-sfield="vendor" list="vl-${it.id}" value="${esc(d.vendor)}" ${dis}><datalist id="vl-${it.id}">${vOpts}</datalist></label>
      <label class="full">總單總額<input class="total" data-sfield="total" inputmode="decimal" value="${esc(d.total ?? '')}" ${dis}></label>
    </div>
    <p class="muted stmt-note">每一筆照自己的日期記到那個月。之後再拍到同一張單據，也不會重複記。</p>${locked ? '' : tellBox(it)}
    ${yi ? yearActions(yi) : `<div class="actions">${locked ? '<button class="big-btn full" data-act="unconfirm">改回待確認</button>'
      : `<button class="big-btn ok-btn" data-act="stmt-save">${neu.length ? `確認，補記 ${neu.length} 筆` : '確認'}</button><button class="big-btn del-btn" data-act="delete">不要</button>`}</div>`}`;
}

function saveStatement(it) {
  const d = it.data, plan = stmtPlan(it);
  if (!String(d.vendor || '').trim()) { toast('請先填廠商'); return; }
  if (yearIssue(it)) { refresh(it); toast('先看一下年份對不對'); return; }
  if (!plan.length) { toast('沒有讀到明細，請先重讀'); return; }
  const left = stmtFull(d, plan) ? 0 : plan.filter(p => p.state === 'diff').length; // 總額對得上就照總單，不用選
  if (left) { toast(`還有 ${left} 筆金額不一樣，先選要用哪一個`, 3500); $('#slides').querySelector(`[data-id="${it.id}"] .line-pick`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
  const gap = num(d.total) === null ? 0 : Math.round(num(d.total) - plan.reduce((t, p) => t + (p.a || 0), 0));
  if (gap && !confirm(`每一筆加起來跟總額差 ${money(gap)}，可能有一行讀錯。\n\n還是要確認嗎？`)) return;
  stampIt(it);
}

const feeNote = d => feeOff(d) ? `${Number(d.fee_month.slice(5))} 月的費用` : '';
const defaultNotes = d => d ? [feeNote(d), d.handwritten ? '⚠ 手寫：' + d.handwritten : ''].filter(Boolean).join('；') : '';
// ───────── 單號一樣、金額不一樣：在同一張卡片上選 ─────────
function clashHtml(it, c) {
  const d = it.data, dt = x => esc((x || '').slice(5).replace('-', '/') || '沒有日期');
  const has = c.o ? c.o.photo : bookRow(c.r)?.photo, from = c.o ? '這批的另一張' : /#L\d/.test(c.r.hash || '') ? '之前記的（總單上的）' : '之前記的';
  return `<div class="clash"><p>單號 ${esc(d.doc_no)} 有兩個金額，要用哪一個？</p>
    <div class="clash-two">
      <div><small>${from}</small><b class="amt">${money(c.amount)}</b><span>${dt(c.date)}</span>${has ? '<button class="small-btn" data-act="see-old" aria-pressed="false">看照片</button>' : '<span>沒有照片</span>'}</div>
      <div><small>這張</small><b class="amt">${money(d.total)}</b><span>${dt(normDate(d.date))}</span><button class="small-btn" data-act="see-this" aria-pressed="true">看照片</button></div>
    </div>
    <p class="muted">按「看照片」，上面的照片會換成那一張。選了之後只留一張，不會重複算。單號或金額讀錯的話，在下面改。</p></div>`;
}

const oldPhotos = new Map();
async function showPhoto(it, el, old) {
  const img = el.querySelector('.shot .photo'), c = clashOf(it), btns = el.querySelectorAll('[data-act=see-old],[data-act=see-this]');
  let src = photoUrl(it);
  if (old && c?.o) src = photoUrl(c.o);
  else if (old && c) {
    const url = bookRow(c.r)?.photo, b = el.querySelector('[data-act=see-old]');
    if (!url) { toast('這張沒有照片'); return; }
    if (!oldPhotos.has(url)) {
      b.disabled = true; b.textContent = '拿照片中…';
      try { const j = await callSheet({ action: 'photo', url }); if (!j.data) throw new Error('沒有照片'); oldPhotos.set(url, `data:${j.mime || 'image/jpeg'};base64,${j.data}`); }
      catch (e) { toast('照片拿不到：' + e.message, 4000); return; }
      finally { b.disabled = false; b.textContent = '看照片'; }
    }
    src = oldPhotos.get(url);
  }
  img.onload = () => { img.onload = null; el.querySelector('.shot .fit')?.click(); };
  img.src = src;
  btns.forEach(b => b.setAttribute('aria-pressed', String((b.dataset.act === 'see-old') === old)));
}

/** 把已經寫進試算表的一張改成新的內容；這支手機上的紀錄也一起改，畫面馬上就對 */
async function changeRecorded(r, slip) {
  const s = bookRow(r), slash = x => (x || '').replace(/-/g, '/');
  await callSheet({ action: 'update', old: { month: r.month, row: s?.row, vendor: r.vendor, no: r.no, amount: num(r.amount), date: slash(r.date) }, slip: { ...slip, notes: slip.notes || s?.notes || '' } });
  const fix = (list, date) => list.forEach(x => { if (x.month === r.month && x.vendor === r.vendor && noKey(x.no) === noKey(r.no) && near(num(x.amount), num(r.amount))) Object.assign(x, { month: slip.month, date, no: slip.no, category: slip.category, amount: slip.amount }); });
  const i = store.get('info', null), h = store.get('history', []);
  if (i) { fix(i.recorded || [], slip.date); store.set('info', i); }
  fix(h, slip.date.replace(/\//g, '-')); store.set('history', h);
}
const dropItem = async it => { items.delete(it.id); await dbDel(it.id); };
const afterPick = msg => { renderReview(); renderHome(); toast(msg, 3500); };

async function pickOne(it, mine, btn) {
  const c = clashOf(it), d = it.data;
  if (!c) { refresh(it); return; }
  if (c.o) {
    const lose = mine ? c.o : it, keep = mine ? it : c.o;
    if (lose.status === 'confirmed' && doWrite.busy) { toast('正在寫入，等一下再選'); return; }
    await dropItem(lose);
    afterPick(`留 ${money(keep.data.total)} 那張，另一張清掉了`);
    if (keep.status === 'ready') { if (mine) confirmItem(keep); }
    return;
  }
  if (!mine) { await dropItem(it); afterPick(`照之前記的 ${money(c.amount)}，這張不記`); return; }
  if (missing(it)) return;
  const row = btn.parentElement.querySelectorAll('button'), was = btn.innerHTML;
  row.forEach(b => { b.disabled = true; }); btn.textContent = '改成這張…';
  const slip = { month: slipMonth(d), date: d.date.replace(/-/g, '/'), vendor: d.vendor, no: String(d.doc_no || '').trim(), category: d.category,
    categoryGroup: cats().includes(d.category) ? undefined : (d.catGroup === '食材' ? '食材' : '費用'), amount: num(d.total), notes: it.notes || defaultNotes(d) };
  try { await changeRecorded(c.r, slip); }
  catch (e) { row.forEach(b => { b.disabled = false; }); btn.innerHTML = was; toast('沒改到，兩張都還在：' + e.message, 4500); return; }
  let photoOk = true;
  try { await needPhotos(it); if (it.photo) await callSheet({ action: 'attach', replace: true, targets: [{ month: slip.month, vendor: slip.vendor, no: slip.no, date: slip.date }], photo: { mime: 'image/jpeg', data: await blobToB64(it.photo) } }); }
  catch { photoOk = false; }
  await dropItem(it);
  afterPick(`改成 ${money(slip.amount)} 了${photoOk ? '' : '，但照片沒換到'}`);
  reloadBooks(); ping(true);
}

/** 總單上的一行跟試算表金額不同：用總單的，或留試算表的 */
async function pickLine(it, i, mine, btn) {
  const p = stmtPlan(it).find(x => x.i === i);
  if (!p || p.state !== 'diff') { refresh(it); return; }
  if (!mine) { p.x._keep = p.s.amount; save(it); refresh(it); return; }
  const row = btn.parentElement.querySelectorAll('button'), was = btn.textContent;
  row.forEach(b => { b.disabled = true; }); btn.textContent = '改…';
  try {
    await changeRecorded(p.s, { month: p.s.month, date: p.s.date.replace(/-/g, '/'), vendor: p.s.vendor, no: p.s.no, category: p.s.category, amount: p.a });
    toast(`改成 ${money(p.a)} 了`); refresh(it); reloadBooks(); ping(true);
  } catch (e) { row.forEach(b => { b.disabled = false; }); btn.textContent = was; toast('沒改到：' + e.message, 4500); }
}

function slideOf(target) {
  const el = target.closest('.slide');
  return el ? items.get(el.dataset.id) : null;
}

function updateChecks(it, el) {
  el.querySelector('.warns').innerHTML = checks(it).map(([c, t]) => `<li class="${c}">${esc(t)}</li>`).join('');
}

let saveTimer;
function onEdit(e) {
  const it = slideOf(e.target);
  if (!it) return;
  if (e.target.dataset.field === 'hint') { it.hint = e.target.value; if (e.type === 'change') save(it); return; } // 沒讀成功的單也可以打
  if (!it.data) return;
  const t = e.target, d = it.data;
  if (t.dataset.sfield) {
    if (t.dataset.sfield === 'vendor') { d.vendor = t.value.trim(); d.category = catOfVendor(d.vendor) || d.category; } // 分類跟著廠商換
    if (t.dataset.sfield === 'total') d.total = num(t.value);
    (d._ed = d._ed || {})[t.dataset.sfield] = 1;
    save(it);
    if (e.type === 'change') refresh(it);
    return;
  }
  if (t.dataset.field) {
    const f = t.dataset.field;
    if (f === 'fee_month') {
      if (e.type !== 'change' || !isMon(t.value)) return;
      if (it.notes === defaultNotes(d)) it.notes = ''; // 自動帶的備註跟著換
      d.fee_month = t.value === monOf(normDate(d.date)) ? null : t.value; (d._ed = d._ed || {}).fee_month = 1;
      save(it); refresh(it); return;
    }
    if (f === 'notes') it.notes = t.value;
    else if (f === 'total') d.total = num(t.value);
    else if (f === 'catnew') d.category = t.value.trim();
    else if (f === 'category') {
      if (e.type !== 'change') return;
      d._newCat = t.value === '__new'; (d._ed = d._ed || {}).category = 1;
      d.category = d._newCat ? '' : t.value;
      if (!d._newCat && cats().includes(d.category)) delete d.catGroup;
      save(it); refresh(it);
      if (d._newCat) $('#slides').querySelector(`[data-id="${it.id}"] [data-field=catnew]`)?.focus();
      return;
    }
    else d[f] = t.value;
    if (f !== 'notes') (d._ed = d._ed || {})[f === 'catnew' ? 'category' : f] = 1;
    if (f === 'vendor') { const v = vendors().find(x => x.name === t.value); if (v && v.category) { d.category = v.category; t.closest('.slide').querySelector('[data-field=category]').value = v.category; } }
  } else return;
  const box = t.closest('.slide');
  if (e.type === 'change' && !(t.dataset.field === 'date' && !/^2/.test(d.date || '')) && (!!box.querySelector('.clash') !== !!(yearIssue(it) || clashOf(it)) || box.querySelector('.clash') && ['total', 'date'].includes(t.dataset.field))) { save(it); refresh(it); return; } // 改了單號或金額：要選的東西也跟著變
  if (t.dataset.field === 'date' && /^2\d{3}-/.test(d.date || '')) { box.querySelector('[data-field=fee_month]').innerHTML = feeOpts(d); }
  updateChecks(it, box);
  clearTimeout(saveTimer); saveTimer = setTimeout(() => save(it), 400);
}

async function onAct(e) {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const it = slideOf(b);
  if (!it) return;
  const act = b.dataset.act;
  const again = (go, m = it.model || cfg().model) => withCredit(shotsOf(it) * per(m), '重讀', go);
  if (act === 'reread') { again(() => readSlip(it)); return; }
  if (act === 'reread-opus') { again(() => readSlip(it, OPUS), OPUS); return; }
  if (act === 'stmt-save') { saveStatement(it); return; }
  if (act === 'as-stmt' || act === 'as-slip') {
    const hint = act === 'as-stmt' ? '這張是總單（對帳單），請把上面每一筆的日期、單號、金額都列出來。' : '這張不是對帳單，是一般單據，請照一般單據讀。';
    again(() => { it.hint = hint; it.pages = null; readSlip(it); }); return;
  }
  if (act === 'split') { splitPages(it); return; }
  if (act === 'unfix') { fixedFlow(it.data.category, { stop: true, month: slipMonth(it.data) }); return; }
  if (act === 'force') { it.force = true; save(it); refresh(it); return; }
  if (act === 'drop-dup' || act === 'drop-dups') {
    for (const x of act === 'drop-dup' ? [it] : dups()) { items.delete(x.id); await dbDel(x.id); }
    renderReview(); renderHome(); return;
  }
  if (act === 'join-prev') {
    const list = reviewList(), prev = list[list.indexOf(it) - 1];
    if (!prev || !prev.data || isStmt(prev) || prev.status === 'confirmed') { toast('前一張不能接：要是還沒確認的一般單據', 4000); return; }
    joinChain = joinChain.then(() => joinInto(prev, it)).then(() => { renderReview(); toast('接好了'); }); return;
  }
  if (act === 'delete') {
    if (!confirm('這張不要了？（照片也會刪掉）')) return;
    it.status = 'deleted'; items.delete(it.id); await dbDel(it.id);
    renderReview(); renderHome(); return;
  }
  if (act === 'catgroup') { it.data.catGroup = b.dataset.g; save(it); refresh(it); return; }
  if (act === 'unconfirm') { if (doWrite.busy) { toast('正在寫入，等一下'); return; } it.status = 'ready'; it.queued = false; if (!confirmed().some(x => x.queued)) store.set('writeQueued', false); save(it); refresh(it); return; }
  if (act === 'year-fix' || act === 'year-keep') {
    const y = yearIssue(it);
    if (y?.kind === 'year') { if (act === 'year-fix') shiftYear(it.data, y.from, y.to); else it.yearOk = y.sig; save(it); }
    refresh(it); renderHome(); return;
  }
  if (act === 'see-old' || act === 'see-this') { showPhoto(it, b.closest('.slide'), act === 'see-old'); return; }
  if (act === 'pick-old' || act === 'pick-this') { pickOne(it, act === 'pick-this', b); return; }
  if (act === 'line-old' || act === 'line-this') { pickLine(it, Number(b.dataset.i), act === 'line-this', b); return; }
  if (act === 'confirm') confirmItem(it);
}

/** 缺必填的就提醒，回 true */
function missing(it) {
  const d = it.data, miss = [];
  if (!String(d.vendor || '').trim()) miss.push('廠商');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || '')) miss.push('日期');
  if (num(d.total) === null) miss.push('總計');
  if (!String(d.category || '').trim()) miss.push('分類');
  if (miss.length) toast('請先填：' + miss.join('、'));
  return miss.length > 0;
}

function confirmItem(it) {
  if (missing(it)) return;
  if (yearIssue(it)) { refresh(it); toast('先看一下年份對不對'); return; }
  if (clashOf(it)) { refresh(it); toast('先選要用哪一個金額'); return; }
  const bad = checks(it).filter(([c, t]) => c === 'bad' && !t.startsWith('這批裡面'));
  if (bad.length && !confirm(bad.map(x => x[1]).join('\n') + '\n\n還是要確認這張嗎？')) return;
  if (!it.notes) it.notes = defaultNotes(it.data);
  stampIt(it);
}

/** 蓋章：先留在原位讓人看到，再收到後面、換下一張還沒確認的 */
function stampIt(it) {
  it.status = 'confirmed'; save(it);
  hold.add(it.id);
  it._stamp = true; refresh(it); delete it._stamp;
  setTimeout(() => {
    hold.delete(it.id);
    if (location.hash === '#review') renderReview(curSlide()?.dataset.id === it.id ? 'next' : undefined);
    joinAll();
  }, 560);
  const rec = recordedAll(), left = reviewList().filter(x => !hold.has(x.id)).map(x => rankOf(x, rec));
  if (left.includes(0)) return;
  const n = left.filter(x => x === 1).length;
  toast(n ? `讀好的都確認了，還有 ${n} 張在讀，讀好會自動跳出來` : '這批都確認完了，回「記帳」按「已確認」寫入試算表', 3500);
}

// ───────── 寫入 ─────────
function renderWrite() {
  const list = confirmed();
  const groups = {};
  const all = list.flatMap(slipsOf);
  all.forEach(s => {
    const k = s.month + '　' + s.vendor;
    groups[k] = groups[k] || { n: 0, sum: 0 };
    groups[k].n++; groups[k].sum += s.amount;
  });
  const rows = Object.entries(groups).sort().map(([k, g]) => `<tr><td>${esc(k)}</td><td class="num">${g.n} 筆</td><td class="num">${money(g.sum)}</td></tr>`).join('');
  const total = all.reduce((a, s) => a + s.amount, 0);
  $('#write-summary').innerHTML = list.length
    ? `<div class="wr-card receipt-wrap"><div class="receipt"><div class="rc-head"><b>進貨單</b><span>確認沒問題就寫進試算表</span></div><table>${rows}<tr class="sum"><td>合計</td><td class="num">${all.length} 筆</td><td class="num">${money(total)}</td></tr></table></div></div>`
    : $('#write-log').children.length
      ? `<div class="wr-card receipt-wrap done"><div class="receipt"><div class="rc-head"><b>進貨單</b><span>這批都寫進試算表了</span></div><div class="stamp gain land" aria-hidden="true">入帳</div></div></div><a class="big-btn primary" href="#books">去看帳</a>`
      : '<p class="wr-empty">還沒有已確認的單據。<br>先到「要確認」那邊一張一張按「確認」。</p>';
  $('#btn-do-write').hidden = !list.length && $('#write-log').children.length > 0;
  $('#btn-do-write').disabled = !list.length || !!doWrite.busy;
  $('#btn-do-write').textContent = doWrite.busy ? '寫入中…可以離開，會繼續寫' : list.length ? `寫入試算表（${all.length} 筆）` : '寫入試算表';
  const left = photosLeft().length;
  $('#photo-left').textContent = left ? `${list.length ? `上面這 ${all.length} 筆還沒寫進試算表。之前寫好的` : '金額都寫好了。'}還有 ${left} 張照片在傳，現在離開也沒關係，下次打開會接著傳。${photosLeft().some(it => it.photoErr) ? `（有照片傳不上去：${photosLeft().find(it => it.photoErr).photoErr}）` : ''}` : '';
}

/** 一張單（或一張總單）要寫進試算表的列 */
function slipsOf(it) {
  const d = it.data, vendor = d.vendor.trim(), hash = it.hash || 'u' + it.id.slice(0, 12);
  const category = (isStmt(it) && catOfVendor(vendor)) || d.category; // 總單的卡片上不能選分類：已知廠商就用設定裡的
  const base = { vendor, vendorFullName: d.vendor_full_name || '', category, categoryGroup: cats().includes(category) ? undefined : (d.catGroup === '食材' ? '食材' : '費用') };
  if (!isStmt(it)) {
    const st = onStmt(d), t = num(d.total) || 0, fix = st && !st.none && !near(st.amount, t);
    return [{ ...base, id: it.id, month: slipMonth(d), date: d.date.replace(/-/g, '/'), no: (d.doc_no || '').trim(), amount: fix ? st.amount : t, hash,
      notes: [st?.none ? NOT_ON : '', it.notes || '', fix ? `單據寫 ${fmt(t)}，照總單` : ''].filter(Boolean).join('；') }];
  }
  return stmtPlan(it).filter(p => p.state === 'new').map(p => ({ ...base, id: `${it.id}:${p.i}`, month: p.dt.slice(0, 7).replace('-', '.'), date: p.dt.replace(/-/g, '/'), no: String(p.x.doc_no || '').trim(),
    amount: p.a, notes: p.x.kind === '退空瓶' ? '退空瓶（總單）' : p.a < 0 ? '折抵（總單）' : '從總單補記', hash: `${hash}#L${p.i}_${p.a}` }));
}

async function doWrite(auto) {
  if (doWrite.busy) return;
  const list = confirmed().filter(it => !auto || it.queued);
  if (!list.length) { store.set('writeQueued', false); return; }
  doWrite.busy = true; renderWrite(); // 按下去馬上有反應
  // 先記下「這些要寫」：App 被關掉或斷網，下次打開會自動接著寫（同一張單試算表只會記一次）。手機存檔慢的話不等它，先寫進試算表
  await Promise.race([Promise.all(list.map(it => { if (it.queued) it.sent = true; it.queued = true; return save(it); })), waitMs(1500)]); // sent＝之前送過，試算表回「記過了」其實是我們自己寫的
  store.set('writeQueued', true);
  if (!navigator.onLine && cfg().url !== 'demo') {
    doWrite.busy = false;
    toast('現在沒有網路：先排隊，有網路會自動寫入', 4000);
    renderWrite(); renderHome();
    return;
  }
  try { await doWriteNow(list, auto); } finally { doWrite.busy = false; }
  renderWrite(); if (atHome()) renderHome();
  booksStale();
  ping(true).then(() => { if (location.hash === '#write') renderWrite(); });
  pumpPhotos();
}

/** 先把金額一次送完（很小，離開 App 也送得到），照片之後慢慢傳 */
async function doWriteNow(list, auto) {
  const log = $('#write-log'); log.innerHTML = '';
  renderWrite(); if (atHome()) renderHome();
  const jobs = list.map(it => ({ it, slips: slipsOf(it) })), all = jobs.flatMap(j => j.slips), res = new Map();
  let okN = 0, skipN = 0, badN = 0, net = false;
  const finish = async j => {
    const { it, slips } = j; j.done = true;
    const h = store.get('history', []);
    for (const s of slips) { // 這支手機記下當初確認的內容，總檢查時拿來跟試算表比
      const again = res.get(s.id).skipped && !it.sent;
      again ? skipN++ : okN++;
      h.unshift({ date: s.date.replace(/\//g, '-'), vendor: s.vendor, no: s.no, amount: s.amount, month: s.month, category: s.category, notes: s.notes, hash: s.hash, at: Date.now(), skipped: again });
      log.insertAdjacentHTML('beforeend', `<li class="ok">${again ? '已經記過，跳過　' : '寫好了　'}${esc(`${s.date}　${s.vendor}　${money(s.amount)}`)}</li>`);
    }
    store.set('history', h.slice(0, 1500));
    it.status = 'photo'; it.queued = false; it.w = DEV; // 照片由寫入的這一台傳
    it.targets = slips.map(({ month, date, vendor, no, hash }) => ({ month, date, vendor, no, hash }));
    if (isStmt(it)) {
      const d = it.data;
      it.stmt = { month: (d.period_to || d.date || slips[0]?.date || ymOf(new Date())).slice(0, 7).replace(/[-/]/, '.'), vendor: d.vendor.trim(), amount: num(d.total), category: d.category, fill: stmtFill(d) && num(d.total) !== null && normDate(d.period_to) >= firstDay(),
        period: d.period_from ? `${d.period_from.replace(/-/g, '/')}～${(d.period_to || '').replace(/-/g, '/')}` : '', note: `總單 ${d.statement_lines.length} 筆`,
        from: normDate(d.period_from), to: normDate(d.period_to), full: stmtFull(d, stmtPlan(it)) ? 1 : 0, lines: d.statement_lines.map(x => [String(x.doc_no || ''), normDate(x.date), num(x.amount)]) };
      if (!slips.length) log.insertAdjacentHTML('beforeend', `<li class="ok">總單　${esc(d.vendor)}　每一筆都記過了</li>`);
    }
    save(it);
  };
  for (const j of jobs) if (!j.slips.length) await finish(j);
  for (let i = 0; i < all.length; i += WRITE_BATCH) {
    const batch = all.slice(i, i + WRITE_BATCH);
    try {
      const ask = callSheet({ action: 'write', slips: batch }, true);
      if (!i && !auto) toast('開始寫入，現在離開也會繼續寫', 3500);
      const j = await ask;
      j.results.forEach(x => res.set(x.id, x));
      for (const job of jobs) {
        if (job.done || !job.slips.every(s => res.has(s.id))) continue;
        const bad = job.slips.map(s => res.get(s.id)).filter(x => !x.ok);
        if (!bad.length) { await finish(job); continue; }
        job.done = true; badN += bad.length; job.it.queued = false; save(job.it);
        log.insertAdjacentHTML('beforeend', `<li class="bad">沒寫進去　${esc(job.it.data.vendor)}：${esc([...new Set(bad.map(x => x.msg))].join('、'))}</li>`);
      }
    } catch (e) {
      const off = !navigator.onLine || e instanceof TypeError;
      const hit = jobs.filter(j => !j.done && j.slips.some(s => batch.includes(s)));
      for (const j of hit) { j.it.sent = true; if (!off) j.it.queued = false; save(j.it); } // 可能其實有寫到，下次再送會被當成「記過了」
      badN += batch.length; net = net || off;
      log.insertAdjacentHTML('beforeend', `<li class="bad">這 ${batch.length} 筆還沒確定寫好：${esc(off ? '連線中斷，會自動再寫' : e.message + '（資料還在，可以再按一次）')}</li>`);
      if (off) break;
    }
  }
  const more = confirmed().some(it => it.queued);
  store.set('writeQueued', more);
  if (more && net) { doWrite.tries = (doWrite.tries || 0) + 1; if (doWrite.tries < 6) setTimeout(resume, 5000); } else doWrite.tries = 0;
  toast(`${auto ? '接著寫：' : '寫入完成：'}${okN} 筆${skipN ? `，記過的跳過 ${skipN} 筆` : ''}${badN ? `，還沒好 ${badN} 筆` : ''}`, 4000);
}

/** 金額寫好之後傳照片，一張一張來；沒傳完的下次打開接著傳 */
async function pumpPhotos() {
  if (pumpPhotos.busy) return;
  pumpPhotos.busy = true;
  try {
    for (const it of photosLeft()) {
      if (!navigator.onLine && cfg().url !== 'demo') break;
      try {
        if (it.targets.length || it.stmt) await needPhotos(it);
        if (it.targets.length || it.stmt) await callSheet({ action: 'attach', targets: it.targets, stmt: it.stmt, photo: { mime: 'image/jpeg', data: await blobToB64(it.photo) } });
        items.delete(it.id); await dbDel(it.id);
        if (it.stmt) syncPing(); // 記住了新的總單：金額、標示更新了
        if (urls.has(it.id)) { URL.revokeObjectURL(urls.get(it.id)); urls.delete(it.id); }
        booksStale();
      } catch (e) {
        if (!navigator.onLine || e instanceof TypeError) break; // 網路的問題，等一下再傳
        it.photoErr = e.message; await save(it);
      }
      if (atHome()) renderHome(); else if (location.hash === '#write') renderWrite();
    }
  } finally { pumpPhotos.busy = false; }
}

/** 回到 App、網路回來：沒讀完的接著讀，沒寫完的接著寫，照片接著傳 */
function resume() {
  if (!navigator.onLine || document.visibilityState === 'hidden') return;
  let n = 0;
  for (const it of items.values()) if (it.status === 'waiting') { it.status = 'reading'; readQueue.push(it.id); n++; refresh(it); }
  if (n) pumpReads();
  if (store.get('writeQueued', false) && !doWrite.busy) doWrite(true); else pumpPhotos();
  flushCredit(); syncSoon(100); lockSweep();
  if (cfg().url && Date.now() - (store.get('info', {}).at || 0) > 30000) ping(true).then(() => loadBooks()).then(() => { if (atHome()) renderHome(); }); // 別台可能寫過了
}

// ───────── 手機、iPad、電腦共用還沒寫進試算表的單據 ─────────
// 讀好的單據（內容＋照片）放一份在雲端硬碟，每台都看得到、都能確認。寫進試算表或按「不要」之後，雲端那份就清掉。
// 同一張兩台同時改：先存到的算數，另一台換成那份。
const DEV = store.get('dev', '') || crypto.randomUUID().slice(0, 8);
store.set('dev', DEV);
const onServer = new Set(); // 雲端有的
const LOCAL = new Set(['photo', 'pages', 'srev', 'dirty', 'queued', 'sent', 'tries', 'photoErr', 'noCredit', 'rv', '_stamp', 'v']); // 只跟這一台有關，不用傳
const canSync = it => ['ready', 'confirmed', 'error'].includes(it.status) || (it.status === 'photo' && !!it.srev);
let syncRev = 0, syncOff = false, // syncRev 每次打開從 0 開始：整份對一次，不會漏
  syncing = false, syncMore = false, syncTimer, syncBad = '';
const syncOn = () => !syncOff && !!cfg().url && cfg().url !== 'demo';
function syncSoon(ms = 1200) { if (!syncOn()) return; clearTimeout(syncTimer); syncTimer = setTimeout(syncNow, ms); }
function syncDrop(id) {
  if (!onServer.has(id)) return;
  store.set('syncDrop', [...new Set([...store.get('syncDrop', []), id])]); syncSoon(300);
}

const blobKeys = new WeakMap(), sentPhotos = new Map(); // 照片內容 → 代號；代號 → 雲端檔案
async function blobKey(b) {
  if (!blobKeys.has(b)) blobKeys.set(b, [...new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()))].slice(0, 12).map(x => pad2(x.toString(16))).join(''));
  return blobKeys.get(b);
}
/** 這張單的照片都傳上去（傳過的不用再傳） */
async function sendPhotos(it) {
  for (const h of [it, ...(it.pages || [])]) {
    if (!h.photo) continue;
    const b = h.photo, k = await blobKey(b);
    if (h.pk === k && h.pf) { sentPhotos.set(k, h.pf); continue; }
    if (!sentPhotos.has(k)) sentPhotos.set(k, (await callSheet({ action: 'syncPhoto', key: k, put: await blobToB64(b) })).file);
    if (h.photo === b) { h.pk = k; h.pf = sentPhotos.get(k); }
  }
}
const packItem = it => { const o = {}; for (const k of Object.keys(it)) if (!LOCAL.has(k) && it[k] !== undefined) o[k] = it[k]; if (it.pages) o.pages = it.pages.map(({ photo, ...p }) => p); return o; };

/** 雲端來的一張：換成那份，已經有的照片留著 */
function adopt({ id, rev, item }, force) {
  if (store.get('syncDrop', []).includes(id)) return;
  onServer.add(id);
  if ((item.created || 0) < store.get('purged', 0)) { syncDrop(id); return; } // 清空以前的，別台又傳上來了
  const me = items.get(id);
  if (gone.has(id)) { if (!me) return; gone.delete(id); }
  if (me && (me.srev || 0) >= rev && !force) return;
  if (item.status === 'photo' && item.w !== DEV) { if (me) forget(me); return; } // 別台寫好了
  const have = new Map(me ? [me, ...(me.pages || [])].filter(h => h.photo && h.pk).map(h => [h.pk, h.photo]) : []);
  const it = me || {}, keep = me ? { queued: me.queued, sent: me.sent, rv: (me.rv || 0) + 1, v: me.v } : { rv: 1 };
  if (me?.dirty && me.status !== 'reading') toast('有一張剛在另一台改過，換成那邊的內容', 4000);
  if (me && me.pk !== item.pk) { if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); } keep.v = (me.v || 0) + 1; }
  for (const k of Object.keys(it)) delete it[k];
  Object.assign(it, item, keep, { id, srev: rev, dirty: 0, photo: have.get(item.pk) });
  if (item.pages) it.pages = item.pages.map(p => ({ ...p, photo: have.get(p.pk) }));
  items.set(id, it); dbPut(it).catch(() => {});
}
/** 整批重來：那個時間以前加進來的單據，這一台全部清掉（不管確認了沒、照片傳完了沒） */
async function purge(t) {
  const old = [...items.values()].filter(it => (it.created || 0) < t);
  store.set('purged', t);
  for (const it of old) {
    it.status = 'deleted'; items.delete(it.id); hold.delete(it.id);
    if (urls.has(it.id)) { URL.revokeObjectURL(urls.get(it.id)); urls.delete(it.id); }
    await dbDel(it.id);
  }
  if (!old.length) return;
  store.set('writeQueued', false);
  if (location.hash === '#write') renderWrite();
  toast('舊的單據都清掉了，可以重新拍', 4000);
}
/** 別台處理掉的，這台也收掉 */
function forget(it) {
  if (it.status === 'photo' && it.w === DEV) return; // 是這台寫的，照片還要傳
  items.delete(it.id); dbDrop(it.id); hold.delete(it.id);
  if (urls.has(it.id)) { URL.revokeObjectURL(urls.get(it.id)); urls.delete(it.id); }
}

async function syncNow() {
  if (syncing) { syncMore = true; return; }
  if (!syncOn() || !navigator.onLine || document.visibilityState === 'hidden') return;
  syncing = true; syncMore = false;
  try {
    let first = true;
    for (;;) {
      const batch = [...items.values()].filter(it => it.dirty && canSync(it)).slice(0, 6), drop = store.get('syncDrop', []);
      if (!first && !batch.length && !drop.length) break;
      first = false;
      await Promise.all(batch.map(sendPhotos));
      const put = batch.filter(it => items.has(it.id) && canSync(it)).map(it => { it.srev = it.srev || 0; return { id: it.id, base: it.srev, item: packItem(it), it, sent: JSON.stringify(packItem(it)) }; });
      const j = await callSheet({ action: 'sync', since: syncRev, put: put.map(({ id, base, item }) => ({ id, base, item })), drop });
      const lost = j.reset || j.rev < Math.max(0, ...[...items.values()].map(it => it.srev || 0));
      if (lost) { onServer.clear(); for (const it of items.values()) { it.srev = 0; it.dirty = 1; } } // 雲端那份不見了：從這台再放一次
      if (drop.length) store.set('syncDrop', store.get('syncDrop', []).filter(id => !drop.includes(id)));
      for (const p of put) {
        if (!j.put.includes(p.id)) continue;
        onServer.add(p.id);
        if (!items.has(p.id)) { syncDrop(p.id); continue; } // 傳的時候按了「不要」
        p.it.srev = j.rev;
        if (JSON.stringify(packItem(p.it)) === p.sent) p.it.dirty = 0; // 傳的時候又改了，下一輪再傳
        dbPut(p.it).catch(() => {});
      }
      if (!syncRev && !lost) { const has = new Set([...j.put, ...j.items.map(x => x.id)]); for (const it of [...items.values()]) if (it.srev && !has.has(it.id)) { onServer.delete(it.id); forget(it); } } // 關著的時候別台處理掉了
      drop.forEach(id => onServer.delete(id));
      for (const id of j.gone) { onServer.delete(id); const it = items.get(id); if (it) forget(it); }
      j.items.forEach(x => adopt(x, j.no.includes(x.id)));
      syncRev = j.rev;
      syncBad = '';
      if (j.items.length || j.gone.length) { if (location.hash === '#review') renderReview(); else if (atHome()) renderHome(); else if (location.hash === '#write') renderWrite(); if (j.gone.length) syncPing(); }
      if (j.items.length) { getPhotos(); joinAll(); }
      if (atHome()) renderSync();
    }
  } catch (e) {
    if (/不認得的動作/.test(e.message)) syncOff = true;
    else { syncBad = e.message; console.warn('同步', e); }
  } finally { syncing = false; if (atHome()) renderSync(); }
  if (syncMore) syncSoon(300);
}
let pingTimer;
function syncPing() { clearTimeout(pingTimer); pingTimer = setTimeout(() => ping(true), 2500); } // 別台寫進試算表了：「記過了沒」要更新

// 照片：先拿正在看的和後面幾張，其他慢慢拿
const getting = new Map(), noPhoto = new Map(); // noPhoto＝拿不到的次數，三次就先跳過
function getPhoto(pf) {
  if (!getting.has(pf)) getting.set(pf, callSheet({ action: 'syncPhoto', get: pf }).then(async j => {
    const b = await (await fetch('data:image/jpeg;base64,' + j.data)).blob();
    for (const it of items.values()) {
      let hit = false;
      for (const h of [it, ...(it.pages || [])]) if (h.pf === pf && !h.photo) { h.photo = b; if (h.pk) blobKeys.set(b, h.pk); hit = true; }
      if (!hit) continue;
      dbPut(it).catch(() => {});
      const img = $('#slides').querySelector(`[data-id="${it.id}"] .photo`);
      if (img && it.photo && img.src.startsWith('data:image/svg')) img.src = photoUrl(it);
    }
    if (atHome()) renderHome();
  }).finally(() => getting.delete(pf)));
  return getting.get(pf);
}
const lacking = it => [it, ...(it.pages || [])].filter(h => !h.photo && h.pf).map(h => h.pf);
async function needPhotos(it) { await Promise.all([...new Set(lacking(it))].map(getPhoto)); }
let photoWait = 0;
function getPhotos() {
  if (!syncOn() || !navigator.onLine || Date.now() < photoWait) return;
  const at = [...$('#slides').children].map(el => el.dataset.id), i = Math.max(0, at.indexOf(curSlide()?.dataset.id));
  const order = at.slice(i).concat(at.slice(0, i)).map(id => items.get(id)).filter(Boolean), rest = [...items.values()].filter(x => !at.includes(x.id)).sort((a, b) => a.created - b.created);
  for (const pf of new Set(order.concat(rest).flatMap(lacking))) {
    if (getting.size >= 3) return;
    if (!getting.has(pf) && (noPhoto.get(pf) || 0) < 3) getPhoto(pf).then(getPhotos, e => { console.warn('照片', e); noPhoto.set(pf, (noPhoto.get(pf) || 0) + 1); photoWait = Date.now() + 15000; setTimeout(getPhotos, 15500); });
  }
}

/** 首頁那一行：可不可以換另一台了 */
function renderSync() {
  const el = $('#sync-line'), all = [...items.values()];
  const rd = all.filter(it => ['reading', 'waiting'].includes(it.status)).length + incoming, up = all.filter(it => it.dirty && canSync(it) && it.status !== 'photo').length, n = all.filter(it => ['ready', 'confirmed', 'error'].includes(it.status)).length;
  const t = !syncOn() || !(rd || n) ? '' : syncBad ? '還沒同步到其他裝置，會自動再試' : rd || up ? `先不要關：${[rd ? `${rd} 張在讀` : '', up ? `${up} 張在同步` : ''].filter(Boolean).join('，')}` : '同步好了，手機、iPad、電腦都看得到';
  el.className = 'sync-line' + (rd || up || syncBad ? ' busy' : ''); el.textContent = t;
}

// ───────── 看帳 ─────────
// 試算表每個月份頁的損益表、廠商、單據，存一份在手機裡：打開先顯示存好的，背景再抓新的。
const BK_TABS = ['pl', 'vendors', 'slips', 'check', 'compare'];
const bk = { month: store.get('bkMonth', null), tab: store.get('bkTab', 'pl'), loading: false, error: '', stamped: new Set(), q: '' };
const books = () => store.get('books', null);
const booksStale = () => { const b = books(); if (b) { b.fetched = 0; store.set('books', b); } };
const GROUP_LABEL = { '營業成本（食材進貨）': '食材進貨', '平台與刷卡手續費': '手續費' };
const RATIO = { '主要成本率（食材＋人事）': [0.65, 0.70], 食材成本率: [0.35, 0.38], 人事成本率: [0.35, 0.40], 租金率: [0.15, 0.18] };
const CAT_COLOR = { 海鮮: 'var(--c-sea)', 肉菜乾貨: 'var(--c-veg)', 酒水飲料: 'var(--c-sake)', 其他食材: 'var(--c-etc)', 水電瓦斯: 'var(--c-util)', 水電瓦斯網路: 'var(--c-util)',
  耗材用品: 'var(--c-use)', 清潔耗材: 'var(--c-use)', 餐具: 'var(--c-dish)', 修繕: 'var(--c-fix)', 設備修繕: 'var(--c-fix)', 清潔衛生: 'var(--c-clean)' };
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
  const acts = month && s.row ? `<div class="slip-acts">${s.photo ? `<a href="${esc(s.photo)}" target="_blank" rel="noopener">看照片</a>` : ''}
      <button class="small-btn" data-slip-edit data-m="${esc(month)}" data-row="${esc(s.row)}">改這張</button>
      <button class="small-btn danger" data-slip-del data-m="${esc(month)}" data-row="${esc(s.row)}">刪掉</button></div>`
    : (s.photo ? `<a href="${esc(s.photo)}" target="_blank" rel="noopener">看照片</a>` : '');
  return `${s.notes ? `<p class="notes">${esc(s.notes)}</p>` : ''}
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
    const body = slips.length ? slips.map(s => `<div class="slip-card"><div class="m">${esc(s.date)}　單號 ${esc(s.no || '（無）')}　<span class="amt">${money(s.amount)}</span>${offTag(s)}</div>${slipBody(s, m.month)}</div>`).join('')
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
  return `<div class="search"><input type="search" id="bk-q" value="${esc(bk.q)}" placeholder="找廠商、單號、金額" autocomplete="off" enterkeyhint="search"></div>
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
const LOCKED = '2026 年 9 月以前已經鎖定，不能改';

function reminders(onlyMonth) {
  const b = books();
  if (!b || !b.months?.length) return [];
  const out = [];
  const now = new Date(), day = now.getDate();
  const cur = ymOf(now), prev = ymOf(new Date(now.getFullYear(), now.getMonth() - 1, 1));
  const targets = onlyMonth ? [onlyMonth] : [...(day <= 10 ? [prev] : []), ...(day >= 20 ? [cur] : [])];
  const seen = {};
  b.months.forEach(m => m.slips.filter(s => !noSlip(s)).forEach(s => { (seen[s.vendor] = seen[s.vendor] || new Set()).add(m.month); }));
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
  if (noSlip(s)) { plainFlow({}, { ...s, month }); return; }
  const catOpts = [...new Set([...cats(), s.category])].map(c => `<option ${c === s.category ? 'selected' : ''}>${esc(c)}</option>`).join('');
  openDlg('改這張單', `<div class="f grid2">
      <label class="full">廠商<input data-e="vendor" list="dlg-vl" value="${esc(s.vendor)}"><datalist id="dlg-vl">${vendors().map(v => `<option value="${esc(v.name)}">`).join('')}</datalist></label>
      <label>單據日期<input type="date" data-e="date" value="${esc(normDate(s.date))}"></label>
      <label>記到哪個月<select data-e="month">${feeOpts({ fee_month: month })}</select></label>
      <label class="full">分類<select data-e="category">${catOpts}</select></label>
      <label>單號<input data-e="no" value="${esc(s.no)}"></label>
      <label>金額<input class="total" data-e="amount" inputmode="decimal" value="${esc(s.amount)}"></label>
      <label class="full">備註<textarea data-e="notes">${esc(s.notes)}</textarea></label>
    </div>
    <p class="muted dlg-note">單據日期跟費用的月份可以不一樣，例如 10/31 開的 11 月清潔費。換了月份會自動搬到那一頁。</p>
    <div class="actions"><button class="big-btn ok-btn" data-dlg="save">儲存</button><button class="big-btn" data-dlg="close">取消</button></div>`, {
    change: e => { // 改日期：月份本來就跟著日期的，一起換；自己選過月份就不動
      const el = $('#dlg-body [data-e="month"]'), k = e.target.dataset.e;
      if (k === 'month') el.dataset.own = 1;
      if (k !== 'date' || el.dataset.own || month !== monOf(normDate(s.date)) || !isMon(monOf(e.target.value))) return;
      el.innerHTML = feeOpts({ fee_month: monOf(e.target.value) });
    },
    save: async btn => {
      const date = dlgVal('date'), vendor = dlgVal('vendor').trim(), amount = num(dlgVal('amount'));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !vendor || amount === null) { toast('日期、廠商、金額都要填'); return; }
      btn.disabled = true; btn.textContent = '儲存中…';
      const mon = dlgVal('month') || monOf(date), notes = dlgVal('notes').replace(/^\d{1,2} 月的費用(；|$)/, '');
      const slip = { month: mon, date: date.replace(/-/g, '/'), vendor, no: dlgVal('no').trim(),
        category: dlgVal('category'), amount, notes: [mon !== monOf(date) ? feeNote({ fee_month: mon, date }) : '', notes].filter(Boolean).join('；') };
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
  if (!confirm(`刪掉這張？\n${s.date}　${s.vendor}　${money(s.amount)}\n\n試算表裡這一列會刪掉${noSlip(s) ? '' : '，照片會留在雲端硬碟'}。`)) return;
  try {
    toast('刪除中…');
    await callSheet({ action: 'delete', old: { month, row: s.row, vendor: s.vendor, no: s.no, amount: s.amount, date: s.date } });
    const h = store.get('history', []);
    const k = h.findIndex(x => x.month === month && x.vendor === s.vendor && (noKey(s.no) ? noKey(x.no) === noKey(s.no) : Math.abs((x.amount || 0) - s.amount) < 1));
    if (k >= 0) { h.splice(k, 1); store.set('history', h); }
    toast('刪掉了');
    await loadBooks(true); if (atHome()) renderHome(); ping(true);
  } catch (e) { toast('沒刪到：' + e.message, 4000); }
}

// ───────── 搜尋（全部月份） ─────────
function searchSlips(q) {
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const all = (books()?.months || []).flatMap(m => m.slips.map(s => ({ ...s, month: m.month })));
  return all.filter(s => {
    const hay = [s.vendor, s.no, s.category, s.notes, s.date, normDate(s.date), String(Math.round(s.amount)), fmt(s.amount)].join(' ').toLowerCase();
    return words.every(w => hay.includes(w.replace(/,/g, '')) || hay.includes(w));
  }).sort((a, b) => normDate(b.date).localeCompare(normDate(a.date))).slice(0, 150);
}

/** 後端標在備註的「總單上沒有」 */
const offTag = s => String(s.notes || '').includes(NOT_ON) ? ' <b class="off-tag">總單上沒有</b>' : '';

function slipListHtml(ss, withMonth) {
  return `<ul class="list">${ss.map(s => `<li><details><summary><div><div class="t">${esc(s.vendor)}</div><div class="m"><span class="amt">${esc(withMonth ? normDate(s.date).replace(/-/g, '/') : String(s.date).slice(5))}</span>　${esc(s.category)}${s.notes ? '　有備註' : ''}${offTag(s)}</div></div><span class="amt">${money(s.amount)}</span></summary>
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
    : `<div class="bk-msg"><b>找不到「${esc(bk.q)}」</b>可以打廠商、單號、備註或金額，空格隔開可以一次找好幾個字。</div>`;
}

// ───────── 總檢查 ─────────
const CHECKS = {
  cat: '每張單的分類都有算進損益表', date: '單據日期都在這個月', dup: '沒有重複的單', photo: '每張單都有照片（沒單據的支出不算）',
  phone: '試算表跟當初確認的一模一樣', pl: '損益表每一項＝手打＋單據',
  vendor: '廠商表的張數、金額對得上', stmt: '跟總單對得上',
};

function auditMonth(m) {
  const is = [];
  const add = (type, lvl, text, s) => is.push({ type, lvl, text, s });
  const plNames = new Set(m.pl.map(r => r[1]).filter(Boolean));
  const slips = m.slips;
  slips.forEach(s => {
    if (!plNames.has(s.category)) add('cat', 'bad', `分類「${s.category}」在損益表上沒有這一行，這張的金額沒有算進去`, s);
    const dm = normDate(s.date).slice(0, 7).replace('-', '.');
    if (dm && dm !== m.month && !String(s.notes || '').startsWith(`${Number(m.month.slice(5))} 月的費用`)) add('date', 'warn', `日期是 ${s.date}，卻記在 ${Number(m.month.slice(5))} 月`, s);
    if (!s.photo && !noSlip(s)) add('photo', 'warn', '沒有照片', s);
  });
  // 跟總單比：總單上沒有的、金額跟總單不一樣的
  const paid = new Map();
  if (m.month >= FIRST_NEW) stmts().filter(x => x.full).forEach(x => {
    const L = slips.filter(s => s.vendor === x.vendor && normDate(s.date) >= x.from && normDate(s.date) <= x.to);
    matchLines(L.map(s => ({ no: s.no, date: normDate(s.date), amount: s.amount })), x.lines).forEach((j, i) => {
      if (j < 0) add('stmt', 'bad', '總單上沒有這張', L[i]);
      else { paid.set(L[i], x.lines[j][2]); if (!near(x.lines[j][2], L[i].amount)) add('stmt', 'warn', `總單上是 ${money(x.lines[j][2])}，試算表記 ${money(L[i].amount)}`, L[i]); }
    });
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
    if (s.vendor !== h.vendor && !(h.vendor && s.vendor.startsWith(h.vendor))) d.push(`廠商 ${h.vendor} → ${s.vendor}`);
    if (noKey(s.no) !== noKey(h.no)) d.push(`單號 ${h.no || '（無）'} → ${s.no || '（無）'}`);
    if (Math.abs(s.amount - (h.amount || 0)) >= 1 && !(paid.has(s) && near(paid.get(s), s.amount))) d.push(`金額 ${money(h.amount)} → ${money(s.amount)}`);
    if (h.category && s.category !== h.category && s.category !== OLD_CAT[h.category]) d.push(`分類 ${h.category} → ${s.category}`);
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
  const each = Math.round(per(cfg().model) * SPARE * USD_TWD * 10) / 10;
  const rrHtml = `<section class="rr" id="rr-box">${rrInner(m.month)}</section>`;
  return `${head}
    <ul class="chk-list">${list}</ul>
    ${issues}
    ${rm.length ? `<h3 class="bk-h">提醒</h3><ul class="remind">${rm.map(([c, t]) => `<li class="${c}">${esc(t)}</li>`).join('')}</ul>` : ''}
    <h3 class="bk-h">重新讀照片再比一次</h3>
    <p class="muted rr-note">讓 Claude 再看一次照片，跟試算表逐張比廠商、日期、單號、金額。每張約 NT$${each}，要花錢，所以要按了才會做。</p>
    <div class="rr-btns">
      <button class="big-btn" data-rr="all" ${withPhoto.length ? '' : 'disabled'}>全部 ${withPhoto.length} 張（約 NT$${Math.ceil(withPhoto.length * each)}）</button>
      ${flagged.length ? `<button class="big-btn" data-rr="flagged">只重讀上面有問題的 ${flagged.length} 張（約 NT$${Math.ceil(flagged.length * each)}）</button>` : ''}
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
  if (!await afford(list.length * per(cfg().model), `重讀 ${list.length} 張`, () => rereadMonth(m, onlyFlagged))) return;
  const each = Math.round(per(cfg().model) * SPARE * USD_TWD * 10) / 10;
  if (!confirm(`重新讀 ${list.length} 張照片，大約花 NT$${Math.ceil(list.length * each)}。要開始嗎？`)) return;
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
        let got;
        if (cfg().key === 'demo') got = await mockRead();
        else {
          const j = await callSheet({ action: 'photo', url: s.photo });
          got = await claudeReadImage(j.data, j.mime, cfg().model);
        }
        const list = (got.slips || []).map(normalize);
        if (!list.length) throw new Error('照片上看不到單據');
        let data = sameSlip(list, { doc_no: s.no });
        if (data.doc_type === '對帳單') { // 從總單補記的：找總單上那一行
          const l = data.statement_lines.find(x => noKey(s.no) && noKey(x.doc_no) === noKey(s.no)) || data.statement_lines.find(x => normDate(x.date) === normDate(s.date) && near(num(x.amount), s.amount));
          if (!l) throw new Error('總單上找不到這一筆');
          data = { ...data, date: l.date, doc_no: l.doc_no, total: l.amount };
        }
        const v = findVendor(data.vendor, data.vendor_full_name);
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
  learnPer('report', addCost(res.model || cfg().model, res.usage));
  if (res.stop_reason === 'refusal') throw new Error('Claude 拒絕讀這份檔案');
  if (res.stop_reason === 'schema_enforcement_failed') throw new Error('讀到的內容格式不對，請再試一次');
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

/** 電腦：照片、檔案、整個資料夾直接拖進來 */
async function droppedFiles(dt) {
  const roots = [...dt.items].map(x => x.webkitGetAsEntry?.()).filter(Boolean), out = [];
  if (!roots.some(x => x.isDirectory)) return [...dt.files];
  const walk = async e => {
    if (e.isFile) { out.push(await new Promise((ok, bad) => e.file(ok, bad))); return; }
    const rd = e.createReader();
    for (let list; (list = await new Promise((ok, bad) => rd.readEntries(ok, bad))).length;) for (const x of list) await walk(x);
  };
  for (const e of roots) await walk(e);
  return out.filter(f => !f.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}
function setupDrop() {
  const has = e => [...(e.dataTransfer?.types || [])].includes('Files'), show = on => document.body.classList.toggle('dropping', on);
  let t;
  addEventListener('dragover', e => { if (!has(e)) return; e.preventDefault(); const no = $('#dlg').open; e.dataTransfer.dropEffect = no ? 'none' : 'copy'; show(!no); clearTimeout(t); t = setTimeout(() => show(false), 250); });
  addEventListener('drop', async e => {
    if (!has(e)) return;
    e.preventDefault(); show(false);
    if ($('#dlg').open) return;
    try { const fs = await droppedFiles(e.dataTransfer); if (fs.length) takeFiles(fs); } catch (err) { toast('拖進來的檔案讀不到：' + err.message, 4000); }
  });
}

/** 「選檔案」：照片當單據讀，其他的當營收、薪資檔認 */
function takeFiles(files) {
  const all = [...files], pic = all.filter(isPhoto), rest = all.filter(f => !isPhoto(f));
  if (!pic.length) reportFlow(rest);
  else addFiles(pic, () => takeFiles(all)).then(ok => { if (ok && rest.length) reportFlow(rest); });
}

async function reportFlow(files, fallback) {
  const nPdf = files.filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf').length; // CSV 在手機上算，不花錢
  if (nPdf && !await afford(nPdf * per('report'), `這 ${nPdf} 份 PDF`, () => reportFlow(files, fallback))) return;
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
          if (m2 < FIRST_NEW) { toast(LOCKED, 4000); return; }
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
  const list = [...new Set([...(j.months || []).filter(m => m >= FIRST_NEW), mon])].sort().reverse();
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
const INS_PARTS = [['bill', '勞保＋健保＋勞退'], ['self', '員工自己付的']];
/** 那個月記了多少：手打的、拍單據的分開 */
function insNow(month) {
  const m = (books()?.months || []).find(x => x.month === month);
  const row = m && (m.pl || []).find(x => x[1] === INS), ss = m ? m.slips.filter(s => s.category === INS) : [];
  const adds = !row || (row[3] !== null && row[3] !== undefined); // 舊月份只放一個數字，不加單據
  return { typed: row ? Number(adds ? row[3] : row[2]) || 0 : 0, slips: adds ? ss.reduce((a, s) => a + s.amount, 0) : 0, n: adds ? ss.length : 0 };
}

function insuranceFlow(month) {
  month = month || missingMonths(INS).pop() || prevMonth();
  let last = store.get('insLast', null);
  if (last && last.bill === undefined) last = { bill: (last.labor || 0) + (last.health || 0) + (last.pension || 0), self: last.self || 0 }; // 以前分四格記的
  const field = ([k, t]) => `<label>${t}<input data-e="${k}" inputmode="numeric" autocomplete="off" placeholder="0"></label>`;
  const read = () => Object.fromEntries(INS_PARTS.map(([k]) => [k, num(dlgVal(k)) || 0]));
  const sum = p => p.bill - p.self;
  const paint = () => {
    const m = dlgVal('month').replace('-', '.'), p = read(), t = sum(p), any = INS_PARTS.some(([k]) => p[k]);
    const now = isMon(m) ? insNow(m) : { typed: 0, slips: 0, n: 0 }, w = [];
    const lock = isMon(m) && m < FIRST_NEW;
    if (lock) w.push(['bad', LOCKED]);
    if (t < 0) w.push(['bad', '員工自己付的比繳款單還多，請看一下有沒有打反']);
    const same = sameAmt(now.typed, t);
    if (now.typed > 0 && !lock) w.push(same ? ['ok-li', `${Number(m.slice(5))} 月的勞健保已經是 ${money(now.typed)}，一樣，不用再寫`] : ['bad', `${Number(m.slice(5))} 月的勞健保現在是 ${money(now.typed)}，寫入會蓋掉`]);
    if (now.n) w.push(['', `這個月拍過 ${now.n} 張勞健保的單據，共 ${money(now.slips)}。這裡打的會再加上去，同一筆不要算兩次`]);
    $('#ins-sum').textContent = money(Math.max(0, t));
    $('#ins-warn').innerHTML = w.map(([c, x]) => `<li class="${c}">${esc(x)}</li>`).join('');
    $('#ins-again')?.toggleAttribute('hidden', any);
    const b = $('#dlg-body').querySelector('[data-dlg=save]');
    b.disabled = !(t > 0) || !isMon(m) || lock || same;
    b.textContent = same ? '不用再寫' : t > 0 ? `寫入勞健保 ${money(t)}` : '寫入勞健保';
  };
  openDlg('記勞健保', `<div class="f grid2">
      <label class="full">哪個月的保費<input type="month" data-e="month" value="${month.replace('.', '-')}"></label>
      ${INS_PARTS.map(field).join('')}
    </div>
    ${last ? `<button class="small-btn full-btn" id="ins-again" data-dlg="again">跟上次一樣（公司負擔 ${money(sum(last))}）</button>` : ''}
    <p class="ins-total"><span>公司負擔</span><b class="amt" id="ins-sum">$0</b></p>
    <ul class="warns" id="ins-warn"></ul>
    <p class="muted dlg-note">左邊打三張繳款單加起來的總額，右邊打從薪水扣掉的。員工那份已經算在薪資裡，所以要扣掉。</p>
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
  syncOff = false; syncSoon(100);
}

// 示範帳本：數字都是假的，只用來看畫面
const MOCK_ROWS = [
  ['營業收入', ['營業收入']],
  ['營業成本（食材進貨）', [...FOOD_CATS, '還沒拍單據的部分'], '營業成本合計'],
  ['人事', ['薪資', '勞健保（公司負擔）'], '人事合計'],
  ['租金', ['租金'], '租金合計'],
  ['水電瓦斯網路', ['水電瓦斯網路'], '水電瓦斯網路合計'],
  ['清潔耗材', ['清潔耗材'], '清潔耗材合計'],
  ['行銷廣告', ['行銷廣告'], '行銷廣告合計'],
  ['平台與刷卡手續費', ['平台與刷卡手續費'], '平台與刷卡手續費合計'],
  ['設備修繕', ['設備修繕'], '設備修繕合計'],
];
const NOT_FED = ['營業收入', '還沒拍單據的部分', '薪資'];
function mockPL(val, man, old, extra) {
  const pl = [], v = { ...val }, exp = [];
  for (const [head, items0, total] of MOCK_ROWS) {
    const food = head === '營業成本（食材進貨）';
    const add = food || head === '設備修繕' ? (extra || []).filter(c => (c.group === '食材') === food).map(c => c.name) : [];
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
const MOCK_FIXED = { 租金: 44000, 行銷廣告: 12000, 清潔耗材: 5000 };
// ───────── 示範模式（金鑰填 demo、網址填 demo 就能先試畫面） ─────────
async function mockRead(it) {
  await new Promise(r => setTimeout(r, 1200 + Math.random() * 1500));
  const n = Math.floor(Math.random() * 9000) + 1000;
  const base = { doc_type: '銷貨單', vendor: '', vendor_full_name: '', date: null, doc_no: null, page_no: null, page_total: null, part: 'full', amounts: [], tax: null, total: null, handwritten: '', category: '海鮮', uncertain: [], period_from: null, period_to: null, statement_lines: [] };
  const one = x => ({ slips: [].concat(x).map(y => ({ ...base, ...y })) });
  const name = (it && it.name) || '';
  if (window.MOCK_READ) return one(window.MOCK_READ(it, name));
  if (/stmt|對帳|總單/i.test(name)) return one({ doc_type: '對帳單', vendor: '範例海產行', vendor_full_name: '範例海產行有限公司', date: '2026-11-01', total: 40800, period_from: '2026-10-01', period_to: '2026-10-31',
    statement_lines: [['進貨', '2026-10-03', 'D1000', 18600], ['進貨', '2026-10-18', 'D1003', 21300], ['進貨', '2026-10-25', 'D1090', 1200], ['退空瓶', '2026-10-25', 'D1091', -300]].map(([kind, date, doc_no, amount]) => ({ kind, date, doc_no, amount })) });
  if (/bill|水費/i.test(name)) return one({ doc_type: '繳費單', vendor: '範例自來水', vendor_full_name: '範例自來水公司', date: new Date().toISOString().slice(0, 10), amounts: [252, 1100], total: 1352, category: '水電瓦斯網路' });
  return one({ vendor: '範例商行', vendor_full_name: '範例商行股份有限公司', date: new Date().toISOString().slice(0, 10), doc_no: 'DEMO' + n, amounts: [170, 890], total: 1060, handwritten: it && it.hint ? '（示範）照你的提醒讀：' + it.hint : '', category: '酒水飲料' });
}
async function mockReport(name) {
  await new Promise(r => setTimeout(r, 1200));
  const f = nameMonth(name), month = f ? (f.y ? `${f.y}.${pad2(f.m)}` : guessYear(f.m)) : prevMonth();
  return { kind: 'revenue', month, period_from: month.replace('.', '-') + '-01', period_to: lastDayOf(month), gross_sales: 537600, net_sales: 512000, tax: 25600,
    breakdown: [{ name: '現金', amount: 301200 }, { name: '信用卡', amount: 160400 }, { name: 'Ubereats', amount: 76000 }], people: [], salary_total: null, uncertain: [] };
}
const MOCK_SLIPS = [
  ['2026-10-03', '範例海產行', '海鮮', 18600],
  ['2026-10-05', '範例商號', '肉菜乾貨', 12350],
  ['2026-10-12', '範例酒商', '酒水飲料', 12400],
  ['2026-10-18', '範例海產行', '海鮮', 21300],
  ['2026-10-20', '範例自來水', '水電瓦斯網路', 1462],
  ['2026-10-22', '範例電力', '水電瓦斯網路', 38200],
  ['2026-11-02', '範例海產行', '海鮮', 19800],
  ['2026-11-06', '範例商號', '肉菜乾貨', 10900],
];
const mockDb = () => {
  const m = store.get('mockSheet', { recorded: [], vendors: [], cats: [] });
  if (!m.seeded) {
    m.recorded = MOCK_SLIPS.map(([date, vendor, category, amount], i) => ({ month: date.slice(0, 7).replace('-', '.'), date: date.replace(/-/g, '/'), vendor,
      no: 'D' + (1000 + i), category, amount: String(amount), notes: '', photo: 'https://drive.google.com/file/d/demo-photo-' + i }))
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
  if (body.action === 'ping') return done({ ok: true, name: '示範試算表', vendors: m.vendors, categories: catGroups.map(c => c.name), catGroups, recorded: m.recorded, credit: m.credit || null, fixed: mockFixed(m), stmts: m.lists || [] });
  if (body.action === 'write') {
    const results = body.slips.map(s => {
      if (m.recorded.some(r => r.vendor === s.vendor && ((s.no && noKey(r.no) === noKey(s.no)) || (s.hash && r.hash === s.hash)))) return { id: s.id, ok: true, skipped: true };
      if (!catGroups.some(c => c.name === s.category)) { const c = { name: s.category, group: s.categoryGroup || '費用' }; m.cats.push(c); catGroups.push(c); }
      m.recorded.push({ month: s.month, vendor: s.vendor, no: s.no, amount: String(s.amount), hash: s.hash || '',
        date: s.date, category: s.category, notes: s.notes, photo: '' });
      if (!m.vendors.some(v => v.name === s.vendor)) m.vendors.push({ name: s.vendor, category: s.category, alias: s.vendorFullName });
      return { id: s.id, ok: true, row: 99 + m.recorded.filter(r => r.month === s.month).length };
    });
    mockMark(m, true);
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
      Object.assign(r, { month: s.month, date: s.date, vendor: s.vendor, no: s.no, category: s.category, amount: String(s.amount), notes: s.notes });
      if (moved) { m.recorded.splice(i, 1); m.recorded.push(r); }
    }
    mockMark(m, false);
    return done({ ok: true });
  }
  if (body.action === 'statement') { m.stmts[body.month + '|' + body.vendor] = body.amount; return done({ ok: true }); }
  if (body.action === 'revenue') { m.rev[body.month] = body.amount; return done({ ok: true }); }
  if (body.action === 'salaryFile') { m.sal[body.month] = body.amount; return done({ ok: true }); }
  if (body.action === 'fixed') {
    m.fixed = mockFixed(m);
    let x = m.fixed.find(y => y.name === body.name);
    if (body.remove) { m.fixed = m.fixed.filter(y => y !== x); return done({ ok: true, changed: [], fixed: m.fixed }); }
    if (body.add) { if (!catGroups.some(c => c.name === body.name)) m.cats.push({ name: body.name, group: '費用' }); x = { name: body.name, list: [{ from: '0000.00', amount: 0 }] }; m.fixed.push(x); }
    x.list = body.drop ? x.list.filter(y => y.from !== body.drop) : x.list.filter(y => y.from < body.from).concat([{ from: body.from, amount: body.amount }]);
    return done({ ok: true, changed: [], fixed: m.fixed });
  }
  if (body.action === 'insurance') { (m.ins = m.ins || {})[body.month] = body.amount; return done({ ok: true }); }
  if (body.action === 'credit') { if (body.set !== undefined) m.credit = { base: body.set, used: 0, at: new Date().toISOString() }; else if (m.credit) m.credit.used += body.add || 0; return done({ ok: true, credit: m.credit || null }); }
  if (body.action === 'attach') { if (body.stmt?.lines) mockStmt(m, body.stmt); body.targets.forEach(t => { const x = m.recorded.find(y => y.hash === t.hash); if (x && !x.photo) x.photo = 'https://drive.google.com/file/d/demo-new'; }); if (body.stmt?.fill) m.stmts[body.stmt.month + '|' + body.stmt.vendor] = body.stmt.amount; return done({ ok: true }); }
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
function mockStmt(m, s) {
  if (!s.from || !s.to) return;
  m.lists = (m.lists || []).filter(x => x.vendor !== s.vendor || x.to !== s.to).concat([{ vendor: s.vendor, from: s.from, to: s.to, full: s.full, lines: s.lines }]);
  mockMark(m, true);
}
function mockMark(m, fix) {
  const L = (m.lists || []).filter(x => x.full), off = new Set();
  L.forEach(x => {
    const R = m.recorded.filter(r => r.vendor === x.vendor && r.month >= FIRST_NEW && normDate(r.date) >= x.from && normDate(r.date) <= x.to);
    matchLines(R.map(r => ({ no: r.no, date: normDate(r.date), amount: num(r.amount) })), x.lines).forEach((j, i) => {
      if (j < 0) off.add(R[i]);
      else if (fix && !near(x.lines[j][2], num(R[i].amount))) { R[i].notes = [R[i].notes, `單據寫 ${fmt(R[i].amount)}，照總單`].filter(Boolean).join('；'); R[i].amount = String(x.lines[j][2]); }
    });
  });
  m.recorded.filter(r => L.some(x => x.vendor === r.vendor)).forEach(r => { r.notes = [off.has(r) ? NOT_ON : '', ...String(r.notes || '').split('；').filter(x => x && x !== NOT_ON)].filter(Boolean).join('；'); });
}
const mockFixed = db => db.fixed || Object.entries(MOCK_FIXED).map(([name, amount]) => ({ name, list: [{ from: '0000.00', amount }] }));
function mockBooks(db) {
  const pos = {};
  const slips = (db.recorded || []).map(r => {
    pos[r.month] = (pos[r.month] || 0) + 1;
    return { row: 99 + pos[r.month], date: r.date || '', vendor: r.vendor, no: r.no, category: r.category || '其他食材', amount: num(r.amount) || 0,
      notes: r.notes || '', photo: r.photo || '', hash: r.hash || '', month: r.month };
  });
  const now = new Date(), thisM = ymOf(now);
  const base = {
    '2026.09': { 營業收入: 498000, 薪資: 172000, 水電瓦斯網路: 39200, 平台與刷卡手續費: 9200, 行銷廣告: 21000, 清潔耗材: 2600 },
    '2026.10': { 營業收入: 512000, 薪資: 176000, 平台與刷卡手續費: 9800, 行銷廣告: 20000, 清潔耗材: 3100, 設備修繕: 1800, 其他食材: 98000 },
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
    const fx = Object.fromEntries(mockFixed(db).map(x => [x.name, fixedAt(x, month)]));
    const val = { ...fx, ...base[month] };
    const man = old ? {} : { ...fx, ...base[month] };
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
  window.addEventListener('online', resume);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') setTimeout(resume, 600); });
  $('#btn-settings').onclick = () => go('settings');
  $('#card-review').onclick = () => go('review');
  $('#card-write').onclick = () => go('write');
  $('#btn-report').onclick = () => pickReportFiles();
  $('#btn-salary').onclick = () => salaryFlow();
  $('#btn-insurance').onclick = () => insuranceFlow();
  $('#fixed-box').onclick = e => { const b = e.target.closest('[data-fixed]'); if (b) fixedFlow(b.dataset.fixed); else if (e.target.closest('[data-fixed-add]')) fixedAdd(); };
  $('#plain-box').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.plainFee) plainFlow({ month: b.dataset.plainFee, category: FEE });
    else if (b.dataset.plain) editSlip(b.dataset.m, b.dataset.plain);
    else plainFlow();
  };
  $('#credit').onclick = e => { if (e.target.closest('[data-credit]')) creditFlow(); };
  $('#month-box').onclick = e => {
    const b = e.target.closest('[data-hm]'); if (!b) return;
    if (b.dataset.hm !== 'open') {
      const [y, m] = (homeMonth || ymOf(new Date())).split('.').map(Number), d = Number(b.dataset.hm), to = ymOf(new Date(y, m - 1 + d, 1));
      homeMonth = to === ymOf(new Date()) ? null : to;
      renderHome(); slideIn($('#month-box .fish'), d * 24);
      $(`#month-box [data-hm="${d}"]`).focus({ preventScroll: true }); return;
    }
    bk.month = homeMonth || ymOf(new Date()); store.set('bkMonth', bk.month); bk.tab = 'slips'; store.set('bkTab', bk.tab); go('books'); };
  $('#btn-do-write').onclick = () => doWrite(false);
  $('#btn-save').onclick = saveSettings;
  $('#btn-clear-written').onclick = () => { if (confirm('清掉手機上「最近寫入」的紀錄？（試算表不受影響）')) { store.set('history', []); toast('清掉了'); } };
  if (matchMedia('(hover: hover) and (pointer: fine)').matches && !navigator.maxTouchPoints) { $('#in-camera').multiple = true; $('#in-camera').removeAttribute('capture'); } // 電腦沒有相機可以拍：「拍單據」一樣可以選很多張
  setupDrop();
  $('#add-bad').onclick = e => { if (e.target.closest('button')) { badPhotos = []; renderBadPhotos(); } };
  for (const id of ['#in-camera', '#in-album']) {
    $(id).onchange = e => { addFiles(e.target.files); e.target.value = ''; };
    $(id).onclick = e => { // 連一張都不夠：拍之前就先說，不要白拍
      if (!shortBy(per(cfg().model))) return;
      e.preventDefault();
      afford(per(cfg().model), '拍照', null).then(ok => { if (ok) toast('餘額更新了，再按一次就可以拍'); });
    };
  }
  $('#in-file').onchange = e => { takeFiles(e.target.files); e.target.value = ''; };
  $('#in-hint').value = store.get('hintDraft', '');
  const growHint = () => { const t = $('#in-hint'); if (CSS.supports('field-sizing', 'content')) return; t.style.height = 'auto'; t.style.height = t.scrollHeight + 2 + 'px'; };
  if (store.get('hintDraft', '')) requestAnimationFrame(growHint);
  $('#in-hint').oninput = e => { growHint(); store.set('hintDraft', e.target.value); }; // 開相機時頁面可能重載，打的字先存著
  const slides = $('#slides');
  slides.addEventListener('input', onEdit);
  slides.addEventListener('change', onEdit);
  slides.addEventListener('click', onAct);
  slides.addEventListener('scroll', () => { clearTimeout(slides._t); slides._t = setTimeout(() => { updatePager(); getPhotos(); }, 80); });
  window.addEventListener('hashchange', route);

  try {
    for (const it of await dbAll()) {
      items.set(it.id, it);
      if (it.srev) onServer.add(it.id); else it.dirty = 1; // 還沒放上雲端的，等一下傳
      if (it.status === 'ready' && it.data && keepTotalPage(it)) save(it); // v1.8.1 以前接成長條的
      if (it.data && Array.isArray(it.data.items)) { normalize(it.data); save(it); } // 舊版讀的單，拿掉細項
      if (it.data && newCat(it.data.category) !== it.data.category) { it.data.category = newCat(it.data.category); save(it); } // 合併前讀的單
      if (it.status === 'reading' || (it.status === 'waiting' && navigator.onLine)) { it.status = 'reading'; readQueue.push(it.id); } // 上次沒讀完的接著讀
    }
  } catch (e) { toast('讀不到手機裡的暫存：' + e.message); }
  route();
  joinAll();
  pumpReads(); getPhotos();
  setInterval(syncNow, 20000);
  if (cfg().url) {
    ping(true).then(() => {
      resume();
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
  const free = () => ['', '#home', '#books'].includes(location.hash) && !touched && !$('#dlg').open && !reading && !readQueue.length && !incoming && !syncing && !doWrite.busy && !pumpPhotos.busy;
  const swap = () => { if (free()) location.reload(); else $('#new-ver').hidden = false; };
  addEventListener('pointerdown', () => { touched = true; }, true);
  $('#new-ver').onclick = async () => {
    if (busyAdd) return;
    if (reading || readQueue.length || doWrite.busy) { toast('還在讀或寫入，好了再按一次'); return; }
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
