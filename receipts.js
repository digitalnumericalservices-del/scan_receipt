'use strict';
/* =========================================================
   ماسح الفواتير
   صورة ← (الخادم: OCR) ← جدول قابل للتعديل ← مطابقة مع منتجاتك
   ← تحديث الأسعار + سجل أسعار ← ربط البنود الجديدة بباركود بمسحه بالكاميرا
   يعتمد على app.js (state, myDb, store, toast, startCamera ...).
   ========================================================= */

const RKEY = 'bpro.receipts';
const MATCH_THRESHOLD = 0.8;
const OCR_TIMEOUT_MS = 70000;

const rc = {
  tabs: document.querySelectorAll('.tab'), scanView: $('#scanView'), receiptView: $('#receiptView'),
  pick: $('#btnReceiptPick'), manual: $('#rManual'), file: $('#receiptFile'), preview: $('#receiptPreview'), status: $('#receiptStatus'),
  editor: $('#receiptEditor'), shop: $('#rShop'), date: $('#rDate'), cur: $('#rCur'),
  body: $('#rItems'), warn: $('#rWarn'), sum: $('#rSum'),
  add: $('#rAdd'), save: $('#rSave'), discard: $('#rDiscard'), exportBtn: $('#rExport'),
  list: $('#rHistory'), listEmpty: $('#rHistoryEmpty'), listTotal: $('#rHistoryTotal'),
  banner: $('#assignBanner'), bannerText: $('#assignText'), bannerCancel: $('#assignCancel'),
};

let rows = [];                 // بنود الفاتورة قيد المراجعة
let meta = { total: null, tax: null, warnings: [] };
let nextId = 1, previewUrl = null;

/* ---------- التبويبات ---------- */
function showView(v) {
  document.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== v; });
  rc.tabs.forEach((t) => { const on = t.dataset.view === v; t.classList.toggle('active', on); t.setAttribute('aria-selected', on); });
  if (v !== 'scan' && v !== 'pos' && state.running) stopCamera();      // الكاميرا تستمر بين المسح ونقطة البيع فقط
  document.dispatchEvent(new CustomEvent('viewchange', { detail: { view: v } }));
}
rc.tabs.forEach((t) => { t.onclick = () => { if (state.assign) cancelAssign(true); showView(t.dataset.view); }; });

/* ---------- مطابقة الأسماء (عربي/لاتيني، بلا تشكيل ولا همزات) ---------- */
function norm(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
const tokens = (s) => new Set(norm(s).split(' ').filter((t) => t.length > 1));
const digitsSig = (s) => (norm(s).match(/\d+/g) || []).join('|');
function bigrams(s) { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; }
function dice(a, b) {                                  // تشابه على مستوى الحروف: يتحمّل كلمات ملصوقة من OCR (Milk1L)
  const x = norm(a).replace(/\s/g, ''), y = norm(b).replace(/\s/g, ''); if (x.length < 2 || y.length < 2) return 0;
  const X = bigrams(x), Y = bigrams(y); let inter = 0; X.forEach((c, g) => { inter += Math.min(c, Y.get(g) || 0); });
  return (2 * inter) / (x.length - 1 + y.length - 1);
}
function similarity(a, b) {
  const da = digitsSig(a), db = digitsSig(b);
  if (da && db && da !== db) return 0;                 // أحجام/أرقام مختلفة (1L ≠ 2L) = منتجان مختلفان، حمايةً لأسعارك
  const A = tokens(a), B = tokens(b); if (!A.size || !B.size) return 0;
  let i = 0; A.forEach((t) => { if (B.has(t)) i++; });
  const tok = (i / Math.min(A.size, B.size)) * 0.5 + (i / (A.size + B.size - i)) * 0.5;
  return Math.max(tok, dice(a, b));
}
function findMatch(name) {
  let best = null, bs = 0;
  for (const [code, p] of Object.entries(myDb())) { const s = similarity(name, p.name); if (s > bs) { bs = s; best = code; } }
  return bs >= MATCH_THRESHOLD ? best : null;
}

/* ---------- أدوات ---------- */
const num = (v) => { const x = parseFloat(String(v).replace(',', '.')); return isFinite(x) ? x : 0; };
const r2 = (x) => Math.round(x * 100) / 100;
const unitPrice = (r) => (r.qty > 0 ? r2(r.price / r.qty) : r2(r.price));
const todayLocal = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const includedRows = () => rows.filter((r) => r.include && r.name.trim());
const sumIncluded = () => r2(includedRows().reduce((a, r) => a + r.price, 0));
function setMsg(text, kind = '') { rc.status.hidden = !text; rc.status.textContent = text || ''; rc.status.className = 'src ' + kind; }

/* ---------- قراءة الفاتورة ---------- */
async function prepareImage(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));     // تصغير صور الهاتف الضخمة قبل الرفع
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('تعذّر تجهيز الصورة'))), 'image/jpeg', 0.88));
}
async function scanReceipt(file) {
  rc.pick.disabled = true; setMsg('جارٍ قراءة الفاتورة… قد يستغرق ذلك بضع ثوانٍ', 'busy');
  try {
    const blob = await prepareImage(file);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(blob); rc.preview.src = previewUrl; rc.preview.hidden = false;
    const fd = new FormData(); fd.append('image', blob, 'receipt.jpg');
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), OCR_TIMEOUT_MS);
    let resp; try { resp = await fetch('/api/receipt', { method: 'POST', body: fd, signal: ctl.signal }); } finally { clearTimeout(to); }
    let j; try { j = await resp.json(); } catch { throw new Error('NO_SERVER'); }
    if (!resp.ok || !j.success) throw new Error(j.error || 'فشلت القراءة');
    loadResult(j);
    setMsg(j.items.length ? `تم اكتشاف ${j.items.length} بند — راجعها قبل الحفظ` : 'لم تُكتشف بنود — أضفها يدوياً', j.items.length ? 'ok' : 'warn');
  } catch (e) {
    const offline = e.message === 'NO_SERVER' || e instanceof TypeError || e.name === 'AbortError';
    setMsg(offline ? 'قراءة الصور تحتاج تشغيل server.py (Tesseract). يمكنك إدخال البنود يدوياً.' : e.message, 'warn');
    if (!rows.length) openEditor();
  } finally { rc.pick.disabled = false; }
}
function loadResult(j) {
  rows = j.items.map((i) => ({ id: nextId++, name: i.name, qty: i.qty, price: i.price, include: true, code: null }));
  rows.forEach((r) => { r.code = findMatch(r.name); });
  meta = { total: j.total, tax: j.tax, warnings: j.warnings || [] };
  rc.shop.value = j.shop || ''; rc.date.value = j.date || todayLocal(); rc.cur.value = j.currency || '';
  if (!j.date) meta.warnings.push('لم يُعثر على التاريخ؛ وُضع تاريخ اليوم');
  openEditor();
}
function openEditor() {
  rc.editor.hidden = false; if (!rc.date.value) rc.date.value = todayLocal();
  if (!rows.length) addRow(false);
  render(); rc.editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ---------- جدول البنود ---------- */
function addRow(focus = true) {
  rows.push({ id: nextId++, name: '', qty: 1, price: 0, include: true, code: null });
  if (focus) { render(); rc.body.querySelector('tr:last-child input[data-f=name]')?.focus(); }
}
function mk(tag, props = {}, ...kids) { const e = document.createElement(tag); Object.assign(e, props); e.append(...kids); return e; }
function inputCell(r, f, type, label) {
  const i = mk('input', { type, value: r[f] }); i.dataset.f = f; i.setAttribute('aria-label', label);
  if (type === 'number') { i.step = f === 'qty' ? '1' : '0.01'; i.min = '0'; i.inputMode = 'decimal'; }
  const td = mk('td', {}, i); td.dataset.label = label; return td;
}
function hintFor(r) {
  if (!r.code) return '';
  const p = myDb()[r.code], u = unitPrice(r);
  if (!p) return `منتج جديد سيُنشأ — ${r.code}`;
  return `${p.name} · ${typeof p.price === 'number' ? p.price.toFixed(2) : '—'} ← ${u.toFixed(2)}`;
}
function linkCell(r) {
  const td = mk('td'); td.dataset.label = 'الربط';
  if (r.code) {
    const h = mk('span', { className: 'lnk ok' }); h.dataset.hint = '1'; h.textContent = '✓ ' + hintFor(r);
    td.append(h, mk('button', { className: 'mini', type: 'button', textContent: 'فك' }));
    td.lastChild.dataset.act = 'unlink';
  } else {
    const b = mk('button', { className: 'mini', type: 'button', textContent: '🔗 ربط بباركود' }); b.dataset.act = 'link'; td.append(b);
  }
  return td;
}
function render() {
  rc.body.textContent = '';
  rows.forEach((r) => {
    const chk = mk('input', { type: 'checkbox', checked: r.include }); chk.dataset.f = 'include'; chk.setAttribute('aria-label', 'تضمين البند');
    const del = mk('button', { className: 'mini danger', type: 'button', textContent: '✕', title: 'حذف البند' }); del.dataset.act = 'del';
    const tr = mk('tr', {}, mk('td', {}, chk), inputCell(r, 'name', 'text', 'البند'), inputCell(r, 'qty', 'number', 'الكمية'),
      inputCell(r, 'price', 'number', 'السعر'), linkCell(r), mk('td', {}, del));
    tr.dataset.id = r.id; tr.classList.toggle('off', !r.include); rc.body.append(tr);
  });
  updateSummary();
}
function updateSummary() {
  const s = sumIncluded(), cur = rc.cur.value.trim();
  rc.sum.textContent = `مجموع البنود: ${s.toFixed(2)} ${cur}` + (meta.total != null ? `  ·  الإجمالي المقروء: ${meta.total.toFixed(2)}` : '');
  const w = [...meta.warnings];
  if (meta.total != null && Math.abs(s - meta.total) > Math.max(0.05, 0.01 * meta.total) && Math.abs(s + (meta.tax || 0) - meta.total) > Math.max(0.05, 0.01 * meta.total))
    w.push('المجموع الحالي لا يطابق إجمالي الفاتورة');
  rc.warn.hidden = !w.length; rc.warn.textContent = [...new Set(w)].join(' · ');
}
const rowOf = (el) => { const tr = el.closest('tr'); return tr ? rows.find((r) => r.id === +tr.dataset.id) : null; };

rc.body.addEventListener('input', (e) => {
  const r = rowOf(e.target), f = e.target.dataset.f; if (!r || !f || f === 'include') return;
  r[f] = f === 'name' ? e.target.value : num(e.target.value);
  const h = e.target.closest('tr').querySelector('[data-hint]'); if (h) h.textContent = '✓ ' + hintFor(r);
  updateSummary();
});
rc.body.addEventListener('change', (e) => {
  if (e.target.dataset.f !== 'include') return;
  const r = rowOf(e.target); r.include = e.target.checked; e.target.closest('tr').classList.toggle('off', !r.include); updateSummary();
});
rc.body.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const r = rowOf(b); if (!r) return;
  if (b.dataset.act === 'del') { rows = rows.filter((x) => x !== r); if (!rows.length) addRow(false); render(); }
  else if (b.dataset.act === 'unlink') { r.code = null; render(); }
  else if (b.dataset.act === 'link') startAssign(r);
});
rc.cur.addEventListener('input', updateSummary);
rc.add.onclick = () => addRow();
rc.manual.onclick = () => { rows = []; meta = { total: null, tax: null, warnings: [] }; rc.shop.value = ''; rc.date.value = todayLocal(); rc.cur.value = ''; setMsg(''); openEditor(); };
rc.pick.onclick = () => rc.file.click();
rc.file.onchange = () => { const f = rc.file.files[0]; rc.file.value = ''; if (f) scanReceipt(f); };
rc.discard.onclick = () => { rows = []; rc.editor.hidden = true; rc.preview.hidden = true; setMsg(''); };

/* ---------- ربط بند بباركود (مسح بالكاميرا) ---------- */
function startAssign(r) {
  if (!r.name.trim()) return toast('اكتب اسم البند أولاً');
  state.assign = { rowId: r.id };
  rc.bannerText.textContent = `وجّه الكاميرا إلى باركود «${r.name.trim()}» (أو اكتب الرقم يدوياً)`;
  rc.banner.hidden = false; showView('scan'); startCamera();
}
function cancelAssign(silent = false) {
  state.assign = null; rc.banner.hidden = true;
  if (!silent) { showView('receipts'); stopCamera(); }
}
rc.bannerCancel.onclick = () => cancelAssign();
// تُستدعى من onDetected في app.js
function receiptsAssign(code) {
  const row = rows.find((r) => r.id === state.assign?.rowId);
  if (!row) return cancelAssign();
  const ex = myDb()[code];
  if (ex && !confirm(`هذا الباركود محفوظ باسم «${ex.name}». ربط البند به؟`)) return;
  const taken = rows.find((r) => r !== row && r.code === code);
  if (taken) return toast('هذا الباركود مربوط ببند آخر في الفاتورة');
  row.code = code; cancelAssign(); render(); toast('تم ربط البند — احفظ الفاتورة لتحديث السعر');
}

/* ---------- حفظ الفاتورة وتحديث الأسعار ---------- */
function saveReceipt() {
  const inc = includedRows(); if (!inc.length) return toast('لا توجد بنود محدَّدة للحفظ');
  if (inc.some((r) => r.price <= 0 && !confirm('بعض البنود بسعر صفر. متابعة الحفظ؟'))) return;
  const db = myDb(), ts = Date.now(), shop = rc.shop.value.trim().slice(0, 80);
  let created = 0, updated = 0;
  for (const r of inc) {
    if (!r.code) continue;
    const u = unitPrice(r), cur = db[r.code];
    if (!cur) { db[r.code] = { name: r.name.trim().slice(0, 120), brand: '', cat: '', price: u, hist: [[ts, u, shop]] }; created++; }
    else if (cur.price !== u) { const hist = (cur.hist || []).slice(-29); hist.push([ts, u, shop]); db[r.code] = { ...cur, price: u, hist }; updated++; }
  }
  store.set(MYKEY, db);
  const all = store.get(RKEY, []);
  all.unshift({ id: ts, shop, date: rc.date.value || todayLocal(), cur: rc.cur.value.trim(), total: sumIncluded(),
    items: inc.map((r) => ({ name: r.name.trim(), qty: r.qty, price: r.price, code: r.code || null })) });
  store.set(RKEY, all.slice(0, 200));
  rows = []; rc.editor.hidden = true; rc.preview.hidden = true; setMsg(''); renderHistory();
  toast(`حُفظت الفاتورة — ${created} منتج جديد، ${updated} سعر محدَّث`);
  if (state.current) lookup(state.current.code);
}
rc.save.onclick = saveReceipt;

/* ---------- الفواتير المحفوظة ---------- */
function renderHistory() {
  const all = store.get(RKEY, []);
  rc.listEmpty.hidden = all.length > 0; rc.list.textContent = '';
  all.forEach((x) => {
    const del = mk('button', { className: 'mini danger', type: 'button', textContent: '✕', title: 'حذف' });
    del.onclick = () => { if (confirm('حذف هذه الفاتورة من السجل؟')) { store.set(RKEY, store.get(RKEY, []).filter((y) => y.id !== x.id)); renderHistory(); } };
    rc.list.append(mk('li', {}, mk('span', { className: 'c', textContent: x.shop || 'بدون اسم' }), mk('span', { className: 't', textContent: x.date }),
      mk('span', { className: 'n', textContent: `${x.items.length} بند` }), mk('b', { textContent: `${(+x.total).toFixed(2)} ${x.cur || ''}` }), del));
  });
  const sum = all.reduce((a, x) => a + (+x.total || 0), 0);
  rc.listTotal.hidden = !all.length; rc.listTotal.textContent = `إجمالي الإنفاق المسجّل: ${sum.toFixed(2)} (${all.length} فاتورة)`;
}
rc.exportBtn.onclick = () => {
  const all = store.get(RKEY, []); if (!all.length) return toast('لا توجد فواتير');
  const lines = ['date,shop,item,qty,price,barcode'];
  all.forEach((x) => x.items.forEach((i) => lines.push([x.date, x.shop, i.name, i.qty, i.price, i.code || ''].map(csvCell).join(','))));
  downloadText('receipts.csv', lines.join('\n'));
};

renderHistory();
