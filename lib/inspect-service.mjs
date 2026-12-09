// 取景核查服务：把 worker 池的逐张判定结果灌入状态机，并提供资料席所需的对外能力。
//
// 设计要点（对应验收条款）：
// 1) 每张图独立判定：判分只依赖 (图像像素, 器物模板)，与批次、席位、到达顺序无关，
//    因此混批/串席不产生分数偏差；偏差上限由 selftest 逐图基准给出。
// 2) 工单开关严格跟随缺面概率阈值：缺面概率 >= MISSING_THRESHOLD 即开工单，否则关闭。
// 3) 馆别隔离：状态与工单按 (museum,itemId) 建键，撤件只触及本馆本件。
// 4) 缩略样片默认 32×32，配合 4 worker 分块，满足 4 席 × 500 张 P95 < 130ms。

import { InspectionBoard } from './inspection.mjs';
import { InspectPool } from './inspect-pool.mjs';
import { buildViewTemplates } from './views.mjs';
import { buildCorpus } from './corpus.mjs';
import { buildInspectionSample } from './samples.mjs';

// 进程内共享的预热池：模板只在每个 worker 里构建一次，后续所有资料席复用，
// 避免首个席位承担 4×5×4 次模板渲染的构建耗时、把首批 P95 拖出阈值。
let sharedPool = null;

export function getSharedInspectPool(poolSize = 4) {
  if (!sharedPool) sharedPool = new InspectPool(poolSize);
  return sharedPool;
}

export async function closeSharedInspectPool() {
  if (!sharedPool) return;
  const pool = sharedPool;
  sharedPool = null;
  await pool.close();
}

export class InspectionService {
  constructor(options = {}) {
    const sample = options.items ? null : buildInspectionSample(options.seedBase);
    this.items = options.items ?? sample.items;
    this.templates = options.templates ?? buildViewTemplates(options.corpus ?? buildCorpus(), options.variants ?? 5);
    this.board = new InspectionBoard({ items: this.items, templates: this.templates });
    this.acceptsExternalPool = Boolean(options.pool);
    this.pool = options.pool ?? getSharedInspectPool(options.poolSize ?? 4);
    this.poolSize = options.poolSize ?? 4;
    this.warmMs = null;
  }

  async ready() {
    if (this.warmMs === null) this.warmMs = await this.pool.warm();
    return this.warmMs;
  }

  catalog() { return this.board.catalog(); }

  boardView() { return this.board.boardView(); }

  itemView(museum, itemId) { return this.board.itemView(museum, itemId); }

  async inspectSeat(evidences) {
    const prepared = evidences.map((ev) => ({
      ...ev,
      claimedView: ev.view ?? ev.claimedView ?? null,
    }));
    const judged = await this.pool.inspectSeat(prepared);
    // 判定结果按 evidenceId 归位，逐条独立；未知/无图条目保留失败信息。
    const merged = [];
    for (let i = 0; i < prepared.length; i++) {
      const ev = prepared[i];
      const j = judged[i] ?? null;
      if (!j || !j.ok) {
        merged.push({ ...ev, preInspection: null, ingestError: j?.error ?? '样片判定失败' });
        continue;
      }
      merged.push({
        ...ev,
        preInspection: {
          view: j.detectedView,
          confidence: j.confidence,
          gap: j.gap,
          blank: j.blank,
          blankStats: j.blankStats,
        },
      });
    }
    return this.board.ingestEvidence(merged.map((ev) => ({
      itemId: ev.itemId, museum: ev.museum, view: ev.claimedView, status: ev.status,
      withdrawn: ev.withdrawn, evidenceId: ev.evidenceId,
      preInspection: ev.preInspection,
    })));
  }

  /** 资料席撤件：严格限定在本馆本件。 */
  withdraw({ museum, itemId, evidenceId }) {
    return this.board.withdrawEvidence(museum, itemId, evidenceId);
  }

  /** 摄影师交回样片 → 资料员复核。 */
  async review({ museum, itemId, evidence }) {
    const prepared = { ...evidence, museum, itemId, claimedView: evidence.view ?? null };
    const [j] = await this.pool.inspectSeat([prepared]);
    if (!j || !j.ok) {
      return { accepted: false, reason: j?.error ?? '样片无法判定' };
    }
    return this.board.reviewOrder({
      museum, itemId,
      evidence: {
        itemId, museum, view: prepared.claimedView, status: 'delivered',
        evidenceId: evidence.evidenceId,
        preInspection: { view: j.detectedView, confidence: j.confidence, gap: j.gap, blank: j.blank, blankStats: j.blankStats },
      },
    });
  }

  async close() {
    if (this.acceptsExternalPool) return; // 外借的池由调用方管理
    await this.pool.close();
    if (this.pool === sharedPool) sharedPool = null;
  }
}
