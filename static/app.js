(() => {
  'use strict';

  const FILTERS = ['ideal', 'gaussian', 'butterworth'];
  const NAMES = { ideal: 'Ideal', gaussian: 'Gaussian', butterworth: 'Butterworth' };
  const COLORS = { ideal: '#d9480f', gaussian: '#1971c2', butterworth: '#2f9e44' };
  const DEFAULTS = { d0: 30, n: 2, pad: true, noise: 0, seed: 42, cLo: 50, cHi: 150, tol: 1 };
  const LIVE = new Set(['d0', 'n', 'pad']);       // cập nhật ngay
  const IMMEDIATE = new Set(['gt', 'color']);     // đổi chế độ: xử lý lại ngay

  const state = {
    file: null, fileName: '', color: false, gt: true, ...DEFAULTS,
    result: null, sweep: null, dirty: false, pending: false, page: 1,
    diffMode: 'heat', diffGain: 4, psfScale: 0.3, psfDir: 'h', psfOff: 0,
    roi: null, roiKey: '', present: false,
  };

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // ------------------------------------------------------------------ định dạng số
  const FMT = {
    psnr: v => v.toFixed(2), ssim: v => v.toFixed(4), edge_f1: v => v.toFixed(3),
    edge_strength: v => v.toFixed(3), sharpness: v => v.toFixed(1), energy: v => v.toFixed(2),
    overshoot_pct: v => v.toFixed(2), overshoot_mean: v => v.toFixed(1), overshoot_max: v => v.toFixed(1),
    canny_edges: v => String(Math.round(v)), mse: v => v.toFixed(2),
  };
  function fm(key, m) {
    if (!m) return '–';
    if (key === 'psnr' && m.psnr_inf) return '∞';
    const v = m[key];
    return v == null ? '–' : FMT[key](v);
  }

  const COLS = [
    { key: 'psnr', label: 'PSNR (dB)', dir: '↑ càng cao càng tốt', best: 'max', ref: true },
    { key: 'ssim', label: 'SSIM', dir: '↑ càng cao càng tốt', best: 'max', ref: true },
    { key: 'edge_f1', label: 'F1 biên Canny', dir: '↑ càng cao càng tốt', best: 'max', ref: true },
    { key: 'edge_strength', label: 'Độ giữ biên Sobel', dir: '≈ 1 là giữ nguyên', best: 'one' },
    { key: 'sharpness', label: 'Độ nét Laplacian', dir: '≈ tham chiếu', best: 'ref' },
    { key: 'energy', label: 'Năng lượng giữ lại (%)', dir: 'không xếp hạng' },
    { key: 'overshoot_pct', label: 'Ringing (%)', dir: '↓ càng thấp càng tốt', best: 'min' },
    { key: 'amp', label: 'Biên độ vượt ngưỡng TB / max', dir: '↓ càng thấp càng tốt', best: 'minamp' },
  ];
  const cellText = (c, m) => (c.key === 'amp' ? `${fm('overshoot_mean', m)} / ${fm('overshoot_max', m)}` : fm(c.key, m));

  // ------------------------------------------------------------------ tiện ích
  function showAlert(msg) { const a = $('#alert'); a.textContent = msg; a.classList.remove('d-none'); }
  function hideAlert() { $('#alert').classList.add('d-none'); }
  function setBusy(b) { $('#busy').classList.toggle('d-none', !b); }
  const loadImg = src => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  function download(href, name) {
    const a = document.createElement('a'); a.href = href; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  }
  function downloadBlob(blob, name) { const u = URL.createObjectURL(blob); download(u, name); setTimeout(() => URL.revokeObjectURL(u), 2000); }
  const GT_KEY = () => (state.result && state.result.images.original ? 'original' : 'input');

  // ------------------------------------------------------------------ tự động ẩn/hiện khu vực tham số khi cuộn
  let lastScrollY = window.pageYOffset || document.documentElement.scrollTop || 0;
  let scrollDownAccum = 0;
  let scrollUpAccum = 0;
  let isControlsHidden = false;
  let scrollTicking = false;

  function syncControlsSpacer() {
    const controls = $('#controls');
    const spacer = $('#controls-spacer');
    if (!controls || !spacer) return;
    if (state.page >= 3 && !controls.classList.contains('d-none')) {
      spacer.classList.remove('d-none');
      spacer.style.height = controls.offsetHeight + 'px';
    } else {
      spacer.classList.add('d-none');
      spacer.style.height = '0px';
    }
  }

  function showControls() {
    const controls = $('#controls');
    if (controls) {
      controls.classList.remove('controls-hidden');
      isControlsHidden = false;
    }
  }

  function hideControls() {
    const controls = $('#controls');
    if (controls && !controls.classList.contains('d-none')) {
      controls.classList.add('controls-hidden');
      isControlsHidden = true;
    }
  }

  function initScrollNavbar() {
    function onScroll() {
      const currentScrollY = Math.max(0, window.pageYOffset || document.documentElement.scrollTop || 0);

      // 1. Khi ở gần đầu trang (<= 40px): luôn luôn hiển thị đầy đủ
      if (currentScrollY <= 40) {
        if (isControlsHidden) {
          showControls();
        }
        scrollDownAccum = 0;
        scrollUpAccum = 0;
        lastScrollY = currentScrollY;
        scrollTicking = false;
        return;
      }

      const delta = currentScrollY - lastScrollY;
      lastScrollY = currentScrollY;

      // Bỏ qua các chuyển động sub-pixel cực nhỏ
      if (Math.abs(delta) < 1) {
        scrollTicking = false;
        return;
      }

      if (delta > 0) {
        // Đang cuộn xuống: tích lũy khoảng cách cuộn xuống
        scrollUpAccum = 0;
        scrollDownAccum += delta;

        // Chỉ ẩn khi đã tích lũy cuộn xuống liên tục >= 20px VÀ đã cách đỉnh trang > 100px
        if (scrollDownAccum >= 20 && currentScrollY > 100) {
          if (!isControlsHidden) {
            hideControls();
          }
        }
      } else if (delta < 0) {
        // Đang cuộn lên: tích lũy khoảng cách cuộn lên
        scrollDownAccum = 0;
        scrollUpAccum += Math.abs(delta);

        // Chỉ hiện lại khi người dùng thực sự chủ động cuộn lên liên tục >= 25px
        if (scrollUpAccum >= 25) {
          if (isControlsHidden) {
            showControls();
          }
        }
      }

      scrollTicking = false;
    }

    window.addEventListener('scroll', () => {
      if (!scrollTicking) {
        window.requestAnimationFrame(onScroll);
        scrollTicking = true;
      }
    }, { passive: true });

    window.addEventListener('resize', syncControlsSpacer);
  }

  // ------------------------------------------------------------------ điều hướng
  function showPage(n) {
    if (n >= 3 && !state.file) { showAlert('Hãy tải ảnh (hoặc dùng ảnh mẫu) trước khi sang bước xử lý.'); n = 2; }
    state.page = n;
    $$('.page').forEach(p => p.classList.toggle('d-none', p.id !== `page-${n}`));
    $$('.step').forEach(b => b.classList.toggle('active', +b.dataset.goto === n));
    $('#controls').classList.toggle('d-none', n < 3);
    showControls();
    syncControlsSpacer();
    if (n >= 3) {
      hideAlert();
      if (!state.result || state.dirty) scheduleProcess(0);
      else renderResult();
    }
    lastScrollY = 0;
    scrollDownAccum = 0;
    scrollUpAccum = 0;
    isControlsHidden = false;
    window.scrollTo({ top: 0 });
  }
  document.addEventListener('click', e => {
    const t = e.target.closest('[data-goto]');
    if (t) { e.preventDefault(); showPage(+t.dataset.goto); }
  });

  // ------------------------------------------------------------------ ràng buộc tham số
  function parseEl(key, el) {
    if (el.type === 'checkbox') return el.checked;
    if (key === 'gt') return el.value === '1';
    return Number(el.value);
  }
  function syncUI(key) {
    const v = state[key];
    $$(`[data-bind="${key}"]`).forEach(el => {
      if (el.type === 'checkbox') el.checked = !!v;
      else if (key === 'gt') el.value = v ? '1' : '0';
      else if (document.activeElement !== el) el.value = v;
    });
    $$(`[data-out="${key}"]`).forEach(o => { o.textContent = v; });
    if (key === 'gt') {
      $(`#${v ? 'gtYes' : 'gtNo'}`).checked = true;
      $$('#noise,#noiseBar').forEach(el => { el.disabled = !v; });
      $('#noiseBox').style.opacity = v ? 1 : .45;
    }
    if (key === 'color') { $(`#${v ? 'modeColor' : 'modeGray'}`).checked = true; $(`#${v ? 'm3color' : 'm3gray'}`).checked = true; }
  }
  function setState(key, v) { state[key] = v; syncUI(key); }

  function invalidateSweep() {
    if (state.sweep || $('#btnCsv').disabled === false) { state.sweep = null; clearSweepUI(); }
  }
  function markPending(on) {
    state.pending = on;
    $('#btnApply').classList.toggle('pending', on);
    $('#pendingNote').classList.toggle('d-none', !on);
  }
  function onParam(key) {
    if (IMMEDIATE.has(key)) {
      invalidateSweep(); state.dirty = true; markPending(false);
      if (state.page >= 3 && state.file) scheduleProcess(0);
    } else if (LIVE.has(key)) {
      if (key !== 'd0') invalidateSweep();
      state.dirty = true;
      if (state.page >= 3 && state.file) scheduleProcess(250);
    } else {
      state.dirty = true;
      if (state.page >= 3 && state.file) markPending(true);
      else invalidateSweep();
    }
  }
  $$('[data-bind]').forEach(el => {
    const ev = (el.tagName === 'SELECT' || el.type === 'checkbox') ? 'change' : 'input';
    el.addEventListener(ev, () => {
      const key = el.dataset.bind;
      const v = parseEl(key, el);
      if (typeof v === 'number' && !Number.isFinite(v)) return;
      setState(key, v); onParam(key);
    });
  });
  $$('input[name=mode],input[name=mode3]').forEach(r => r.addEventListener('change', () => { setState('color', r.value === '1'); onParam('color'); }));
  $$('input[name=gtmode]').forEach(r => r.addEventListener('change', () => { setState('gt', r.value === '1'); onParam('gt'); }));

  $('#btnApply').addEventListener('click', () => { markPending(false); invalidateSweep(); scheduleProcess(0); });
  $('#btnReset').addEventListener('click', () => {
    Object.entries(DEFAULTS).forEach(([k, v]) => setState(k, v));
    markPending(false); invalidateSweep(); state.dirty = true; scheduleProcess(0);
  });

  // ------------------------------------------------------------------ tải ảnh
  async function setFile(blob, name) {
    state.file = blob; state.fileName = name || 'image.png';
    state.result = null; state.sweep = null; state.dirty = true; state.roi = null;
    clearSweepUI();
    const url = URL.createObjectURL(blob);
    const img = $('#preview');
    img.onload = () => { $('#fileInfo').textContent = `${state.fileName} · ${img.naturalWidth}×${img.naturalHeight} px (tự thu nhỏ còn tối đa 512 px cạnh dài khi xử lý)`; };
    img.src = url; img.classList.remove('d-none');
    $('#previewBox span').classList.add('d-none');
    $('#btnToProcess').disabled = false;
    hideAlert();
  }
  $('#fileInput').addEventListener('change', e => { const f = e.target.files[0]; if (f) setFile(f, f.name); });
  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) setFile(f, f.name); });
  async function loadSample() {
    try {
      const r = await fetch('/api/sample');
      if (!r.ok) throw new Error('Không tải được ảnh mẫu');
      await setFile(await r.blob(), 'anh_mau.png');
      showPage(2);
    } catch (e) { showAlert(e.message); }
  }
  $('#btnSample').addEventListener('click', loadSample);
  $('#btnSampleHome').addEventListener('click', loadSample);
  $('#btnToProcess').addEventListener('click', () => showPage(3));

  // ------------------------------------------------------------------ gọi API
  function buildForm(extra = {}) {
    const fd = new FormData();
    fd.append('file', state.file, state.fileName);
    fd.append('color', state.color);
    fd.append('d0', state.d0);
    fd.append('n', state.n);
    fd.append('pad', state.pad);
    fd.append('noise', state.noise);
    fd.append('seed', state.seed);
    fd.append('canny_lo', state.cLo);
    fd.append('canny_hi', Math.max(state.cHi, state.cLo + 1));
    fd.append('tol', state.tol);
    fd.append('gt', state.gt);
    fd.append('max_size', 512);
    fd.append('gain', state.diffGain);
    Object.entries(extra).forEach(([k, v]) => fd.append(k, v));
    return fd;
  }
  async function errText(res) { try { const j = await res.json(); return j.detail || res.statusText; } catch { return res.statusText; } }

  let procTimer = null, procSeq = 0;
  function scheduleProcess(delay) {
    if (!state.file) return;
    clearTimeout(procTimer);
    procTimer = setTimeout(doProcess, delay);
  }
  async function doProcess() {
    const my = ++procSeq;
    setBusy(true);
    try {
      const res = await fetch('/api/process', { method: 'POST', body: buildForm() });
      if (!res.ok) throw new Error(await errText(res));
      const data = await res.json();
      if (my !== procSeq) return;
      state.result = data; state.dirty = false;
      hideAlert();
      await renderResult();
    } catch (e) {
      if (my === procSeq) showAlert('Lỗi xử lý: ' + e.message);
    } finally {
      if (my === procSeq) setBusy(false);
    }
  }

  // ------------------------------------------------------------------ công cụ trên ảnh + lightbox
  function initPanelTools() {
    $$('figure.panel').forEach(fig => {
      if (!fig.querySelector('img[data-img],canvas') || fig.querySelector('.ptools')) return;
      const d = document.createElement('div'); d.className = 'ptools';
      d.innerHTML = '<button type="button" data-ptool="zoom" title="Phóng to / toàn màn hình">⤢</button><button type="button" data-ptool="dl" title="Tải ảnh">⬇</button>';
      fig.appendChild(d);
    });
  }
  function srcOf(fig) {
    const el = fig.querySelector('img[data-img],canvas');
    if (!el) return null;
    return el.tagName === 'CANVAS' ? el.toDataURL('image/png') : el.getAttribute('src');
  }
  function figName(fig) {
    const el = fig.querySelector('img[data-img],canvas');
    const base = fig.dataset.name || (el && (el.dataset.img || el.dataset.diff || el.dataset.roi)) || 'anh';
    return `${base}_D0-${state.d0}`;
  }
  let lbModal = null;
  function openLightbox(src, title, name) {
    if (!src) return;
    $('#lbImg').src = src; $('#lbImg').classList.remove('actual'); $('#lbFit').textContent = '100%';
    $('#lbTitle').textContent = title || '';
    const ext = src.startsWith('data:image/jpeg') ? 'jpg' : 'png';
    $('#lbDl').href = src; $('#lbDl').download = `${name || 'anh'}.${ext}`;
    lbModal = lbModal || new bootstrap.Modal($('#lightbox'));
    lbModal.show();
  }
  $('#lbFit').addEventListener('click', () => {
    const a = $('#lbImg').classList.toggle('actual'); $('#lbFit').textContent = a ? 'Vừa khung' : '100%';
  });
  document.addEventListener('click', e => {
    const tool = e.target.closest('[data-ptool]');
    if (tool) {
      const fig = tool.closest('figure.panel'); const src = srcOf(fig);
      if (tool.dataset.ptool === 'dl') download(src, `${figName(fig)}.${src.startsWith('data:image/jpeg') ? 'jpg' : 'png'}`);
      else openLightbox(src, (fig.querySelector('figcaption') || {}).textContent, figName(fig));
      return;
    }
    const img = e.target.closest('figure.panel img[data-img]');
    if (img) { const fig = img.closest('figure.panel'); openLightbox(srcOf(fig), (fig.querySelector('figcaption') || {}).textContent, figName(fig)); }
  });

  // ------------------------------------------------------------------ Before / After
  function renderBA() {
    const r = state.result; if (!r) return;
    const left = $('#baLeft'); const prev = left.value;
    const opts = [];
    if (r.images.original) opts.push(['original', 'Ground Truth']);
    opts.push(['input', r.images.original ? 'Ảnh đầu vào (nhiễu)' : (r.info.gt ? 'Ảnh đầu vào = GT' : 'Ảnh đầu vào')]);
    left.innerHTML = opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join('');
    left.value = opts.some(o => o[0] === prev) ? prev : opts[0][0];
    const right = $('#baRight').value;
    $('#baImgL').src = r.images[left.value]; $('#baImgR').src = r.images[right];
    $('#baTagL').textContent = left.options[left.selectedIndex].text;
    $('#baTagR').textContent = NAMES[right.replace('filtered_', '')];
  }
  function baPos() { const v = $('#baRange').value; $('#baImgL').style.clipPath = `inset(0 ${100 - v}% 0 0)`; $('#baLine').style.left = v + '%'; }
  $('#baRange').addEventListener('input', baPos);
  $('#baLeft').addEventListener('change', renderBA);
  $('#baRight').addEventListener('change', renderBA);
  $('#ba').addEventListener('pointermove', e => {
    if (e.buttons !== 1) return;
    const r = $('#ba').getBoundingClientRect(); $('#baRange').value = clamp(((e.clientX - r.left) / r.width) * 100, 0, 100); baPos();
  });

  // ------------------------------------------------------------------ biểu đồ
  const d0Marker = {
    id: 'd0Marker',
    afterDatasetsDraw(chart, _a, opts) {
      if (!opts || opts.value == null) return;
      const x = chart.scales.x, y = chart.scales.y;
      const px = x.getPixelForValue(opts.value);
      if (!(px >= x.left && px <= x.right)) return;
      const c = chart.ctx; c.save(); c.strokeStyle = '#868e96'; c.setLineDash([4, 4]); c.lineWidth = 1;
      c.beginPath(); c.moveTo(px, y.top); c.lineTo(px, y.bottom); c.stroke(); c.restore();
    },
  };
  function makeChart(id, o = {}) {
    return new Chart($(id), {
      type: o.type || 'line', plugins: [d0Marker],
      data: {
        labels: o.labels,
        datasets: FILTERS.map(k => ({
          label: NAMES[k], data: [], parsing: o.type === 'bar' ? true : false, borderColor: COLORS[k], backgroundColor: COLORS[k],
          borderWidth: 2, pointRadius: o.points ? 3 : 0, pointHoverRadius: 5, tension: 0, spanGaps: false,
        })),
      },
      options: {
        animation: false, responsive: true, maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: o.type === 'bar' ? {} : { type: o.xlog ? 'logarithmic' : 'linear', title: { display: !!o.xlabel, text: o.xlabel || '' } },
          y: { title: { display: !!o.ylabel, text: o.ylabel || '' }, min: o.ymin, max: o.ymax },
        },
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 12 } },
          title: { display: false, text: '' },
          d0Marker: { value: null },
          tooltip: { callbacks: o.tip || {} },
        },
      },
    });
  }

  const charts = {};
  const SWEEP_KEYS = ['psnr', 'ssim', 'edge_f1', 'sharpness', 'energy', 'overshoot_pct'];
  const SWEEP_LABEL = { psnr: 'PSNR (dB)', ssim: 'SSIM', edge_f1: 'F1 biên Canny', sharpness: 'Var(Laplacian)', energy: 'Năng lượng giữ lại (%)', overshoot_pct: 'Ringing (%)' };
  function initCharts() {
    charts.radial = makeChart('#ch-radial', { xlabel: 'D (chu kỳ/ảnh)', ylabel: 'H(D)', ymin: 0, ymax: 1.05 });
    charts.psf = makeChart('#ch-psf', { xlabel: 'vị trí so với tâm (px)', ylabel: 'PSF chuẩn hóa (đỉnh = 1)' });
    charts.bands = makeChart('#ch-bands', {
      type: 'bar', labels: ['Thấp (0–0,1 Nyq)', 'Trung bình (0,1–0,4)', 'Cao (≥ 0,4 Nyq)'], ylabel: 'năng lượng giữ lại (%)', ymin: 0, ymax: 100,
    });
    charts.bands.options.interaction = { mode: 'index', intersect: false };
    SWEEP_KEYS.forEach(k => {
      charts[k] = makeChart('#ch-' + k, {
        xlog: true, xlabel: 'D₀ (chu kỳ/ảnh)', ylabel: SWEEP_LABEL[k], points: true,
        tip: { title: items => `D₀ = ${items[0].parsed.x}` },
      });
      if (k === 'sharpness') charts[k].data.datasets.push({
        label: 'Ground Truth', data: [], parsing: false, borderColor: '#868e96', borderDash: [6, 4], borderWidth: 1.5, pointRadius: 0,
      });
    });
  }
  const setMarker = ch => { ch.options.plugins.d0Marker.value = state.d0; };

  // ------------------------------------------------------------------ hiển thị kết quả
  async function renderResult() {
    const r = state.result; if (!r) return;
    const info = r.info;
    const dmax = Math.max(10, Math.floor(info.d0_max));
    $('#d0').max = Math.min(200, dmax);
    if (state.d0 > +$('#d0').max) setState('d0', +$('#d0').max);
    syncUI('gt');

    $$('[data-img]').forEach(el => {
      const key = el.dataset.img === '__gt' ? GT_KEY() : el.dataset.img;
      const v = r.images[key];
      const col = el.closest('.pcol');
      if (v) { el.src = v; if (col) col.classList.remove('d-none'); } else if (col) col.classList.add('d-none');
    });
    $$('[data-size]').forEach(el => { el.textContent = `${info.width}×${info.height} px`; });
    $$('[data-metric]').forEach(el => { const [f, k] = el.dataset.metric.split('.'); el.textContent = fm(k, r.metrics[f]); });
    $$('[data-info]').forEach(el => { el.textContent = info[el.dataset.info]; });
    $('#inputCap').textContent = !info.gt ? 'Ảnh đầu vào (không có GT)' : info.noise > 0 ? `Ảnh đầu vào (nhiễu σ=${info.noise})` : 'Ảnh đầu vào = Ground Truth';
    $$('[data-edgecap]').forEach(el => { el.textContent = `${el.dataset.edgecap} · ${info.gt ? 'Ground Truth' : 'ảnh đầu vào'}`; });
    $('#stateLine').textContent = `${info.gt ? 'Có Ground Truth' : 'Không có GT'} · ${info.width}×${info.height} px · ${info.color ? 'màu' : 'xám'} · σ=${info.noise} · seed ${info.seed} · dung sai biên ${info.tol} px`;
    syncControlsSpacer();

    // đường cong H(D)
    const rad = r.profiles.radial;
    FILTERS.forEach((k, i) => { charts.radial.data.datasets[i].data = rad.d.map((x, j) => ({ x, y: rad[k][j] })); });
    setMarker(charts.radial); charts.radial.options.scales.x.max = info.d0_max; charts.radial.update('none');
    SWEEP_KEYS.forEach(k => { setMarker(charts[k]); charts[k].update('none'); });

    renderBA(); baPos();
    renderBands(r); renderPsf(); renderTable(r); renderComments(r); renderVerify(r);
    await prepareDiff(r); await prepareRoi(r);
    if (state.sweep) renderSweep();
    if (state.present) fitAll();
  }

  // ---- bảng số liệu
  function bestSet(col, vals, r) {
    if (!col.best || vals.some(v => v == null)) return new Set();
    const ref = r.info.ref_sharpness;
    const score = v => ({ max: v, min: -v, one: -Math.abs(v - 1), ref: -Math.abs(v - ref), minamp: -v }[col.best]);
    const sc = vals.map(score); const top = Math.max(...sc);
    return new Set(sc.map((s, i) => (Math.abs(s - top) < 1e-9 ? i : -1)).filter(i => i >= 0));
  }
  function renderTable(r) {
    const m = r.metrics, info = r.info;
    const head = `<thead><tr><th>Bộ lọc</th>${COLS.map(c => `<th>${c.label}<small>${c.dir}</small></th>`).join('')}</tr></thead>`;
    const bests = {};
    COLS.forEach(c => {
      const vals = FILTERS.map(f => (c.key === 'amp' ? m[f].overshoot_mean : m[f][c.key]));
      bests[c.key] = bestSet(c, vals, r);
    });
    const gtRow = info.gt ? `<tr class="base"><td class="nm">Ground Truth (tham chiếu)</td>${COLS.map(c => {
      const v = { psnr: '∞', ssim: '1.0000', edge_f1: '1.000', edge_strength: '1.000', sharpness: info.ref_sharpness.toFixed(1) }[c.key];
      return `<td>${v || '–'}</td>`;
    }).join('')}</tr>` : '';
    const base = `<tr class="base"><td class="nm">Ảnh đầu vào (chưa lọc)</td>${COLS.map(c => `<td>${cellText(c, m.input)}</td>`).join('')}</tr>`;
    const rows = FILTERS.map((f, fi) => `<tr><td class="nm" style="color:${COLORS[f]}">${NAMES[f]}</td>${COLS.map(c => {
      const b = bests[c.key].has(fi);
      return `<td class="${b ? 'best' : ''}">${cellText(c, m[f])}${b ? '<span class="star">★ tốt nhất</span>' : ''}</td>`;
    }).join('')}</tr>`).join('');
    $('#metricTable').innerHTML = head + '<tbody>' + gtRow + base + rows + '</tbody>';
    $('#metricLegend').innerHTML = `<div class="mt-2"><span class="dir">Chú giải.</span> Ô xanh kèm nhãn “★ tốt nhất” là giá trị tốt nhất trong ba bộ lọc theo chiều ghi ở tiêu đề cột.
      <dl class="mb-0 mt-1">
      <dt>PSNR, SSIM ↑</dt><dd>so với Ground Truth.</dd>
      <dt>F1 biên Canny ↑</dt><dd>mức trùng khớp biên với GT (dung sai ${info.tol} px).</dd>
      <dt>Độ giữ biên Sobel ≈ 1</dt><dd>mean|∇| sau lọc / tham chiếu; &lt;1 mờ biên, &gt;1 gradient tăng (có thể do nhiễu).</dd>
      <dt>Độ nét ≈ tham chiếu</dt><dd>Var(Laplacian) = ${info.ref_sharpness.toFixed(1)} ở ${info.gt ? 'GT' : 'ảnh đầu vào'}; cao hơn không có nghĩa tốt hơn.</dd>
      <dt>Năng lượng</dt><dd>Σ|F·H|²/Σ|F|² × 100, không xếp hạng.</dd>
      <dt>Ringing ↓</dt><dd>% điểm ảnh vượt ngoài [0, 255] trước khi cắt ngưỡng; biên độ TB / max tính trên các điểm đó.</dd></dl>
      ${info.gt ? '' : '<div class="text-danger mt-1">Không có Ground Truth: PSNR, SSIM, F1 không được tính.</div>'}</div>`;
  }

  // ---- nhận xét tự động
  function renderComments(r) {
    const m = r.metrics, info = r.info;
    const tag = f => `<b style="color:${COLORS[f]}">${NAMES[f]}</b>`;
    const arg = (key, sign = 1) => FILTERS.reduce((a, b) => (sign * m[b][key] > sign * m[a][key] ? b : a));
    const li = [];
    if (info.gt) {
      const bs = arg('ssim'), bp = arg('psnr'), bf = arg('edge_f1');
      li.push(`Tại D₀ = ${info.d0} (Butterworth n = ${info.n}): SSIM cao nhất là ${tag(bs)} (${fm('ssim', m[bs])}), PSNR cao nhất là ${tag(bp)} (${fm('psnr', m[bp])} dB), F1 biên Canny cao nhất là ${tag(bf)} (${fm('edge_f1', m[bf])}).`);
    }
    const lowStr = FILTERS.reduce((a, b) => (m[b].edge_strength < m[a].edge_strength ? b : a));
    if (info.noise === 0) li.push(`Mức làm mờ biên (Sobel) mạnh nhất: ${tag(lowStr)}, chỉ còn ${(m[lowStr].edge_strength * 100).toFixed(1)}% cường độ gradient của ${info.gt ? 'ảnh gốc' : 'ảnh đầu vào'}.`);
    const ring = arg('overshoot_pct');
    if (m[ring].overshoot_pct > 0.05) li.push(`Ringing rõ nhất ở ${tag(ring)}: ${m[ring].overshoot_pct.toFixed(2)}% giá trị vượt ngoài [0,255] (trung bình ${m[ring].overshoot_mean.toFixed(1)}, cực đại ${m[ring].overshoot_max.toFixed(1)} mức xám); Gaussian: ${m.gaussian.overshoot_pct.toFixed(2)}%.`);
    else li.push('Ở D₀ này gần như không có giá trị vượt ngưỡng; hãy giảm D₀ để thấy rõ ringing của Ideal.');
    const ps = r.psf.stats;
    li.push(`PSF: thùy âm sâu nhất của Ideal là ${ps.ideal.min.toFixed(3)} (${ps.ideal.neg_energy_pct.toFixed(1)}% năng lượng PSF nằm ở phần âm), Butterworth ${ps.butterworth.min.toFixed(3)}, Gaussian ${ps.gaussian.min.toFixed(3)}. Đây là cơ sở của ringing.`);
    const R = r.bands.retained;
    li.push(`Dải tần cao (≥ 0,4 Nyquist): năng lượng còn lại Ideal ${R.ideal[2].toFixed(2)}%, Gaussian ${R.gaussian[2].toFixed(2)}%, Butterworth ${R.butterworth[2].toFixed(2)}%; dải trung bình: ${R.ideal[1].toFixed(1)}% / ${R.gaussian[1].toFixed(1)}% / ${R.butterworth[1].toFixed(1)}%.`);
    if (info.noise > 0 && info.gt) li.push(`Nhiễu σ = ${info.noise}: PSNR ảnh chưa lọc là ${fm('psnr', m.input)} dB; bộ lọc nào vượt mức này thì khử nhiễu có lợi hơn là làm mất chi tiết.`);
    $('#comments').innerHTML = li.map(t => `<li>${t}</li>`).join('');
  }

  // ---- kiểm chứng
  function renderVerify(r) {
    const v = r.verify;
    const cells = [['Trạng thái Ground Truth', v.gt_state], ['Kích thước ảnh', v.size], ['Kiểu dữ liệu', v.dtype], ['Phương pháp chuẩn hóa', v.normalization], ['Xử lý màu', v.color]];
    const labels = { psnr: 'PSNR', ssim: 'SSIM', edge_f1: 'F1 biên Canny', edge_strength: 'Độ giữ biên Sobel', sharpness: 'Độ nét Laplacian', energy: 'Năng lượng giữ lại', ringing: 'Ringing và biên độ vượt ngưỡng' };
    const ok = v.checks.filter(c => c.ok).length;
    $('#verifyBody').innerHTML = `
      <div class="vgrid">${cells.map(([a, b]) => `<div class="vcell"><b>${a}</b>${b}</div>`).join('')}</div>
      <h6>Phương pháp tính từng chỉ số</h6>
      <div class="table-scroll mb-3"><table class="table table-sm metric-table mb-0"><tbody>${Object.entries(v.methods).map(([k, t]) => `<tr><td class="nm" style="white-space:nowrap">${labels[k]}</td><td style="text-align:left">${t}</td></tr>`).join('')}</tbody></table></div>
      <h6>Kiểm tra tự động <span class="badge ${ok === v.checks.length ? 'text-bg-success' : 'text-bg-danger'}">${ok}/${v.checks.length} đạt</span></h6>
      <div class="mb-3">${v.checks.map(c => `<div class="vcheck"><span class="${c.ok ? 'ok' : 'bad'}">${c.ok ? '✓' : '✗'}</span> ${c.label}<small>${c.detail}</small></div>`).join('')}</div>
      <h6>Cảnh báo</h6>
      ${v.warnings.length ? v.warnings.map(w => `<div class="alert alert-${w.level === 'warn' ? 'warning' : 'secondary'} py-2 small mb-2">${w.level === 'warn' ? '⚠ ' : 'ℹ '}${w.text}</div>`).join('') : '<div class="small text-muted">Không có cảnh báo.</div>'}`;
  }

  // ---- dải tần
  function renderBands(r) {
    const b = r.bands;
    FILTERS.forEach((k, i) => { charts.bands.data.datasets[i].data = b.retained[k]; });
    charts.bands.update('none');
    $('#bandTable').innerHTML = `<thead><tr><th>Dải</th><th>% năng lượng ảnh</th><th>E<sub>k</sub></th>${FILTERS.map(f => `<th style="color:${COLORS[f]}">R<sub>k</sub> ${NAMES[f]}</th>`).join('')}</tr></thead><tbody>` +
      b.names.map((n, i) => `<tr><td class="nm">${n}<small>${b.ranges[i]}</small></td><td>${b.share[i].toFixed(2)}%</td><td>${b.energy[i].toExponential(2)}</td>${FILTERS.map(f => `<td>${b.retained[f][i].toFixed(2)}%</td>`).join('')}</tr>`).join('') + '</tbody>';
  }

  // ---- PSF 2D / 3D / 1D
  function divColor(v, s) {
    const t = clamp(v / s, -1, 1);
    return t >= 0 ? [255, 255 * (1 - t), 255 * (1 - t)] : [255 * (1 + t), 255 * (1 + t), 255];
  }
  function renderPsf() {
    const r = state.result; if (!r) return;
    const P = r.psf, n = P.size, s = state.psfScale;
    FILTERS.forEach(k => {
      const cv = $('#psf-' + k); cv.width = n; cv.height = n;
      const ctx = cv.getContext('2d'); const id = ctx.createImageData(n, n);
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
        const c = divColor(P[k][y][x], s), o = (y * n + x) * 4;
        id.data[o] = c[0]; id.data[o + 1] = c[1]; id.data[o + 2] = c[2]; id.data[o + 3] = 255;
      }
      ctx.putImageData(id, 0, 0);
      const st = P.stats[k];
      $('#psfSt-' + k).textContent = `min = ${st.min.toFixed(3)} · phần âm ${st.neg_energy_pct.toFixed(1)}% năng lượng`;
    });
    const offEl = $('#psfOff'); offEl.min = -P.half; offEl.max = P.half;
    const off = clamp(state.psfOff, -P.half, P.half);
    const xs = Array.from({ length: n }, (_, i) => i - P.half);
    FILTERS.forEach((k, i) => {
      const line = state.psfDir === 'h' ? P[k][P.half + off] : P[k].map(row => row[P.half + off]);
      charts.psf.data.datasets[i].data = xs.map((x, j) => ({ x, y: line[j] }));
    });
    charts.psf.update('none');
    renderPsf3d();
  }
  function renderPsf3d() {
    const r = state.result;
    if (!r || typeof Plotly === 'undefined' || !(state.page === 4 || state.present)) return;
    const P = r.psf, n = P.size, st = 2, s = state.psfScale;
    const idx = []; for (let i = 0; i < n; i += st) idx.push(i);
    const ax = idx.map(i => i - P.half);
    FILTERS.forEach(k => {
      const z = idx.map(y => idx.map(x => P[k][y][x]));
      Plotly.react('s3d-' + k, [{
        type: 'surface', x: ax, y: ax, z, colorscale: 'RdBu', reversescale: true, cmin: -s, cmax: s, showscale: false,
        contours: { z: { show: false } }
      }], {
        margin: { l: 0, r: 0, t: 0, b: 0 }, paper_bgcolor: 'rgba(0,0,0,0)',
        scene: {
          zaxis: { range: [-0.4, 1.05], title: { text: '' } }, xaxis: { title: { text: '' } }, yaxis: { title: { text: '' } },
          aspectratio: { x: 1, y: 1, z: 0.55 }, camera: { eye: { x: 1.55, y: 1.55, z: 0.85 } }
        },
      }, { displayModeBar: false, responsive: true });
    });
  }
  $('#psfScale').addEventListener('input', e => { state.psfScale = +e.target.value; $('#psfScaleOut').textContent = state.psfScale.toFixed(2); renderPsf(); });
  $$('input[name=psfDir]').forEach(el => el.addEventListener('change', () => { state.psfDir = el.value; renderPsf(); }));
  $('#psfOff').addEventListener('input', e => { state.psfOff = +e.target.value; $('#psfOffOut').textContent = state.psfOff; renderPsf(); });

  // ------------------------------------------------------------------ Difference Map
  const JET = (() => {
    const c = x => clamp(x, 0, 1); const lut = [];
    for (let i = 0; i < 256; i++) { const t = i / 255; lut.push([c(1.5 - Math.abs(4 * t - 3)), c(1.5 - Math.abs(4 * t - 2)), c(1.5 - Math.abs(4 * t - 1))].map(v => Math.round(v * 255))); }
    return lut;
  })();
  const diffData = {};
  async function prepareDiff(r) {
    const has = !!r.images.diff_ideal;
    $('#diffNoGt').classList.toggle('d-none', has); $('#diffBody').classList.toggle('d-none', !has);
    if (!has) return;
    await Promise.all(FILTERS.map(async k => {
      const img = await loadImg(r.images['diff_' + k]);
      const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
      const x = c.getContext('2d'); x.drawImage(img, 0, 0);
      const d = x.getImageData(0, 0, c.width, c.height).data;
      const g = new Uint8Array(c.width * c.height); let sum = 0, mx = 0;
      for (let i = 0; i < g.length; i++) { g[i] = d[i * 4]; sum += g[i]; if (g[i] > mx) mx = g[i]; }
      diffData[k] = { w: c.width, h: c.height, g, mean: sum / g.length, max: mx };
    }));
    renderDiff();
  }
  function renderDiff() {
    FILTERS.forEach(k => {
      const d = diffData[k]; if (!d) return;
      const cv = $(`[data-diff="${k}"]`); cv.width = d.w; cv.height = d.h;
      const ctx = cv.getContext('2d'); const id = ctx.createImageData(d.w, d.h);
      for (let i = 0; i < d.g.length; i++) {
        const v = Math.min(255, d.g[i] * state.diffGain);
        const c = state.diffMode === 'heat' ? JET[v] : [v, v, v], o = i * 4;
        id.data[o] = c[0]; id.data[o + 1] = c[1]; id.data[o + 2] = c[2]; id.data[o + 3] = 255;
      }
      ctx.putImageData(id, 0, 0);
      $(`[data-diffstat="${k}"]`).textContent = `|D| trung bình ${d.mean.toFixed(2)} · max ${d.max} (chưa khuếch đại)`;
    });
    $('.jetbar').style.display = state.diffMode === 'heat' ? '' : 'none';
  }
  $$('input[name=diffMode]').forEach(el => el.addEventListener('change', () => { state.diffMode = el.value; renderDiff(); }));
  $('#diffGain').addEventListener('input', e => { state.diffGain = +e.target.value; $('#diffGainOut').textContent = state.diffGain; renderDiff(); });

  // ------------------------------------------------------------------ ROI Zoom
  const roiImgs = {};
  async function prepareRoi(r) {
    const W = r.info.width, H = r.info.height;
    const key = `${W}x${H}`;
    if (!state.roi || state.roiKey !== key) { const d = r.info.roi_default; state.roi = { x: d[0], y: d[1], w: d[2], h: d[3] }; state.roiKey = key; }
    $('#roiImg').src = r.images[GT_KEY()];
    const [gt, ...rest] = await Promise.all([loadImg(r.images[GT_KEY()]), ...FILTERS.map(k => loadImg(r.images['filtered_' + k]))]);
    roiImgs.gt = gt; FILTERS.forEach((k, i) => { roiImgs[k] = rest[i]; });
    drawRoi();
  }
  function normRoi() {
    const r = state.result; if (!r || !state.roi) return;
    const W = r.info.width, H = r.info.height, q = state.roi;
    q.w = clamp(Math.round(q.w), 4, W); q.h = clamp(Math.round(q.h), 4, H);
    q.x = clamp(Math.round(q.x), 0, W - q.w); q.y = clamp(Math.round(q.y), 0, H - q.h);
  }
  function drawRoi() {
    const r = state.result; if (!r || !roiImgs.gt) return;
    const q = state.roi, box = $('#roiBox');
    if (!q) { box.style.display = 'none'; return; }
    normRoi();
    const W = r.info.width, H = r.info.height;
    box.style.display = '';
    Object.assign(box.style, { left: q.x / W * 100 + '%', top: q.y / H * 100 + '%', width: q.w / W * 100 + '%', height: q.h / H * 100 + '%' });
    $('#roiX').value = q.x; $('#roiY').value = q.y; $('#roiW').value = q.w; $('#roiH').value = q.h;
    const zoom = +($('input[name=roiZoom]:checked').value);
    let cw = q.w * zoom, ch = q.h * zoom; const f = Math.min(1, 1024 / Math.max(cw, ch)); cw = Math.round(cw * f); ch = Math.round(ch * f);
    ['gt', ...FILTERS].forEach(k => {
      const cv = $(`[data-roi="${k}"]`); cv.width = cw; cv.height = ch;
      const x = cv.getContext('2d'); x.imageSmoothingEnabled = false; x.drawImage(roiImgs[k], q.x, q.y, q.w, q.h, 0, 0, cw, ch);
    });
  }
  (() => {
    const wrap = $('#roiWrap'); let start = null;
    const pt = e => { const b = $('#roiImg').getBoundingClientRect(), r = state.result; return { x: clamp((e.clientX - b.left) / b.width * r.info.width, 0, r.info.width), y: clamp((e.clientY - b.top) / b.height * r.info.height, 0, r.info.height) }; };
    wrap.addEventListener('pointerdown', e => { if (!state.result) return; wrap.setPointerCapture(e.pointerId); start = pt(e); state.roi = { x: start.x, y: start.y, w: 4, h: 4 }; drawRoi(); });
    wrap.addEventListener('pointermove', e => {
      if (!start) return; const p = pt(e);
      state.roi = { x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.max(4, Math.abs(p.x - start.x)), h: Math.max(4, Math.abs(p.y - start.y)) }; drawRoi();
    });
    const end = () => { start = null; };
    wrap.addEventListener('pointerup', end); wrap.addEventListener('pointercancel', end);
    ['X', 'Y', 'W', 'H'].forEach(a => $('#roi' + a).addEventListener('change', () => {
      state.roi = state.roi || { x: 0, y: 0, w: 64, h: 64 };
      state.roi[a.toLowerCase()] = +$('#roi' + a).value; drawRoi();
    }));
    $$('input[name=roiZoom]').forEach(el => el.addEventListener('change', () => {
      const r = state.result; if (!r) return; const z = +el.value, q = state.roi || { x: 0, y: 0, w: 64, h: 64 };
      const cx = q.x + q.w / 2, cy = q.y + q.h / 2, w = r.info.width / z, h = r.info.height / z;
      state.roi = { x: cx - w / 2, y: cy - h / 2, w, h }; drawRoi();
    }));
    $('#roiPick').addEventListener('click', () => { state.roi = null; drawRoi(); $('#roiW').value = $('#roiH').value = $('#roiX').value = $('#roiY').value = ''; });
    $('#roiReset').addEventListener('click', () => { const d = state.result.info.roi_default; state.roi = { x: d[0], y: d[1], w: d[2], h: d[3] }; drawRoi(); });
  })();

  // ------------------------------------------------------------------ khảo sát D0
  let sweeping = false, abortCtl = null;
  function geom(a, b, n) { return [...new Set(Array.from({ length: n }, (_, i) => Math.round(a * Math.pow(b / a, n === 1 ? 0 : i / (n - 1)))))]; }
  function clearSweepUI() {
    $('#sweepGrid').innerHTML = '<div class="text-muted small py-3">Chưa khảo sát.</div>';
    ['#btnCsv', '#btnCsv2'].forEach(s => { $(s).disabled = true; });
    $('#bestTable').innerHTML = '';
    $('#swProg').style.width = '0%';
    $('#swStatus').textContent = 'Chưa chạy. Mỗi lần khảo sát cố định ảnh, σ, seed, Canny, dung sai và bậc n; chỉ D₀ thay đổi.';
    SWEEP_KEYS.forEach(k => { if (charts[k]) { charts[k].data.datasets.forEach(d => { d.data = []; }); charts[k].update('none'); } });
  }
  async function runSweep() {
    if (!state.file || sweeping) return;
    if (!state.result || state.dirty || state.pending) { markPending(false); await doProcess(); }
    if (!state.result) return;
    const nyq = state.result.info.d0_max;
    let mn = clamp(+$('#swMin').value || 4, 1, nyq - 1), mx = clamp(+$('#swMax').value || 150, mn + 1, nyq);
    const steps = clamp(Math.round(+$('#swSteps').value || 12), 3, 30);
    $('#swMin').value = Math.round(mn); $('#swMax').value = Math.round(mx); $('#swSteps').value = steps;
    const list = geom(mn, mx, steps);
    sweeping = true; abortCtl = new AbortController();
    $$('[data-act=runSweep]').forEach(b => { b.disabled = true; }); $('#btnStop').disabled = false;
    state.sweep = {
      d0: [], metrics: Object.fromEntries(FILTERS.map(f => [f, Object.fromEntries(['psnr', 'ssim', 'edge_f1', 'edge_strength', 'sharpness', 'energy', 'overshoot_pct', 'overshoot_mean', 'overshoot_max'].map(k => [k, []]))])), ref_sharpness: state.result.info.ref_sharpness,
      snap: { noise: state.result.info.noise, seed: state.seed, n: state.n, cLo: state.cLo, cHi: state.cHi, tol: state.tol }
    };
    const total = list.length;
    try {
      const grid = [0, 1, 2, 3].map(i => Math.round(mn * Math.pow(mx / mn, i / 3)));
      $('#swStatus').textContent = 'Đang tạo ảnh minh họa…';
      const tr = await fetch('/api/sweep_thumbs', { method: 'POST', body: buildForm({ grid: grid.join(',') }), signal: abortCtl.signal });
      if (!tr.ok) throw new Error(await errText(tr));
      renderThumbs(await tr.json());
      for (let i = 0; i < total; i++) {
        $('#swStatus').textContent = `Đang chạy D₀ = ${list[i]} (${i + 1}/${total})…`;
        const res = await fetch('/api/sweep_point', { method: 'POST', body: buildForm({ sweep_d0: list[i] }), signal: abortCtl.signal });
        if (!res.ok) throw new Error(await errText(res));
        const j = await res.json();
        state.sweep.d0.push(list[i]);
        FILTERS.forEach(f => Object.keys(state.sweep.metrics[f]).forEach(k => state.sweep.metrics[f][k].push(j.metrics[f][k])));
        $('#swProg').style.width = ((i + 1) / total * 100) + '%';
        renderSweep();
      }
      $('#swStatus').textContent = `Hoàn tất ${total} điểm, D₀ từ ${list[0]} đến ${list[total - 1]}.`;
    } catch (e) {
      if (e.name === 'AbortError') $('#swStatus').textContent = `Đã dừng sau ${state.sweep.d0.length}/${total} điểm.`;
      else { showAlert('Lỗi khảo sát: ' + e.message); $('#swStatus').textContent = 'Lỗi.'; }
    } finally {
      sweeping = false; abortCtl = null; $$('[data-act=runSweep]').forEach(b => { b.disabled = false; }); $('#btnStop').disabled = true;
    }
  }
  $$('[data-act=runSweep]').forEach(b => b.addEventListener('click', runSweep));
  $('#btnStop').addEventListener('click', () => { if (abortCtl) abortCtl.abort(); });

  function renderThumbs(t) {
    let html = `<div class="sweep-grid" style="--cols:${t.d0.length}"><div></div>` + t.d0.map(d => `<div class="sg-head">D₀ = ${d}</div>`).join('');
    FILTERS.forEach(k => { html += `<div class="sg-label" style="color:${COLORS[k]}">${NAMES[k]}</div>` + t[k].map(u => `<img src="${u}" alt="">`).join(''); });
    $('#sweepGrid').innerHTML = html + '</div>';
  }

  function bestIdx(key, ys, s) {
    let bi = -1, bv = -Infinity;
    ys.forEach((y, i) => {
      if (y == null) return;
      const sc = key === 'sharpness' ? -Math.abs(y - s.ref_sharpness) : key === 'overshoot_pct' ? y : y;
      if (sc > bv + 1e-12) { bv = sc; bi = i; }
    });
    return bi;
  }
  const BEST_KEYS = { psnr: 'max', ssim: 'max', edge_f1: 'max', sharpness: 'ref', overshoot_pct: 'peak' };
  function renderSweep() {
    const s = state.sweep; if (!s || !s.d0.length) return;
    const gt = state.result ? state.result.info.gt : true;
    const logx = $('#swLog').checked;
    SWEEP_KEYS.forEach(key => {
      const ch = charts[key];
      ch.options.scales.x.type = logx ? 'logarithmic' : 'linear';
      ch.options.plugins.title = { display: !gt && ['psnr', 'ssim', 'edge_f1'].includes(key), text: 'Cần Ground Truth để tính chỉ số này' };
      FILTERS.forEach((f, i) => {
        const ys = s.metrics[f][key];
        const ds = ch.data.datasets[i];
        ds.data = s.d0.map((d, j) => ({ x: d, y: ys[j] }));
        const bi = BEST_KEYS[key] ? bestIdx(key, ys, s) : -1;
        ds.pointRadius = ys.map((_, j) => (j === bi ? 9 : 3));
        ds.pointStyle = ys.map((_, j) => (j === bi ? 'star' : 'circle'));
      });
      if (key === 'sharpness') ch.data.datasets[3].data = [{ x: s.d0[0], y: s.ref_sharpness }, { x: s.d0[s.d0.length - 1], y: s.ref_sharpness }];
      setMarker(ch); ch.update('none');
    });
    ['#btnCsv', '#btnCsv2'].forEach(b => { $(b).disabled = false; });
    renderBestTable(s, gt);
  }
  $('#swLog').addEventListener('change', renderSweep);
  function renderBestTable(s, gt) {
    const rows = [['psnr', 'PSNR lớn nhất', true], ['ssim', 'SSIM lớn nhất', true], ['edge_f1', 'F1 biên Canny lớn nhất', true], ['sharpness', 'Độ nét gần Ground Truth nhất', false], ['overshoot_pct', 'Đỉnh ringing (xấu nhất)', false]];
    const body = rows.filter(([, , ref]) => gt || !ref).map(([key, label]) => `<tr><td class="nm">${label}</td>${FILTERS.map(f => {
      const ys = s.metrics[f][key]; const bi = bestIdx(key, ys, s);
      return `<td>${bi < 0 ? '–' : `D₀ = <b>${s.d0[bi]}</b> <small>(${FMT[key](ys[bi])})</small>`}</td>`;
    }).join('')}</tr>`).join('');
    $('#bestTable').innerHTML = `<thead><tr><th>D₀ tốt nhất theo chỉ số</th>${FILTERS.map(f => `<th style="color:${COLORS[f]}">${NAMES[f]}</th>`).join('')}</tr></thead><tbody>${body}</tbody>`;
  }
  function csvOut() {
    const s = state.sweep; if (!s) return;
    const keys = ['psnr', 'ssim', 'edge_f1', 'edge_strength', 'sharpness', 'energy', 'overshoot_pct', 'overshoot_mean', 'overshoot_max'];
    const sn = s.snap;
    const rows = [['filter', 'D0', ...keys, 'butterworth_n', 'noise_sigma', 'seed', 'canny_lo', 'canny_hi', 'edge_tol_px'].join(',')];
    FILTERS.forEach(f => s.d0.forEach((d, i) => rows.push([f, d, ...keys.map(k => (s.metrics[f][k][i] == null ? '' : s.metrics[f][k][i])), sn.n, sn.noise, sn.seed, sn.cLo, sn.cHi, sn.tol].join(','))));
    downloadBlob(new Blob([rows.join('\n')], { type: 'text/csv' }), 'khao_sat_D0.csv');
  }
  $('#btnCsv').addEventListener('click', csvOut); $('#btnCsv2').addEventListener('click', csvOut);

  $('#btnZip').addEventListener('click', async () => {
    if (!state.file) return;
    setBusy(true);
    try {
      const res = await fetch('/api/export', { method: 'POST', body: buildForm() });
      if (!res.ok) throw new Error(await errText(res));
      downloadBlob(await res.blob(), 'ket_qua_lowpass.zip');
    } catch (e) { showAlert('Lỗi xuất kết quả: ' + e.message); } finally { setBusy(false); }
  });

  // ------------------------------------------------------------------ chế độ trình chiếu
  const SLIDES = $$('.blk[data-slide]').filter(b => b.dataset.slide !== 'export');
  let slideIdx = 0, autoTimer = null;
  function fitAll() {
    Object.values(charts).forEach(c => c.resize());
    if (typeof Plotly !== 'undefined') FILTERS.forEach(k => { const el = $('#s3d-' + k); if (el && el.data) Plotly.Plots.resize(el); });
  }
  function showSlide(i) {
    slideIdx = (i + SLIDES.length) % SLIDES.length;
    SLIDES.forEach(b => b.classList.remove('slide-on'));
    SLIDES[slideIdx].classList.add('slide-on');
    $('#pTitle').textContent = SLIDES[slideIdx].dataset.title;
    $('#pIdx').textContent = `${slideIdx + 1}/${SLIDES.length}`;
    window.scrollTo(0, 0);
    if (SLIDES[slideIdx].dataset.slide === 'psf') renderPsf3d();
    requestAnimationFrame(() => { fitAll(); setTimeout(fitAll, 150); });
  }
  async function startPresent() {
    if (!state.file) { showAlert('Hãy tải ảnh trước khi trình chiếu.'); showPage(2); return; }
    if (!state.result || state.dirty) { await doProcess(); }
    if (!state.result) return;
    state.present = true; document.body.classList.add('present'); $('#presentBar').classList.remove('d-none');
    try { await document.documentElement.requestFullscreen(); } catch { /* không bắt buộc */ }
    showSlide(0);
  }
  function stopPresent() {
    if (!state.present) return;
    state.present = false; clearInterval(autoTimer); autoTimer = null; $('#pAuto').textContent = 'Tự chạy';
    document.body.classList.remove('present'); $('#presentBar').classList.add('d-none');
    SLIDES.forEach(b => b.classList.remove('slide-on'));
    if (document.fullscreenElement) document.exitFullscreen().catch(() => { });
    showPage(Math.max(state.page, 3));
  }
  $('#btnPresent').addEventListener('click', startPresent);
  $('#pExit').addEventListener('click', stopPresent);
  $('#pPrev').addEventListener('click', () => showSlide(slideIdx - 1));
  $('#pNext').addEventListener('click', () => showSlide(slideIdx + 1));
  $('#pAuto').addEventListener('click', () => {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; $('#pAuto').textContent = 'Tự chạy'; }
    else { autoTimer = setInterval(() => showSlide(slideIdx + 1), 8000); $('#pAuto').textContent = 'Dừng tự chạy'; }
  });
  document.addEventListener('keydown', e => {
    if (!state.present) return;
    if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); showSlide(slideIdx + 1); }
    else if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); showSlide(slideIdx - 1); }
    else if (e.key === 'Escape') stopPresent();
  });
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && state.present) stopPresent(); });

  // ------------------------------------------------------------------ khởi động
  initPanelTools();
  initCharts();
  initScrollNavbar();
  clearSweepUI();
  ['gt', 'color', 'noise', 'seed', 'tol', 'cLo', 'cHi', 'd0', 'n', 'pad'].forEach(syncUI);
  showPage(1);
  window.__lab = { state, SLIDES, showSlide, startPresent };
})();
