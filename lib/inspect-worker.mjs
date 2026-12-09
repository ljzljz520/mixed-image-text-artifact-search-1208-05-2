import { parentPort } from 'node:worker_threads';
import { buildCorpus } from './corpus.mjs';
import { buildViewTemplates, describeForView, inspectAgainstTemplates } from './views.mjs';
import { decodeImage } from './png.mjs';

// 模板在 worker 内只构建一次、常驻复用；主线程只发样片，不发大体积模板。
let templates = null;
function ensureTemplates() {
  if (!templates) templates = buildViewTemplates(buildCorpus(), 5);
  return templates;
}

function inspectOne(ev) {
  const tpl = ensureTemplates();
  const itemTpl = tpl[ev.itemId];
  if (!itemTpl) return { evidenceId: ev.evidenceId ?? null, ok: false, error: `未知器物：${ev.itemId}` };
  let rgba, width, height;
  try {
    if (ev.image?.base64) {
      const dec = decodeImage(Buffer.from(ev.image.base64, 'base64'));
      rgba = dec.rgba; width = dec.width; height = dec.height;
    } else if (ev.image?.data && ev.image.w && ev.image.h) {
      rgba = new Uint8Array(Buffer.from(ev.image.data, 'base64'));
      width = ev.image.w; height = ev.image.h;
    } else {
      throw new Error('样片没有可用的图像数据');
    }
  } catch (err) {
    return { evidenceId: ev.evidenceId ?? null, itemId: ev.itemId, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const { descriptor, blankStats } = describeForView(rgba, width, height);
  const inspection = inspectAgainstTemplates(descriptor, itemTpl, blankStats);
  return {
    evidenceId: ev.evidenceId ?? null,
    itemId: ev.itemId,
    museum: ev.museum,
    ok: true,
    detectedView: inspection.view,
    confidence: inspection.confidence,
    gap: inspection.gap,
    blank: inspection.blank,
    blankStats,
    claimedView: ev.claimedView ?? ev.view ?? null,
  };
}

parentPort.on('message', (msg) => {
  const { id, task } = msg;
  try {
    if (task?.kind === 'inspect-seat') {
      const results = task.evidences.map(inspectOne);
      parentPort.postMessage({ id, ok: true, result: results });
    } else if (task?.kind === 'warm') {
      ensureTemplates();
      parentPort.postMessage({ id, ok: true, result: { warmed: true } });
    } else {
      parentPort.postMessage({ id, ok: false, error: `未知任务类型：${task?.kind}` });
    }
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err instanceof Error ? err.stack || err.message : String(err) });
  }
});
