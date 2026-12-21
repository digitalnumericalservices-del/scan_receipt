"""خادم اختياري: يقدّم الواجهة + يفك الباركود من الصور المرفوعة بمعالجة قوية.

التشغيل:  python server.py   ثم افتح  http://localhost:5000
(localhost يُعتبر اتصالاً آمناً فتعمل الكاميرا بدون HTTPS)
"""
import os

import cv2
import numpy as np
from flask import Flask, jsonify, request, send_from_directory

try:
    from pyzbar import pyzbar
except Exception:  # pyzbar أو مكتبة zbar غير مثبّتة
    pyzbar = None

ROOT = os.path.dirname(os.path.abspath(__file__))
app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = 8 * 1024 * 1024  # 8MB

import receipt as receipt_ocr

STATIC = {"index.html", "app.js", "receipts.js", "pos-core.js", "pos.js", "style.css", "sw.js", "manifest.webmanifest",
          "icon-192.png", "icon-512.png", "icon-maskable-512.png"}
MAX_PIXELS = 40_000_000  # نرفض الصور الضخمة جداً قبل فكّها كاملة (حماية الذاكرة)

FMT = {"EAN13": "ean_13", "EAN8": "ean_8", "UPCA": "upc_a", "UPCE": "upc_e", "CODE128": "code_128",
       "CODE39": "code_39", "CODE93": "code_93", "I25": "itf", "QRCODE": "qr_code", "PDF417": "pdf417"}


def variants(img):
    """نسخ متعددة من الصورة لرفع نسبة النجاح: رمادي، CLAHE، عتبة تكيفية، تكبير."""
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
    yield gray
    yield cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8)).apply(gray)
    yield cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 31, 10)
    h, w = gray.shape
    if max(h, w) < 1200:
        yield cv2.resize(gray, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)


def decode(img):
    if pyzbar:
        for v in variants(img):
            for bc in pyzbar.decode(v):
                return bc.data.decode("utf-8", "replace"), FMT.get(bc.type, bc.type.lower())
    # احتياطي OpenCV (EAN/UPC) إن لم يتوفر pyzbar
    elif hasattr(cv2, "barcode_BarcodeDetector"):
        det = cv2.barcode_BarcodeDetector()
        for v in variants(img):
            res = det.detectAndDecodeWithType(v)
            ok, infos, types = res[0], res[1], res[2]
            if ok and infos and infos[0]:
                return infos[0], types[0].lower().replace("-", "_") if types else ""
    return None, None


@app.post("/api/decode")
def api_decode():
    f = request.files.get("image")
    if not f:
        return jsonify(success=False, error="no image"), 400
    img = cv2.imdecode(np.frombuffer(f.read(), np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return jsonify(success=False, error="bad image"), 400
    data, fmt = decode(img)
    return jsonify(success=bool(data), data=data, format=fmt)


@app.get("/api/health")
def api_health():
    return jsonify(ok=True, barcode=bool(pyzbar or hasattr(cv2, "barcode_BarcodeDetector")), receipt_ocr=receipt_ocr.ocr_available())


@app.post("/api/receipt")
def api_receipt():
    """يستقبل صورة فاتورة ويعيد البنود/الإجمالي. لا يحفظ الصورة على القرص."""
    f = request.files.get("image")
    if not f:
        return jsonify(success=False, error="لم تُرسل صورة"), 400
    raw = np.frombuffer(f.read(), np.uint8)
    # نقرأ الأبعاد من الترويسة أولاً دون فك الصورة كاملة
    probe = cv2.imdecode(raw, cv2.IMREAD_REDUCED_GRAYSCALE_8)
    if probe is None:
        return jsonify(success=False, error="ملف الصورة غير صالح"), 400
    if probe.shape[0] * probe.shape[1] * 64 > MAX_PIXELS:
        return jsonify(success=False, error="الصورة كبيرة جداً، صغّرها وأعد المحاولة"), 413
    img = cv2.imdecode(raw, cv2.IMREAD_COLOR)
    if img is None:
        return jsonify(success=False, error="ملف الصورة غير صالح"), 400
    try:
        result = receipt_ocr.scan_receipt_image(img)
    except RuntimeError as e:
        if str(e) == "OCR_UNAVAILABLE":
            return jsonify(success=False, error="Tesseract غير مثبّت على الخادم (pip install pytesseract + برنامج tesseract-ocr)"), 503
        raise
    except Exception:
        app.logger.exception("receipt OCR failed")
        return jsonify(success=False, error="فشلت قراءة الفاتورة، جرّب صورة أوضح"), 500
    return jsonify(success=True, **result)


@app.get("/")
def index():
    return send_from_directory(ROOT, "index.html")


@app.get("/<path:name>")
def static_files(name):
    if name not in STATIC:
        return ("Not found", 404)
    resp = send_from_directory(ROOT, name)
    if name == "sw.js":
        resp.headers["Cache-Control"] = "no-cache"            # يضمن تحديث الـ Service Worker
        resp.headers["Service-Worker-Allowed"] = "/"
    return resp


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=False)
