// 确定性小图特征管线：区域平均缩放 + 亮度网格 / 梯度网格 / 色彩网格 / 颜色直方图。
// 所有计算无随机数、无共享可变状态，批内每席独立，批大小不影响分数。

export const GRID = 16;
export const HIST_BINS = 8;
export const D_IMG = GRID * GRID + GRID * GRID + GRID * GRID * 3 + HIST_BINS * 3; // 256+256+768+24 = 1304

// 各特征块在拼接向量中的相对权重（cosine 会整体归一化，权重决定块贡献占比）。
const BLOCK_WEIGHTS = { lum: 2.0, edge: 1.1, color: 1.1, hist: 0.5 };

/** Area-average resize of an RGBA raster. Output is a fresh Uint8Array RGBA. */
export function resizeArea(src, sw, sh, dw, dh) {
  const out = new Uint8Array(dw * dh * 4);
  for (let dy = 0; dy < dh; dy++) {
    const sy0 = Math.floor((dy * sh) / dh);
    const sy1 = Math.min(sh, Math.ceil(((dy + 1) * sh) / dh));
    for (let dx = 0; dx < dw; dx++) {
      const sx0 = Math.floor((dx * sw) / dw);
      const sx1 = Math.min(sw, Math.ceil(((dx + 1) * sw) / dw));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let p = (sy * sw + sx0) * 4;
        for (let sx = sx0; sx < sx1; sx++, p += 4) {
          r += src[p]; g += src[p + 1]; b += src[p + 2]; a += src[p + 3]; n++;
        }
      }
      const o = (dy * dw + dx) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round(a / n);
    }
  }
  return out;
}

export function luminance(r, g, b) {
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function unitNormalizeBlock(block, centerMean) {
  const n = block.length;
  let mean = 0;
  if (centerMean) {
    for (let i = 0; i < n; i++) mean += block[i];
    mean /= n;
    for (let i = 0; i < n; i++) block[i] -= mean;
  }
  let norm = 0;
  for (let i = 0; i < n; i++) norm += block[i] * block[i];
  norm = Math.sqrt(norm);
  if (norm > 1e-12) for (let i = 0; i < n; i++) block[i] /= norm;
  return block;
}

/**
 * Extract the deterministic image feature vector (length D_IMG, L2-normalized blocks).
 * @param {Uint8Array} rgba source RGBA pixels
 */
export function extractImageFeatures(rgba, width, height) {
  const small = resizeArea(rgba, width, height, GRID, GRID);
  const lum = new Float32Array(GRID * GRID);
  const color = new Float32Array(GRID * GRID * 3);
  for (let i = 0; i < GRID * GRID; i++) {
    const o = i * 4;
    lum[i] = luminance(small[o], small[o + 1], small[o + 2]);
    color[i * 3] = small[o] / 255;
    color[i * 3 + 1] = small[o + 1] / 255;
    color[i * 3 + 2] = small[o + 2] / 255;
  }

  // Sobel gradient energy on the luminance grid.
  const edge = new Float32Array(GRID * GRID);
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const xm = Math.max(0, x - 1), xp = Math.min(GRID - 1, x + 1);
      const ym = Math.max(0, y - 1), yp = Math.min(GRID - 1, y + 1);
      const tl = lum[ym * GRID + xm], tc = lum[ym * GRID + x], tr = lum[ym * GRID + xp];
      const ml = lum[y * GRID + xm], mr = lum[y * GRID + xp];
      const bl = lum[yp * GRID + xm], bc = lum[yp * GRID + x], br = lum[yp * GRID + xp];
      const gx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const gy = (bl + 2 * bc + br) - (tl + 2 * tc + tr);
      edge[y * GRID + x] = Math.min(1, Math.sqrt(gx * gx + gy * gy));
    }
  }

  // RGB histogram from the full-resolution raster (8 bins per channel).
  const hist = new Float32Array(HIST_BINS * 3);
  const pixels = width * height;
  for (let i = 0; i < pixels; i++) {
    const o = i * 4;
    hist[Math.min(HIST_BINS - 1, (rgba[o] * HIST_BINS) >> 8)] += 1;
    hist[HIST_BINS + Math.min(HIST_BINS - 1, (rgba[o + 1] * HIST_BINS) >> 8)] += 1;
    hist[HIST_BINS * 2 + Math.min(HIST_BINS - 1, (rgba[o + 2] * HIST_BINS) >> 8)] += 1;
  }
  for (let i = 0; i < hist.length; i++) hist[i] /= pixels * 1; // each channel sums to 1

  unitNormalizeBlock(lum, true);
  unitNormalizeBlock(edge, false);
  // Center each color channel across the grid so global white balance shifts do not dominate.
  for (let c = 0; c < 3; c++) {
    let mean = 0;
    for (let i = 0; i < GRID * GRID; i++) mean += color[i * 3 + c];
    mean /= GRID * GRID;
    for (let i = 0; i < GRID * GRID; i++) color[i * 3 + c] -= mean;
  }
  unitNormalizeBlock(color, false);
  unitNormalizeBlock(hist, false);

  for (let i = 0; i < lum.length; i++) lum[i] *= BLOCK_WEIGHTS.lum;
  for (let i = 0; i < edge.length; i++) edge[i] *= BLOCK_WEIGHTS.edge;
  for (let i = 0; i < color.length; i++) color[i] *= BLOCK_WEIGHTS.color;
  for (let i = 0; i < hist.length; i++) hist[i] *= BLOCK_WEIGHTS.hist;

  const out = new Float32Array(D_IMG);
  let p = 0;
  out.set(lum, p); p += lum.length;
  out.set(edge, p); p += edge.length;
  out.set(color, p); p += color.length;
  out.set(hist, p);
  return out;
}

/** Cheap photographic statistics used to confirm a frame is genuinely blank. */
export function analyzeImage(rgba, width, height) {
  let sum = 0, sumSq = 0;
  const n = width * height;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const l = luminance(rgba[o], rgba[o + 1], rgba[o + 2]);
    sum += l;
    sumSq += l * l;
  }
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  const std = Math.sqrt(variance);

  // Raw Sobel energy on the downscaled luminance grid (not the normalized feature block).
  const small = resizeArea(rgba, width, height, GRID, GRID);
  const lum = new Float32Array(GRID * GRID);
  for (let i = 0; i < GRID * GRID; i++) {
    const o = i * 4;
    lum[i] = luminance(small[o], small[o + 1], small[o + 2]);
  }
  let edgeSum = 0;
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const xm = Math.max(0, x - 1), xp = Math.min(GRID - 1, x + 1);
      const ym = Math.max(0, y - 1), yp = Math.min(GRID - 1, y + 1);
      const tl = lum[ym * GRID + xm], tc = lum[ym * GRID + x], tr = lum[ym * GRID + xp];
      const ml = lum[y * GRID + xm], mr = lum[y * GRID + xp];
      const bl = lum[yp * GRID + xm], bc = lum[yp * GRID + x], br = lum[yp * GRID + xp];
      const gx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const gy = (bl + 2 * bc + br) - (tl + 2 * tc + tr);
      edgeSum += Math.sqrt(gx * gx + gy * gy);
    }
  }
  const edgeEnergy = edgeSum / (GRID * GRID);
  const blank = std < 0.075 && edgeEnergy < 0.12;
  return { meanLum: Number(mean.toFixed(5)), std: Number(std.toFixed(5)), edgeEnergy: Number(edgeEnergy.toFixed(5)), blank };
}

export function cosine(a, b) {
  let dot = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) dot += a[i] * b[i];
  let na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) na += a[i] * a[i];
  for (let i = 0; i < b.length; i++) nb += b[i] * b[i];
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 1e-12 ? dot / denom : 0;
}
