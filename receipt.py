"""قراءة فواتير التسوق: معالجة الصورة (OpenCV) + OCR (Tesseract) + استخراج البنود.

الدوال parse_receipt/normalize_digits نقية (نص ← بيانات) فيسهل اختبارها دون صور.
"""
from __future__ import annotations

import re
from datetime import date

import cv2
import numpy as np

try:
    import pytesseract
except Exception:  # المكتبة غير مثبّتة
    pytesseract = None

MAX_SIDE = 3200          # نصغّر الصور الضخمة حمايةً للذاكرة
TARGET_WIDTH = 1500      # نكبّر الصور الصغيرة: Tesseract يقرأ أفضل عند ~300dpi
OCR_TIMEOUT = 40

# ---------------------------------------------------------------- الأرقام والنص
_AR_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹٫٬", "01234567890123456789.,")


def normalize_digits(text: str) -> str:
    """الأرقام العربية/الفارسية ← لاتينية، وفاصلة عربية ← عادية."""
    return text.translate(_AR_DIGITS)


# سعر بخانتين عشريتين في نهاية السطر، مع رمز عملة اختياري: 12.50 | 1 250,00 | 12,50 DH | 12.50 د.م | $12.50
_PRICE_END = re.compile(
    r"(?P<price>-?\d{1,3}(?:[.,\s]\d{3})*[.,]\d{2}|-?\d+[.,]\d{2})"
    r"\s*(?:[A-Za-z]{1,3}\.?|د\.?\s?م\.?|درهم|[$€£])?\s*$"
)
_PRICE_ANY = re.compile(r"-?\d{1,3}(?:[.,\s]\d{3})*[.,]\d{2}|-?\d+[.,]\d{2}")

# كلمات صفوف الملخص (ليست بنوداً)
_SKIP = re.compile(
    r"\b(sub\s?-?total|total|tax|vat|tva|change|cash|card|visa|balance|rendu|esp[eè]ces?|montant|ttc|ht|"
    r"amount|due|discount|remise|paid|tendered)\b|"
    r"المجموع|الإجمالي|الاجمالي|الضريبة|المبلغ|نقد|نقدا|نقداً|الباقي|المتبقي|بطاقة|خصم|المدفوع",
    re.IGNORECASE,
)
_TOTAL = re.compile(
    r"\b(grand\s*total|total|amount\s*due|[àa]\s*payer|net\s*[àa]\s*payer|ttc)\b|"
    r"المجموع(?!\s*الفرعي)|الإجمالي|الاجمالي|المبلغ\s*الإجمالي|المبلغ\s*المستحق",
    re.IGNORECASE,
)
_SUBTOTAL = re.compile(r"\bsub\s?-?total\b|المجموع\s*الفرعي|total\s*ht|\bht\b", re.IGNORECASE)
_TAX = re.compile(r"\b(tax|vat|tva)\b|الضريبة", re.IGNORECASE)
_NOT_SHOP = re.compile(r"receipt|invoice|facture|ticket|tel|t[ée]l|www\.|http|@|فاتورة|إيصال|هاتف", re.IGNORECASE)

_CURRENCY = [
    (re.compile(r"\bMAD\b|\bDH\b|\bDHS\b|د\.?\s?م|درهم", re.IGNORECASE), "MAD"),
    (re.compile(r"€|\bEUR\b", re.IGNORECASE), "EUR"),
    (re.compile(r"\$|\bUSD\b", re.IGNORECASE), "USD"),
    (re.compile(r"£|\bGBP\b", re.IGNORECASE), "GBP"),
    (re.compile(r"\bSAR\b|ريال", re.IGNORECASE), "SAR"),
]


def _to_price(s: str) -> float:
    """'1 250,00' ← 1250.0 : نحذف كل ما ليس رقماً ونضع الفاصلة قبل آخر خانتين."""
    neg = s.strip().startswith("-")
    digits = re.sub(r"\D", "", s)
    if len(digits) < 3:
        digits = digits.rjust(3, "0")
    v = int(digits) / 100
    return -v if neg else v


def _clean_name(s: str) -> str:
    s = re.sub(r"[|_~=]+", " ", s)
    s = re.sub(r"^[\s\-*#.:;,!?\\/'\"`^°]+|[\s\-*#.:;,!?\\/'\"`^°]+$", "", s)
    return re.sub(r"\s{2,}", " ", s).strip()[:120]


# ---------------------------------------------------------------- استخراج الحقول
def extract_date(text: str) -> str | None:
    """يعيد YYYY-MM-DD، أو None إن لم يوجد (لا نخترع تاريخاً)."""
    for m in re.finditer(r"\b(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})\b", text):
        y, mo, d = map(int, m.groups())
        if _valid(y, mo, d):
            return f"{y:04d}-{mo:02d}-{d:02d}"
    for m in re.finditer(r"\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4}|\d{2})\b", text):
        d, mo, y = map(int, m.groups())
        y = y + 2000 if y < 100 else y
        if _valid(y, mo, d):
            return f"{y:04d}-{mo:02d}-{d:02d}"
    return None


def _valid(y: int, mo: int, d: int) -> bool:
    try:
        date(y, mo, d)
        return 2000 <= y <= date.today().year + 1
    except ValueError:
        return False


def extract_shop(lines: list[str]) -> str:
    for ln in lines[:8]:
        letters = len(re.findall(r"[^\W\d_]", ln))
        if letters >= 3 and not _NOT_SHOP.search(ln) and not extract_date(ln) and not _PRICE_END.search(ln):
            return _clean_name(ln)[:80]
    return ""


def extract_currency(text: str) -> str:
    for rx, code in _CURRENCY:
        if rx.search(text):
            return code
    return ""


def _parse_item(line: str):
    m = _PRICE_END.search(line)
    if not m:
        return None
    price = _to_price(m.group("price"))
    desc = line[: m.start()].strip()
    if not desc or price == 0:
        return None
    qty, unit = 1.0, None
    # "2 x 3.50" : كمية × سعر وحدة. نقبلها فقط إذا طابق الضرب السعر (تحقق ذاتي ضد أخطاء OCR)
    mq = re.search(r"(\d+(?:[.,]\d+)?)\s*[xX×*]\s*(\d{1,3}(?:[.,]\d{3})*[.,]\d{2}|\d+[.,]\d{2})\s*$", desc)
    if mq:
        q = float(mq.group(1).replace(",", "."))
        u = _to_price(mq.group(2))
        if abs(q * u - price) <= 0.02 + 0.005 * price:
            qty, unit = q, u
            desc = desc[: mq.start()].strip()
    else:
        # "2 x اسم المنتج" في بداية السطر = كمية صريحة. أما "x12" في النهاية فغالباً حجم عبوة (بيض x12) فيبقى في الاسم.
        mq = re.search(r"^(\d{1,3})\s*[xX×*]\s+", desc)
        if mq:
            qty = float(mq.group(1))
            desc = desc[mq.end():].strip()
    desc = _clean_name(desc)
    if len(re.findall(r"[^\W\d_]", desc)) < 2:      # وصف بلا حروف = ضجيج OCR
        return None
    qty = qty if 0 < qty <= 999 else 1.0
    if unit is None:
        unit = round(price / qty, 2) if qty else price
    return {"name": desc, "qty": int(qty) if qty == int(qty) else qty, "unit_price": round(unit, 2), "price": round(price, 2)}


def parse_receipt(raw_text: str) -> dict:
    text = normalize_digits(raw_text or "")
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]

    items, subtotal, tax, total = [], None, None, None
    for ln in lines:
        pm = _PRICE_END.search(ln)
        if _SUBTOTAL.search(ln) and pm:
            subtotal = _to_price(pm.group("price"))
        elif _TAX.search(ln) and pm:
            tax = _to_price(pm.group("price"))
        elif _TOTAL.search(ln) and pm:
            total = _to_price(pm.group("price"))        # الأخير غالباً هو الإجمالي النهائي
        elif _SKIP.search(ln):
            continue
        else:
            it = _parse_item(ln)
            if it:
                items.append(it)

    items_sum = round(sum(i["price"] for i in items), 2)
    warnings = []
    if total is None:
        total = round(items_sum + (tax or 0), 2) if items else None
        if items:
            warnings.append("لم يُعثر على الإجمالي في الفاتورة؛ حُسب من البنود")
    elif items:
        # الضريبة قد تكون مضافة (البنود + الضريبة = الإجمالي) أو مشمولة (TTC): نقبل أي تركيبة معقولة
        base = subtotal if subtotal is not None else items_sum
        candidates = {items_sum, base, round(items_sum + (tax or 0), 2), round(base + (tax or 0), 2)}
        tol = max(0.05, 0.01 * total)
        if all(abs(total - c) > tol for c in candidates):
            warnings.append(f"مجموع البنود ({items_sum:.2f}) لا يطابق الإجمالي ({total:.2f}): راجع البنود المفقودة أو الخاطئة")
    if not items:
        warnings.append("لم تُكتشف بنود: جرّب صورة أوضح أو أضف البنود يدوياً")

    return {
        "shop": extract_shop(lines), "date": extract_date(text), "currency": extract_currency(text),
        "items": items, "items_sum": items_sum, "subtotal": subtotal, "tax": tax, "total": total,
        "warnings": warnings, "raw_text": raw_text.strip(),
    }


# ---------------------------------------------------------------- الصورة و OCR
def ocr_available() -> bool:
    if pytesseract is None:
        return False
    try:
        pytesseract.get_tesseract_version()
        return True
    except Exception:
        return False


def _langs() -> str:
    try:
        have = set(pytesseract.get_languages(config=""))
    except Exception:
        return "eng"
    want = [l for l in ("ara", "fra", "eng") if l in have]
    return "+".join(want) or "eng"


def _fit(img: np.ndarray) -> np.ndarray:
    h, w = img.shape[:2]
    s = 1.0
    if max(h, w) > MAX_SIDE:
        s = MAX_SIDE / max(h, w)
    elif w < TARGET_WIDTH:
        s = TARGET_WIDTH / w
    if s != 1.0:
        img = cv2.resize(img, None, fx=s, fy=s, interpolation=cv2.INTER_AREA if s < 1 else cv2.INTER_CUBIC)
    return img


def _deskew(bw: np.ndarray, gray: np.ndarray) -> np.ndarray:
    """تعديل ميل النص (±15°) بالاعتماد على أقل مستطيل يحيط بالبكسلات الداكنة."""
    ys, xs = np.where(bw == 0)
    if len(xs) < 500:
        return gray
    pts = np.column_stack([xs, ys]).astype(np.float32)
    angle = cv2.minAreaRect(pts)[-1]
    angle = angle - 90 if angle > 45 else angle
    if abs(angle) < 0.3 or abs(angle) > 15:
        return gray
    h, w = gray.shape
    M = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
    return cv2.warpAffine(gray, M, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)


def preprocess_variants(img: np.ndarray):
    img = _fit(img)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
    gray = cv2.fastNlMeansDenoising(gray, None, 12, 7, 21)
    _, otsu = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    gray = _deskew(otsu, gray)
    yield "adaptive", cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 35, 15)
    yield "otsu", cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)[1]


def scan_receipt_image(img: np.ndarray) -> dict:
    """يجرّب معالجتين ويُبقي الأفضل (الأكثر بنوداً ثم الأطول نصاً)."""
    if not ocr_available():
        raise RuntimeError("OCR_UNAVAILABLE")
    lang = _langs()
    best = None
    for name, proc in preprocess_variants(img):
        text = pytesseract.image_to_string(proc, lang=lang, config="--oem 1 --psm 6", timeout=OCR_TIMEOUT)
        res = parse_receipt(text)
        score = (len(res["items"]), len(text))
        if best is None or score > best[0]:
            best = (score, res, name)
        if len(res["items"]) >= 3 and res["total"] is not None:
            break                                              # نتيجة جيدة: لا حاجة للتمريرة الثانية
    result = best[1]
    result["ocr"] = {"lang": lang, "variant": best[2]}
    return result
