/* 藏品检索窗前端：零依赖原生 JS。席位状态以客户端 cid 与服务端 sid 对齐。 */
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const els = {
    engineMetaText: $('#engineMetaText'),
    engineDot: $('.engine-meta .dot'),
    seatList: $('#seatList'),
    seatEmpty: $('#seatEmpty'),
    seatCount: $('#seatCount'),
    seatStrip: $('#seatStrip'),
    detail: $('#detail'),
    batchStatus: $('#batchStatus'),
    runBtn: $('#runBtn'),
    selftestBtn: $('#selftestBtn'),
    samplePicker: $('#samplePicker'),
    fileInput: $('#fileInput'),
    reportPanel: $('#reportPanel'),
    toast: $('#toast'),
    footerStatus: $('#footerStatus'),
    footerMeta: $('#footerMeta'),
  };

  const TYPE_LABEL = { 'no-image': '无图', blank: '空白图', image: '图片', text: '文字' };
  const STATUS_LABEL = {
    queued: '排队中', processing: '处理中', done: '完成', no_image: '无图席', error: '失败',
  };

  let deck = [];
  let seats = [];
  let seq = 0;
  const genCid = () => `c-${Date.now().toString(36)}-${++seq}-${Math.random().toString(36).slice(2, 7)}`;
  let selectedCid = null;
  let batchViews = new Map();
  let lastBatchId = null;
  let running = false;
  let pollTimer = null;
  let es = null;
  const expandedRanks = new Set();
  const cycle = { blank: 0, image: 0, text: 0 };

  /* ── 工具 ─────────────────────────────── */
  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[ch]);
  }
  function toast(message, isError = false) {
    els.toast.textContent = message;
    els.toast.classList.toggle('error', isError);
    els.toast.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => els.toast.classList.remove('show'), 2800);
  }
  function setFooter(text) { els.footerStatus.textContent = text; }
  function formatScore(v) {
    if (v === null || v === undefined || Number.isNaN(v)) return '—';
    return Number(v).toFixed(4);
  }
  function apiSeatToClient(s) {
    return {
      cid: s.id || genCid(),
      sampleId: s.sampleId ?? null,
      type: s.type,
      label: s.label || `${TYPE_LABEL[s.type] ?? '席位'}`,
      text: typeof s.text === 'string' ? s.text : '',
      imageBase64: s.image?.base64 || null,
      imageName: s.imageName || null,
    };
  }
  function bySampleId(id) { return deck.find((s) => s.sampleId === id); }
  function deckSamples(kind) { return deck.filter((s) => s.kind === kind); }

  /* ── 席位增删 ───────────────────────────── */
  function addSeat(seat) {
    seats.push(seat);
    selectedCid = seat.cid;
    renderSeatList();
    renderStrip();
    renderDetail();
    updateCounts();
  }

  function addSampleSeat(sample) {
    if (!sample) return;
    addSeat(apiSeatToClient({ ...sample, id: genCid() }));
  }

  function addNoImage() {
    const n = seats.filter((s) => s.type === 'no-image').length + 1;
    addSeat({ cid: genCid(), type: 'no-image', label: `无图请求 · 第 ${n} 个空席` , text: '', imageBase64: null });
  }

  function addCyclic(kind) {
    const list = deckSamples(kind);
    if (!list.length) { toast('标准样本尚未加载完成', true); return; }
    const sample = list[cycle[kind] % list.length];
    cycle[kind] += 1;
    addSampleSeat(sample);
  }

  function removeSeat(cid) {
    const idx = seats.findIndex((s) => s.cid === cid);
    if (idx < 0) return;
    seats.splice(idx, 1);
    if (selectedCid === cid) selectedCid = seats[Math.min(idx, seats.length - 1)]?.cid ?? null;
    renderSeatList();
    renderStrip();
    renderDetail();
    updateCounts();
  }

  function loadClientSeats(apiSeats, message) {
    seats = apiSeats.map(apiSeatToClient);
    selectedCid = seats[0]?.cid ?? null;
    batchViews = new Map();
    lastBatchId = null;
    expandedRanks.clear();
    renderSeatList();
    renderStrip();
    renderDetail();
    updateCounts();
    setBatchStatus({ done: false, seats: [] });
    if (message) toast(message);
  }

  function updateCounts() {
    els.seatCount.textContent = String(seats.length);
    els.seatEmpty.hidden = seats.length > 0;
    els.runBtn.disabled = seats.length === 0 || running;
  }

  /* ── 席位卡渲染 ────────────────────────── */
  function thumbHtml(seat) {
    if (seat.imageBase64) {
      const cls = seat.type === 'blank' ? 'seat-thumb blank-thumb' : 'seat-thumb';
      return `<img class="${cls}" src="data:image/png;base64,${seat.imageBase64}" alt="${escapeHtml(seat.label)}" />`;
    }
    return '';
  }

  function bodyHtml(seat) {
    if (seat.type === 'text') {
      return `<div class="seat-card-body">
        <textarea class="seat-textarea" data-cid="${seat.cid}" data-role="text"
          placeholder="输入文字查询，例如：青花缠枝莲纹瓷瓶">${escapeHtml(seat.text)}</textarea>
      </div>`;
    }
    if (seat.type === 'no-image') {
      return `<div class="seat-card-body"><div class="seat-noimg-body">无图像载荷 · 不参与图像/文字打分<br/>本席不生成相似榜</div></div>`;
    }
    return `<div class="seat-card-body">${thumbHtml(seat)}
      <div class="seat-noimg-body" style="min-height:64px">${escapeHtml(seat.imageName || '图像载荷')}</div></div>`;
  }

  function footHtml(seat) {
    const view = batchViews.get(seat.cid);
    const status = view?.status ?? 'queued';
    const score = view?.result?.score ?? null;
    const scoreText = seat.type === 'no-image'
      ? '<span class="seat-score null-score" data-role="score">无得分 · 不出榜</span>'
      : `<span class="seat-score ${score === null ? 'null-score' : ''}" data-role="score">最高分 ${formatScore(score)}</span>`;
    return `<div class="seat-card-foot">
      <span class="status-pill status-${status}" data-role="status">${STATUS_LABEL[status] ?? status}</span>
      ${scoreText}
    </div>`;
  }

  function renderSeatList() {
    els.seatList.innerHTML = seats.map((seat, i) => `
      <article class="seat-card ${seat.cid === selectedCid ? 'selected' : ''}" data-cid="${seat.cid}">
        <div class="seat-card-top">
          <span class="seat-no">席 ${i + 1}</span>
          <span class="type-badge type-${seat.type}">${TYPE_LABEL[seat.type]}</span>
          <span class="seat-label" title="${escapeHtml(seat.label)}">${escapeHtml(seat.label)}</span>
          <button class="seat-remove" type="button" data-action="remove" data-cid="${seat.cid}" aria-label="移除该席">×</button>
        </div>
        ${bodyHtml(seat)}
        ${footHtml(seat)}
      </article>`).join('');
  }

  function updateCardFoot(cid) {
    const card = els.seatList.querySelector(`.seat-card[data-cid="${CSS.escape(cid)}"]`);
    const seat = seats.find((s) => s.cid === cid);
    if (!card || !seat) return;
    const oldFoot = card.querySelector('.seat-card-foot');
    const wrap = document.createElement('div');
    wrap.innerHTML = footHtml(seat);
    oldFoot.replaceWith(wrap.firstElementChild);
  }

  function renderStrip() {
    if (!seats.length) { els.seatStrip.innerHTML = ''; return; }
    els.seatStrip.innerHTML = seats.map((seat, i) => {
      const view = batchViews.get(seat.cid);
      const status = view?.status ?? 'queued';
      const score = view?.result?.score ?? null;
      return `<button type="button" class="strip-chip ${seat.cid === selectedCid ? 'active' : ''}" data-cid="${seat.cid}">
        <span class="chip-top">
          <span class="chip-no">${String(i + 1).padStart(2, '0')}</span>
          <span class="chip-type type-badge type-${seat.type}">${TYPE_LABEL[seat.type]}</span>
        </span>
        <span class="chip-label">${escapeHtml(seat.label)}</span>
        <span class="chip-bottom">
          <span class="chip-status status-pill status-${status}" style="padding:1px 7px">${STATUS_LABEL[status] ?? status}</span>
          <span class="chip-score">${seat.type === 'no-image' ? '—' : formatScore(score)}</span>
        </span>
      </button>`;
    }).join('');
  }

  function setBatchStatus(batch) {
    const views = batch?.seats ?? [];
    if (!views.length) { els.batchStatus.innerHTML = '<span class="muted">未开始</span>'; return; }
    const count = (st) => views.filter((v) => v.status === st).length;
    const done = count('done') + count('no_image') + count('error');
    const parts = [`<span class="live">已终态 ${done}/${views.length}</span>`];
    if (count('processing')) parts.push(`处理中 ${count('processing')}`);
    if (count('queued')) parts.push(`排队 ${count('queued')}`);
    if (count('no_image')) parts.push(`无图席 ${count('no_image')}`);
    if (count('error')) parts.push(`<span class="error">失败 ${count('error')}</span>`);
    if (batch.done) parts[0] = `<span class="live">批次完成 · ${done}/${views.length}</span>`;
    els.batchStatus.innerHTML = parts.map((p) => `<span style="margin-right:10px">${p}</span>`).join('');
  }

  /* ── 详情与榜单 ────────────────────────── */
  function renderDetail() {
    const seat = seats.find((s) => s.cid === selectedCid);
    if (!seat) {
      els.detail.innerHTML = `<div class="detail-placeholder">
        <div class="empty-glyph large">榜</div>
        <p>选择任意席位查看状态、得分与相似榜</p>
        <span>点击左侧席卡或上方席签；检索进行中会逐席刷新</span>
      </div>`;
      return;
    }
    const index = seats.indexOf(seat);
    const view = batchViews.get(seat.cid);
    const status = view?.status ?? 'queued';
    const result = view?.result ?? null;

    let body = '';
    if (!view) {
      body = `<div class="loading-box"><span class="spinner" style="display:none"></span>
        <span>该席尚未提交。点击右上角「开始同批检索」后在此逐席查看结果。</span></div>`;
    } else if (status === 'queued' || status === 'processing') {
      body = `<div class="loading-box"><span class="spinner"></span>
        <span>${status === 'processing' ? '正在提取特征并比对藏品库…' : '排队等待处理…'}</span></div>`;
    } else if (status === 'error') {
      body = `<div class="detail-error">该席处理失败：${escapeHtml(view.error || result?.error || '未知错误')}</div>`;
    } else if (seat.type === 'no-image' || status === 'no_image') {
      body = `<div class="no-ranking">
        <div class="nr-glyph">无榜</div>
        <h3>无图席不出相似榜</h3>
        <p>这是一个未携带图像的无图请求席位，按规则不进入图像/文字打分，也不生成相似榜。
        它在批次中即时终结，不会阻塞同批的空白照片、内容图片与文字请求。</p>
      </div>`;
    } else if (result?.status === 'error') {
      body = `<div class="detail-error">该席评分失败：${escapeHtml(result.error || '未知错误')}</div>`;
    } else if (result?.ranking) {
      const isImage = result.modality === 'image';
      const all = result.ranking;
      const expanded = expandedRanks.has(seat.cid);
      const shown = expanded ? all : all.slice(0, 10);
      const blankNote = result.blank?.blank
        ? `<div class="blank-note">
             <span style="font-size:16px">◐</span>
             <div><strong>检测到这是实际拍得的空白照片</strong>（亮度均值 ${result.blank.meanLum}，
             灰度标准差 ${result.blank.std}，边缘能量 ${result.blank.edgeEnergy}）。
             本席按其<strong>独查参照</strong>独立评分，批次结果与单独查询完全一致。</div>
           </div>`
        : '';
      const rows = shown.map((row, i) => `
        <div class="rank-row ${i === 0 ? 'top1' : ''}">
          <span class="rank-no">${i + 1}</span>
          <img class="rank-thumb" src="/api/items/${encodeURIComponent(row.itemId)}/image" alt="" loading="lazy" />
          <div class="rank-info">
            <div class="rank-name">${escapeHtml(row.name)} <span style="color:var(--ink-faint);font-weight:400;font-size:11.5px">${row.itemId}</span></div>
            <div class="rank-bar-track"><div class="rank-bar" style="width:${Math.max(3, Math.min(100, row.score * 100)).toFixed(1)}%"></div></div>
          </div>
          <span class="rank-score">${formatScore(row.score)}</span>
        </div>`).join('');
      body = `${blankNote}
        <div class="rank-head">
          <h3>${isImage ? '图像相似榜' : '文字相关榜'} · 藏品库 ${all.length} 件</h3>
          <span>得分 = 特征余弦相似度（确定性计算）</span>
        </div>
        <div class="rank-list">${rows}</div>
        ${all.length > 10 ? `<button class="btn expand-btn" type="button" data-action="expand" data-cid="${seat.cid}">
          ${expanded ? '收起榜单（仅前 10）' : `展开全部 ${all.length} 名`}</button>` : ''}`;
    }

    els.detail.innerHTML = `
      <div class="detail-head">
        <span class="seat-no">席 ${index + 1}</span>
        <span class="type-badge type-${seat.type}">${TYPE_LABEL[seat.type]}</span>
        <h2 class="detail-title">${escapeHtml(seat.label)}</h2>
        <span class="status-pill status-${status}">${STATUS_LABEL[status] ?? status}</span>
        ${result?.score !== null && result?.score !== undefined && seat.type !== 'no-image'
          ? `<div class="detail-score-box"><div class="detail-score-label">榜首得分</div><div class="detail-score-value">${formatScore(result.score)}</div></div>`
          : ''}
      </div>
      <div class="detail-meta">
        ${seat.type === 'text' ? `<span class="meta-tag">查询文字：${escapeHtml(seat.text || '（空）')}</span>` : ''}
        ${seat.imageName ? `<span class="meta-tag">图像：${escapeHtml(seat.imageName)}</span>` : ''}
        ${seat.sampleId ? `<span class="meta-tag">样本编号：${escapeHtml(seat.sampleId)}</span>` : ''}
        ${view?.finishedAt ? `<span class="meta-tag">完成耗时 ${view.finishedAt - (view.startedAt ?? view.createdAt ?? view.finishedAt)} ms</span>` : ''}
      </div>
      ${body}`;
  }

  /* ── 批次执行与订阅 ─────────────────────── */
  function buildPayload() {
    return seats.map((c) => {
      const p = { id: c.cid, type: c.type, label: c.label };
      if (c.sampleId) p.sampleId = c.sampleId;
      if (c.type === 'text') p.text = c.text;
      if (c.type === 'image' || c.type === 'blank') p.image = { mime: 'image/png', base64: c.imageBase64 };
      return p;
    });
  }

  function applyBatch(batch) {
    if (!batch) return;
    for (const v of batch.seats ?? []) batchViews.set(v.sid, v);
    setBatchStatus(batch);
    renderStrip();
    for (const seat of seats) updateCardFoot(seat.cid);
    renderDetail();
    if (batch.done) finishRunning();
  }

  function applySeatView(view) {
    batchViews.set(view.sid, view);
    updateCardFoot(view.sid);
    renderStrip();
    const batch = { seats: [...batchViews.values()].filter((v) => seats.some((s) => s.cid === v.sid)) };
    setBatchStatus(batch);
    if (selectedCid === view.sid) renderDetail();
  }

  function finishRunning() {
    if (!running) return;
    running = false;
    els.runBtn.disabled = seats.length === 0;
    els.runBtn.textContent = '开始同批检索';
    clearInterval(pollTimer); pollTimer = null;
    if (es) { es.close(); es = null; }
    const doneCount = [...batchViews.values()].filter((v) => ['done', 'no_image', 'error'].includes(v.status)).length;
    setFooter(`批次 ${lastBatchId} 完成 · ${doneCount}/${seats.length} 席已出状态`);
    toast('同批检索完成，可逐席查看状态与得分');
  }

  function startPolling(batchId) {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      try {
        const res = await fetch(`/api/batches/${batchId}`);
        const batch = await res.json();
        applyBatch(batch);
        if (batch.done) clearInterval(pollTimer);
      } catch { /* 下一轮重试 */ }
    }, 400);
  }

  function watchBatch(batchId, initial) {
    applyBatch(initial);
    try {
      es = new EventSource(`/api/batches/${batchId}/events`);
      es.addEventListener('snapshot', (e) => applyBatch(JSON.parse(e.data).batch));
      es.addEventListener('seat', (e) => applySeatView(JSON.parse(e.data).seat));
      es.addEventListener('batch', (e) => applyBatch(JSON.parse(e.data).batch));
      es.onerror = () => {
        if (es) { es.close(); es = null; }
        if (!pollTimer) startPolling(batchId);
      };
    } catch {
      startPolling(batchId);
    }
  }

  async function runBatch() {
    if (running) return;
    if (!seats.length) { toast('请先编排至少一个席位', true); return; }
    const emptyText = seats.findIndex((s) => s.type === 'text' && !s.text.trim());
    if (emptyText >= 0) { toast(`第 ${emptyText + 1} 个文字席内容为空`, true); selectedCid = seats[emptyText].cid; renderSeatList(); renderDetail(); return; }
    const missingImg = seats.findIndex((s) => (s.type === 'image' || s.type === 'blank') && !s.imageBase64);
    if (missingImg >= 0) { toast(`第 ${missingImg + 1} 个图像席缺少图片数据`, true); return; }

    running = true;
    els.runBtn.disabled = true;
    els.runBtn.textContent = '检索中…';
    batchViews = new Map();
    expandedRanks.clear();
    renderStrip();
    for (const seat of seats) updateCardFoot(seat.cid);
    renderDetail();
    setFooter('正在提交同批查询…');

    try {
      const res = await fetch('/api/batches', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ seats: buildPayload() }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const data = await res.json();
      lastBatchId = data.batchId;
      setFooter(`批次 ${lastBatchId} 已建立，逐席处理中…`);
      watchBatch(lastBatchId, data.batch);
      // 兜底轮询：即使 SSE 被中间层缓冲也能逐席刷新
      setTimeout(() => { if (running && !pollTimer) startPolling(lastBatchId); }, 1500);
    } catch (err) {
      running = false;
      els.runBtn.disabled = false;
      els.runBtn.textContent = '开始同批检索';
      toast(`提交失败：${err.message}`, true);
      setFooter('提交失败');
    }
  }

  /* ── 上传图片（浏览器解码并缩放为 PNG，服务端统一特征管线） ── */
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  async function fileToSeat(file) {
    let source = null;
    try {
      source = await createImageBitmap(file);
    } catch {
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片解码失败')); };
        img.src = url;
      });
    }
    const maxDim = 512;
    const scale = Math.min(1, maxDim / Math.max(source.width, source.height));
    const w = Math.max(1, Math.round(source.width * scale));
    const h = Math.max(1, Math.round(source.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(source, 0, 0, w, h);
    if (source.close) source.close();
    const blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 编码失败'))), 'image/png'));
    const base64 = await blobToBase64(blob);
    return { cid: genCid(), type: 'image', label: `上传照片 · ${file.name}`, text: '', imageBase64: base64, imageName: file.name };
  }

  async function handleFiles(files) {
    const list = Array.from(files ?? []).filter((f) => f.type.startsWith('image/') || /\.(png|jpe?g|bmp|webp|gif)$/i.test(f.name));
    if (!list.length) { toast('请选择图片文件（PNG/JPEG/BMP 等）', true); return; }
    setFooter(`正在解码 ${list.length} 张上传照片…`);
    for (const file of list) {
      try {
        const seat = await fileToSeat(file);
        addSeat(seat);
      } catch (err) {
        toast(`「${file.name}」处理失败：${err.message}`, true);
      }
    }
    setFooter(`已加入 ${list.length} 张上传照片`);
    toast(`已加入 ${list.length} 张照片，可与其他席位同批检索`);
  }

  /* ── 验收自检报告 ───────────────────────── */
  function reportDetail(c) {
    const fmt = (n) => Number(n).toLocaleString('en-US');
    if (c.id?.startsWith('batch-size')) return `maxErr ${Number(c.maxError).toExponential(1)}`;
    if (c.id === 'perf-80k-features') return `${fmt(c.total)}条 · ${c.wallMs}ms`;
    if (c.id === 'perf-80k-search') return `${fmt(c.count)}×${c.dim} · ${c.ms}ms`;
    if (c.id === 'quality-photo-top1') return `${c.hit}/${c.total} 命中`;
    if (c.id === 'quality-text-top1') return `${c.hits?.length ?? 0}/6 命中`;
    if (c.id === 'deck-shape') return `${c.total} 席`;
    if (c.id === 'no-image-nonblocking') return `建批 ${c.createMs}ms`;
    return c.pass ? '' : '见详情';
  }

  function renderReport(report) {
    const items = report.checks.map((c) => `
      <div class="report-item ${c.pass ? 'pass' : 'fail'}">
        <span class="report-icon">${c.pass ? '通过' : '失败'}</span>
        <span class="r-name">${escapeHtml(c.name)}</span>
        <span class="r-detail">${escapeHtml(reportDetail(c))}</span>
      </div>`).join('');
    const p = report.performance;
    const fmt = (n) => Number(n).toLocaleString('en-US');
    const benchText = [
      `分数全局最大误差：${report.maxScoreError}（容差 ${report.tolerance}，批次 ${report.batchSizes.join('/')}）`,
      `8 万小图特征抽取：${p.extraction.wallMs} ms / ${p.extraction.workers} worker（限 6000 ms），${p.extraction.perImageUs} µs/条`,
      `8 万特征向量检索：${fmt(p.search.count)}×${p.search.dim} 余弦打分 ${p.search.ms} ms（${fmt(p.search.throughput)} 条/秒）`,
      `自检总耗时：${report.elapsedMs} ms`,
    ].join('\n');
    els.reportPanel.hidden = false;
    els.reportPanel.innerHTML = `
      <button class="btn ghost report-close" id="reportClose" type="button">关闭报告</button>
      <h3>验收自检报告 · ${report.ok ? '<span style="color:var(--jade-deep)">全部条款通过</span>' : '<span style="color:var(--vermilion-deep)">存在未通过项</span>'}</h3>
      <div class="report-grid">${items}</div>
      <div class="report-bench">${escapeHtml(benchText)}</div>`;
    $('#reportClose').addEventListener('click', () => { els.reportPanel.hidden = true; });
    els.reportPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function runSelftest() {
    els.selftestBtn.disabled = true;
    const old = els.selftestBtn.textContent;
    els.selftestBtn.textContent = '自检运行中…';
    setFooter('正在运行验收自检（批次一致性 / 隔离 / 8 万性能）…');
    try {
      const res = await fetch('/api/selftest', { method: 'POST' });
      const report = await res.json();
      renderReport(report);
      setFooter(report.ok ? '验收自检全部通过' : '验收自检存在失败项，请查看报告');
      toast(report.ok ? '验收自检全部通过' : '自检存在失败项', !report.ok);
    } catch (err) {
      toast(`自检请求失败：${err.message}`, true);
    } finally {
      els.selftestBtn.disabled = false;
      els.selftestBtn.textContent = old;
    }
  }

  /* ── 样本选择器 ────────────────────────── */
  function populatePicker() {
    const groups = [
      { kind: 'content', label: '有内容的图（24 张实拍样本）' },
      { kind: 'blank', label: '实际拍得的空白图（3 张）' },
      { kind: 'text', label: '文字请求（6 条）' },
    ];
    els.samplePicker.innerHTML = '<option value="">选择标准样本…</option>' + groups.map((g) => {
      const list = deckSamples(g.kind);
      if (!list.length) return '';
      return `<optgroup label="${g.label}">${list.map((s) =>
        `<option value="${s.sampleId}">${escapeHtml(s.label)}</option>`).join('')}</optgroup>`;
    }).join('');
  }

  /* ── 事件绑定 ─────────────────────────── */
  function bindEvents() {
    $('#addNoImage').addEventListener('click', addNoImage);
    $('#addBlank').addEventListener('click', () => addCyclic('blank'));
    $('#addImage').addEventListener('click', () => addCyclic('content'));
    $('#addText').addEventListener('click', () => addCyclic('text'));
    $('#uploadBtn').addEventListener('click', () => els.fileInput.click());
    els.fileInput.addEventListener('change', (e) => { handleFiles(e.target.files); e.target.value = ''; });
    $('#addSampleBtn').addEventListener('click', () => {
      const id = els.samplePicker.value;
      if (!id) { toast('请先在下拉框选择一个样本', true); return; }
      addSampleSeat(bySampleId(id));
    });
    $('#loadDemoBtn').addEventListener('click', async () => {
      try {
        const res = await fetch('/api/samples/demo');
        const data = await res.json();
        loadClientSeats(data.seats, '已载入四类同排演示：无图×2、空白图×1、内容图×2、文字×1');
      } catch (err) { toast(`载入演示失败：${err.message}`, true); }
    });
    $('#loadDeckBtn').addEventListener('click', () => {
      if (!deck.length) { toast('标准样本尚未加载', true); return; }
      loadClientSeats(deck, `已载入同一套标准样本 ${deck.length} 席（批次 1/2/31/32/33 验收所用）`);
    });
    $('#clearBtn').addEventListener('click', () => loadClientSeats([], '已清空席位'));
    els.runBtn.addEventListener('click', runBatch);
    els.selftestBtn.addEventListener('click', runSelftest);

    // 事件委托：删除 / 选择 / 展开 / 文字编辑
    els.seatList.addEventListener('click', (e) => {
      const removeBtn = e.target.closest('[data-action="remove"]');
      if (removeBtn) { removeSeat(removeBtn.dataset.cid); return; }
      const card = e.target.closest('.seat-card');
      if (card && !e.target.closest('textarea')) { selectedCid = card.dataset.cid; renderSeatList(); renderStrip(); renderDetail(); }
    });
    els.seatList.addEventListener('input', (e) => {
      if (e.target.dataset.role === 'text') {
        const seat = seats.find((s) => s.cid === e.target.dataset.cid);
        if (seat) seat.text = e.target.value;
      }
    });
    els.seatStrip.addEventListener('click', (e) => {
      const chip = e.target.closest('.strip-chip');
      if (!chip) return;
      selectedCid = chip.dataset.cid;
      renderSeatList(); renderStrip(); renderDetail();
    });
    els.detail.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action="expand"]');
      if (!btn) return;
      if (expandedRanks.has(btn.dataset.cid)) expandedRanks.delete(btn.dataset.cid);
      else expandedRanks.add(btn.dataset.cid);
      renderDetail();
    });

    // 拖放上传
    const panel = $('.seat-panel');
    ['dragover', 'dragenter'].forEach((ev) => panel.addEventListener(ev, (e) => { e.preventDefault(); }));
    panel.addEventListener('drop', (e) => {
      e.preventDefault();
      if (e.dataTransfer?.files?.length) handleFiles(e.dataTransfer.files);
    });
  }

  /* ── 初始化 ───────────────────────────── */
  async function init() {
    bindEvents();
    try {
      const health = await (await fetch('/api/health')).json();
      els.engineDot.className = 'dot dot-ok';
      els.engineMetaText.textContent = `引擎在线 · 2 worker · 藏品 ${health.corpusSize} 件 · 标准样本 ${health.deckSize} 席`;
      els.footerMeta.textContent = `node ${(navigator.userAgent.match(/Chrome\/(\d+)/)?.[1] ?? 'web')} 客户端 · 特征维度 ${1304}`;
    } catch {
      els.engineDot.className = 'dot dot-bad';
      els.engineMetaText.textContent = '引擎连接失败，请确认服务已启动';
    }
    try {
      const data = await (await fetch('/api/samples/deck')).json();
      deck = data.seats;
      populatePicker();
    } catch {
      toast('标准样本加载失败', true);
    }
    try {
      const demo = await (await fetch('/api/samples/demo')).json();
      loadClientSeats(demo.seats);
      setFooter('已预置四类同排演示席位，点击「开始同批检索」查看逐席结果');
    } catch {
      setFooter('就绪（演示样本加载失败，可手动添加席位）');
    }
    updateCounts();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
