import { parentPort } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { extractImageFeatures } from './imaging.mjs';

// 生成确定性的 32x32 小图像素（模拟已解码的小图），逐张抽取特征。
function fillSmallImage(rgba, seed) {
  let x = seed >>> 0;
  const n = rgba.length / 4;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    const o = i * 4;
    rgba[o] = (x >>> 24) & 255;
    rgba[o + 1] = ((x >>> 16) & 255) ^ ((i * 7 + seed) & 255);
    rgba[o + 2] = (x >>> 8) & 255;
    rgba[o + 3] = 255;
  }
}

parentPort.on('message', (msg) => {
  const { id, task } = msg;
  try {
    if (task?.kind === 'bench-extract') {
      const { count, seedBase, size = 32 } = task;
      const rgba = new Uint8Array(size * size * 4);
      const t0 = performance.now();
      let checksum = 0;
      for (let i = 0; i < count; i++) {
        fillSmallImage(rgba, (seedBase + i * 2654435761) >>> 0);
        const f = extractImageFeatures(rgba, size, size);
        checksum += f[0] + f[7] + f[14];
      }
      const extractMs = performance.now() - t0;
      parentPort.postMessage({ id, ok: true, result: { count, extractMs, checksum } });
    } else {
      parentPort.postMessage({ id, ok: false, error: `未知基准任务：${task?.kind}` });
    }
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: String(err?.stack || err) });
  }
});
