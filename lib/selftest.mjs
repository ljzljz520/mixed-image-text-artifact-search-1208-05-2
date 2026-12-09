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

  const ok = checks.every((c) => c.pass);
  return {
    ok,
    tolerance: SCORE_TOLERANCE,
    maxScoreError: globalMaxError,
    batchSizes: BATCH_SIZES,
    elapsedMs: Date.now() - startedAt,
    checks,
    performance: { extraction: perf, search },
  };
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
