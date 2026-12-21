'use strict';
/* =========================================================
   نقطة البيع: سلة + دفع + إيصال، مخزون، تقرير يومي، إعدادات ونسخ احتياطي.
   يعتمد على app.js (el, state, store, toast, myDb, MYKEY, csvCell, downloadText, esc, feedback, openProductDialog, fitOverlay)
   وعلى pos-core.js (POSCORE: المنطق الحسابي النقي).
   كل البيانات محلية في المتصفح (localStorage) وتعمل دون اتصال.
   ========================================================= */

// تُستدعى من onDetected في app.js عندما يكون تبويب نقطة البيع مفتوحاً
function posHandleScan(code) { window.__pos?.scan(code); }

(() => {
  const P = POSCORE;
  const SKEY = 'bpro.sales', CKEY = 'bpro.pos.cart', SETKEY = 'bpro.pos.settings', SEQKEY = 'bpro.pos.seq';
  const BACKUP_KEYS = [MYKEY, SKEY, SETKEY, SEQKEY, 'bpro.receipts', 'bpro.history', 'bpro.sound'];
  const METHODS = { cash: ['💵', 'نقداً'], card: ['💳', 'بطاقة'], mobile: ['📱', 'محفظة'] };
  const DEFAULTS = { store: 'متجري', cur: 'MAD', taxRate: 0, taxMode: 'add', lowDefault: 5, footer: 'شكراً لزيارتكم!' };
  const ORDER = { out: 0, low: 1, ok: 2, none: 3 };
  const INV_LIMIT = 100, SALES_WARN = 3000, QTY_MAX = 9999;
  const fmtDT = new Intl.DateTimeFormat('ar-u-nu-latn', { dateStyle: 'short', timeStyle: 'short' });

  /* ---------- أدوات ---------- */
  const $$ = (id) => document.getElementById(id);
  const h = (tag, props = {}, ...kids) => {
    const e = document.createElement(tag); const { data, ...rest } = props;
    Object.assign(e, rest); if (data) Object.assign(e.dataset, data); e.append(...kids); return e;
  };
  const ib = (text, act, label, cls = '') => h('button', { type: 'button', className: ('mini ' + cls).trim(), textContent: text, title: label, ariaLabel: label, data: { a: act } });
  const latin = (s) => String(s ?? '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
  const money = (v) => { const n = parseFloat(latin(v).replace(',', '.')); return Number.isFinite(n) && n >= 0 ? n : NaN; };
  const fold = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').trim();
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const finePointer = matchMedia('(pointer: fine)').matches;

  const settings = () => ({ ...DEFAULTS, ...store.get(SETKEY, {}) });
  const hasSettings = () => { try { return localStorage.getItem(SETKEY) !== null; } catch { return true; } };

  // كتابة «كل شيء أو لا شيء»: إن فشل أي مفتاح (امتلاء المساحة) تُعاد القيم القديمة ولا يضيع بيع بصمت
  function commit(entries) {
    const keys = Object.keys(entries), before = {};
    try { keys.forEach((k) => { before[k] = localStorage.getItem(k); }); } catch { return false; }
    try { keys.forEach((k) => localStorage.setItem(k, JSON.stringify(entries[k]))); return true; }
    catch {
      try { keys.forEach((k) => (before[k] === null ? localStorage.removeItem(k) : localStorage.setItem(k, before[k]))); } catch { /* لا حيلة */ }
      return false;
    }
  }
  const STORAGE_ERR = 'تعذّر الحفظ: مساحة التخزين ممتلئة. صدّر نسخة احتياطية ثم احذف بيانات قديمة.';

  /* ---------- حالة ---------- */
  let cart = (() => {
    const c = store.get(CKEY, []);
    return Array.isArray(c) ? c.filter((l) => l && typeof l.code === 'string' && Number.isInteger(l.qty) && l.qty >= 1 && Number.isInteger(l.unit) && l.unit >= 0)
      .map((l) => ({ code: l.code, name: String(l.name || '').slice(0, 120), unit: l.unit, qty: Math.min(QTY_MAX, l.qty) })) : [];
  })();
  let method = 'cash', pendingAdd = null, firstRunDone = false, currentSale = null, stockCode = null;
  const saveCart = () => store.set(CKEY, cart);

  /* ---------- إضافة إلى السلة ---------- */
  // UPC-A (12) ↔ EAN-13 (13 بصفر في البداية): الكاميرا قد تعيد أحدهما والمنتج محفوظ بالآخر
  function resolveCode(raw) {
    const db = myDb(); const c = String(raw).trim();
    const tries = [c]; if (c.length === 12) tries.push('0' + c); if (c.length === 13 && c[0] === '0') tries.push(c.slice(1));
    return tries.find((t) => Object.prototype.hasOwnProperty.call(db, t)) || null;
  }
  function addLine(code, p, n = 1) {
    const ex = cart.find((l) => l.code === code);
    if (ex) ex.qty = Math.min(QTY_MAX, ex.qty + n); else cart.push({ code, name: p.name, unit: P.cents(p.price), qty: n });
    saveCart(); renderCart(); updateTotals();
  }
  function addByCode(raw) {
    const code = latin(raw).trim(); if (!code) return false;
    const found = resolveCode(code);
    if (!found) { pendingAdd = code; toast('منتج غير معروف — أضفه الآن لإتمام البيع'); openProductDialog(code); return false; }
    const p = myDb()[found];
    if (typeof p.price !== 'number' || !(p.price >= 0)) { pendingAdd = found; toast('حدّد سعر المنتج أولاً'); openProductDialog(found); return false; }
    addLine(found, p);
    if (typeof p.stock === 'number' && (cart.find((l) => l.code === found)?.qty || 0) > p.stock) toast(`⚠ المخزون المتوفر من «${p.name}»: ${p.stock}`);
    return true;
  }

  /* ---------- السلة ---------- */
  function currentOpts() {
    const s = settings(), dv = money($$('posDiscVal').value);
    return { discount: { type: $$('posDiscType').value, value: Number.isNaN(dv) ? 0 : dv }, taxRate: s.taxRate, taxMode: s.taxMode };
  }
  const totals = () => P.calcTotals(cart, currentOpts());

  function renderCart() {
    const db = myDb(), ul = $$('posLines'); ul.textContent = '';
    for (const l of cart) {
      const p = db[l.code], over = p && typeof p.stock === 'number' && l.qty > p.stock;
      const qty = h('input', { type: 'number', value: l.qty, min: 1, max: QTY_MAX, inputMode: 'numeric', ariaLabel: 'الكمية' }); qty.dataset.a = 'qty';
      ul.append(h('li', { className: over ? 'over' : '', data: { code: l.code } },
        h('div', { className: 'pl-name' }, h('span', { textContent: l.name }),
          h('small', { textContent: `${P.fmt(l.unit)} × ${l.qty}` + (over ? ` · ⚠ المتوفر ${p.stock}` : '') })),
        h('div', { className: 'pl-qty' }, ib('−', 'dec', 'إنقاص'), qty, ib('＋', 'inc', 'زيادة')),
        h('b', { className: 'pl-total', textContent: P.fmt(l.unit * l.qty) }),
        ib('✕', 'del', 'حذف البند', 'danger')));
    }
    $$('posEmpty').hidden = cart.length > 0;
  }
  function updateTotals() {
    const s = settings(), t = totals();
    $$('posSubtotal').textContent = P.fmt(t.subtotal);
    $$('posDiscAmt').textContent = t.discount ? '−' + P.fmt(t.discount) : '0.00';
    $$('posTaxLabel').textContent = 'الضريبة' + (s.taxRate ? ` (${s.taxRate}%${s.taxMode === 'included' ? ' شاملة' : ''})` : '');
    $$('posTax').textContent = P.fmt(t.tax);
    $$('posTotal').textContent = P.fmt(t.total) + (s.cur ? ' ' + s.cur : '');
    $$('posPay').disabled = !cart.length;
    updateChange(t);
  }
  function updateChange(t = totals()) {
    $$('posTenderRow').hidden = method !== 'cash';
    const raw = $$('posTender').value.trim(), out = $$('posChange'); let txt = '0.00', cls = '';
    if (raw !== '') {
      const v = money(raw);
      if (Number.isNaN(v)) { txt = 'قيمة غير صالحة'; cls = 'bad'; }
      else if (P.cents(v) < t.total) { txt = 'ناقص ' + P.fmt(t.total - P.cents(v)); cls = 'bad'; }
      else txt = P.fmt(P.cents(v) - t.total);
    }
    out.textContent = txt; out.className = cls;
  }

  $$('posLines').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-a]'); if (!b) return;
    const l = cart.find((x) => x.code === b.closest('li').dataset.code); if (!l) return;
    const a = b.dataset.a;
    if (a === 'inc') l.qty = Math.min(QTY_MAX, l.qty + 1);
    else if (a === 'dec') { l.qty -= 1; if (l.qty < 1) cart = cart.filter((x) => x !== l); }
    else if (a === 'del') cart = cart.filter((x) => x !== l);
    saveCart(); renderCart(); updateTotals();
  });
  $$('posLines').addEventListener('change', (e) => {
    if (e.target.dataset.a !== 'qty') return;
    const l = cart.find((x) => x.code === e.target.closest('li').dataset.code); if (!l) return;
    const v = parseInt(latin(e.target.value), 10); l.qty = Number.isFinite(v) ? clamp(v, 1, QTY_MAX) : 1;
    saveCart(); renderCart(); updateTotals();
  });
  $$('posDiscVal').addEventListener('input', updateTotals);
  $$('posDiscType').addEventListener('change', updateTotals);
  $$('posTender').addEventListener('input', () => updateChange());
  $$('posClear').onclick = () => { if (cart.length && !confirm('تفريغ السلة؟')) return; cart = []; saveCart(); renderCart(); updateTotals(); };
  $$('posMethods').addEventListener('click', (e) => {
    const b = e.target.closest('.chip'); if (!b) return; method = b.dataset.m;
    $$('posMethods').querySelectorAll('.chip').forEach((c) => { const on = c === b; c.classList.toggle('active', on); c.setAttribute('aria-checked', on); });
    updateChange();
  });

  /* ---------- حقل الباركود / الاسم (يدعم ماسح USB: يكتب الرقم ثم Enter) ---------- */
  function suggestions(q) {
    const nq = fold(q); if (nq.length < 2) return [];
    const out = [];
    for (const [code, p] of Object.entries(myDb())) {
      const n = fold(p.name), b = fold(p.brand);
      if (n.includes(nq) || b.includes(nq)) out.push({ code, p, rank: n.startsWith(nq) ? 0 : 1 });
      if (out.length > 200) break;
    }
    return out.sort((a, b) => a.rank - b.rank || String(a.p.name).localeCompare(String(b.p.name), 'ar')).slice(0, 6);
  }
  function hideSuggest() { const s = $$('posSuggest'); s.hidden = true; s.textContent = ''; }
  $$('posCode').addEventListener('input', () => {
    const q = latin($$('posCode').value).trim(), box = $$('posSuggest');
    if (q.length < 2 || /^\d+$/.test(q)) return hideSuggest();
    const list = suggestions(q); box.textContent = '';
    list.forEach(({ code, p }) => box.append(h('button', { type: 'button', className: 'sg', data: { code },
      textContent: `${p.name}${typeof p.price === 'number' ? ' — ' + p.price.toFixed(2) : ''}` })));
    box.hidden = !list.length;
  });
  $$('posSuggest').addEventListener('click', (e) => { const b = e.target.closest('.sg'); if (b) { addByCode(b.dataset.code); resetInput(); } });
  function resetInput() { $$('posCode').value = ''; hideSuggest(); if (finePointer) $$('posCode').focus(); }
  $$('posAddForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = latin($$('posCode').value).trim(); if (!q) return;
    if (resolveCode(q) || /^\d+$/.test(q)) { addByCode(q); resetInput(); return; }
    const first = suggestions(q)[0];
    if (first) { addByCode(first.code); resetInput(); } else toast('لا يوجد منتج بهذا الاسم');
  });

  /* ---------- إتمام البيع ---------- */
  function pay() {
    if (!cart.length) return;
    const s = settings(), t = totals(); let paid = t.total, change = 0;
    if (method === 'cash') {
      const raw = $$('posTender').value.trim();
      if (raw !== '') {
        const v = money(raw);
        if (Number.isNaN(v) || P.cents(v) < t.total) return toast('المبلغ المستلم أقل من الإجمالي');
        paid = P.cents(v); change = paid - t.total;
      }
    }
    const db = myDb();
    const over = cart.filter((l) => typeof db[l.code]?.stock === 'number' && l.qty > db[l.code].stock);
    if (over.length && !confirm(`المخزون لا يكفي لـ: ${over.map((l) => l.name).join('، ')}.\nمتابعة البيع؟`)) return;

    const sales = store.get(SKEY, []);
    const id = Math.max(1000, Number(store.get(SEQKEY, 1000)) || 1000, sales[0]?.id || 0) + 1;
    const now = Date.now();
    const items = cart.map((l) => ({ code: l.code, name: l.name, qty: l.qty, unit: l.unit, total: l.unit * l.qty, tr: typeof db[l.code]?.stock === 'number' }));
    const sale = { id, ts: now, day: P.dayKey(now), items, subtotal: t.subtotal, discount: t.discount, tax: t.tax, total: t.total, method, paid, change,
      rate: s.taxRate, mode: s.taxMode, cur: s.cur, store: s.store, footer: s.footer };
    const crossed = P.adjustStock(db, items, -1, s.lowDefault);
    if (!commit({ [SKEY]: [sale, ...sales], [MYKEY]: db, [SEQKEY]: id })) return toast(STORAGE_ERR);   // السلة تبقى كما هي

    cart = []; saveCart(); $$('posDiscVal').value = ''; $$('posTender').value = '';
    renderCart(); updateTotals(); renderInventory(); renderReport(); updateBadge();
    showSale(sale);
    if (crossed.length) toast(crossed.slice(0, 3).map((c) => `⚠ ${c.name}: ${c.status === 'out' ? 'نفد المخزون' : 'منخفض (' + c.stock + ')'}`).join(' · '));
  }
  $$('posPay').onclick = pay;

  /* ---------- الإيصال ---------- */
  function receiptHtml(sale) {
    const cur = sale.cur ? ' ' + esc(sale.cur) : '';
    const row = (a, b, cls = '') => `<div class="rw ${cls}"><span>${a}</span><b>${b}</b></div>`;
    const items = sale.items.map((i) => `<div class="it"><div class="nm">${esc(i.name)}</div>${row(`${i.qty} × ${P.fmt(i.unit)}`, P.fmt(i.total))}</div>`).join('');
    const taxLbl = 'الضريبة' + (sale.rate ? ` (${sale.rate}%${sale.mode === 'included' ? ' شاملة' : ''})` : '');
    let code = ''; try { code = P.ean13FromSeq(sale.id); } catch { /* رقم غير صالح */ }
    return `<div class="rcpt" dir="rtl"><h2>${esc(sale.store || '')}</h2>` +
      `<p class="c">فاتورة رقم #${sale.id}</p><p class="c">${esc(fmtDT.format(sale.ts))}</p>` +
      (sale.voided ? '<p class="void">— ملغاة —</p>' : '') + `<hr>${items}<hr>` +
      row('المجموع الفرعي', P.fmt(sale.subtotal)) + (sale.discount ? row('الخصم', '−' + P.fmt(sale.discount)) : '') +
      (sale.tax || sale.rate ? row(taxLbl, P.fmt(sale.tax)) : '') + row('الإجمالي', P.fmt(sale.total) + cur, 'big') + '<hr>' +
      row('طريقة الدفع', METHODS[sale.method]?.[1] || '') + (sale.method === 'cash' ? row('المستلم', P.fmt(sale.paid)) + row('الباقي', P.fmt(sale.change)) : '') +
      `<div class="bc">${code ? P.ean13Svg(code, { module: 2, height: 48 }) : ''}</div><p class="c foot">${esc(sale.footer || '')}</p></div>`;
  }
  function printHtml(html) {
    const area = $$('printArea'); area.innerHTML = html; document.body.classList.add('printing');
    const done = () => { document.body.classList.remove('printing'); area.innerHTML = ''; window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    setTimeout(() => window.print(), 60);
  }
  function showSale(sale) { currentSale = sale; $$('saleSheet').innerHTML = receiptHtml(sale); $$('saleDialog').showModal(); }
  $$('salePrint').onclick = () => currentSale && printHtml(receiptHtml(currentSale));
  $$('saleNew').onclick = () => $$('saleDialog').close();
  $$('saleDialog').addEventListener('close', () => { currentSale = null; if (finePointer) $$('posCode').focus(); });

  /* ---------- المخزون ---------- */
  function renderInventory() {
    const s = settings(), db = myDb(), sum = P.inventorySummary(db, s.lowDefault);
    const chip = (t, c) => h('span', { className: 'ichip ' + c, textContent: t });
    $$('invSummary').replaceChildren(chip(`${sum.tracked} متتبَّع`, ''), chip(`${sum.out} نفد`, sum.out ? 'bad' : ''),
      chip(`${sum.low} منخفض`, sum.low ? 'warn' : ''), chip(`${sum.ok} جيد`, 'ok'));

    const q = fold($$('invSearch').value), f = $$('invFilter').value;
    let rows = Object.entries(db).map(([code, p]) => ({ code, p, st: P.stockStatus(p, s.lowDefault) }));
    if (f === 'alerts') rows = rows.filter((r) => r.st === 'out' || r.st === 'low');
    if (q) rows = rows.filter((r) => fold(r.p.name).includes(q) || fold(r.p.brand).includes(q) || r.code.includes(q));
    rows.sort((a, b) => ORDER[a.st] - ORDER[b.st] || String(a.p.name).localeCompare(String(b.p.name), 'ar'));
    const total = rows.length; rows = rows.slice(0, INV_LIMIT);

    const ul = $$('invList'); ul.textContent = '';
    for (const { code, p, st } of rows) {
      const min = typeof p.min === 'number' ? p.min : s.lowDefault, tracked = st !== 'none';
      const pct = tracked ? clamp((Math.max(p.stock, 0) / Math.max(min * 3, p.stock, 1)) * 100, 0, 100) : 0;
      ul.append(h('li', { className: 'inv-row st-' + st, data: { code } },
        h('div', { className: 'iv-main' }, h('b', { textContent: p.name }),
          h('small', { textContent: `${code}${typeof p.price === 'number' ? ' · ' + p.price.toFixed(2) : ''}` })),
        h('div', { className: 'iv-stock' }, h('span', { className: 'iv-bar' }, h('i', { style: `width:${pct}%` })),
          h('b', { textContent: tracked ? String(p.stock) : '—', title: tracked ? `حدّ التنبيه ${min}` : 'غير متتبَّع' })),
        ib(tracked ? '＋ استلام' : '＋ بدء التتبّع', 'recv', 'استلام مخزون'), ib('✎', 'edit', 'تعديل المنتج')));
    }
    if (total > INV_LIMIT) ul.append(h('li', { className: 'more', textContent: `يُعرض أول ${INV_LIMIT} من ${total} — ضيّق البحث` }));
    const empty = $$('invEmpty');
    empty.hidden = total > 0;
    empty.textContent = !Object.keys(db).length ? 'لا توجد منتجات بعد — امسح باركوداً واحفظه في «منتجاتي».' : f === 'alerts' && !q ? 'لا توجد تنبيهات مخزون 👍' : 'لا توجد نتائج.';
    renderAlert(sum);
  }
  function renderAlert(sum = P.inventorySummary(myDb(), settings().lowDefault)) {
    const box = $$('posAlert'); box.hidden = !sum.alerts;
    if (sum.alerts) $$('posAlertText').textContent = '⚠ ' + [sum.out ? `${sum.out} منتج نفد` : '', sum.low ? `${sum.low} منخفض المخزون` : ''].filter(Boolean).join(' · ');
  }
  function updateBadge() {
    const n = P.inventorySummary(myDb(), settings().lowDefault).alerts, b = $$('posBadge');
    b.hidden = !n; b.textContent = n; b.title = n ? `${n} منتج يحتاج تزويداً` : '';
  }
  $$('invSearch').addEventListener('input', renderInventory);
  $$('invFilter').addEventListener('change', renderInventory);
  $$('posAlertShow').onclick = () => { $$('invFilter').value = 'alerts'; renderInventory(); $$('invList').scrollIntoView({ behavior: 'smooth', block: 'center' }); };
  $$('invList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-a]'); if (!b) return;
    const code = b.closest('li').dataset.code;
    if (b.dataset.a === 'edit') openProductDialog(code); else openStock(code);
  });
  function openStock(code) {
    const p = myDb()[code]; if (!p) return; stockCode = code;
    $$('stName').textContent = `${p.name} — الحالي: ${typeof p.stock === 'number' ? p.stock : 'غير متتبَّع'}`;
    $$('stQty').value = ''; $$('stockDialog').showModal(); $$('stQty').focus();
  }
  $$('stockForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = parseInt(latin($$('stQty').value), 10);
    if (!Number.isFinite(n) || n === 0) return toast('أدخل كمية صحيحة');
    const db = myDb(), p = db[stockCode]; if (!p) return $$('stockDialog').close();
    p.stock = (typeof p.stock === 'number' ? p.stock : 0) + n;
    if (!commit({ [MYKEY]: db })) return toast(STORAGE_ERR);
    $$('stockDialog').close(); toast(`${p.name}: المخزون الآن ${p.stock}`); renderInventory(); renderCart(); updateBadge();
  });
  $$('stCancel').onclick = () => $$('stockDialog').close();

  // بعد إغلاق نافذة المنتج: أكمل إضافة المنتج الجديد للسلة، وحدّث المخزون والشارة
  $$('prodDialog').addEventListener('close', () => {
    if (pendingAdd) { const c = pendingAdd; pendingAdd = null; const p = myDb()[c]; if (p && typeof p.price === 'number') addLine(c, p); }
    if (state.pos) { renderInventory(); renderCart(); updateTotals(); }
    updateBadge();
  });

  /* ---------- التقرير اليومي ---------- */
  function renderReport() {
    const dateEl = $$('repDate'); if (!dateEl.value) dateEl.value = P.dayKey(Date.now());
    const day = dateEl.value, sales = store.get(SKEY, []), rep = P.buildReport(sales, day), s = settings(), cur = s.cur ? ' ' + s.cur : '';
    const tile = (label, val) => h('div', { className: 'kpi' }, h('small', { textContent: label }), h('b', { textContent: val }));
    $$('repKpis').replaceChildren(tile('المبيعات', P.fmt(rep.revenue) + cur), tile('عدد الفواتير', String(rep.count)), tile('متوسط الفاتورة', P.fmt(rep.avg)),
      tile('القطع المباعة', String(rep.units)), tile('الخصومات', P.fmt(rep.discount)), tile('الضريبة', P.fmt(rep.tax)), tile('فواتير ملغاة', String(rep.voided)));

    const mt = $$('repMethods'); mt.textContent = '';
    for (const [k, [icon, label]] of Object.entries(METHODS)) {
      const m = rep.byMethod[k]; if (!m) continue;
      mt.append(h('div', { className: 'rm' }, h('span', { textContent: `${icon} ${label} · ${m.n}` }),
        h('span', { className: 'iv-bar' }, h('i', { style: `width:${rep.revenue ? Math.round((m.total / rep.revenue) * 100) : 0}%` })), h('b', { textContent: P.fmt(m.total) })));
    }
    $$('repTop').replaceChildren(...rep.top.map((t) => h('li', {}, h('span', { textContent: t.name }), h('small', { textContent: `${t.qty} قطعة` }), h('b', { textContent: P.fmt(t.total) }))));
    $$('repTop').previousElementSibling.hidden = !rep.top.length;

    const list = sales.filter((x) => x.day === day);
    const ul = $$('repList'); ul.textContent = '';
    for (const x of list) {
      ul.append(h('li', { className: x.voided ? 'voided' : '', data: { id: x.id } },
        h('b', { textContent: '#' + x.id }), h('span', { className: 't', textContent: new Date(x.ts).toTimeString().slice(0, 5) }),
        h('span', { textContent: METHODS[x.method]?.[0] || '' }), h('b', { className: 'amt', textContent: P.fmt(x.total) }),
        ib('🖨', 'reprint', 'إعادة طباعة'), x.voided ? h('small', { className: 'vd', textContent: 'ملغاة' }) : ib('↩', 'void', 'إلغاء الفاتورة وإرجاع المخزون', 'danger')));
    }
    $$('repList').previousElementSibling.hidden = !list.length;
    $$('repEmpty').hidden = list.length > 0;
    const w = $$('repWarn'); const n = sales.length;
    w.hidden = n < SALES_WARN; w.textContent = `سجل المبيعات يضم ${n} فاتورة ويقترب من حدّ تخزين المتصفح. صدّر نسخة احتياطية (الإعدادات) ثم احذف القديم.`;
  }
  $$('repDate').addEventListener('change', renderReport);
  $$('repList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-a]'); if (!b) return;
    const id = +b.closest('li').dataset.id;
    if (b.dataset.a === 'reprint') { const s = store.get(SKEY, []).find((x) => x.id === id); if (s) showSale(s); }
    else voidSale(id);
  });
  function voidSale(id) {
    const sales = store.get(SKEY, []), s = sales.find((x) => x.id === id); if (!s || s.voided) return;
    if (!confirm(`إلغاء الفاتورة #${id} وإرجاع كمياتها إلى المخزون؟`)) return;
    const db = myDb(); P.adjustStock(db, s.items.filter((i) => i.tr), +1, settings().lowDefault);   // فقط ما كان متتبَّعاً وقت البيع
    s.voided = true; s.voidTs = Date.now();
    if (!commit({ [SKEY]: sales, [MYKEY]: db })) return toast(STORAGE_ERR);
    toast(`أُلغيت الفاتورة #${id}`); renderReport(); renderInventory(); updateBadge();
  }
  $$('repExport').onclick = () => {
    const day = $$('repDate').value, sales = store.get(SKEY, []).filter((x) => x.day === day).reverse();
    if (!sales.length) return toast('لا توجد مبيعات في هذا اليوم');
    const lines = ['day,time,receipt,status,method,item,barcode,qty,unit_price,line_total,sale_total'];
    for (const s of sales) {
      const time = new Date(s.ts).toTimeString().slice(0, 5);
      s.items.forEach((it, i) => lines.push([s.day, time, s.id, s.voided ? 'voided' : 'paid', s.method, it.name, it.code, it.qty, P.fmt(it.unit), P.fmt(it.total), i === 0 ? P.fmt(s.total) : ''].map(csvCell).join(',')));
    }
    downloadText(`sales-${day}.csv`, lines.join('\n'));
  };
  $$('repPrint').onclick = () => {
    const day = $$('repDate').value, rep = P.buildReport(store.get(SKEY, []), day), s = settings(), cur = s.cur ? ' ' + esc(s.cur) : '';
    const row = (a, b, cls = '') => `<div class="rw ${cls}"><span>${a}</span><b>${b}</b></div>`;
    const meths = Object.entries(METHODS).filter(([k]) => rep.byMethod[k]).map(([k, [, l]]) => row(`${l} (${rep.byMethod[k].n})`, P.fmt(rep.byMethod[k].total))).join('');
    const top = rep.top.map((t) => row(`${esc(t.name)} ×${t.qty}`, P.fmt(t.total))).join('');
    printHtml(`<div class="rcpt" dir="rtl"><h2>${esc(s.store)}</h2><p class="c">تقرير المبيعات اليومي</p><p class="c">${esc(day)}</p><hr>` +
      row('المبيعات', P.fmt(rep.revenue) + cur, 'big') + row('عدد الفواتير', rep.count) + row('القطع المباعة', rep.units) + row('متوسط الفاتورة', P.fmt(rep.avg)) +
      row('الخصومات', P.fmt(rep.discount)) + row('الضريبة', P.fmt(rep.tax)) + row('فواتير ملغاة', rep.voided) +
      (meths ? `<hr>${meths}` : '') + (top ? `<hr><p class="c">الأكثر مبيعاً</p>${top}` : '') + '</div>');
  };

  /* ---------- الإعدادات والنسخ الاحتياطي ---------- */
  function openSettings(first = false) {
    const s = settings();
    $$('sStore').value = s.store; $$('sCur').value = s.cur; $$('sTaxRate').value = s.taxRate; $$('sTaxMode').value = s.taxMode;
    $$('sLow').value = s.lowDefault; $$('sFooter').value = s.footer; $$('setNote').hidden = !first;
    $$('setDialog').showModal();
  }
  $$('posSettingsBtn').onclick = () => openSettings(false);
  $$('setCancel').onclick = () => $$('setDialog').close();
  $$('setForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const rate = parseFloat(latin($$('sTaxRate').value).replace(',', '.')), low = parseInt(latin($$('sLow').value), 10);
    const next = { store: $$('sStore').value.trim() || DEFAULTS.store, cur: $$('sCur').value.trim(), taxRate: Number.isFinite(rate) ? clamp(rate, 0, 100) : 0,
      taxMode: $$('sTaxMode').value === 'included' ? 'included' : 'add', lowDefault: Number.isFinite(low) && low >= 0 ? low : DEFAULTS.lowDefault, footer: $$('sFooter').value.trim() };
    if (!commit({ [SETKEY]: next })) return toast(STORAGE_ERR);
    $$('setDialog').close(); toast('حُفظت الإعدادات'); renderAll();
  });
  const SHAPES = { [MYKEY]: 'object', [SKEY]: 'array', [SETKEY]: 'object', [SEQKEY]: 'number', 'bpro.receipts': 'array', 'bpro.history': 'array', 'bpro.sound': 'boolean' };
  const shapeOf = (v) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
  $$('bkExport').onclick = () => {
    const data = {}; for (const k of BACKUP_KEYS) { try { const raw = localStorage.getItem(k); if (raw !== null) data[k] = JSON.parse(raw); } catch { /* تالف: نتخطاه */ } }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ app: 'bpro', v: 1, ts: new Date().toISOString(), data })], { type: 'application/json' }));
    a.download = `barcode-backup-${P.dayKey(Date.now())}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $$('bkImport').onclick = () => $$('bkFile').click();
  $$('bkFile').onchange = async () => {
    const f = $$('bkFile').files[0]; $$('bkFile').value = ''; if (!f) return;
    if (f.size > 8 * 1024 * 1024) return toast('الملف كبير (الحد 8MB)');
    let j; try { j = JSON.parse(await f.text()); } catch { return toast('الملف ليس JSON صالحاً'); }
    if (!j || j.app !== 'bpro' || !j.data || typeof j.data !== 'object') return toast('ليس ملف نسخة احتياطية لهذا التطبيق');
    const entries = {};
    for (const k of BACKUP_KEYS) if (k in j.data) { if (shapeOf(j.data[k]) !== SHAPES[k]) return toast(`بنية البيانات غير صالحة (${k})`); entries[k] = j.data[k]; }
    if (!Object.keys(entries).length) return toast('الملف لا يحتوي بيانات');
    if (!confirm('ستُستبدل بياناتك الحالية بمحتوى النسخة. متابعة؟')) return;
    if (!commit(entries)) return toast(STORAGE_ERR);
    toast('تمت الاستعادة'); setTimeout(() => location.reload(), 700);
  };

  /* ---------- دخول/خروج التبويب ---------- */
  function renderAll() { renderCart(); updateTotals(); renderInventory(); renderReport(); updateBadge(); }
  document.addEventListener('viewchange', (e) => {
    const slot = $$('posViewerSlot'), viewer = $$('viewerCard');
    state.pos = e.detail.view === 'pos';
    // نقل بطاقة الكاميرا بين التبويبين (نفس العنصر ← يبقى الفيديو والمحرك كما هما)
    if (state.pos) { if (viewer.parentElement !== slot) slot.appendChild(viewer); }
    else if (viewer.parentElement === slot) $$('scanView').prepend(viewer);
    if (state.running) el.video.play().catch(() => {});
    fitOverlay();
    if (state.pos) {
      renderAll(); if (finePointer) $$('posCode').focus();
      if (!hasSettings() && !firstRunDone) { firstRunDone = true; openSettings(true); }
    } else updateBadge();
  });

  window.__pos = { scan(code) {
    if (document.querySelector('dialog[open]')) return;              // لا نضيف أثناء نافذة مفتوحة
    el.stage.classList.remove('hit'); void el.stage.offsetWidth; el.stage.classList.add('hit');
    addByCode(code);
  } };

  renderCart(); updateTotals(); updateBadge();
})();
