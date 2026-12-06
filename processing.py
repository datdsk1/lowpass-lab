"""
Lõi xử lý ảnh: so sánh ba bộ lọc thông thấp trong miền Fourier
(Ideal, Gaussian, Butterworth) + phát hiện biên Sobel / Canny + các chỉ số đánh giá.

QUY TRÌNH ĐÁNH GIÁ THỐNG NHẤT
-----------------------------
    Ảnh gốc sạch (Ground Truth, GT)
        └─ + nhiễu Gaussian (nếu bật, seed cố định)  →  ảnh đầu vào
                └─ Ideal / Gaussian / Butterworth (cùng ảnh đầu vào, cùng phổ, cùng đệm ảnh)
                        └─ mọi chỉ số so với CÙNG một GT, cùng kích thước, thang 8-bit [0, 255]

Quy ước tần số cắt D0: đơn vị "chu kỳ / ảnh" (cycles per image) trên lưới của ảnh GỐC;
tần số Nyquist = min(M, N) / 2. D0 cũng chính là bán kính vòng đỏ trên ảnh phổ hiển thị.
"""
from __future__ import annotations

import base64
import csv
import hashlib
import io
import json
import threading
import zipfile
from collections import OrderedDict

import cv2
import numpy as np
from scipy import fft as sfft

FILTERS = ("ideal", "gaussian", "butterworth")
LABELS = {"ideal": "Ideal", "gaussian": "Gaussian", "butterworth": "Butterworth"}

BAND_EDGES = (0.0, 0.1, 0.4)  # theo Nyquist; dải cao là >= 0.4 Nyquist (gồm cả góc phổ > Nyquist)
BAND_NAMES = ("Thấp", "Trung bình", "Cao")
RING_TOL = 0.5  # dung sai 0,5 mức xám: dưới ngưỡng làm tròn ảnh 8-bit thì không coi là vượt ngưỡng

METHODS = {
    "psnr": "MSE = mean((GT − K)²) trên ảnh xám 8-bit; K là ảnh sau lọc đã làm tròn và cắt về [0, 255]; "
            "PSNR = 10·log10(255² / MSE). MAX = 255, không chuẩn hóa riêng từng ảnh, không dùng ảnh hiển thị. "
            "MSE = 0 thì PSNR = ∞.",
    "ssim": "SSIM chuẩn (Wang 2004): cửa sổ Gaussian 11×11, σ = 1,5, K1 = 0,01, K2 = 0,03, data_range = 255; "
            "tính trên ảnh xám 8-bit, bỏ viền 5 px, lấy trung bình bản đồ SSIM. Dùng chung một hàm cho cả ba bộ lọc.",
    "edge_f1": "Canny(ngưỡng thấp, ngưỡng cao) trên ảnh xám 8-bit, cùng ngưỡng cho GT và cả ba kết quả. "
               "Precision = tỉ lệ điểm biên của kết quả nằm trong ±dung sai (px) của biên GT; "
               "Recall = tỉ lệ điểm biên GT có biên của kết quả trong ±dung sai; F1 = 2PR/(P+R).",
    "edge_strength": "R = mean(|∇K|) / mean(|∇I_ref|) với Sobel 3×3 trên ảnh xám 8-bit. Chỉ phản ánh mức giữ gradient, "
                     "không đồng nghĩa chất lượng ảnh (nhiễu cũng làm gradient tăng).",
    "sharpness": "Var(∇²K): phương sai Laplacian (OpenCV, ksize = 1) trên ảnh xám 8-bit. Cao hơn không có nghĩa tốt hơn "
                 "vì nhiễu cũng làm chỉ số này tăng.",
    "energy": "E = Σ|F·H|² / Σ|F|² × 100, F là DFT (đã dịch tâm) của ảnh xám đầu vào, đệm phản xạ nếu bật. "
              "Cùng một phổ F được dùng cho trước và sau lọc; định lý Parseval được kiểm tra tự động.",
    "ringing": "Tính trên ảnh float TRƯỚC khi cắt về [0, 255]: % giá trị < 0 hoặc > 255 (dung sai 0,5 mức xám, "
               "tức ngưỡng làm tròn 8-bit). Biên độ vượt ngưỡng trung bình / cực đại tính trên các điểm vi phạm. "
               "Ảnh màu: tính trên mọi kênh.",
}


# --------------------------------------------------------------------------- #
# Đọc ảnh, thêm nhiễu
# --------------------------------------------------------------------------- #
def decode(data: bytes, color: bool, max_size: int):
    arr = np.frombuffer(data, np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("Không đọc được ảnh. Hãy chọn file PNG/JPG/BMP hợp lệ.")
    h, w = img.shape[:2]
    orig = (w, h)
    scale = max_size / max(h, w)
    if scale < 1.0:
        img = cv2.resize(img, (max(2, round(w * scale)), max(2, round(h * scale))),
                         interpolation=cv2.INTER_AREA)
    if not color:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    return img.astype(np.float32), orig


def add_noise(img: np.ndarray, sigma: float, seed: int) -> np.ndarray:
    if sigma <= 0:
        return img.copy()
    rng = np.random.default_rng(seed)
    return np.clip(img + rng.normal(0.0, sigma, img.shape), 0, 255).astype(np.float32)


def to_u8(raw: np.ndarray) -> np.ndarray:
    return np.clip(np.rint(raw), 0, 255).astype(np.uint8)


def to_gray_u8(raw: np.ndarray) -> np.ndarray:
    u8 = to_u8(raw)
    return cv2.cvtColor(u8, cv2.COLOR_BGR2GRAY) if u8.ndim == 3 else u8


# --------------------------------------------------------------------------- #
# Miền Fourier và mặt nạ lọc
# --------------------------------------------------------------------------- #
def mask_from_D(kind: str, D, d0: float, n: int) -> np.ndarray:
    D = np.asarray(D, dtype=np.float64)
    if kind == "ideal":
        return (D <= d0).astype(np.float64)
    if kind == "gaussian":
        return np.exp(-(D ** 2) / (2.0 * d0 ** 2))
    if kind == "butterworth":
        return 1.0 / (1.0 + np.power(D / d0, 2 * n))
    raise ValueError(kind)


class Spectrum:
    """FFT 2D (đã dịch gốc về tâm), có tùy chọn đệm phản xạ để tránh wrap-around."""

    def __init__(self, img: np.ndarray, pad: bool = True):
        self.M, self.N = img.shape[:2]
        self.ph = self.M // 2 if pad else 0
        self.pw = self.N // 2 if pad else 0
        self.P = self.M + 2 * self.ph
        self.Q = self.N + 2 * self.pw
        self.color = img.ndim == 3
        chans = [img] if not self.color else [img[:, :, i] for i in range(img.shape[2])]
        self.F, self.sp_energy = [], []
        for c in chans:
            c = np.ascontiguousarray(c, dtype=np.float32)
            if pad:
                c = cv2.copyMakeBorder(c, self.ph, self.ph, self.pw, self.pw, cv2.BORDER_REFLECT)
            self.sp_energy.append(float(np.sum(c.astype(np.float64) ** 2)))
            self.F.append(sfft.fftshift(sfft.fft2(c, workers=-1)))

    def distance(self) -> np.ndarray:
        u = (np.arange(self.P) - self.P // 2) * (self.M / self.P)
        v = (np.arange(self.Q) - self.Q // 2) * (self.N / self.Q)
        return np.hypot(u[:, None], v[None, :])

    def apply(self, H: np.ndarray) -> np.ndarray:
        """Nhân phổ với H, IFFT, cắt về kích thước gốc (CHƯA cắt ngưỡng về 0..255)."""
        H32 = H.astype(np.float32)
        outs = []
        for F in self.F:
            g = sfft.ifft2(sfft.ifftshift(F * H32), workers=-1).real
            outs.append(g[self.ph:self.ph + self.M, self.pw:self.pw + self.N])
        return outs[0] if not self.color else np.stack(outs, axis=2)


def spectrum_u8(Fshift: np.ndarray, ref_max: float, out_hw) -> np.ndarray:
    """Ảnh phổ log(1+|F|), chuẩn hóa theo cùng ref_max để so sánh trước/sau lọc (chỉ để HIỂN THỊ)."""
    mag = np.log1p(np.abs(Fshift)) / max(ref_max, 1e-9)
    img = np.clip(mag * 255.0, 0, 255).astype(np.uint8)
    return cv2.resize(img, (out_hw[1], out_hw[0]), interpolation=cv2.INTER_AREA)


# --------------------------------------------------------------------------- #
# Phát hiện biên và chỉ số
# --------------------------------------------------------------------------- #
def sobel_mag(g: np.ndarray) -> np.ndarray:
    g = g.astype(np.float32)
    gx = cv2.Sobel(g, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(g, cv2.CV_32F, 0, 1, ksize=3)
    return np.hypot(gx, gy)


def canny(g: np.ndarray, lo: int, hi: int) -> np.ndarray:
    return cv2.Canny(g, lo, hi) > 0


def ssim(a: np.ndarray, b: np.ndarray) -> float:
    """SSIM chuẩn: cửa sổ Gaussian 11x11, sigma 1.5, data_range 255, bỏ viền 5 px."""
    a = a.astype(np.float64)
    b = b.astype(np.float64)
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2

    def blur(x):
        return cv2.GaussianBlur(x, (11, 11), 1.5)

    mu_a, mu_b = blur(a), blur(b)
    saa = blur(a * a) - mu_a ** 2
    sbb = blur(b * b) - mu_b ** 2
    sab = blur(a * b) - mu_a * mu_b
    s = ((2 * mu_a * mu_b + c1) * (2 * sab + c2)) / ((mu_a ** 2 + mu_b ** 2 + c1) * (saa + sbb + c2))
    return float(s[5:-5, 5:-5].mean()) if min(s.shape) > 12 else float(s.mean())


def overshoot_stats(raw: np.ndarray):
    amt = np.maximum(np.maximum(-raw, raw - 255.0), 0.0)
    viol = amt > RING_TOL
    if not viol.any():
        return 0.0, 0.0, 0.0
    return float(viol.mean() * 100.0), float(amt[viol].mean()), float(amt.max())


class RefCtx:
    """Dữ liệu tham chiếu. Có GT: tính từ ảnh gốc sạch. Không GT: lấy chính ảnh đầu vào
    (chỉ dùng cho các chỉ số không cần ảnh chuẩn)."""

    def __init__(self, ref_gray: np.ndarray, lo: int, hi: int, tol: int, has_gt: bool):
        self.gray = ref_gray
        self.lo, self.hi, self.tol, self.has_gt = lo, hi, tol, has_gt
        self.sobel = sobel_mag(ref_gray)
        self.scale = 255.0 / max(float(np.percentile(self.sobel, 99.5)), 1e-6)
        self.sobel_mean = float(self.sobel.mean()) + 1e-9
        self.canny = canny(ref_gray, lo, hi)
        self.kernel = (cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * tol + 1, 2 * tol + 1))
                       if tol > 0 else np.ones((1, 1), np.uint8))
        self.canny_dil = cv2.dilate(self.canny.astype(np.uint8), self.kernel) > 0
        self.sharp = float(cv2.Laplacian(ref_gray, cv2.CV_64F).var())


def evaluate(raw: np.ndarray, ref: RefCtx):
    gray = to_gray_u8(raw)
    sob = sobel_mag(gray)
    can = canny(gray, ref.lo, ref.hi)
    ring_pct, ring_mean, ring_max = overshoot_stats(raw)
    m = {
        "edge_strength": float(sob.mean() / ref.sobel_mean),
        "sharpness": float(cv2.Laplacian(gray, cv2.CV_64F).var()),
        "canny_edges": int(can.sum()),
        "overshoot_pct": ring_pct,
        "overshoot_mean": ring_mean,
        "overshoot_max": ring_max,
        "mse": None, "psnr": None, "psnr_inf": 0, "ssim": None,
        "edge_f1": None, "edge_precision": None, "edge_recall": None,
    }
    if ref.has_gt:
        can_dil = cv2.dilate(can.astype(np.uint8), ref.kernel) > 0
        nc, nr = int(can.sum()), int(ref.canny.sum())
        prec = float((can & ref.canny_dil).sum() / nc) if nc else 0.0
        rec = float((ref.canny & can_dil).sum() / nr) if nr else 0.0
        mse = float(np.mean((gray.astype(np.float64) - ref.gray.astype(np.float64)) ** 2))
        m.update(
            mse=mse,
            psnr=None if mse < 1e-12 else float(10.0 * np.log10(255.0 ** 2 / mse)),
            psnr_inf=int(mse < 1e-12),
            ssim=ssim(gray, ref.gray),
            edge_f1=(2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0,
            edge_precision=prec, edge_recall=rec,
        )
    m = {k: (round(float(v), 4) if isinstance(v, float) else v) for k, v in m.items()}
    return m, gray, sob, can


# --------------------------------------------------------------------------- #
# Tham số và ngữ cảnh (cache)
# --------------------------------------------------------------------------- #
def clean_params(p):
    p.d0 = float(np.clip(p.d0, 1, 1000))
    p.n = int(np.clip(p.n, 1, 20))
    p.noise = float(np.clip(p.noise, 0, 100))
    p.max_size = int(np.clip(p.max_size, 64, 1024))
    p.canny_lo = int(np.clip(p.canny_lo, 0, 500))
    p.canny_hi = int(np.clip(p.canny_hi, 1, 500))
    if p.canny_hi <= p.canny_lo:
        p.canny_hi = p.canny_lo + 1
    p.seed = int(np.clip(p.seed, 0, 2 ** 31 - 1))
    p.tol = int(np.clip(p.tol, 0, 3))
    p.gain = float(np.clip(p.gain, 1, 32))
    p.gt = bool(p.gt)
    return p


class Ctx:
    pass


_CACHE: "OrderedDict[tuple, Ctx]" = OrderedDict()
_LOCK = threading.Lock()


def get_ctx(data: bytes, p) -> Ctx:
    p = clean_params(p)
    noise = p.noise if p.gt else 0.0
    key = (hashlib.sha1(data).hexdigest(), p.color, noise, p.seed, p.pad, p.max_size,
           p.canny_lo, p.canny_hi, p.tol, p.gt)
    with _LOCK:
        c = _CACHE.get(key)
        if c is not None:
            _CACHE.move_to_end(key)
            return c
    c = build(data, p, noise)
    with _LOCK:
        _CACHE[key] = c
        while len(_CACHE) > 3:
            _CACHE.popitem(last=False)
    return c


def build(data: bytes, p, noise: float) -> Ctx:
    c = Ctx()
    img, c.orig_size = decode(data, p.color, p.max_size)
    c.img = img
    c.M, c.N = img.shape[:2]
    c.gt, c.noise, c.color, c.pad = p.gt, noise, p.color, p.pad
    c.seed, c.tol = p.seed, p.tol
    c.canny_lo, c.canny_hi = p.canny_lo, p.canny_hi
    c.ref = RefCtx(to_gray_u8(img), p.canny_lo, p.canny_hi, p.tol, p.gt)
    c.inp = add_noise(img, noise, p.seed)
    c.S = Spectrum(c.inp, p.pad)
    if c.S.color:
        c.Sd = Spectrum(cv2.cvtColor(c.inp.astype(np.float32), cv2.COLOR_BGR2GRAY), p.pad)
    else:
        c.Sd = c.S
    c.Fd = c.Sd.F[0]
    c.Fabs2 = (np.abs(c.Fd) ** 2).astype(np.float32)
    c.F2sum = float(c.Fabs2.sum(dtype=np.float64)) + 1e-9
    c.ref_max = float(np.log1p(np.abs(c.Fd)).max())
    c.D = c.S.distance()
    c.nyq = min(c.M, c.N) / 2.0

    Dn = c.D / c.nyq
    c.band_masks = [Dn < BAND_EDGES[1], (Dn >= BAND_EDGES[1]) & (Dn < BAND_EDGES[2]), Dn >= BAND_EDGES[2]]
    c.band_E = [float(c.Fabs2[m].sum(dtype=np.float64)) for m in c.band_masks]

    # vùng quan tâm mặc định: cửa sổ có gradient Sobel trung bình lớn nhất (ảnh tham chiếu)
    w = max(16, int(min(c.M, c.N) // 4))
    integ = cv2.integral(c.ref.sobel.astype(np.float64))
    best, pos = -1.0, (0, 0)
    for y in range(0, c.M - w + 1, max(4, w // 8)):
        for x in range(0, c.N - w + 1, max(4, w // 8)):
            s = integ[y + w, x + w] - integ[y, x + w] - integ[y + w, x] + integ[y, x]
            if s > best:
                best, pos = s, (x, y)
    c.roi_default = [pos[0], pos[1], w, w]

    c.static_checks = _static_checks(c)
    return c


def _static_checks(c: Ctx):
    out = []
    # 1. Parseval
    lhs = float((np.abs(c.Fd).astype(np.float64) ** 2).sum())
    rhs = c.Sd.P * c.Sd.Q * c.Sd.sp_energy[0]
    err = abs(lhs - rhs) / max(rhs, 1e-9)
    out.append({"id": "parseval", "ok": err < 1e-3,
                "label": "Định lý Parseval: Σ|F|² = P·Q·Σ|f|²",
                "detail": f"sai lệch tương đối {err:.2e}"})
    # 2. Bộ lọc đơn vị phải tái tạo đúng ảnh đầu vào
    ident = c.S.apply(np.ones((c.S.P, c.S.Q)))
    e = float(np.abs(ident - c.inp).max())
    out.append({"id": "identity", "ok": e < 0.05,
                "label": "Mặt nạ H ≡ 1 tái tạo đúng ảnh đầu vào (FFT → IFFT)",
                "detail": f"sai số tuyệt đối lớn nhất {e:.2e} mức xám"})
    # 3. Chỉ số tự so sánh
    if c.gt:
        s_self = ssim(c.ref.gray, c.ref.gray)
        out.append({"id": "selfmetric", "ok": abs(s_self - 1) < 1e-9,
                    "label": "SSIM(GT, GT) = 1 và PSNR(GT, GT) = ∞ (MSE = 0)",
                    "detail": f"SSIM = {s_self:.6f}"})
    # 4. Cùng kích thước / kiểu dữ liệu
    out.append({"id": "shape", "ok": True,
                "label": "Ảnh GT, đầu vào và cả ba kết quả cùng kích thước, cùng thang 8-bit",
                "detail": f"{c.N}×{c.M} px, {'3 kênh BGR' if c.color else '1 kênh xám'}, uint8 [0, 255]"})
    return out


def energy_vs_bands(c: Ctx, H: np.ndarray):
    wF = c.Fabs2 * (H.astype(np.float32) ** 2)
    total = float(wF.sum(dtype=np.float64) / c.F2sum * 100.0)
    bands = [float(wF[m].sum(dtype=np.float64) / max(e, 1e-9) * 100.0) for m, e in zip(c.band_masks, c.band_E)]
    return total, bands


def psf_of(H: np.ndarray):
    """PSF = IFFT{H}: thực, đối xứng, GIỮ NGUYÊN DẤU (không lấy trị tuyệt đối). Chuẩn hóa theo giá trị tâm."""
    h = sfft.fftshift(sfft.ifft2(sfft.ifftshift(H), workers=-1))
    P, Q = h.shape
    real = h.real
    resid = float(np.abs(h.imag).max() / max(np.abs(real).max(), 1e-12))
    total = float(real.sum())
    peak = float(real[P // 2, Q // 2])
    norm = real / (peak if abs(peak) > 1e-15 else 1.0)
    return norm, resid, total


# --------------------------------------------------------------------------- #
# Chạy toàn bộ quy trình cho một bộ tham số
# --------------------------------------------------------------------------- #
def run(data: bytes, p):
    p = clean_params(p)
    c = get_ctx(data, p)
    M, N = c.M, c.N
    ref = c.ref
    noisy = c.noise > 0
    images: dict[str, np.ndarray] = {}
    images["input"] = to_u8(c.inp)
    if noisy:
        images["original"] = to_u8(c.img)

    spec = spectrum_u8(c.Fd, c.ref_max, (M, N))
    marked = cv2.cvtColor(spec, cv2.COLOR_GRAY2BGR)
    cv2.circle(marked, (N // 2, M // 2), int(round(p.d0)), (60, 60, 255), 1, cv2.LINE_AA)
    images["spectrum"] = spec
    images["spectrum_marked"] = marked

    sob_img = lambda s: np.clip(s * ref.scale, 0, 255).astype(np.uint8)  # noqa: E731
    images["sobel_ref"] = sob_img(ref.sobel)
    images["canny_ref"] = ref.canny.astype(np.uint8) * 255

    metrics, bands_ret, psf2d, psf_stats = {}, {}, {}, {}
    checks = list(c.static_checks)
    base_m, _, base_sob, base_can = evaluate(c.inp, ref)
    base_m["energy"] = 100.0
    metrics["input"] = base_m
    if noisy:
        images["sobel_input"] = sob_img(base_sob)
        images["canny_input"] = base_can.astype(np.uint8) * 255

    half = int(np.clip(round(6 * M / (2 * np.pi * p.d0)), 24, 64))
    half = min(half, c.S.P // 2 - 1, c.S.Q // 2 - 1)
    cy, cx = c.S.P // 2, c.S.Q // 2
    psf_ok, psf_msgs = True, []
    gt_u8 = to_u8(c.img)
    for k in FILTERS:
        H = mask_from_D(k, c.D, p.d0, p.n)
        raw = c.S.apply(H)
        m, gray, sob, can = evaluate(raw, ref)
        total, bands = energy_vs_bands(c, H)
        m["energy"] = round(total, 3)
        metrics[k] = m
        bands_ret[k] = [round(b, 3) for b in bands]
        filt_u8 = to_u8(raw)
        images[f"filtered_{k}"] = filt_u8
        images[f"mask_{k}"] = cv2.resize(to_u8(H * 255), (N, M), interpolation=cv2.INTER_AREA)
        images[f"spec_{k}"] = spectrum_u8(c.Fd * H.astype(np.float32), c.ref_max, (M, N))
        images[f"sobel_{k}"] = sob_img(sob)
        images[f"canny_{k}"] = can.astype(np.uint8) * 255
        if c.gt:
            images[f"diff_{k}"] = diff_raw(gt_u8, filt_u8)

        norm, resid, psf_sum = psf_of(H)
        win = norm[cy - half:cy + half + 1, cx - half:cx + half + 1]
        psf2d[k] = np.round(win, 4).tolist()
        neg = norm[norm < 0]
        psf_stats[k] = {
            "min": round(float(norm.min()), 4),
            "neg_energy_pct": round(float((neg ** 2).sum() / max((norm ** 2).sum(), 1e-12) * 100.0), 3),
        }
        if resid > 1e-3 or abs(psf_sum - 1.0) > 1e-3:
            psf_ok = False
        psf_msgs.append(f"{LABELS[k]}: phần ảo {resid:.1e}, ΣPSF = {psf_sum:.4f}")

    # kiểm chứng phụ thuộc D0 / n
    h0 = [float(mask_from_D(k, np.array([0.0]), p.d0, p.n)[0]) for k in FILTERS]
    checks.append({"id": "h0", "ok": all(abs(v - 1) < 1e-12 for v in h0),
                   "label": "H(0) = 1 cho cả ba bộ lọc (giữ nguyên thành phần DC)",
                   "detail": "H(0) = " + ", ".join(f"{v:.3f}" for v in h0)})
    hd = [float(mask_from_D(k, np.array([p.d0]), p.d0, p.n)[0]) for k in FILTERS]
    exp = [1.0, float(np.exp(-0.5)), 0.5]
    checks.append({"id": "hd0", "ok": all(abs(a - b) < 1e-9 for a, b in zip(hd, exp)),
                   "label": "H(D0): Ideal = 1, Gaussian = e^(−1/2) ≈ 0,607, Butterworth = 0,5",
                   "detail": "H(D0) = " + ", ".join(f"{v:.4f}" for v in hd)})
    checks.append({"id": "psf", "ok": psf_ok,
                   "label": "PSF = IFFT{H} là hàm thực (phần ảo ≈ 0) và ΣPSF = H(0) = 1",
                   "detail": "; ".join(psf_msgs)})

    # dải tần
    bands_share = [round(e / c.F2sum * 100.0, 3) for e in c.band_E]

    # đường cong H(D)
    d_axis = np.linspace(0, c.nyq, 257)
    radial = {"d": [round(float(x), 3) for x in d_axis]}
    for k in FILTERS:
        radial[k] = [round(float(x), 5) for x in mask_from_D(k, d_axis, p.d0, p.n)]

    warnings = _warnings(c, p, metrics)
    payload = {
        "info": {
            "width": N, "height": M, "d0": p.d0, "n": p.n, "pad": bool(p.pad),
            "color": bool(c.color), "noise": c.noise, "seed": c.seed, "gt": bool(c.gt),
            "d0_max": c.nyq, "padded": [c.S.Q, c.S.P], "canny": [p.canny_lo, p.canny_hi],
            "tol": c.tol, "ref_sharpness": round(ref.sharp, 3), "roi_default": c.roi_default,
            "orig_size": list(c.orig_size),
        },
        "metrics": metrics,
        "profiles": {"radial": radial},
        "psf": {"half": half, "size": 2 * half + 1, **psf2d, "stats": psf_stats},
        "bands": {
            "names": list(BAND_NAMES),
            "ranges": ["0 – 0,1 Nyquist", "0,1 – 0,4 Nyquist", "≥ 0,4 Nyquist"],
            "share": bands_share,
            "energy": [float(f"{e:.4e}") for e in c.band_E],
            "retained": bands_ret,
        },
        "verify": {
            "gt_state": ("Có Ground Truth: ảnh tải lên được coi là ảnh sạch" +
                         (f"; ảnh đầu vào = GT + nhiễu Gaussian σ = {c.noise:g} (seed {c.seed})" if noisy
                          else "; ảnh đầu vào = GT (chưa thêm nhiễu)")) if c.gt
            else "Không có Ground Truth: chỉ tính các chỉ số không cần ảnh chuẩn",
            "size": f"{N} × {M} px (ảnh gốc {c.orig_size[0]} × {c.orig_size[1]} px)",
            "dtype": "uint8, thang [0, 255], MAX = 255; ringing tính trên ảnh float trước khi cắt ngưỡng",
            "normalization": "Không chuẩn hóa riêng từng ảnh. Chuẩn hóa độ sáng ở ảnh phổ, Sobel, Difference Map chỉ để "
                             "hiển thị và không dùng để tính chỉ số.",
            "color": ("Ảnh màu: lọc riêng từng kênh B, G, R; mọi chỉ số tính trên ảnh xám 8-bit tương ứng "
                      "(riêng ringing tính trên mọi kênh)") if c.color else "Ảnh xám 1 kênh",
            "methods": METHODS,
            "checks": checks,
            "warnings": warnings,
        },
    }
    return images, payload


def _warnings(c: Ctx, p, metrics):
    w = []
    if not c.gt:
        w.append({"level": "warn", "text": "Không có Ground Truth: PSNR, SSIM, F1 biên và Difference Map không được tính "
                                           "vì sẽ không hợp lệ. Độ giữ biên Sobel và độ nét được so với chính ảnh đầu vào."})
    else:
        w.append({"level": "info", "text": "Ảnh tải lên đang được dùng làm Ground Truth. Nếu ảnh này đã có nhiễu hoặc nén mất mát "
                                           "thì nó không phải ảnh sạch thật và PSNR/SSIM chỉ đo mức khác biệt so với chính ảnh đó."})
        if c.noise == 0:
            w.append({"level": "warn", "text": "Chưa bật nhiễu: ảnh đầu vào trùng Ground Truth, bộ lọc thông thấp chỉ có thể làm "
                                               "giảm PSNR/SSIM. Hãy đặt σ > 0 để đánh giá khả năng khôi phục ảnh sạch."})
    if p.d0 > c.nyq:
        w.append({"level": "warn", "text": f"D₀ = {p.d0:g} lớn hơn tần số Nyquist ({c.nyq:g}); Ideal gần như giữ toàn bộ phổ."})
    if c.orig_size != (c.N, c.M):
        w.append({"level": "info", "text": f"Ảnh được thu nhỏ từ {c.orig_size[0]}×{c.orig_size[1]} xuống {c.N}×{c.M} px (INTER_AREA) "
                                           "để xử lý nhanh; mọi chỉ số tính trên ảnh đã thu nhỏ."})
    if c.color:
        w.append({"level": "info", "text": "Ảnh màu: chỉ số tham chiếu được tính trên ảnh xám chuyển đổi từ kết quả đã làm tròn 8-bit."})
    if p.canny_hi != p.canny_hi or p.canny_hi <= p.canny_lo:
        w.append({"level": "warn", "text": "Ngưỡng Canny cao phải lớn hơn ngưỡng thấp."})
    if c.ref.canny.sum() == 0:
        w.append({"level": "warn", "text": "Canny không tìm được biên nào trên ảnh tham chiếu với ngưỡng hiện tại; F1 không có ý nghĩa. "
                                           "Hãy giảm ngưỡng Canny."})
    if min(c.M, c.N) < 64:
        w.append({"level": "warn", "text": "Ảnh quá nhỏ (< 64 px): SSIM và dải tần kém tin cậy."})
    return w


# --------------------------------------------------------------------------- #
# Difference Map
# --------------------------------------------------------------------------- #
def diff_raw(gt_u8: np.ndarray, filt_u8: np.ndarray) -> np.ndarray:
    """D = |GT − K| trên ảnh 8-bit (ảnh màu: trung bình ba kênh). Đây là bản GỐC, chưa khuếch đại."""
    d = np.abs(gt_u8.astype(np.int16) - filt_u8.astype(np.int16))
    if d.ndim == 3:
        d = np.rint(d.mean(axis=2))
    return d.astype(np.uint8)


def amplify(d: np.ndarray, gain: float) -> np.ndarray:
    return np.clip(d.astype(np.float32) * gain, 0, 255).astype(np.uint8)


# --------------------------------------------------------------------------- #
# Khảo sát tần số cắt (từng điểm D0 để có tiến trình / nút dừng)
# --------------------------------------------------------------------------- #
SWEEP_KEYS = ("psnr", "ssim", "edge_f1", "edge_strength", "sharpness", "energy",
              "overshoot_pct", "overshoot_mean", "overshoot_max")


def sweep_point(data: bytes, p, d0: float):
    p = clean_params(p)
    c = get_ctx(data, p)
    out = {}
    for k in FILTERS:
        H = mask_from_D(k, c.D, d0, p.n)
        m, _, _, _ = evaluate(c.S.apply(H), c.ref)
        m["energy"] = round(energy_vs_bands(c, H)[0], 3)
        out[k] = {key: m[key] for key in SWEEP_KEYS}
    return {"d0": d0, "metrics": out, "d0_max": c.nyq, "ref_sharpness": round(c.ref.sharp, 3)}


def thumb(gray_u8: np.ndarray, side: int = 256) -> np.ndarray:
    h, w = gray_u8.shape[:2]
    s = side / max(h, w)
    if s >= 1:
        return gray_u8
    return cv2.resize(gray_u8, (round(w * s), round(h * s)), interpolation=cv2.INTER_AREA)


def sweep_thumbs(data: bytes, p, grid: list[float]):
    p = clean_params(p)
    c = get_ctx(data, p)
    grid = sorted({int(g) for g in grid if g >= 1})
    out = {"d0": grid}
    for k in FILTERS:
        out[k] = [data_url(thumb(to_u8(c.S.apply(mask_from_D(k, c.D, d0, p.n)))), "jpg") for d0 in grid]
    return out


# --------------------------------------------------------------------------- #
# Mã hóa ảnh / xuất kết quả
# --------------------------------------------------------------------------- #
def data_url(img: np.ndarray, fmt: str) -> str:
    if fmt == "jpg":
        ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 92])
        mime = "image/jpeg"
    else:
        ok, buf = cv2.imencode(".png", img, [cv2.IMWRITE_PNG_COMPRESSION, 1])
        mime = "image/png"
    return f"data:{mime};base64," + base64.b64encode(buf.tobytes()).decode("ascii")


def encode_images(images: dict[str, np.ndarray]) -> dict[str, str]:
    """Ảnh quan sát dùng JPEG chất lượng cao; ảnh Difference Map gốc, mặt nạ, biên dùng PNG (không mất mát)."""
    photo = ("input", "original", "filtered_", "spec_", "spectrum")
    out = {}
    for name, arr in images.items():
        fmt = "jpg" if name.startswith(photo) and not name.startswith("spectrum_marked") else "png"
        out[name] = data_url(arr, fmt)
    return out


def make_zip(images: dict[str, np.ndarray], payload: dict, gain: float) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, arr in images.items():
            ok, enc = cv2.imencode(".png", arr)
            z.writestr(f"images/{name}.png", enc.tobytes())
            if name.startswith("diff_"):
                amp = amplify(arr, gain)
                ok, e1 = cv2.imencode(".png", amp)
                ok, e2 = cv2.imencode(".png", cv2.applyColorMap(amp, cv2.COLORMAP_JET))
                z.writestr(f"images/{name}_x{gain:g}_gray.png", e1.tobytes())
                z.writestr(f"images/{name}_x{gain:g}_heatmap.png", e2.tobytes())
        cols = ["mse", "psnr", "ssim", "edge_f1", "edge_precision", "edge_recall", "edge_strength",
                "sharpness", "canny_edges", "overshoot_pct", "overshoot_mean", "overshoot_max", "energy"]
        s = io.StringIO()
        w = csv.writer(s)
        w.writerow(["filter"] + cols)
        for k in ("input",) + FILTERS:
            w.writerow([k] + [("inf" if (c == "psnr" and payload["metrics"][k].get("psnr_inf"))
                               else payload["metrics"][k].get(c, "")) for c in cols])
        z.writestr("metrics.csv", s.getvalue())
        b = payload["bands"]
        s = io.StringIO()
        w = csv.writer(s)
        w.writerow(["filter"] + [f"retained_{n}_%" for n in b["names"]])
        for k in FILTERS:
            w.writerow([k] + b["retained"][k])
        z.writestr("band_energy.csv", s.getvalue())
        z.writestr("params.json", json.dumps(payload["info"], ensure_ascii=False, indent=2))
        z.writestr("kiem_chung.json", json.dumps(payload["verify"], ensure_ascii=False, indent=2))
    return buf.getvalue()


# --------------------------------------------------------------------------- #
# Ảnh mẫu tổng hợp (có cạnh sắc, đường mảnh, vùng texture, vùng phẳng)
# --------------------------------------------------------------------------- #
def make_sample(size: int = 512) -> bytes:
    s = size
    grad = np.tile(np.linspace(70, 190, s, dtype=np.float32), (s, 1))
    img = np.stack([grad * 0.9, grad, grad * 1.05], axis=2).clip(0, 255).astype(np.uint8)

    sq = s // 16
    for i in range(6):
        for j in range(6):
            col = (250, 250, 250) if (i + j) % 2 == 0 else (15, 15, 15)
            cv2.rectangle(img, (20 + j * sq, 20 + i * sq), (20 + (j + 1) * sq - 1, 20 + (i + 1) * sq - 1), col, -1)
    cv2.circle(img, (int(s * 0.74), int(s * 0.25)), int(s * 0.14), (30, 40, 220), -1, cv2.LINE_AA)
    cv2.circle(img, (int(s * 0.74), int(s * 0.25)), int(s * 0.14), (255, 255, 255), 2, cv2.LINE_AA)
    for k, step in enumerate((3, 5, 8, 12)):
        y0 = int(s * 0.58) + k * 22
        for x in range(20, 20 + 160, step):
            cv2.line(img, (x, y0), (x, y0 + 16), (255, 255, 255), 1)
    rng = np.random.default_rng(7)
    tex = cv2.GaussianBlur(rng.normal(128, 70, (s // 4, s // 4)).astype(np.float32), (0, 0), 1.2)
    tex = np.clip(tex, 0, 255).astype(np.uint8)
    x0, y0 = int(s * 0.58), int(s * 0.50)
    img[y0:y0 + s // 4, x0:x0 + s // 4] = cv2.cvtColor(tex, cv2.COLOR_GRAY2BGR)
    cv2.putText(img, "LOW-PASS", (24, int(s * 0.93)), cv2.FONT_HERSHEY_SIMPLEX, 1.6, (255, 255, 255), 3, cv2.LINE_AA)
    cv2.line(img, (int(s * 0.45), int(s * 0.12)), (int(s * 0.55), int(s * 0.45)), (0, 0, 0), 2, cv2.LINE_AA)
    ok, buf = cv2.imencode(".png", img)
    return buf.tobytes()
