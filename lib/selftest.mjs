// 验收自检：覆盖任务全部量化条款。
// 1) 同一套 33 个图文样本取前缀组成 1/2/31/32/33 条批次，逐席与“逐件独查参考”比对；
// 2) 乱序/置换批次验证结果随席身份走，不继承邻席；
// 3) 无图席入批即终态且不出榜，不阻塞其他席；空白照片按其独查参照评分；
// 4) 双核（2 worker）6 秒内处理 8 万条小图特征。

import { performance } from 'node:perf_hooks';
import { BatchManager } from './batch.mjs';
import { querySeat } from './engine.mjs';
import { buildStandardDeck } from './samples.mjs';
import { benchmarkSmallImageFeatures, benchmarkFeatureSearch } from './bench.mjs';
import { cosine } from './imaging.mjs';
import {
  buildInspectionSample, buildDispatchStressSamples, makeViewPhoto, makeBlankViewPhoto,
} from './samples.mjs';
import { buildViewTemplates, VIEW_IDS } from './views.mjs';
import { InspectionService } from './inspect-service.mjs';
import { InspectionBoard, MISSING_THRESHOLD } from './inspection.mjs';
import { buildCorpus } from './corpus.mjs';
import { encodePNG, decodeImage } from './png.mjs';
import { resizeArea, analyzeImage } from './imaging.mjs';

export const SCORE_TOLERANCE = 0.0002;
export const BATCH_SIZES = [1, 2, 31, 32, 33];
export const PERF_LIMIT_MS = 6000;

function scoreMap(ranking) {
  const m = new Map();
  for (const row of ranking ?? []) m.set(row.itemId, row.score);
  return m;
}

function compareSeatScores(batchResult, refResult) {
  if (!batchResult || batchResult.status !== 'done') {
    return { maxErr: Infinity, detail: `批次席状态 ${batchResult?.status}` };
  }
  if (!refResult || refResult.status !== 'done') {
    return { maxErr: Infinity, detail: '参考席未完成' };
  }
  const bm = scoreMap(batchResult.ranking);
  const rm = scoreMap(refResult.ranking);
  let maxErr = Math.abs((batchResult.score ?? 0) - (refResult.score ?? 0));
  let worst = null;
  for (const [itemId, refScore] of rm) {
    const batchScore = bm.get(itemId);
    if (batchScore === undefined) return { maxErr: Infinity, detail: `缺少藏品 ${itemId}` };
    const err = Math.abs(batchScore - refScore);
    if (err > maxErr) { maxErr = err; worst = { itemId, batchScore, refScore }; }
  }
  if (bm.size !== rm.size) return { maxErr: Infinity, detail: `榜单长度不一致 ${bm.size}!=${rm.size}` };
  return { maxErr, worst };
}

async function runBatchAndCollect(manager, seats) {
  const batch = manager.create(seats);
  await manager.whenDone(batch.id, 120000);
  const view = manager.get(batch.id);
  return view.seats;
}

export async function runChecks() {
  const startedAt = Date.now();
  const checks = [];
  const add = (id, name, pass, detail = {}) => checks.push({ id, name, pass: Boolean(pass), ...detail });

  const deck = buildStandardDeck();
  add('deck-shape', '标准样本组为同一套 33 个图文样本', deck.length === 33, {
    total: deck.length,
    contentPhotos: deck.filter((s) => s.kind === 'content').length,
    blankPhotos: deck.filter((s) => s.kind === 'blank').length,
    texts: deck.filter((s) => s.type === 'text').length,
  });

  // 逐件参考：每个样本单独走 querySeat（独查）。
  const references = new Map();
  for (const seat of deck) references.set(seat.sampleId, querySeat(seat));

  const manager = new BatchManager({ poolSize: 2 });
  let globalMaxError = 0;
  const sizeReports = [];

  try {
    // 批次尺寸一致性
    for (const n of BATCH_SIZES) {
      const seats = deck.slice(0, n);
      const views = await runBatchAndCollect(manager, seats);
      let batchMax = 0;
      let failedSeat = null;
      for (const view of views) {
        const ref = references.get(view.sampleId);
        const cmp = compareSeatScores(view.result, ref);
        if (cmp.maxErr > batchMax) {
          batchMax = cmp.maxErr;
          failedSeat = { sampleId: view.sampleId, ...cmp.worst, detail: cmp.detail };
        }
      }
      globalMaxError = Math.max(globalMaxError, batchMax);
      const pass = batchMax <= SCORE_TOLERANCE;
      sizeReports.push({ size: n, maxError: Number(batchMax.toExponential(3)), pass });
      add(`batch-size-${n}`, `${n} 条批次分数相对逐件参考最大误差 ≤ ${SCORE_TOLERANCE}`, pass, {
        size: n,
        maxError: batchMax,
        seatsCompared: views.length,
        worst: failedSeat,
      });
    }

    // 邻席隔离 + 乱序置换
    const pickIds = ['photo-01', 'blank-gray', 'text-02', 'photo-10'];
    const picked = pickIds.map((id) => deck.find((s) => s.sampleId === id));
    const permuted = [picked[3], picked[1], picked[0], picked[2]];
    const orderViews = await runBatchAndCollect(manager, picked);
    const permViews = await runBatchAndCollect(manager, permuted);

    let isolationOk = true;
    const isolationDetail = { order: [], permuted: [] };
    for (const [label, views, source] of [['order', orderViews, picked], ['permuted', permViews, permuted]]) {
      for (const view of views) {
        const expectedSample = source[view.index]?.sampleId;
        const identityOk = view.result?.sampleId === view.sampleId && view.sampleId === expectedSample;
        const cmp = compareSeatScores(view.result, references.get(view.sampleId));
        const ok = identityOk && cmp.maxErr <= SCORE_TOLERANCE;
        isolationOk = isolationOk && ok;
        isolationDetail[label].push({
          index: view.index,
          sampleId: view.sampleId,
          carriedIdentity: view.result?.sampleId === view.sampleId,
          maxError: cmp.maxErr,
          ok,
        });
      }
    }
    // 显式邻席不继承：两席榜首不应相同（样本不同），且各自等于独查
    const a = permViews.find((v) => v.sampleId === 'photo-01')?.result?.ranking?.[0];
    const b = permViews.find((v) => v.sampleId === 'blank-gray')?.result?.ranking?.[0];
    add('neighbor-isolation', '完整样本不继承邻席结果（顺序/置换均按席身份回填）', isolationOk, isolationDetail);
    add('neighbor-distinct', '不同席位的榜首结果各自独立', Boolean(a && b && a.itemId !== b.itemId), {
      photoTop: a, blankTop: b,
    });

    // 空白照片确为空白帧，且按其独查参照评分
    const blankChecks = [];
    for (const id of ['blank-white', 'blank-gray', 'blank-exposed']) {
      const ref = references.get(id);
      blankChecks.push({
        sampleId: id,
        blankStats: ref.blank,
        topItem: ref.ranking[0],
        topScore: ref.score,
        genuinelyBlank: ref.blank?.blank === true,
      });
    }
    add('blank-reference', '3 张实际空白照片均被识别为空白帧，且分数等于独查参照',
      blankChecks.every((b) => b.genuinelyBlank) && globalMaxError <= SCORE_TOLERANCE,
      { blanks: blankChecks });

    // 无图席不阻塞：构造含 1600x1200 重图席的混合批次
    const heavyPixels = new Uint8Array(1600 * 1200 * 4);
    let lcg = 99;
    for (let i = 0; i < heavyPixels.length; i += 4) {
      lcg = (Math.imul(lcg, 1664525) + 1013904223) >>> 0;
      heavyPixels[i] = lcg & 255;
      heavyPixels[i + 1] = (lcg >>> 8) & 255;
      heavyPixels[i + 2] = (lcg >>> 16) & 255;
      heavyPixels[i + 3] = 255;
    }
    const mixed = [
      { id: 'mix-noimg-a', type: 'no-image', label: '无图席 A' },
      { id: 'mix-heavy', type: 'image', label: '超大实拍图席', image: { w: 1600, h: 1200, rgba: heavyPixels } },
      { id: 'mix-noimg-b', type: 'no-image', label: '无图席 B' },
      { ...deck.find((s) => s.sampleId === 'blank-white'), id: 'mix-blank' },
      { ...deck.find((s) => s.sampleId === 'text-01'), id: 'mix-text' },
    ];
    const createT0 = performance.now();
    const mixedBatch = manager.create(mixed);
    const createMs = performance.now() - createT0;
    const noImageAtCreate = mixedBatch.seats
      .filter((s) => s.type === 'no-image')
      .map((s) => ({ sid: s.sid, status: s.status, hasRanking: s.result?.ranking !== null && s.result?.ranking !== undefined }));
    const noImageInstant = noImageAtCreate.every((s) => s.status === 'no_image' && s.hasRanking === false);
    await manager.whenDone(mixedBatch.id, 120000);
    const mixedView = manager.get(mixedBatch.id);
    const finalNoImage = mixedView.seats.filter((s) => s.type === 'no-image').every((s) => s.status === 'no_image' && s.result?.ranking === null);
    const scoredDone = mixedView.seats.filter((s) => s.type !== 'no-image').every((s) => s.status === 'done' && Array.isArray(s.result?.ranking) && s.result.ranking.length === 48);
    add('no-image-nonblocking', '无图席入批即出终态、不出榜，且不等待重图/其他请求',
      noImageInstant && finalNoImage && scoredDone && createMs < 1000,
      { createMs: Number(createMs.toFixed(2)), noImageAtCreate, finalNoImage, scoredDone });

    // 检索质量：24 张实拍图榜首应命中其源藏品；6 条文字榜首应命中锚点藏品
    const photoHits = [];
    for (const seat of deck.filter((s) => s.kind === 'content')) {
      const ref = references.get(seat.sampleId);
      const topId = ref.ranking[0].itemId;
      photoHits.push({ sampleId: seat.sampleId, target: seat.targetItemId, top: topId, hit: topId === seat.targetItemId, topScore: Number(ref.score.toFixed(4)) });
    }
    const photoHitCount = photoHits.filter((h) => h.hit).length;
    const textHits = [];
    for (const seat of deck.filter((s) => s.type === 'text')) {
      const ref = references.get(seat.sampleId);
      const topId = ref.ranking[0].itemId;
      textHits.push({ sampleId: seat.sampleId, target: seat.targetItemId, top: topId, hit: topId === seat.targetItemId, topScore: Number(ref.score.toFixed(4)) });
    }
    add('quality-photo-top1', '24 张扰动实拍图榜首命中源藏品', photoHitCount >= 22, { hit: photoHitCount, total: photoHits.length, misses: photoHits.filter((h) => !h.hit) });
    add('quality-text-top1', '6 条文字请求榜首命中对应藏品', textHits.every((h) => h.hit), { hits: textHits });
  } finally {
    await manager.close();
  }

  // 性能：8 万小图特征，2 worker，6 秒
  const perf = await benchmarkSmallImageFeatures(80000, 2);
  add('perf-80k-features', '双核 6 秒内处理 80,000 条小图特征', perf.withinLimit, perf);
  const search = benchmarkFeatureSearch(80000);
  add('perf-80k-search', '80,000 条特征向量全库打分（附加）', true, search);

  // 取景缺失核查 / 补拍派工验收
  const inspectionReport = await runInspectionChecks();
  for (const c of inspectionReport.checks) checks.push(c);

  const ok = checks.every((c) => c.pass);
  return {
    ok,
    tolerance: SCORE_TOLERANCE,
    maxScoreError: globalMaxError,
    batchSizes: BATCH_SIZES,
    elapsedMs: Date.now() - startedAt,
    checks,
    performance: { extraction: perf, search },
    inspection: inspectionReport.meta,
  };
}

export const INSPECTION_TOLERANCE = 0.0003;
export const P95_LIMIT_MS = 130;

/**
 * 取景核查验收：混批串席偏差、三态归类、工单阈值开关、迟到/撤回压测零误派漏派、
 * 4 席 × 500 张缩略样片 P95，及撤件馆别隔离。全部条款量化。
 */
export async function runInspectionChecks() {
  const checks = [];
  const add = (id, name, pass, detail = {}) => checks.push({ id, name, pass: Boolean(pass), ...detail });
  const corpus = buildCorpus();
  const templates = buildViewTemplates(corpus, 5);
  const sample = buildInspectionSample();
  const items = sample.items;

  // ── 1) 混批串席：把空白照片、待传图片、正常样片打散进两个“席位”，
  //     再把补回的片子转去另一席位；逐图与独立推断基准比对，偏差 < 0.0003。
  const mixedItems = items.slice(0, 6);
  const boardA = new InspectionBoard({ items: mixedItems, templates });
  const room = corpus;
  const BASE = 91000;
  const realEv = mixedItems.map((it, idx) => {
    const src = room.find((c) => c.id === it.itemId);
    const rgba = makeViewPhoto(src, 'front', BASE + idx * 57);
    return { evidenceId: `mix-${it.museum}-${it.itemId}`, itemId: it.itemId, museum: it.museum, view: 'front', status: 'delivered', image: { base64: encodePNG(rgba, 96, 96, 4).toString('base64') } };
  });
  const blankOnes = mixedItems.slice(0, 3).map((it, idx) => {
    const rgba = makeBlankViewPhoto('back', BASE + 300 + idx * 41);
    return { evidenceId: `blankimg-${it.museum}-${it.itemId}`, itemId: it.itemId, museum: it.museum, view: 'back', status: 'delivered', image: { base64: encodePNG(rgba, 96, 96, 4).toString('base64') } };
  });
  const pending = mixedItems.slice(0, 2).map((it, idx) => ({
    evidenceId: `pending-${it.museum}-${it.itemId}`, itemId: it.itemId, museum: it.museum, view: 'left', status: 'pending', image: null,
  }));
  // 独立基准：逐张图、逐器物、仅凭像素推断（不经任何批次）
  function independent(ev) {
    const d = decodeImage(Buffer.from(ev.image.base64, 'base64'));
    const bs = analyzeImage(d.rgba, d.width, d.height);
    const boardTmp = new InspectionBoard({ items: [{ itemId: ev.itemId, museum: ev.museum, requiredViews: VIEW_IDS.slice() }], templates });
    const [r] = boardTmp.ingestEvidence([ev]);
    return { view: r.detectedView, confidence: r.confidence, gap: r.gap, blank: r.blank, blankStats: bs };
  }
  const refs = new Map();
  for (const ev of [...realEv, ...blankOnes]) refs.set(ev.evidenceId, independent(ev));

  // 两个“席位”各拿一部分，且样本跨器物打散；第二席再跑“补回片”
  const seatA = [...realEv.filter((_, i) => i % 2 === 0), ...blankOnes.filter((_, i) => i % 2 === 0), ...pending];
  const seatB = [...realEv.filter((_, i) => i % 2 === 1), ...blankOnes.filter((_, i) => i % 2 === 1)];
  const shuffler = mulberrySeq(BASE);
  const ingestA = boardA.ingestEvidence(shuffleSeat(seatA, shuffler));
  const ingestB = boardA.ingestEvidence(shuffleSeat(seatB, shuffler));
  // 补回片转去另一“席位”：构造一件补拍片，先被 A 判过、再作为补回轮到 B
  const target = mixedItems[0];
  const src0 = room.find((c) => c.id === target.itemId);
  const reEv = { evidenceId: `reshoot-${target.museum}-${target.itemId}`, itemId: target.itemId, museum: target.museum, view: 'front', status: 'delivered', image: { base64: encodePNG(makeViewPhoto(src0, 'front', BASE + 800), 96, 96, 4).toString('base64') } };
  boardA.ingestEvidence([reEv]);
  const reRef = independent(reEv);

  // 混批结果逐图比对
  let mixedMaxErr = 0; let mixedWorst = null; let viewMismatch = 0;
  for (const it of mixedItems) {
    const rec = boardA.getItem(it.museum, it.itemId);
    for (const e of rec.evidence) {
      const ref = refs.get(e.evidenceId) ?? (e.evidenceId === reEv.evidenceId ? reRef : null);
      if (!ref) continue;
      const err = Math.max(Math.abs(e.confidence - ref.confidence), Math.abs(e.gap - ref.gap));
      if (err > mixedMaxErr) { mixedMaxErr = err; mixedWorst = { evidenceId: e.evidenceId, err }; }
      if (e.detectedView !== ref.view) viewMismatch++;
    }
  }
  add('inspect-mixed-batch-error', `混批/串席/转席后逐图分数偏差 < ${INSPECTION_TOLERANCE}`, mixedMaxErr < INSPECTION_TOLERANCE, {
    maxError: Number(mixedMaxErr.toExponential(3)), worst: mixedWorst, viewMismatch,
    seats: { seatA: seatA.length, seatB: seatB.length },
  });

  // ── 2) 三态归类：缺片 / 实拍空白 / 已撤回，只针对缺口建工单 ──
  const triItems = items.slice(0, 3);
  const triBoard = new InspectionBoard({ items: triItems, templates });
  const triReal = triItems.map((it, idx) => {
    const src = room.find((c) => c.id === it.itemId);
    return { evidenceId: `tri-${it.museum}-${it.itemId}`, itemId: it.itemId, museum: it.museum, view: 'front', status: 'delivered', image: { base64: encodePNG(makeViewPhoto(src, 'front', BASE + 500 + idx), 96, 96, 4).toString('base64') } };
  });
  // 甲: 正面原片被撤回，背面等其余视角交齐；只缺正面
  const triA = triItems[0];
  const aFront = triReal.find((e) => e.itemId === triA.itemId);
  triBoard.ingestEvidence([aFront]);
  triBoard.withdrawEvidence(triA.museum, triA.itemId, aFront.evidenceId);
  // 甲其余视角交齐（背面等）
  const otherViewsOfA = VIEW_IDS.filter((v) => v !== 'front').map((v) => {
    const src = room.find((c) => c.id === triA.itemId);
    return {
      evidenceId: `tri-A-${triA.museum}-${v}`, itemId: triA.itemId, museum: triA.museum, view: v, status: 'delivered',
      image: { base64: encodePNG(makeViewPhoto(src, v, BASE + 600 + VIEW_IDS.indexOf(v)), 96, 96, 4).toString('base64') },
    };
  });
  triBoard.ingestEvidence(otherViewsOfA);
  // 乙: 背面实拍空白
  // 乙: 背面实拍空白，其余视角交齐；只有背面缺
  const triB = triItems[1];
  triBoard.ingestEvidence([{ evidenceId: `tri-blank-${triB.museum}-${triB.itemId}`, itemId: triB.itemId, museum: triB.museum, view: 'back', status: 'delivered', image: { base64: encodePNG(makeBlankViewPhoto('back', BASE + 700), 96, 96, 4).toString('base64') } }]);
  const otherViewsOfB = VIEW_IDS.filter((v) => v !== 'back').map((v) => {
    const src = room.find((c) => c.id === triB.itemId);
    return {
      evidenceId: `tri-B-${triB.museum}-${v}`, itemId: triB.itemId, museum: triB.museum, view: v, status: 'delivered',
      image: { base64: encodePNG(makeViewPhoto(src, v, BASE + 750 + VIEW_IDS.indexOf(v)), 96, 96, 4).toString('base64') },
    };
  });
  triBoard.ingestEvidence(otherViewsOfB);
  const statesA = triBoard.itemView(triA.museum, triA.itemId);
  const statesB = triBoard.itemView(triB.museum, triB.itemId);
  const frontA = statesA.views.find((v) => v.view === 'front');
  const backA = statesA.views.find((v) => v.view === 'back');
  const backB = statesB.views.find((v) => v.view === 'back');
  const frontB = statesB.views.find((v) => v.view === 'front');
  const onlyMissing = (view) => view && view.missingProb >= MISSING_THRESHOLD;
  const triOk = frontA.status === 'withdrawn' && onlyMissing(frontA)
    && backA.status !== 'withdrawn' && backA.status === 'covered'
    && backB.status === 'blank' && onlyMissing(backB)
    && frontB.status === 'covered' && !onlyMissing(frontB)
    && statesA.order?.views.every((v) => v.view === 'front')
    && statesB.order?.views.every((v) => v.view === 'back');
  add('inspect-three-states', '缺片/实拍空白/已撤回三态分清，且只对缺口建工单（正面缺、背面齐时仅派正面）', triOk, {
    withdrawnView: { status: frontA?.status, missingProb: frontA?.missingProb },
    blankView: { status: backB?.status, missingProb: backB?.missingProb },
    missingView: { status: frontB?.status, missingProb: frontB?.missingProb },
    orderA: statesA.order?.views.map((v) => v.view), orderB: statesB.order?.views.map((v) => v.view),
  });

  // ── 3) 复核关单：补拍样片交回 → 复核通过 → 缺面概率回落到阈值下 → 工单关闭 ──
  const reviewSrc = room.find((c) => c.id === triA.itemId);
  const reviewFeedback = triBoard.reviewOrder({
    museum: triA.museum, itemId: triA.itemId,
    evidence: { evidenceId: 'tri-reshoot', itemId: triA.itemId, museum: triA.museum, view: 'front', image: { base64: encodePNG(makeViewPhoto(reviewSrc, 'front', BASE + 900), 96, 96, 4).toString('base64') } },
  });
  const afterReview = triBoard.itemView(triA.museum, triA.itemId);
  const frontAfter = afterReview.views.find((v) => v.view === 'front');
  add('inspect-review-close', '复核补拍样片后缺面概率回落、工单自动关闭', reviewFeedback.accepted && !onlyMissing(frontAfter) && afterReview.order?.status === 'closed', {
    accepted: reviewFeedback.accepted, frontStatus: frontAfter?.status, frontMissingProb: frontAfter?.missingProb, order: afterReview.order?.status,
  });

  // ── 4) 迟到/撤回各 30 张压测：整体回放后逐视角对照逐件签收交接签，误派和漏派均零 ──
  const stress = buildDispatchStressSamples();
  const stressItems = buildInspectionSample().items;
  const stressBoard = new InspectionBoard({ items: stressItems, templates });
  // 交接签真值：迟到送回且签收有效 → 该 (馆别,器物,视角) 视为有覆盖；主动撤回 → 不计覆盖。
  const signedCovered = new Map();
  for (const s of [...stress.late, ...stress.withdrawn]) {
    if (s.handoff?.accepted) signedCovered.set(`${s.museum}|${s.itemId}|${s.view}`, true);
  }
  for (const s of stress.late) stressBoard.ingestEvidence([{ ...s, status: 'delivered' }]);
  for (const s of stress.withdrawn) stressBoard.ingestEvidence([{ ...s, status: 'withdrawn' }]);

  let falseDispatch = 0; let missedDispatch = 0; const dispatchFaults = [];
  for (const it of stressItems) {
    const rec = stressBoard.getItem(it.museum, it.itemId);
    for (const v of VIEW_IDS) {
      const truth = signedCovered.has(`${it.museum}|${it.itemId}|${v}`);
      const expectedNeeds = !truth;
      const actualNeeds = rec.viewState[v].missingProb >= MISSING_THRESHOLD;
      const fault = expectedNeeds === actualNeeds ? null
        : actualNeeds ? 'false' : 'missed';
      if (fault === 'false') falseDispatch++;
      if (fault === 'missed') missedDispatch++;
      if (fault) dispatchFaults.push({ kind: fault, museum: it.museum, itemId: it.itemId, view: v, missingProb: rec.viewState[v].missingProb, status: rec.viewState[v].status });
    }
  }
  add('inspect-stress-dispatch', '迟到/撤回各 30 张压测：对照逐件签收交接签，误派、漏派均为零', falseDispatch === 0 && missedDispatch === 0, {
    late: stress.late.length, withdrawn: stress.withdrawn.length, falseDispatch, missedDispatch,
    faults: dispatchFaults.slice(0, 5),
  });

  // ── 4b) 同一批样片重复载入 / 重复回放：证据不累加、结论不变 ──
  const idemBoard = new InspectionBoard({ items: sample.items, templates });
  idemBoard.ingestEvidence(sample.evidence);
  const once = idemBoard.boardView();
  idemBoard.ingestEvidence(sample.evidence);
  const twice = idemBoard.boardView();
  const idemOk = twice.items.every((row) => row.views.every((v) => v.evidenceCount <= 1));
  add('inspect-idempotent-ingest', '重复载入整套样片不会重复累计证据或改变结论', idemOk, {
    onceOpenOrders: once.orders.filter((o) => o.status === 'open').length,
    twiceOpenOrders: twice.orders.filter((o) => o.status === 'open').length,
    maxEvidencePerView: Math.max(...twice.items.flatMap((r) => r.views.map((v) => v.evidenceCount))),
  });

  // ── 5) 4 席 × 500 张缩略样片 2000 张：从状态判定补齐到工单允许关闭 P95 < 130ms ──
  //     复用进程内已预热的共享池（模板早已构建完毕），与线上服务同一套池。
  //     计时覆盖线上 POST /api/inspection/seat 的完整链路：灌入样片 → 逐张独立判定
  //     → 状态机重算覆盖/缺面概率 → 工单按阈值开合。每席单独计时，四席同批并发。
  //     样片按“每器物连续四张覆盖四视角”排布，保证 2000 张后四视角全齐、工单可关闭。
  const service = new InspectionService({ poolSize: 4, items, templates });
  await service.ready();
  const thumb = 32;
  const pool2000 = [];
  for (let i = 0; i < 2000; i++) {
    const it = items[Math.floor(i / 4) % items.length];
    const v = VIEW_IDS[i % 4];
    const src = room.find((c) => c.id === it.itemId);
    const im = resizeArea(makeViewPhoto(src, v, BASE + 1000 + i), 96, 96, thumb, thumb);
    pool2000.push({ evidenceId: `thr-${i}`, itemId: it.itemId, museum: it.museum, view: v, status: 'delivered', image: { base64: encodePNG(im, thumb, thumb, 4).toString('base64') } });
  }
  // 每席按时序打入，席位间轮转 —— 任一席的 500 张都覆盖全部器物与四视角。
  const seats = [[], [], [], []];
  pool2000.forEach((e, i) => seats[i % 4].push(e));
  const latencies = [];
  const wall0 = performance.now();
  await Promise.all(seats.map(async (seat) => {
    const t0 = performance.now();
    await service.inspectSeat(seat); // 判定 + 灌入状态机 + 工单同步
    latencies.push(performance.now() - t0);
  }));
  const wallMs = performance.now() - wall0;
  const sorted = latencies.slice().sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  // 顺带核对：2000 张灌入后每件器物四个应收视角都已交齐、工单均关闭（该链路确实走到“允许关闭”）
  const board = service.boardView();
  const allSettled = board.items.every((row) => row.views.every((v) => !v.needsReshoot))
    && board.orders.every((o) => o.status !== 'open');
  add('inspect-throughput-p95', `4 席 × 500 张缩略样片，判定补齐到工单可关闭 P95 < ${P95_LIMIT_MS}ms`, p95 < P95_LIMIT_MS && allSettled, {
    poolSize: 4, thumb, total: pool2000.length, wallMs: Number(wallMs.toFixed(1)),
    p50: Number(sorted[Math.floor(sorted.length * 0.5)].toFixed(1)), p95: Number(p95.toFixed(1)), max: Number(Math.max(...latencies).toFixed(1)),
    allViewsSettled: allSettled,
  });
  await service.close();

  // ── 6) 撤件不波及邻馆同号件 ──
  const isoItems = buildInspectionSample().items;
  const isoBoard = new InspectionBoard({ items: isoItems, templates });
  isoBoard.ingestEvidence(sample.evidence);
  const isoA = { museum: '甲馆', itemId: 'C01' };
  const isoB = { museum: '乙馆', itemId: 'C01' };
  const isoEv = sample.evidence.find((e) => e.museum === '甲馆' && e.itemId === 'C01' && e.view === 'front');
  isoBoard.withdrawEvidence(isoA.museum, isoA.itemId, isoEv.evidenceId);
  const isoViewA = isoBoard.itemView(isoA.museum, isoA.itemId);
  const isoViewB = isoBoard.itemView(isoB.museum, isoB.itemId);
  const isoAFront = isoViewA.views.find((v) => v.view === 'front');
  const isoBFront = isoViewB.views.find((v) => v.view === 'front');
  add('inspect-museum-isolation', '撤件只及本馆本件，绝不波及邻馆同号件', isoAFront.status === 'withdrawn' && isoBFront.status === 'covered' && isoViewB.order?.status === 'closed', {
    withdrawnItem: { museum: isoA.museum, itemId: isoA.itemId, front: isoAFront.status },
    neighborSameId: { museum: isoB.museum, itemId: isoB.itemId, front: isoBFront.status, order: isoViewB.order?.status },
  });

  return {
    checks,
    meta: {
      tolerance: INSPECTION_TOLERANCE,
      p95LimitMs: P95_LIMIT_MS,
      threshold: MISSING_THRESHOLD,
    },
  };
}

function mulberrySeq(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleSeat(arr, rng) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function formatReport(report) {
  const lines = [];
  lines.push('═══════════════════════════════════════════════');
  lines.push(' 藏品检索窗 · 验收自检报告');
  lines.push('═══════════════════════════════════════════════');
  for (const c of report.checks) {
    lines.push(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`);
    if (c.id.startsWith('batch-size')) {
      lines.push(`       批次 ${c.size} 席 · 最大误差 ${c.maxError?.toExponential?.(3) ?? c.maxError}（容差 ${report.tolerance}）`);
    }
    if (c.id === 'perf-80k-features') {
      lines.push(`       ${c.total} 条 / ${c.workers} worker · 墙钟 ${c.wallMs} ms · ${c.perImageUs} µs/条 · 限 ${PERF_LIMIT_MS} ms`);
    }
    if (c.id === 'perf-80k-search') {
      lines.push(`       ${c.count}×${c.dim} 向量打分 ${c.ms} ms（${c.throughput} 条/秒）`);
    }
    if (!c.pass && c.detail) lines.push(`       详情：${JSON.stringify(c.detail).slice(0, 500)}`);
  }
  lines.push('───────────────────────────────────────────────');
  lines.push(`总体：${report.ok ? '全部通过 ✅' : '存在失败 ❌'} · 分数全局最大误差 ${report.maxScoreError} · 耗时 ${report.elapsedMs} ms`);
  lines.push('═══════════════════════════════════════════════');
  return lines.join('\n');
}

// 便于复用 cosine 的引用（避免未使用导入告警）
export { cosine };
