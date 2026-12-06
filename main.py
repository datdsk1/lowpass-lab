"""Backend FastAPI cho website so sánh bộ lọc thông thấp Ideal / Gaussian / Butterworth."""
from pathlib import Path

from fastapi import Depends, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

import processing

BASE = Path(__file__).parent
app = FastAPI(title="Lowpass Lab", description="So sánh bộ lọc thông thấp trong miền Fourier")


class Params:
    def __init__(
        self,
        color: bool = Form(False, description="Xử lý ảnh màu (mặc định: ảnh xám)"),
        d0: float = Form(30.0, description="Tần số cắt D0 (chu kỳ/ảnh)"),
        n: int = Form(2, description="Bậc của bộ lọc Butterworth"),
        pad: bool = Form(True, description="Đệm phản xạ ảnh trước khi FFT"),
        noise: float = Form(0.0, description="Độ lệch chuẩn nhiễu Gaussian thêm vào ảnh đầu vào"),
        seed: int = Form(42, description="Random seed của nhiễu"),
        canny_lo: int = Form(50),
        canny_hi: int = Form(150),
        tol: int = Form(1, description="Dung sai so khớp biên (pixel)"),
        gt: bool = Form(True, description="Ảnh tải lên là Ground Truth sạch"),
        max_size: int = Form(512, description="Cạnh dài tối đa của ảnh sau khi thu nhỏ"),
        gain: float = Form(4.0, description="Hệ số khuếch đại Difference Map khi xuất file"),
    ):
        self.color, self.d0, self.n, self.pad = color, d0, n, pad
        self.noise, self.seed, self.canny_lo, self.canny_hi = noise, seed, canny_lo, canny_hi
        self.tol, self.gt, self.max_size, self.gain = tol, gt, max_size, gain


def _read(file: UploadFile) -> bytes:
    data = file.file.read()
    if not data:
        raise HTTPException(400, "File rỗng.")
    return data


@app.post("/api/process")
def api_process(file: UploadFile = File(...), p: Params = Depends(Params)):
    try:
        images, payload = processing.run(_read(file), p)
    except ValueError as e:
        raise HTTPException(400, str(e))
    payload["images"] = processing.encode_images(images)
    return payload


@app.post("/api/sweep_point")
def api_sweep_point(file: UploadFile = File(...), p: Params = Depends(Params), sweep_d0: float = Form(...)):
    try:
        return processing.sweep_point(_read(file), p, sweep_d0)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/sweep_thumbs")
def api_sweep_thumbs(file: UploadFile = File(...), p: Params = Depends(Params), grid: str = Form("6,15,35,80")):
    try:
        g = [float(x) for x in grid.split(",") if x.strip()]
        return processing.sweep_thumbs(_read(file), p, g)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/export")
def api_export(file: UploadFile = File(...), p: Params = Depends(Params)):
    try:
        images, payload = processing.run(_read(file), p)
    except ValueError as e:
        raise HTTPException(400, str(e))
    gain = processing.clean_params(p).gain
    return Response(
        processing.make_zip(images, payload, gain),
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="ket_qua_lowpass.zip"'},
    )


@app.get("/api/sample")
def api_sample():
    return Response(processing.make_sample(), media_type="image/png")


app.mount("/static", StaticFiles(directory=BASE / "static"), name="static")


@app.get("/")
def index():
    return FileResponse(BASE / "static" / "index.html")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=False)
