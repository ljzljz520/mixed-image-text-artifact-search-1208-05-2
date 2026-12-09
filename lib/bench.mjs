import { performance } from 'node:perf_hooks';
import { WorkerPool } from './pool.mjs';
import { D_IMG, cosine } from './imaging.mjs';

/**
 * 80,000 条 32x32 小图特征抽取，拆分到 2 个 worker（对应双核约束）。
 * 任务按 16 个分块排队，池大小固定 2，测量端到端墙钟。
 */
export async function benchmarkSmallImageFeatures(total = 80000, workers = 2, chunkCount = 16) {
  const pool = new WorkerPool(workers, new URL('./bench-worker.mjs', import.meta.url));
  const perChunk = Math.ceil(total / chunkCount);
  const tasks = [];
  const wall0 = performance.now();
  for (let c = 0; c < chunkCount; c++) {
    const count = c === chunkCount - 1 ? total - perChunk * (chunkCount - 1) : perChunk;
    if (count <= 0) continue;
    tasks.push(pool.run({ kind: 'bench-extract', count, seedBase: 1000 + c * 7919 }));
  }
  const results = await Promise.all(tasks);
  const wallMs = performance.now() - wall0;
  await pool.terminate();
  const processed = results.reduce((s, r) => s + r.count, 0);
  const extractMsSum = results.reduce((s, r) => s + r.extractMs, 0);
  return {
    kind: 'small-image-feature-extraction',
    total: processed,
    workers,
    wallMs: Number(wallMs.toFixed(2)),
    perImageUs: Number(((wallMs * 1000) / processed).toFixed(3)),
    workerExtractMsSum: Number(extractMsSum.toFixed(2)),
    withinLimit: wallMs <= 6000,
  };
}

/** 80,000 条已抽取特征向量的全库余弦打分（单查询）。 */
export function benchmarkFeatureSearch(count = 80000, dim = D_IMG) {
  const vectors = new Float32Array(count * dim);
  let x = 0x12345678;
  for (let i = 0; i < count * dim; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    vectors[i] = ((x >>> 8) / 16777216) * 2 - 1;
  }
  const query = new Float32Array(dim);
  for (let j = 0; j < dim; j++) query[j] = Math.sin(j * 0.37) * 0.5 + 0.5;
  const scores = new Float64Array(count);
  const t0 = performance.now();
  for (let i = 0; i < count; i++) {
    scores[i] = cosine(query, vectors.subarray(i * dim, (i + 1) * dim));
  }
  const ms = performance.now() - t0;
  let top = 0;
  for (let i = 1; i < count; i++) if (scores[i] > scores[top]) top = i;
  return {
    kind: 'feature-vector-search',
    count,
    dim,
    ms: Number(ms.toFixed(2)),
    throughput: Math.round(count / (ms / 1000)),
    topIndex: top,
  };
}
