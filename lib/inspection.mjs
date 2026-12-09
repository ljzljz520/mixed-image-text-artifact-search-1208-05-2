// 取景缺失核查 + 补拍派工。
//
// 判定严格跟随视角识别模型给出的缺面概率：某应收视角的缺面概率过线（>= MISSING_THRESHOLD）
// 即开补拍工单，回到阈值以下即关闭。覆盖置信度只由“未撤回、非空白、按模型判为目标视角”
// 的样本贡献，因此：
//   · 缺片（missing）：该视角没有任何交付样片（含待传空缺）；
//   · 实拍空白（blank）：有过交付，但都是实际拍得的空白帧；
//   · 已撤回（withdrawn）：有过交付，但样片被撤回且未补回。
// 一张空白帧与一张待传空缺同为“该视角无覆盖”，但归入不同的子状态，便于资料员分辨。

import { randomUUID } from 'node:crypto';
import {
  VIEW_IDS, VIEW_LABELS, MISSING_THRESHOLD, D_VIEW,
  describeForView, inspectAgainstTemplates,
} from './views.mjs';
import { decodeImage } from './png.mjs';

/** 一件器物的核查状态机。所有器物只按 (museum,itemId) 建工单，撤件也只及本馆本件。 */
export class InspectionBoard {
  /**
   * @param {object} options
   * @param {Array} options.items   器物目录：{itemId,museum,shotAt,name,requiredViews}
   * @param {object} options.templates  每件器物各视角模板（buildViewTemplates 产出）
   */
  constructor({ items, templates }) {
    this.templates = templates;
    this.items = new Map();
    this.orders = new Map(); // `${museum}|${itemId}` → 补拍工单
    for (const it of items) this.addItem(it);
  }

  addItem(item) {
    const required = (item.requiredViews ?? VIEW_IDS).filter((v) => VIEW_IDS.includes(v));
    const record = {
      itemId: item.itemId,
      museum: item.museum,
      name: item.name ?? '',
      shotAt: item.shotAt ?? null,
      requiredViews: required,
      evidence: [],
      viewState: {},
    };
    for (const v of required) {
      record.viewState[v] = { covered: false, coverage: 0, missingProb: 1, status: 'missing', evidenceCount: 0 };
    }
    this.items.set(this.key(item.museum, item.itemId), record);
    this.#recompute(record);
    return record;
  }

  key(museum, itemId) { return `${museum}|${itemId}`; }

  getItem(museum, itemId) { return this.items.get(this.key(museum, itemId)) ?? null; }

  /** 器物目录视图（供界面按馆别、器物、拍摄时刻展开）。 */
  catalog() {
    return [...this.items.values()].map((r) => ({
      itemId: r.itemId, museum: r.museum, name: r.name, shotAt: r.shotAt,
      requiredViews: r.requiredViews,
    }));
  }

  /**
   * 登记一批证据并经模型判定。判分对每张图独立进行，结果只随 (器物,视角) 走，
   * 不继承邻席；同时登记多个馆别、多个席位的混批也逐条独立。
   * 可传入已由 worker 判定好的 `inspection`，避免主线程重复解码。
   * @param {Array} evidences {itemId,museum,view,status?,withdrawn?,image,preInspection?}
   */
  ingestEvidence(evidences) {
    const results = [];
    for (const ev of evidences) {
      const rec = this.getItem(ev.museum, ev.itemId);
      if (!rec) { results.push({ evidenceId: ev.evidenceId ?? null, ok: false, error: `未知器物：${ev.museum}/${ev.itemId}` }); continue; }
      let inspection = ev.preInspection ?? null;
      let blankStats = ev.preInspection?.blankStats ?? null;
      if (!inspection) {
        let rgba, width, height;
        try {
          ({ rgba, width, height } = resolveEvidenceImage(ev));
        } catch (err) {
          results.push({ evidenceId: ev.evidenceId ?? null, itemId: ev.itemId, ok: false, error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        const { descriptor, blankStats: described } = describeForView(rgba, width, height);
        blankStats = described;
        inspection = inspectAgainstTemplates(descriptor, this.templates[ev.itemId], blankStats);
      }
      const withdrawn = ev.status === 'withdrawn' || ev.withdrawn === true;
      const record = {
        evidenceId: ev.evidenceId ?? randomUUID(),
        itemId: ev.itemId,
        museum: ev.museum,
        claimedView: ev.view ?? ev.claimedView ?? null,
        detectedView: inspection.view,
        confidence: inspection.confidence,
        gap: inspection.gap,
        blank: inspection.blank,
        blankStats,
        withdrawn,
        inspection,
      };
      rec.evidence.push(record);
      this.#dedupe(rec, record);
      this.#recompute(rec);
      results.push({
        evidenceId: record.evidenceId, itemId: ev.itemId, museum: ev.museum,
        ok: true, detectedView: record.detectedView, confidence: record.confidence,
        blank: record.blank, withdrawn,
      });
    }
    return results;
  }

  /** 撤回一条证据（资料席操作只作用于本馆本件；调用方需传对 (museum,itemId)）。 */
  withdrawEvidence(museum, itemId, evidenceId) {
    const rec = this.getItem(museum, itemId);
    if (!rec) return false;
    const ev = rec.evidence.find((e) => e.evidenceId === evidenceId);
    if (!ev) return false;
    ev.withdrawn = true;
    ev.status = 'withdrawn';
    this.#recompute(rec);
    return true;
  }

  /** 单件器物的完整核查视图：应收视角、逐视角三态、缺面概率、工单。 */
  itemView(museum, itemId) {
    const rec = this.getItem(museum, itemId);
    if (!rec) return null;
    const order = this.orders.get(this.key(museum, itemId)) ?? null;
    return {
      itemId: rec.itemId,
      museum: rec.museum,
      name: rec.name,
      shotAt: rec.shotAt,
      requiredViews: rec.requiredViews,
      views: rec.requiredViews.map((v) => this.#viewView(rec, v)),
      order: order ? orderView(order) : null,
      scoreError: rec.scoreError ?? 0,
    };
  }

  /** 全部器物的展开视图（按馆别、拍摄时刻、器物排序）。 */
  boardView() {
    const rows = [...this.items.values()].map((rec) => this.itemView(rec.museum, rec.itemId));
    rows.sort((a, b) => (
      a.museum.localeCompare(b.museum, 'zh')
      || (a.shotAt ?? 0) - (b.shotAt ?? 0)
      || a.itemId.localeCompare(b.itemId)
    ));
    const orders = [...this.orders.values()].map(orderView);
    return { items: rows, orders };
  }

  /**
   * 摄影师补拍后交回样片 → 资料员复核。样片重新走模型判定；复核通过则并入证据、
   * 重算缺面概率并按阈值自动关闭工单；不通过则保留工单为待补。
   */
  reviewOrder({ museum, itemId, evidence }) {
    const rec = this.getItem(museum, itemId);
    if (!rec) throw new Error(`未知器物：${museum}/${itemId}`);
    const key = this.key(museum, itemId);
    const order = this.orders.get(key);
    if (!order) throw new Error('该器物没有待复核的补拍工单');
    const [result] = this.ingestEvidence([{ ...evidence, museum, itemId }]);
    if (!result?.ok) {
      return { accepted: false, reason: result?.error ?? '样片无法解析', order: orderView(order) };
    }
    const live = this.orders.get(key) ?? null;
    // 本次复核样片已让该件所有应收视角回到阈值以下 → 结单
    const closed = !live || live.status === 'closed';
    return {
      accepted: true,
      detectedView: result.detectedView,
      confidence: result.confidence,
      blank: result.blank,
      closed,
      order: live ? orderView(live) : orderView(order),
    };
  }

  // ── 内部：重算覆盖/缺面概率并按阈值维护工单 ─────────────
  // 同一件器物内同一 evidenceId 视为同一条样片的重新提交：以最新判定覆盖旧记录，
  // 避免重复点「载入整套样片」或重复回放压测时，证据行与覆盖值被重复累加。
  #dedupe(rec, latest) {
    const latestIndex = rec.evidence.length - 1;
    let keep = -1;
    for (let i = latestIndex - 1; i >= 0; i--) {
      if (rec.evidence[i].evidenceId === latest.evidenceId) { keep = i; break; }
    }
    if (keep >= 0) rec.evidence.splice(keep, 1);
  }

  #recompute(rec) {
    for (const v of rec.requiredViews) {
      const coverage = coverageForView(v, rec.evidence);
      const missingProb = Math.max(0, Math.min(1, 1 - coverage));
      const state = rec.viewState[v];
      state.coverage = coverage;
      state.missingProb = missingProb;
      state.covered = coverage > 0 && missingProb < MISSING_THRESHOLD;
      state.status = this.#classify(rec, v, state);
      state.evidenceCount = rec.evidence.filter((e) => effectiveView(e) === v).length;
    }
    this.#syncOrder(rec);
  }

  #classify(rec, view, state) {
    if (state.covered) return 'covered';
    // 空白帧本身不含视角信息，按提交时声明的视角归类；非空白帧按模型推断的视角归类。
    const forView = rec.evidence.filter((e) => effectiveView(e) === view);
    const delivered = forView.filter((e) => !e.withdrawn);
    if (forView.length === 0) return 'missing';
    if (delivered.length === 0) return 'withdrawn';
    // 有过交付但都没建立覆盖：若交付的都是实拍空白帧 → 实拍空白；
    // 若非空白但取景/归属不确定，按缺片派工。
    if (delivered.every((e) => e.blank)) return 'blank';
    return 'missing';
  }

  #viewView(rec, view) {
    const state = rec.viewState[view];
    const order = this.orders.get(this.key(rec.museum, rec.itemId));
    return {
      view,
      label: VIEW_LABELS[view],
      status: state.status,
      coverage: round4(state.coverage),
      missingProb: round4(state.missingProb),
      threshold: MISSING_THRESHOLD,
      needsReshoot: state.missingProb >= MISSING_THRESHOLD,
      evidenceCount: state.evidenceCount,
      inOrder: Boolean(order && order.status === 'open'),
      evidence: rec.evidence
        .filter((e) => effectiveView(e) === view)
        .map((e) => ({
          evidenceId: e.evidenceId,
          detectedView: e.detectedView,
          claimedView: e.claimedView,
          confidence: round4(e.confidence),
          gap: round4(e.gap),
          blank: e.blank,
          withdrawn: e.withdrawn,
        })),
    };
  }

  #syncOrder(rec) {
    const key = this.key(rec.museum, rec.itemId);
    const openViews = rec.requiredViews.filter((v) => rec.viewState[v].missingProb >= MISSING_THRESHOLD);
    const existing = this.orders.get(key);
    if (openViews.length > 0) {
      if (!existing || existing.status === 'closed') {
        this.orders.set(key, {
          orderId: `wo-${rec.museum}-${rec.itemId}-${randomUUID().slice(0, 8)}`,
          museum: rec.museum, itemId: rec.itemId, name: rec.name,
          views: openViews.slice(),
          openedAt: Date.now(), closedAt: null, status: 'open',
          history: [{ at: Date.now(), action: 'open', views: openViews.slice() }],
        });
      } else {
        // 对应的缺口集合发生变化就刷新工单视角，并随缺面概率收敛收窄
        const same = existing.views.length === openViews.length && existing.views.every((v, i) => v === openViews[i]);
        if (!same) {
          existing.views = openViews.slice();
          existing.history.push({ at: Date.now(), action: 'update', views: openViews.slice() });
        }
      }
    } else if (existing && existing.status === 'open') {
      existing.status = 'closed';
      existing.closedAt = Date.now();
      existing.views = [];
      existing.history.push({ at: Date.now(), action: 'close', views: [] });
    }
  }
}

function orderView(order) {
  return {
    orderId: order.orderId,
    museum: order.museum,
    itemId: order.itemId,
    name: order.name,
    views: order.views.map((v) => ({ view: v, label: VIEW_LABELS[v] })),
    status: order.status,
    openedAt: order.openedAt,
    closedAt: order.closedAt,
    history: order.history,
  };
}

function resolveEvidenceImage(ev) {
  if (ev.image?.base64) {
    const buf = Buffer.from(String(ev.image.base64), 'base64');
    return decodeImage(buf);
  }
  if (ev.image?.rgba && ev.image.w && ev.image.h) {
    const raw = Buffer.isBuffer(ev.image.rgba)
      ? ev.image.rgba
      : Buffer.from(String(ev.image.rgba), 'base64');
    return { width: ev.image.w, height: ev.image.h, rgba: new Uint8Array(raw) };
  }
  if (ev.image?.data && ev.image.w && ev.image.h) {
    return { width: ev.image.w, height: ev.image.h, rgba: Buffer.from(String(ev.image.data), 'base64') };
  }
  throw new Error('样片没有可用的图像数据');
}

function round4(x) { return Number(x.toFixed(4)); }

/** 证据的有效视角：空白帧无视角信息，按其提交声明；非空白按模型推断。 */
export function effectiveView(ev) {
  return ev.blank ? (ev.claimedView ?? ev.inspection.view) : ev.inspection.view;
}

/**
 * 某视角的覆盖置信度：取所有“未撤回、非空白、按有效视角归属该视角”的证据的最大置信度。
 * 空白帧不贡献覆盖（它在 #classify 里单独归为实拍空白），因而不会被当作“已交”。
 */
export function coverageForView(view, evidence) {
  let best = 0;
  for (const ev of evidence) {
    if (ev.withdrawn || ev.blank) continue;
    if (effectiveView(ev) !== view) continue;
    if (ev.inspection.confidence > best) best = ev.inspection.confidence;
  }
  return best;
}

/** 逐张图独立推断的参考分数（不经任何批次上下文），供偏差比对。 */
export function independentViewScore(templates, itemId, rgba, width, height) {
  const { descriptor, blankStats } = describeForView(rgba, width, height);
  return inspectAgainstTemplates(descriptor, templates[itemId], blankStats);
}

export function missingProbability(view, evidence) {
  const cov = coverageForView(view, evidence);
  return Math.max(0, Math.min(1, 1 - cov));
}

export { MISSING_THRESHOLD, VIEW_IDS, VIEW_LABELS, D_VIEW };
