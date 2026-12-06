# LowpassLab – So sánh bộ lọc thông thấp Ideal, Gaussian, Butterworth

Website nghiên cứu và so sánh thuật toán cho môn Xử lý ảnh và thị giác máy tính.
Stack: FastAPI + OpenCV + NumPy/SciPy (backend), HTML/CSS/JS + Bootstrap 5 + Chart.js (frontend).

## Chạy

```bash
pip install -r requirements.txt
uvicorn main:app --reload
```
Mở http://127.0.0.1:8000 (tài liệu API tự động: /docs). Cần Internet để tải Bootstrap và Chart.js từ CDN.

## Cấu trúc
- `processing.py`: lõi xử lý (FFT, mặt nạ lọc, Sobel/Canny, PSNR/SSIM/F1 biên, ringing, khảo sát D0).
- `main.py`: API `/api/process`, `/api/sweep`, `/api/export`, `/api/sample`.
- `static/`: giao diện 5 trang (Trang chủ, Tải ảnh, Xử lý và so sánh, Phân tích Fourier, Đánh giá).

## Công thức
- Ideal: H = 1 nếu D ≤ D0, ngược lại 0
- Gaussian: H = exp(−D² / (2·D0²))
- Butterworth: H = 1 / (1 + (D/D0)^(2n))

D0 tính theo chu kỳ/ảnh (Nyquist = min(M, N)/2); cũng là bán kính vòng đỏ trên ảnh phổ.

## Chỉ số
- PSNR, SSIM so với ảnh gốc sạch (có thể thêm nhiễu Gaussian vào đầu vào).
- F1 biên Canny: trùng khớp biên với ảnh gốc (dung sai 1 px).
- Độ giữ biên Sobel: trung bình |∇| sau lọc / ảnh gốc.
- Năng lượng phổ giữ lại: Σ|F·H|² / Σ|F|².
- Ringing: tỉ lệ điểm ảnh vượt ngoài [0, 255] trước khi cắt ngưỡng.
- Đáp ứng xung (PSF): IFFT của mặt nạ H, giải thích nguồn gốc ringing của Ideal.

## Nâng cấp v2
- **Kiểm chứng chỉ số**: quy trình GT → nhiễu (seed cố định) → 3 bộ lọc → cùng một GT; chế độ "Không có Ground Truth"
  (bỏ PSNR/SSIM/F1/Difference Map); PSNR = ∞ khi MSE = 0; F1 biên có dung sai 0–3 px; ringing tính trên ảnh float trước khi cắt ngưỡng
  kèm biên độ vượt ngưỡng; mục "KIỂM CHỨNG ĐỘ CHÍNH XÁC" ở trang 05 (Parseval, H(0)=1, H(D0), PSF thực, ...).
  SSIM/PSNR đã đối chiếu với scikit-image (trùng đến 4 chữ số thập phân).
- **Difference Map** (xám/heatmap, khuếch đại) và **ROI Zoom** (kéo chuột, X/Y/W/H, 2×/4×/8×).
- **PSF 2D** (heatmap, 3D surface, mặt cắt ngang/dọc, giữ dấu) và **năng lượng theo dải tần** thấp/trung bình/cao.
- **6 biểu đồ khảo sát D0**: Min/Max/số điểm, chạy/dừng, tiến trình, CSV, ★ D0 tốt nhất theo từng chỉ số.
- **Giao diện**: thanh điều khiển cố định 2 nhóm + Áp dụng/Reset, lightbox, Before/After, bảng sticky, **chế độ trình chiếu** (phím ←/→/Esc, tự chạy).
