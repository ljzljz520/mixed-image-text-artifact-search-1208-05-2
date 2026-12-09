/* 取景核查台前端：零依赖原生 JS。三态（缺片/实拍空白/已撤回）单列，
   工单开关事理由后端按缺面概率阈值判定，前端只负责展示与触发复核。 */
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const els = {
    engineDot: $('.engine-meta .dot'),
    engineMetaText: $('#engineMetaText'),
    museumFilter: $('#museumFilter'),
    itemFilter: $('#itemFilter'),
    shotFilter: $('#shotFilter'),
    seedBtn: $('#seedBtn'),
    stressBtn: $('#stressBtn'),
    refreshBtn: $('#refreshBtn'),
    thrMarker: $('#thrMarker'),
    thrValue: $('#thrValue'),
    thresholdHint: $('#thresholdHint'),
    itemCount: $('#itemCount'),
    boardStatus: $('#boardStatus'),
    inspectionList: $('#inspectionList'),
    inspectionEmpty: $('#inspectionEmpty'),
    orderCount: $('#orderCount'),
    orderList: $('#orderList'),
    reviewPanel: $('#reviewPanel'),
    footerStatus: $('#footerStatus'),
    footerMeta: $('#footerMeta'),
    toast: $('#toast'),
  };

  const STATE_LABEL = { covered: '已交齐', missing: '缺片', blank: '实拍空白', withdrawn: '已撤回' };
  const STATE_HINT = {
    covered: '该视角样片已到齐，且模型判定为本视角',
    missing: '该视角没有任何交付样片，或仅有待传空缺',
    blank: '交过片，但拍到的是空白帧——不是没交，是拍废了',
    withdrawn: '交过的样片被撤回，且尚未补回',
  };
  const VIEW_NAMES = { front: '正面', back: '背面', left: '左侧', right: '右侧' };

  let board = null;
  let catalog = [];
  let threshold = 0.5;
  let filters = { museum: '', itemId: '', shotAt: '' };
  let reviewTarget = null;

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
  function setFooter(t) { els.footerStatus.textContent = t; }
  const fmtTime = (ms) => {
    if (!ms) return '—';
    const d = new Date(Number(ms));
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const fmtProb = (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(4));

  /* ── 数据加载 ─────────────────────────── */
  async function loadCatalog() {
    const res = await fetch('/api/inspection/catalog');
    const data = await res.json();
    catalog = data.items ?? [];
    threshold = data.threshold ?? threshold;
    renderThreshold();
    renderFilters();
  }

  async function loadBoard() {
    const res = await fetch('/api/inspection/board');
    board = await res.json();
    threshold = board.threshold ?? threshold;
    renderThreshold();
    renderBoard();
  }

  function renderThreshold() {
    els.thrValue.textContent = Number(threshold).toFixed(2);
    const pct = Math.max(0, Math.min(100, Number(threshold) * 100));
    els.thrMarker.style.left = `${pct}%`;
    els.thresholdHint.textContent = `缺面概率 ≥ ${Number(threshold).toFixed(2)} 即开补拍工单；低于此值允许关闭`;
  }

  function renderFilters() {
    const museums = [...new Set(catalog.map((it) => it.museum))].sort((a, b) => a.localeCompare(b, 'zh'));
    els.museumFilter.innerHTML = '<option value="">全部馆别</option>' +
      museums.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('');
    const items = [...new Set(catalog.map((it) => it.itemId))].sort();
    els.itemFilter.innerHTML = '<option value="">全部器物</option>' +
      items.map((i) => `<option value="${escapeHtml(i)}">${escapeHtml(i)}</option>`).join('');
    const shots = [...new Set(catalog.map((it) => it.shotAt))].sort((a, b) => a - b);
    els.shotFilter.innerHTML = '<option value="">全部时刻</option>' +
      shots.map((s) => `<option value="${s}">${fmtTime(s)}</option>`).join('');
    els.museumFilter.value = filters.museum;
    els.itemFilter.value = filters.itemId;
    els.shotFilter.value = filters.shotAt;
  }

  /* ── 展示 ─────────────────────────────── */
  function filteredItems() {
    const list = board?.items ?? [];
    return list.filter((it) => (
      (!filters.museum || it.museum === filters.museum)
      && (!filters.itemId || it.itemId === filters.itemId)
      && (!filters.shotAt || String(it.shotAt) === String(filters.shotAt))
    ));
  }

  function viewChip(it, v) {
    const miss = Number(v.missingProb);
    const over = miss >= threshold;
    const bar = Math.max(2, Math.min(100, miss * 100)).toFixed(1);
    const evidenceRows = (v.evidence ?? []).map((ev) => `
      <div class="ev-row ${ev.withdrawn ? 'ev-wd' : ''} ${ev.blank ? 'ev-blank' : ''}">
        <span class="ev-id" title="${escapeHtml(ev.evidenceId)}">${escapeHtml(ev.evidenceId)}</span>
        <span class="ev-tag">${ev.withdrawn ? '已撤回' : ev.blank ? '空白帧' : '置信 ' + Number(ev.confidence).toFixed(3)}</span>
        ${!ev.withdrawn ? `<button class="mini-btn warn" data-action="withdraw-evidence"
          data-museum="${escapeHtml(it.museum)}" data-item="${escapeHtml(it.itemId)}"
          data-evidence="${escapeHtml(ev.evidenceId)}" type="button">撤件</button>` : '<span class="ev-tag muted">不计覆盖</span>'}
      </div>`).join('');
    return `<div class="view-cell state-${v.status}" title="${escapeHtml(STATE_HINT[v.status] ?? '')}">
      <div class="vc-top">
        <span class="vc-name">${escapeHtml(v.label ?? VIEW_NAMES[v.view] ?? v.view)}</span>
        <span class="vc-state">${STATE_LABEL[v.status] ?? v.status}</span>
      </div>
      <div class="vc-prob-track"><div class="vc-prob ${over ? 'over' : ''}" style="width:${bar}%"></div></div>
      <div class="vc-foot"><span class="vc-prob-label">缺面 ${fmtProb(v.missingProb)}</span>
        <span class="vc-count">${v.evidenceCount} 张证据</span></div>
      ${evidenceRows ? `<div class="ev-list">${evidenceRows}</div>` : ''}
    </div>`;
  }

  function itemCard(it) {
    const order = it.order;
    const openViews = it.views.filter((v) => v.needsReshoot);
    const allOk = openViews.length === 0;
    const viewCells = it.views.map((v) => viewChip(it, v)).join('');
    const orderNote = order && order.status === 'open'
      ? `<span class="order-tag open">补拍工单 · ${order.views.map((o) => VIEW_NAMES[o.view] ?? o.view).join('、')}</span>`
      : order && order.status === 'closed'
        ? `<span class="order-tag closed">已结单</span>` : '';
    return `<article class="item-card ${allOk ? 'ok' : 'needs'}" data-museum="${escapeHtml(it.museum)}" data-item="${escapeHtml(it.itemId)}">
      <div class="item-head">
        <div class="item-id"><span class="museum-badge">${escapeHtml(it.museum)}</span><span class="item-no">${escapeHtml(it.itemId)}</span></div>
        <div class="item-name">${escapeHtml(it.name)}</div>
        <div class="item-shot">拍摄于 ${fmtTime(it.shotAt)}</div>
        ${orderNote}
      <div class="item-actions">
        <button class="btn mini ghost" data-action="review" data-museum="${escapeHtml(it.museum)}" data-item="${escapeHtml(it.itemId)}">复核补拍</button>
      </div>
      </div>
      <div class="view-grid">${viewCells}</div>
      ${allOk ? '<div class="item-done">四个应收视角均已交齐</div>' : ''}
    </article>`;
  }

  function renderBoard() {
    const items = filteredItems();
    els.itemCount.textContent = String(items.length);
    const openOrders = (board?.orders ?? []).filter((o) => o.status === 'open');
    const needs = items.filter((it) => it.views.some((v) => v.needsReshoot)).length;
    els.boardStatus.innerHTML = `<span class="live">${items.length} 件器物</span>
      <span style="margin-left:10px">待补 ${needs}</span>
      <span style="margin-left:10px">未结工单 ${openOrders.length}</span>`;
    if (!items.length) {
      els.inspectionList.innerHTML = `<div class="seat-empty"><div class="empty-glyph">核</div>
        <p>当前筛选下没有器物</p><span>调整馆别 / 器物 / 拍摄时刻筛选，或点「载入整套样片」</span></div>`;
    } else {
      // 按馆别分组
      const groups = new Map();
      for (const it of items) {
        if (!groups.has(it.museum)) groups.set(it.museum, []);
        groups.get(it.museum).push(it);
      }
      let html = '';
      for (const [museum, list] of groups) {
        html += `<div class="museum-group"><div class="museum-group-head">${escapeHtml(museum)} · ${list.length} 件</div>
          ${list.map(itemCard).join('')}</div>`;
      }
      els.inspectionList.innerHTML = html;
    }
    renderOrders();
  }

  function renderOrders() {
    const orders = (board?.orders ?? []).filter((o) => o.status === 'open');
    els.orderCount.textContent = String(orders.length);
    if (!orders.length) {
      els.orderList.innerHTML = `<div class="order-empty">暂无未结补拍工单。缺面概率过线的视角会自动建单。</div>`;
      return;
    }
    els.orderList.innerHTML = orders.map((o) => `
      <div class="order-card" data-museum="${escapeHtml(o.museum)}" data-item="${escapeHtml(o.itemId)}">
        <div class="order-top">
          <span class="museum-badge">${escapeHtml(o.museum)}</span>
          <span class="item-no">${escapeHtml(o.itemId)}</span>
          <span class="order-time">${fmtTime(o.openedAt)}</span>
        </div>
        <div class="order-name">${escapeHtml(o.name)}</div>
        <div class="order-views">${o.views.map((v) => `<span class="view-tag">${escapeHtml(v.label ?? VIEW_NAMES[v.view] ?? v.view)}</span>`).join('')}</div>
        <div class="order-foot">
          <span class="muted">工单 ${escapeHtml(o.orderId)}</span>
          <button class="btn mini primary" data-action="review" data-museum="${escapeHtml(o.museum)}" data-item="${escapeHtml(o.itemId)}">交回样片并复核</button>
        </div>
      </div>`).join('');
  }

  /* ── 交互 ─────────────────────────────── */
  function openReviewDialog(museum, itemId) {
    reviewTarget = { museum, itemId };
    const it = (board?.items ?? []).find((x) => x.museum === museum && x.itemId === itemId);
    const need = it ? it.views.filter((v) => v.needsReshoot) : [];
    const viewOptions = ['front', 'back', 'left', 'right'].map((v) => {
      const missing = need.some((n) => n.view === v);
      return `<option value="${v}"${missing ? ' selected' : ''}>${VIEW_NAMES[v]}${missing ? '（缺）' : ''}</option>`;
    }).join('');
    els.reviewPanel.hidden = false;
    els.reviewPanel.innerHTML = `
      <div class="review-head"><h3>复核补拍 · ${escapeHtml(museum)} ${escapeHtml(itemId)}</h3>
        <button class="mini-btn" id="reviewClose" type="button">关闭</button></div>
      <p class="muted">当前缺口：${need.length ? need.map((v) => escapeHtml(v.label)).join('、') : '无（可交回任意视角样片验证）'}</p>
      <label class="field review-view-field"><span>交回视角</span>
        <select id="reviewView" class="select">${viewOptions}</select>
        <span class="muted">模型仍按样片像素独立判定；此视角仅用于空白帧归位</span>
      </label>
      <div class="review-drop" id="reviewDrop">
        拖入或点击选择摄影师交回的样片（PNG）
        <input type="file" id="reviewFile" accept="image/*" hidden />
      </div>
      <div class="review-result" id="reviewResult"></div>`;
    $('#reviewClose').addEventListener('click', () => { els.reviewPanel.hidden = true; reviewTarget = null; });
    const drop = $('#reviewDrop');
    const file = $('#reviewFile');
    drop.addEventListener('click', () => file.click());
    file.addEventListener('change', (e) => { if (e.target.files?.[0]) handleReviewFile(e.target.files[0]); });
    ['dragover', 'dragenter'].forEach((ev) => drop.addEventListener(ev, (e) => e.preventDefault()));
    drop.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer?.files?.[0]) handleReviewFile(e.dataTransfer.files[0]); });
  }

  async function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  async function handleReviewFile(file) {
    if (!reviewTarget) return;
    let base64;
    try {
      base64 = await fileToBase64(file);
    } catch { toast('样片读取失败', true); return; }
    const { museum, itemId } = reviewTarget;
    const claimedView = $('#reviewView')?.value ?? null;
    const res = await fetch('/api/inspection/review', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ museum, itemId, evidence: { evidenceId: `review-${Date.now()}`, view: claimedView, image: { base64 } } }),
    });
    const data = await res.json();
    const out = $('#reviewResult');
    if (!data.accepted) {
      out.innerHTML = `<div class="review-reject">复核未通过：${escapeHtml(data.reason ?? '样片无法判定')}</div>`;
      toast('复核未通过', true);
    } else {
      const viewLabel = VIEW_NAMES[data.detectedView] ?? data.detectedView;
      out.innerHTML = `<div class="review-accept">复核通过：模型判定为 <strong>${escapeHtml(viewLabel)}</strong>
        （置信度 ${Number(data.confidence).toFixed(3)}）${data.blank ? '，但这张是空白帧，不予覆盖' : ''}。
        ${data.closed ? '该件全部应收视角已回到阈值下，<strong>工单已自动结单</strong>。' : '仍有缺口，工单保持未结。'}</div>`;
      toast(data.closed ? '复核通过，工单已关闭' : '复核通过，仍有缺口');
      await loadBoard();
    }
  }

  async function withdrawView(museum, itemId, evidenceId) {
    const res = await fetch('/api/inspection/withdraw', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ museum, itemId, evidenceId }),
    });
    if (!res.ok) { toast('撤件失败（仅限本馆本件）', true); return; }
    await loadBoard();
    toast('已撤件并按缺面概率重判');
  }

  async function seedSample() {
    setFooter('正在载入整套样片并逐图判定…');
    try {
      const sample = await (await fetch('/api/samples/inspection')).json();
      threshold = sample.threshold ?? threshold;
      await fetch('/api/inspection/seat', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ evidence: sample.evidence }),
      });
      await loadCatalog();
      await loadBoard();
      setFooter(`已载入 ${sample.items.length} 件器物、${sample.evidence.length} 张四视角样片`);
      toast('整套样片已载入，应收视角全面展开');
    } catch (err) {
      toast(`载入失败：${err.message}`, true);
    }
  }

  async function runStress() {
    setFooter('正在回放迟到送回 / 主动撤回压测…');
    try {
      const data = await (await fetch('/api/samples/dispatch-stress')).json();
      // 迟到件按正常交付提交，撤回件按 withdrawn 提交
      const late = data.late.map((s) => ({ ...s, status: 'delivered' }));
      const wd = data.withdrawn.map((s) => ({ ...s, status: 'withdrawn' }));
      await fetch('/api/inspection/seat', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ evidence: [...late, ...wd] }),
      });
      await loadBoard();
      setFooter(`压测：迟到 ${data.late.length} 张 / 撤回 ${data.withdrawn.length} 张已回放`);
      toast(`已回放迟到 ${data.late.length} 张、撤回 ${data.withdrawn.length} 张，缺面概率据此重算`);
    } catch (err) {
      toast(`压测失败：${err.message}`, true);
    }
  }

  /* ── 事件绑定 ─────────────────────────── */
  function bindEvents() {
    els.museumFilter.addEventListener('change', () => { filters.museum = els.museumFilter.value; renderBoard(); });
    els.itemFilter.addEventListener('change', () => { filters.itemId = els.itemFilter.value; renderBoard(); });
    els.shotFilter.addEventListener('change', () => { filters.shotAt = els.shotFilter.value; renderBoard(); });
    els.seedBtn.addEventListener('click', seedSample);
    els.stressBtn.addEventListener('click', runStress);
    els.refreshBtn.addEventListener('click', async () => { await loadCatalog(); await loadBoard(); toast('已刷新'); });

    els.inspectionList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action="review"]');
      if (btn) { openReviewDialog(btn.dataset.museum, btn.dataset.item); return; }
      const wdBtn = e.target.closest('[data-action="withdraw-evidence"]');
      if (wdBtn) withdrawView(wdBtn.dataset.museum, wdBtn.dataset.item, wdBtn.dataset.evidence);
    });
    els.orderList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action="review"]');
      if (btn) openReviewDialog(btn.dataset.museum, btn.dataset.item);
    });
  }

  /* ── 初始化 ───────────────────────────── */
  async function init() {
    bindEvents();
    try {
      const health = await (await fetch('/api/health')).json();
      els.engineDot.className = 'dot dot-ok';
      els.engineMetaText.textContent = `核查引擎在线 · 藏品 ${health.corpusSize} 件`;
    } catch {
      els.engineDot.className = 'dot dot-bad';
      els.engineMetaText.textContent = '核查引擎连接失败';
    }
    try {
      await loadCatalog();
      await loadBoard();
      setFooter('就绪：可按馆别 / 器物 / 拍摄时刻展开应收视角');
    } catch (err) {
      setFooter('就绪（核查数据加载失败）');
      toast(`核查数据加载失败：${err.message}`, true);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
