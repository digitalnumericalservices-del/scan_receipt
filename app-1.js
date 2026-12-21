'use strict';
/* =========================================================
   Digital Barcode Detection System — client-side engine
   - BarcodeDetector الأصلي (سريع، يعمل بالـ GPU) + ZXing كاحتياطي
   - يعمل بالكامل داخل المتصفح: لا إرسال إطارات للخادم
   ========================================================= */

const $ = (s) => document.querySelector(s);
const el = {
  stage: $('#stage'), video: $('#video'), overlay: $('#overlay'), fps: $('#fps'),
  status: $('#status'), statusText: $('#statusText'), engineName: $('#engineName'),
  btnScan: $('#btnScan'), btnUpload: $('#btnUpload'), btnTorch: $('#btnTorch'),
  btnSwitch: $('#btnSwitch'), btnSound: $('#btnSound'), fileInput: $('#fileInput'),
  resultCard: $('#resultCard'), resultTitle: $('#resultTitle'), resultCode: $('#resultCode'),
  resFormat: $('#resFormat'), resCheck: $('#resCheck'), btnCopy: $('#btnCopy'), btnReset: $('#btnReset'),
  productCard: $('#productCard'), pThumb: $('#pThumb'), pName: $('#pName'), pBrand: $('#pBrand'), pCat: $('#pCat'),
  manualForm: $('#manualForm'), manualInput: $('#manualInput'),
  historyList: $('#historyList'), historyEmpty: $('#historyEmpty'), btnExport: $('#btnExport'), btnClear: $('#btnClear'),
  toast: $('#toast'),
  btnInstall: $('#btnInstall'), netBadge: $('#netBadge'),
  pPriceRow: $('#pPriceRow'), pPrice: $('#pPrice'), pSource: $('#pSource'),
  btnEditProduct: $('#btnEditProduct'), btnImport: $('#btnImport'), btnExportDb: $('#btnExportDb'), dbFile: $('#dbFile'),
  prodDialog: $('#prodDialog'), prodForm: $('#prodForm'), dlgTitle: $('#dlgTitle'), dlgCancel: $('#dlgCancel'), dlgDelete: $('#dlgDelete'),
  fCode: $('#fCode'), fName: $('#fName'), fBrand: $('#fBrand'), fCat: $('#fCat'), fPrice: $('#fPrice'), fStock: $('#fStock'), fMin: $('#fMin'),
};

const ZXING_URL = 'https://unpkg.com/@zxing/library@0.21.3/umd/index.min.js';
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'code_93', 'itf', 'codabar', 'qr_code', 'data_matrix', 'pdf417'];
const FORMAT_LABEL = {
  ean_13: 'EAN-13', ean_8: 'EAN-8', upc_a: 'UPC-A', upc_e: 'UPC-E', code_128: 'Code 128', code_39: 'Code 39',
  code_93: 'Code 93', itf: 'ITF', codabar: 'Codabar', qr_code: 'QR Code', data_matrix: 'Data Matrix', pdf417: 'PDF417',
};
const SCAN_INTERVAL_MS = 90;     // ~11 محاولة/ثانية: توازن بين السرعة والبطارية
const DUPLICATE_WINDOW_MS = 2500;
const HISTORY_MAX = 50;

const state = {
  engine: null, stream: null, track: null, running: false, busy: false,
  devices: [], deviceId: null, torch: false, sound: true,
  last: { code: '', t: 0 }, lookupId: 0, lastHitAt: 0, current: null,
};

/* ---------- أدوات ---------- */
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ممتلئ/محظور */ } },
};
const fmtDate = new Intl.DateTimeFormat('ar-u-nu-latn', { dateStyle: 'short', timeStyle: 'short' });
let toastTimer;
function toast(msg) {
  el.toast.textContent = msg; el.toast.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2600);
}
function setStatus(st, text) { el.status.dataset.state = st; el.statusText.textContent = text; }
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('تعذّر تحميل ' + src));
    document.head.appendChild(s);
  });
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- محرك الكشف ---------- */
function nativeEngine(formats) {
  const det = new BarcodeDetector({ formats });
  return {
    name: 'BarcodeDetector (أصلي)',
    async detect(src) {
      const r = await det.detect(src);
      if (!r.length) return null;
      const b = r[0];
      return { text: b.rawValue, format: b.format, points: b.cornerPoints };
    },
  };
}
function zxingEngine() {
  const Z = window.ZXing;
  const hints = new Map([[Z.DecodeHintType.TRY_HARDER, true]]);
  const reader = new Z.MultiFormatReader(); reader.setHints(hints);
  const cv = document.createElement('canvas'); const ctx = cv.getContext('2d', { willReadFrequently: true });
  return {
    name: 'ZXing (احتياطي)',
    async detect(src) {
      const w0 = src.videoWidth || src.width, h0 = src.videoHeight || src.height;
      const k = Math.min(1, 960 / w0);                 // تصغير الإطار = أداء أعلى
      cv.width = Math.round(w0 * k); cv.height = Math.round(h0 * k);
      ctx.drawImage(src, 0, 0, cv.width, cv.height);
      try {
        const bmp = new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(cv)));
        const r = reader.decode(bmp);
        const points = r.getResultPoints().map((p) => ({ x: p.getX() / k, y: p.getY() / k }));
        return { text: r.getText(), format: (Z.BarcodeFormat[r.getBarcodeFormat()] || '').toLowerCase(), points };
      } catch { return null; }
    },
  };
}
async function initEngine() {
  if ('BarcodeDetector' in window) {
    try {
      const sup = await BarcodeDetector.getSupportedFormats();
      const formats = FORMATS.filter((f) => sup.includes(f));
      if (formats.length) { state.engine = nativeEngine(formats); }
    } catch { /* نكمل للاحتياطي */ }
  }
  if (!state.engine) {
    try { await loadScript(ZXING_URL); state.engine = zxingEngine(); }
    catch (e) { el.engineName.textContent = 'لا يوجد محرك متاح'; throw e; }
  }
  el.engineName.textContent = 'المحرك: ' + state.engine.name;
}

/* ---------- تحليل الكود ---------- */
function gtinValid(code) {
  if (!/^(\d{8}|\d{12,14})$/.test(code)) return null;
  const d = code.split('').map(Number); const chk = d.pop();
  const sum = d.reverse().reduce((a, v, i) => a + v * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === chk;
}
const isGtin = (c) => /^(\d{8}|\d{12,14})$/.test(c);

/* ---------- الكاميرا ---------- */
async function startCamera() {
  if (!window.isSecureContext) { toast('الكاميرا تتطلب HTTPS أو localhost'); setStatus('error', 'اتصال غير آمن'); return; }
  if (!navigator.mediaDevices?.getUserMedia) { toast('المتصفح لا يدعم الكاميرا'); return; }
  stopCamera(false);
  try {
    if (!state.engine) await initEngine();
    const base = { width: { ideal: 1280 }, height: { ideal: 720 } };
    const video = state.deviceId ? { ...base, deviceId: { exact: state.deviceId } } : { ...base, facingMode: { ideal: 'environment' } };
    state.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
    el.video.srcObject = state.stream; await el.video.play();
    state.track = state.stream.getVideoTracks()[0];
    try { await state.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch { /* غير مدعوم */ }
    const caps = state.track.getCapabilities?.() || {};
    el.btnTorch.hidden = !caps.torch; state.torch = false; el.btnTorch.classList.remove('on');
    state.devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    el.btnSwitch.hidden = state.devices.length < 2;
    state.running = true;
    el.stage.classList.add('on'); el.btnScan.classList.add('active');
    el.btnScan.querySelector('span').textContent = 'إيقاف الكاميرا';
    setStatus('live', 'مباشر'); fitOverlay(); requestAnimationFrame(loop);
  } catch (e) {
    const m = e.name === 'NotAllowedError' ? 'تم رفض إذن الكاميرا' : e.name === 'NotFoundError' ? 'لا توجد كاميرا' : (e.message || 'فشل تشغيل الكاميرا');
    toast(m); setStatus('error', 'خطأ'); stopCamera(false);
  }
}
function stopCamera(updateUi = true) {
  state.running = false;
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = state.track = null; el.video.srcObject = null;
  el.stage.classList.remove('on'); el.btnScan.classList.remove('active');
  el.btnScan.querySelector('span').textContent = 'تشغيل الكاميرا';
  el.btnTorch.hidden = true; el.fps.textContent = ''; clearOverlay();
  if (updateUi) setStatus('idle', 'متوقف');
}
async function toggleTorch() {
  try {
    state.torch = !state.torch;
    await state.track.applyConstraints({ advanced: [{ torch: state.torch }] });
    el.btnTorch.classList.toggle('on', state.torch);
  } catch { toast('الكشاف غير مدعوم'); state.torch = false; }
}
function switchCamera() {
  if (state.devices.length < 2) return;
  const cur = state.track?.getSettings().deviceId;
  const i = state.devices.findIndex((d) => d.deviceId === cur);
  state.deviceId = state.devices[(i + 1) % state.devices.length].deviceId;
  startCamera();
}

/* ---------- حلقة المسح ---------- */
let lastRun = 0, frames = 0, fpsT = performance.now(), clearT;
async function loop(now) {
  if (!state.running) return;
  if (now - lastRun >= SCAN_INTERVAL_MS && !state.busy && el.video.readyState >= 2) {
    state.busy = true; lastRun = now;
    try { handleResult(await state.engine.detect(el.video)); }
    catch { /* إطار فاشل — نتجاهله */ }
    finally { state.busy = false; }
    frames++;
    if (now - fpsT >= 1000) { el.fps.textContent = frames + ' fps'; frames = 0; fpsT = now; }
  }
  requestAnimationFrame(loop);
}

/* ---------- الرسم فوق الفيديو ---------- */
const octx = el.overlay.getContext('2d');
function fitOverlay() {
  const dpr = window.devicePixelRatio || 1;
  el.overlay.width = el.stage.clientWidth * dpr; el.overlay.height = el.stage.clientHeight * dpr;
}
window.addEventListener('resize', fitOverlay);
function clearOverlay() { octx.clearRect(0, 0, el.overlay.width, el.overlay.height); }
function mapPoint(p) { // يطابق object-fit: cover
  const vw = el.video.videoWidth, vh = el.video.videoHeight, cw = el.overlay.width, ch = el.overlay.height;
  const s = Math.max(cw / vw, ch / vh);
  return { x: (p.x - vw / 2) * s + cw / 2, y: (p.y - vh / 2) * s + ch / 2 };
}
function drawBox(points) {
  clearOverlay(); if (!points?.length) return;
  const m = points.map(mapPoint);
  let x0 = Math.min(...m.map((p) => p.x)), x1 = Math.max(...m.map((p) => p.x));
  let y0 = Math.min(...m.map((p) => p.y)), y1 = Math.max(...m.map((p) => p.y));
  const minH = (x1 - x0) * 0.35; // الباركود الخطي يعطي نقطتين فقط → نوسّع الارتفاع
  if (y1 - y0 < minH) { const c = (y0 + y1) / 2; y0 = c - minH / 2; y1 = c + minH / 2; }
  const pad = 10 * (window.devicePixelRatio || 1);
  octx.lineWidth = 4 * (window.devicePixelRatio || 1); octx.strokeStyle = '#22ff88';
  octx.shadowColor = '#22ff88'; octx.shadowBlur = 18; octx.fillStyle = 'rgba(34,255,136,.12)';
  octx.beginPath(); octx.roundRect(x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad, 10); octx.fill(); octx.stroke();
}

/* ---------- معالجة النتيجة ---------- */
function handleResult(r) {
  if (!r) { clearTimeout(clearT); clearT = setTimeout(clearOverlay, 250); return; }
  clearTimeout(clearT); drawBox(r.points);
  const now = Date.now();
  if (r.text === state.last.code && now - state.last.t < DUPLICATE_WINDOW_MS) { state.last.t = now; return; }
  state.last = { code: r.text, t: now };
  onDetected(r.text, r.format);
}
function onDetected(code, format, { silent = false } = {}) {
  // وضع «ربط بند فاتورة بباركود»: الباركود التالي يُسند للبند ولا يُعرض كنتيجة عادية (انظر receipts.js)
  if (state.assign && typeof receiptsAssign === 'function') { if (!silent) feedback(); receiptsAssign(code); return; }
  // وضع نقطة البيع: كل باركود يُضاف للسلة (انظر pos.js)
  if (state.pos && typeof posHandleScan === 'function') { if (!silent) feedback(); posHandleScan(code); return; }
  const fmt = FORMAT_LABEL[format] || (format ? format.toUpperCase() : 'غير معروف');
  const valid = gtinValid(code);
  state.current = { code, format: fmt };
  el.resultCard.dataset.state = 'ok'; el.resultTitle.textContent = 'تم اكتشاف الباركود!';
  el.resultCode.textContent = code; el.resFormat.textContent = fmt;
  el.resCheck.className = valid === null ? '' : valid ? 'ok' : 'bad';
  el.resCheck.textContent = valid === null ? 'غير مطبّق' : valid ? 'صحيح ✓' : 'رقم التحقق خاطئ ✗';
  el.stage.classList.remove('hit'); void el.stage.offsetWidth; el.stage.classList.add('hit');
  if (!silent) feedback();
  addHistory(code, fmt);
  if (isGtin(code)) lookup(code); else renderProduct(null, 'ليس منتجاً تجارياً');
}
function feedback() {
  if (!state.sound) return;
  navigator.vibrate?.(60);
  try {
    const ac = state.ac ||= new (window.AudioContext || window.webkitAudioContext)();
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = 'sine'; o.frequency.value = 1180; g.gain.setValueAtTime(.18, ac.currentTime);
    g.gain.exponentialRampToValueAtTime(.001, ac.currentTime + .12);
    o.connect(g).connect(ac.destination); o.start(); o.stop(ac.currentTime + .13);
  } catch { /* لا صوت */ }
}

/* ---------- معلومات المنتج (Open Food Facts) ---------- */
const PCACHE_KEY = 'bpro.products';
const THUMB_DEFAULT = el.pThumb.innerHTML;
async function lookup(code) {
  const id = ++state.lookupId;
  const mine = myDb()[code];                       // 1) قاعدتك الخاصة أولاً (تعمل دون اتصال)
  if (mine) return renderProduct(mine, null, 'mine');
  const cache = store.get(PCACHE_KEY, {});         // 2) ما جُلب سابقاً
  if (cache[code]) return renderProduct(cache[code], null, 'cache');
  if (!navigator.onLine) return renderProduct(null, 'غير متصل — أضِفه إلى منتجاتي');
  el.productCard.classList.add('loading');
  try {
    const url = `https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=product_name,product_name_ar,brands,categories,image_front_small_url,quantity`;
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 6000);
    const j = await (await fetch(url, { signal: ctl.signal })).json(); clearTimeout(to);
    if (id !== state.lookupId) return;
    if (j.status === 1 && j.product) {
      const p = j.product;
      const data = {
        name: p.product_name_ar || p.product_name || 'غير مسمّى', brand: p.brands || '—',
        cat: (p.categories || '—').split(',').slice(0, 2).join('، '), img: p.image_front_small_url || '',
      };
      cache[code] = data; store.set(PCACHE_KEY, cache); renderProduct(data, null, 'off');
    } else renderProduct(null, 'المنتج غير موجود في القاعدة');
  } catch { if (id === state.lookupId) renderProduct(null, navigator.onLine ? 'تعذّر جلب بيانات المنتج' : 'غير متصل — أضِفه إلى منتجاتي'); }
}
const SRC_LABEL = { mine: '★ من قاعدة منتجاتك', cache: 'من Open Food Facts (محفوظ على الجهاز)', off: 'من Open Food Facts' };
function renderProduct(d, note, src) {
  state.shown = d || null;
  el.productCard.classList.remove('loading');
  el.pName.textContent = d ? d.name : (note || '—');
  el.pBrand.textContent = d ? (d.brand || '—') : '—';
  el.pCat.textContent = d ? (d.cat || '—') : '—';
  const hasPrice = d && typeof d.price === 'number' && isFinite(d.price);
  el.pPriceRow.hidden = !hasPrice;
  if (hasPrice) {
    const h = Array.isArray(d.hist) ? d.hist : [];
    el.pPrice.textContent = d.price.toFixed(2) + (h.length > 1 && typeof h[h.length - 2][1] === 'number' ? ` (كان ${h[h.length - 2][1].toFixed(2)})` : '');
  }
  el.pSource.hidden = !(d && SRC_LABEL[src]); el.pSource.textContent = SRC_LABEL[src] || ''; el.pSource.classList.toggle('mine', src === 'mine');
  el.pThumb.innerHTML = d?.img ? `<img alt="" src="${esc(d.img)}" referrerpolicy="no-referrer">` : THUMB_DEFAULT;
  el.btnEditProduct.disabled = !state.current;
  el.btnEditProduct.textContent = src === 'mine' ? '✎ تعديل منتجي' : '＋ حفظ في منتجاتي';
}

/* ---------- السجل ---------- */
const HKEY = 'bpro.history';
function addHistory(code, fmt) {
  const h = store.get(HKEY, []);
  h.unshift({ code, fmt, t: Date.now() }); store.set(HKEY, h.slice(0, HISTORY_MAX)); renderHistory();
}
function renderHistory() {
  const h = store.get(HKEY, []);
  el.historyEmpty.hidden = h.length > 0;
  el.historyList.innerHTML = h.map((x, i) =>
    `<li data-code="${esc(x.code)}" data-fmt="${esc(x.fmt)}"><span class="n">${i + 1}</span><span class="c">${esc(x.code)}</span><span class="t">${fmtDate.format(x.t)}</span></li>`).join('');
}
el.historyList.addEventListener('click', (e) => {
  const li = e.target.closest('li'); if (!li) return;
  const code = li.dataset.code; state.current = { code, format: li.dataset.fmt };
  el.resultCard.dataset.state = 'ok'; el.resultTitle.textContent = 'من السجل';
  el.resultCode.textContent = code; el.resFormat.textContent = li.dataset.fmt;
  const v = gtinValid(code); el.resCheck.className = v === null ? '' : v ? 'ok' : 'bad';
  el.resCheck.textContent = v === null ? 'غير مطبّق' : v ? 'صحيح ✓' : 'رقم التحقق خاطئ ✗';
  isGtin(code) ? lookup(code) : renderProduct(null, 'ليس منتجاً تجارياً');
});
function exportCsv() {
  const h = store.get(HKEY, []); if (!h.length) return toast('السجل فارغ');
  const rows = ['#,code,format,datetime', ...h.map((x, i) => [i + 1, csvCell(x.code), csvCell(x.fmt), new Date(x.t).toISOString()].join(','))];
  downloadText('barcode-history.csv', rows.join('\n'));
}
// حماية من حقن الصيغ في Excel: محتوى QR قد يبدأ بـ = أو + أو - أو @
function csvCell(v) {
  let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function downloadText(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- رفع صورة (محلياً ثم الخادم إن وُجد) ---------- */
async function scanImage(file) {
  try {
    if (!state.engine) await initEngine();
    const bmp = await createImageBitmap(file);
    let r = await state.engine.detect(bmp);
    if (!r && location.protocol.startsWith('http')) {         // خادم Python اختياري: معالجة أقوى للصور الصعبة
      try {
        const fd = new FormData(); fd.append('image', file);
        const j = await (await fetch('/api/decode', { method: 'POST', body: fd })).json();
        if (j.success) r = { text: j.data, format: j.format };
      } catch { /* لا خادم */ }
    }
    if (r) { clearOverlay(); onDetected(r.text, r.format); } else toast('لم يتم العثور على باركود في الصورة');
  } catch (e) { toast('تعذّرت قراءة الصورة'); }
}

/* ---------- ربط الأحداث ---------- */
el.btnScan.onclick = () => (state.running ? stopCamera() : startCamera());
el.btnUpload.onclick = () => el.fileInput.click();
el.fileInput.onchange = () => { const f = el.fileInput.files[0]; if (f) scanImage(f); el.fileInput.value = ''; };
el.btnTorch.onclick = toggleTorch; el.btnSwitch.onclick = switchCamera;
el.btnSound.onclick = () => { state.sound = !state.sound; el.btnSound.setAttribute('aria-pressed', state.sound); store.set('bpro.sound', state.sound); };
el.btnCopy.onclick = async () => {
  if (!state.current) return;
  try { await navigator.clipboard.writeText(state.current.code); toast('تم النسخ'); } catch { toast('تعذّر النسخ'); }
};
el.btnReset.onclick = () => {
  state.current = null; state.last = { code: '', t: 0 }; state.lookupId++;
  el.resultCard.dataset.state = 'empty'; el.resultTitle.textContent = 'بانتظار الباركود…';
  el.resultCode.textContent = '— — — —'; el.resFormat.textContent = el.resCheck.textContent = '—'; el.resCheck.className = '';
  renderProduct(null); clearOverlay();
};
el.btnExport.onclick = exportCsv;
el.btnClear.onclick = () => { if (confirm('مسح كل السجل؟')) { store.set(HKEY, []); renderHistory(); } };
el.manualForm.onsubmit = (e) => {
  e.preventDefault(); const c = el.manualInput.value.trim(); if (!c) return;
  onDetected(c, isGtin(c) ? ({ 8: 'ean_8', 12: 'upc_a', 13: 'ean_13' }[c.length]) : '', { silent: true }); el.manualInput.value = '';
};
document.addEventListener('visibilitychange', () => { if (document.hidden && state.running) stopCamera(); }); // توفير بطارية + خصوصية

/* ---------- قاعدة المنتجات الخاصة (محلية، تعمل دون اتصال) ---------- */
const MYKEY = 'bpro.mydb';
const DB_MAX = 20000;
const myDb = () => store.get(MYKEY, {});

// codeArg: باركود صريح (من نقطة البيع/المخزون). بدونه يُستخدم الباركود المعروض حالياً.
function openProductDialog(codeArg) {
  const explicit = typeof codeArg === 'string' && codeArg;
  const code = explicit || state.current?.code; if (!code) return;
  const mine = myDb()[code]; const base = mine || (explicit ? {} : state.shown) || {};
  el.dlgTitle.textContent = mine ? 'تعديل منتجي' : 'حفظ في منتجاتي';
  el.fCode.value = code;
  el.fName.value = base.name && base.name !== 'غير مسمّى' ? base.name : '';
  el.fBrand.value = base.brand && base.brand !== '—' ? base.brand : '';
  el.fCat.value = base.cat && base.cat !== '—' ? base.cat : '';
  el.fPrice.value = typeof base.price === 'number' ? base.price : '';
  el.fStock.value = typeof base.stock === 'number' ? base.stock : '';
  el.fMin.value = typeof base.min === 'number' ? base.min : '';
  el.dlgDelete.hidden = !mine;
  el.prodDialog.showModal(); el.fName.focus();
}
el.btnEditProduct.onclick = () => openProductDialog();
el.dlgCancel.onclick = () => el.prodDialog.close();
el.prodForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const code = el.fCode.value, db = myDb();
  const price = parseFloat(el.fPrice.value.replace(',', '.'));
  if (!(code in db) && Object.keys(db).length >= DB_MAX) return toast('تجاوزت الحد الأقصى للمنتجات');
  const prev = db[code] || {}, np = isFinite(price) ? Math.round(price * 100) / 100 : null;
  const hist = (prev.hist || []).slice(-29); if (np !== null && np !== prev.price) hist.push([Date.now(), np, '']);   // سجل الأسعار
  const intOrNull = (v) => { const s = String(v).trim(); if (s === '') return null; const n = parseInt(s, 10); return Number.isFinite(n) ? n : null; };
  const stock = intOrNull(el.fStock.value), min = intOrNull(el.fMin.value);
  const rec = { ...prev, name: el.fName.value.trim(), brand: el.fBrand.value.trim(), cat: el.fCat.value.trim(), price: np, hist };
  if (stock === null) delete rec.stock; else rec.stock = stock;          // فارغ = بدون تتبّع مخزون
  if (min === null || min < 0) delete rec.min; else rec.min = min;
  db[code] = rec;
  store.set(MYKEY, db); el.prodDialog.close(); toast('تم الحفظ في منتجاتي'); lookup(code);
});
el.dlgDelete.onclick = () => {
  const code = el.fCode.value, db = myDb(); delete db[code]; store.set(MYKEY, db);
  el.prodDialog.close(); toast('تم الحذف'); lookup(code);
};

function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  const endRow = () => { row.push(cur); cur = ''; if (row.some((x) => x.trim() !== '')) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; endRow(); }
    else cur += c;
  }
  endRow(); return rows;
}
function importDb(text, name) {
  let items = [];
  if (/\.json$/i.test(name)) {
    const j = JSON.parse(text);
    items = Array.isArray(j) ? j : Object.entries(j).map(([code, v]) => ({ code, ...v }));
  } else {
    let rows = parseCsv(text.replace(/^\ufeff/, ''));
    if (rows.length && /code|barcode|باركود/i.test(rows[0][0])) rows = rows.slice(1);   // سطر العناوين
    items = rows.map((r) => ({ code: r[0], name: r[1], brand: r[2], cat: r[3], price: r[4], stock: r[5], min: r[6] }));
  }
  const db = myDb(); let added = 0, skipped = 0;
  for (const it of items) {
    const code = String(it.code ?? '').trim(), nm = String(it.name ?? '').trim().slice(0, 120);
    if (!code || code.length > 64 || !nm) { skipped++; continue; }
    if (!(code in db) && Object.keys(db).length >= DB_MAX) { skipped++; continue; }
    const p = parseFloat(String(it.price ?? '').replace(',', '.'));
    const prev = db[code] || {};                     // لا نمحو المخزون ولا سجل الأسعار عند إعادة الاستيراد
    const np = isFinite(p) ? p : (prev.price ?? null);
    const hist = (prev.hist || []).slice(-29); if (np !== null && np !== prev.price) hist.push([Date.now(), np, 'import']);
    const rec = { ...prev, name: nm, brand: String(it.brand ?? '').trim().slice(0, 80), cat: String(it.cat ?? it.category ?? '').trim().slice(0, 80), price: np, hist };
    const sv = parseInt(String(it.stock ?? '').trim(), 10), mv = parseInt(String(it.min ?? '').trim(), 10);
    if (Number.isFinite(sv)) rec.stock = sv;
    if (Number.isFinite(mv) && mv >= 0) rec.min = mv;
    db[code] = rec;
    added++;
  }
  store.set(MYKEY, db); toast(`تم استيراد ${added} منتج` + (skipped ? ` — تخطّي ${skipped}` : ''));
  if (state.current) lookup(state.current.code);
}
el.btnImport.onclick = () => el.dbFile.click();
el.dbFile.onchange = async () => {
  const f = el.dbFile.files[0]; el.dbFile.value = ''; if (!f) return;
  if (f.size > 5 * 1024 * 1024) return toast('الملف كبير (الحد 5MB)');
  try { importDb(await f.text(), f.name); } catch { toast('تعذّر قراءة الملف — تأكد من الصيغة'); }
};
el.btnExportDb.onclick = () => {
  const db = myDb(), codes = Object.keys(db); if (!codes.length) return toast('قاعدة منتجاتك فارغة');
  const rows = ['code,name,brand,category,price,stock,min', ...codes.map((c) => [c, db[c].name, db[c].brand, db[c].cat, db[c].price ?? '', db[c].stock ?? '', db[c].min ?? ''].map(csvCell).join(','))];
  downloadText('my-products.csv', rows.join('\n'));
};

/* ---------- PWA: التثبيت + العمل دون اتصال ---------- */
let deferredInstall = null;
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; el.btnInstall.hidden = false; });
window.addEventListener('appinstalled', () => { el.btnInstall.hidden = true; deferredInstall = null; toast('تم تثبيت التطبيق'); });
if (isIos && !standalone) el.btnInstall.hidden = false;
el.btnInstall.onclick = async () => {
  if (deferredInstall) { deferredInstall.prompt(); await deferredInstall.userChoice.catch(() => {}); deferredInstall = null; el.btnInstall.hidden = true; }
  else toast('في Safari: اضغط «مشاركة» ثم «إضافة إلى الشاشة الرئيسية»');
};
function updateNet() { el.netBadge.hidden = navigator.onLine; }
window.addEventListener('online', () => { updateNet(); toast('عاد الاتصال'); });
window.addEventListener('offline', () => { updateNet(); toast('وضع عدم الاتصال: قاعدة منتجاتك متاحة'); });
updateNet();
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => { /* HTTPS/localhost فقط */ }));
}

state.sound = store.get('bpro.sound', true); el.btnSound.setAttribute('aria-pressed', state.sound);
renderHistory();
initEngine().catch(() => toast('تعذّر تجهيز محرك المسح — تحقق من الاتصال'));
