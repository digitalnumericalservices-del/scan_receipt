'use strict';
/* =========================================================
   منطق نقطة البيع (نقي: بلا DOM ولا تخزين) — قابل للاختبار في Node.
   كل المبالغ أعداد صحيحة بالسنتيم (cents) لتفادي أخطاء الفاصلة العائمة.
   ========================================================= */
const POSCORE = (() => {
  const cents = (x) => { const n = Math.round(Number(x) * 100); return Number.isFinite(n) ? n : 0; };
  const fmt = (c) => (c / 100).toFixed(2);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const pad = (n) => String(n).padStart(2, '0');

  /** مفتاح اليوم المحلي YYYY-MM-DD */
  function dayKey(ts) { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

  /**
   * lines: [{unit(cents), qty}]
   * opts : { discount:{type:'pct'|'amt', value}, taxRate(%), taxMode:'add'|'included' }
   * add      = الأسعار قبل الضريبة (الضريبة تُضاف فوق الصافي)
   * included = الأسعار شاملة الضريبة (تُستخرج الضريبة من الصافي)
   * الضريبة دائماً على المبلغ بعد الخصم.
   */
  function calcTotals(lines, opts = {}) {
    const subtotal = lines.reduce((a, l) => a + Math.round(l.unit) * Math.round(l.qty), 0);
    const units = lines.reduce((a, l) => a + Math.round(l.qty), 0);
    const d = opts.discount || { type: 'pct', value: 0 };
    const dv = Number(d.value); const dval = Number.isFinite(dv) && dv > 0 ? dv : 0;
    let discount = d.type === 'amt' ? cents(dval) : Math.round((subtotal * clamp(dval, 0, 100)) / 100);
    discount = clamp(discount, 0, subtotal);
    const net = subtotal - discount;
    const rate = Number.isFinite(Number(opts.taxRate)) && opts.taxRate > 0 ? Number(opts.taxRate) : 0;
    let tax, total;
    if (opts.taxMode === 'included') { total = net; tax = rate ? net - Math.round(net / (1 + rate / 100)) : 0; }
    else { tax = Math.round((net * rate) / 100); total = net + tax; }
    return { subtotal, discount, net, tax, total, units };
  }

  /* ---------- المخزون ---------- */
  /** 'none' غير متتبَّع | 'out' نفد | 'low' منخفض | 'ok' */
  function stockStatus(p, defMin = 5) {
    if (!p || typeof p.stock !== 'number' || !Number.isFinite(p.stock)) return 'none';
    if (p.stock <= 0) return 'out';
    const min = typeof p.min === 'number' && Number.isFinite(p.min) ? p.min : defMin;
    return p.stock <= min ? 'low' : 'ok';
  }
  const STATUS_ORDER = { out: 0, low: 1, ok: 2, none: 3 };
  function inventorySummary(db, defMin = 5) {
    const s = { tracked: 0, out: 0, low: 0, ok: 0, none: 0 };
    for (const p of Object.values(db)) { const st = stockStatus(p, defMin); s[st]++; if (st !== 'none') s.tracked++; }
    s.alerts = s.out + s.low; return s;
  }
  /** يعدّل مخزون المنتجات المتتبَّعة فقط. sign=-1 بيع، +1 استرجاع. يعيد قائمة بما نزل إلى low/out. */
  function adjustStock(db, items, sign, defMin = 5) {
    const crossed = [];
    for (const it of items) {
      const p = db[it.code]; if (!p || typeof p.stock !== 'number') continue;
      const before = stockStatus(p, defMin);
      p.stock += sign * it.qty;
      const after = stockStatus(p, defMin);
      if (sign < 0 && STATUS_ORDER[after] < STATUS_ORDER[before] && (after === 'low' || after === 'out')) crossed.push({ code: it.code, name: p.name, status: after, stock: p.stock });
    }
    return crossed;
  }

  /* ---------- EAN-13 لرقم الإيصال ---------- */
  const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
  const G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
  const R = L.map((s) => s.replace(/[01]/g, (c) => (c === '0' ? '1' : '0')));
  const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

  function ean13Check(d12) {
    const d = String(d12).split('').map(Number);
    return (10 - (d.reduce((a, v, i) => a + v * (i % 2 ? 3 : 1), 0) % 10)) % 10;
  }
  /** رقم إيصال ← EAN-13 (بادئة 2 = نطاق الاستخدام الداخلي للمتاجر) */
  function ean13FromSeq(n) { const b = '2' + String(Math.max(0, Math.floor(n))).padStart(11, '0').slice(-11); return b + ean13Check(b); }
  function ean13Bits(code) {
    if (!/^\d{13}$/.test(code) || ean13Check(code.slice(0, 12)) !== +code[12]) throw new Error('invalid EAN-13');
    const par = PARITY[+code[0]];
    let bits = '101';
    for (let i = 0; i < 6; i++) bits += (par[i] === 'L' ? L : G)[+code[i + 1]];
    bits += '01010';
    for (let i = 7; i < 13; i++) bits += R[+code[i]];
    return bits + '101';
  }
  function ean13Svg(code, { module: m = 2, height: h = 56 } = {}) {
    const bits = ean13Bits(code), quiet = 9, W = (95 + quiet * 2) * m, H = h + 16;
    let rects = '';
    for (let i = 0; i < bits.length;) {
      if (bits[i] === '0') { i++; continue; }
      let j = i; while (j < bits.length && bits[j] === '1') j++;
      rects += `<rect x="${(quiet + i) * m}" y="0" width="${(j - i) * m}" height="${h}"/>`; i = j;
    }
    const ty = h + 13, fs = 11;
    const text = `<g font-family="monospace" font-size="${fs}" text-anchor="middle" fill="#000">` +
      `<text x="${(quiet - 4) * m}" y="${ty}">${code[0]}</text>` +
      `<text x="${(quiet + 3 + 21) * m}" y="${ty}">${code.slice(1, 7)}</text>` +
      `<text x="${(quiet + 50 + 21) * m}" y="${ty}">${code.slice(7)}</text></g>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${code}">` +
      `<rect width="${W}" height="${H}" fill="#fff"/><g fill="#000">${rects}</g>${text}</svg>`;
  }

  /* ---------- تقرير يوم ---------- */
  function buildReport(sales, day) {
    const valid = sales.filter((s) => s.day === day && !s.voided);
    const rep = { day, count: valid.length, voided: sales.filter((s) => s.day === day && s.voided).length, revenue: 0, tax: 0, discount: 0, units: 0, avg: 0, byMethod: {}, top: [] };
    const prod = new Map();
    for (const s of valid) {
      rep.revenue += s.total; rep.tax += s.tax; rep.discount += s.discount;
      const m = (rep.byMethod[s.method] ||= { n: 0, total: 0 }); m.n++; m.total += s.total;
      for (const it of s.items) {
        rep.units += it.qty;
        const e = prod.get(it.code) || { code: it.code, name: it.name, qty: 0, total: 0 }; e.qty += it.qty; e.total += it.total; prod.set(it.code, e);
      }
    }
    rep.avg = rep.count ? Math.round(rep.revenue / rep.count) : 0;
    rep.top = [...prod.values()].sort((a, b) => b.qty - a.qty || b.total - a.total).slice(0, 5);
    return rep;
  }

  const api = { cents, fmt, dayKey, calcTotals, stockStatus, inventorySummary, adjustStock, ean13Check, ean13FromSeq, ean13Bits, ean13Svg, buildReport };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
