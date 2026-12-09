// 视角识别模型：确定性 16×16 亮度网格 + 8×8 梯度方向直方图（HOG）描述子，
// 与每件器物各应收视角的参考模板做余弦比对，再用“最佳视角—次佳视角”间隔的
// logistic 映射得到该视角的覆盖置信度，缺面概率 = 1 − 覆盖置信度。
//
// 全流程无随机数、无共享可变状态：给定同一张图像和同一件器物，任何进程、
// 任何批次、任何席位下的分数逐位相同，因此混批/串席不会引入分数偏差。

import { resizeArea, luminance, GRID } from './imaging.mjs';
import { mulberry32 } from './corpus.mjs';

export const VIEW_IDS = ['front', 'back', 'left', 'right'];
export const VIEW_LABELS = { front: '正面', back: '背面', left: '左侧', right: '右侧' };

/** 反映射为“该视角就是照片实际视角”的 logistic 温度；间隔越大置信度越接近 1。 */
export const VIEW_TEMP = 0.04;

/** 缺面概率过线阈：>= 该值需补拍（开工单），否则可关闭。 */
export const MISSING_THRESHOLD = 0.5;

const CELLS = 8;              // HOG 空间格 8×8
const BINS = 8;               // 每个空间格的梯度方向分箱
const LUM_DIM = GRID * GRID;  // 16×16 = 256
export const D_VIEW = LUM_DIM + CELLS * CELLS * BINS; // 256 + 512 = 768

// 参考视角的确定性“拍摄工位”几何：背面镜像，左右各带一档剪切与偏置，
// 四个视角各配一条方向性的光照梯度，使正/背在亮度重心上可分。
export const VIEW_OFFSET = { front: -3, back: 3, left: -5, right: 5 };
export const VIEW_SHEAR = 0.18;

function shadeFactor(view, x, y, w, h) {
  const ty = y / h, tx = x / w;
  switch (view) {
    case 'front': return 1.05 - 0.08 * ty;
    case 'back': return 0.98 + 0.08 * ty;
    case 'left': return 1.04 - 0.12 * tx;
    case 'right': return 0.96 + 0.12 * tx;
    default: return 1;
  }
}

/**
 * 由正面原始图生成某视角的参考/样片渲染。确定性（给定 seed）。
 * 几何变换（镜像/剪切/偏置）+ 方向光照 + 轻微传感器噪点，模拟实拍工位。
 */
export function renderStationView(rgba, width, height, view, seed = 0) {
  const rng = mulberry32(seed >>> 0);
  const out = new Uint8Array(width * height * 4);
  const yaw = view === 'left' ? -1 : view === 'right' ? 1 : 0;
  const flip = view === 'back';
  const off = VIEW_OFFSET[view] ?? 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let u = flip ? width - 1 - x : x;
      let sx = u + Math.round((y - height / 2) * VIEW_SHEAR * yaw) + off;
      sx = Math.max(0, Math.min(width - 1, sx));
      const so = (y * width + sx) * 4;
      const oo = (y * width + x) * 4;
      const shade = shadeFactor(view, x, y, width, height);
      const noise = (rng() + rng() + rng() - 1.5) * 1.8;
      for (let c = 0; c < 3; c++) {
        out[oo + c] = Math.max(0, Math.min(255, Math.round(rgba[so + c] * shade + noise)));
      }
      out[oo + 3] = 255;
    }
  }
  return out;
}

/**
 * 视角描述子（D_VIEW 维，整体 L2 归一化）。空白/均匀帧模接近 0，
 * 余弦相似度对所有模板都趋近 0，因而不会被误判为某个具体视角。
 */
export function viewDescriptor(rgba, width, height) {
  const small = resizeArea(rgba, width, height, GRID, GRID);
  const lum = new Float32Array(LUM_DIM);
  let mean = 0;
  for (let i = 0; i < LUM_DIM; i++) {
    const o = i * 4;
    lum[i] = luminance(small[o], small[o + 1], small[o + 2]);
    mean += lum[i];
  }
  mean /= LUM_DIM;
  for (let i = 0; i < LUM_DIM; i++) lum[i] -= mean;
  l2normalizeInPlace(lum);

  const hog = new Float32Array(CELLS * CELLS * BINS);
  const cellW = GRID / CELLS;
  const cellH = GRID / CELLS;
  for (let cy = 0; cy < CELLS; cy++) {
    for (let cx = 0; cx < CELLS; cx++) {
      const x0 = Math.floor(cx * cellW);
      const x1 = Math.floor((cx + 1) * cellW);
      const y0 = Math.floor(cy * cellH);
      const y1 = Math.floor((cy + 1) * cellH);
      const base = (cy * CELLS + cx) * BINS;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const xm = Math.max(0, x - 1), xp = Math.min(GRID - 1, x + 1);
          const ym = Math.max(0, y - 1), yp = Math.min(GRID - 1, y + 1);
          // 注意：在加均值之前读原亮度更稳，这里用已去均值的网格做差分，
          // 差分对全局偏移不敏感，结果一致。
          const gx = lum[ym * GRID + xp] + 2 * lum[y * GRID + xp] + lum[yp * GRID + xp]
            - (lum[ym * GRID + xm] + 2 * lum[y * GRID + xm] + lum[yp * GRID + xm]);
          const gy = lum[yp * GRID + xm] + 2 * lum[yp * GRID + x] + lum[yp * GRID + xp]
            - (lum[ym * GRID + xm] + 2 * lum[ym * GRID + x] + lum[ym * GRID + xp]);
          const mag = Math.sqrt(gx * gx + gy * gy);
          if (mag < 1e-9) continue;
          let ang = Math.atan2(gy, gx);
          if (ang < 0) ang += Math.PI * 2;
          const bin = Math.floor((ang / (Math.PI * 2)) * BINS) % BINS;
          hog[base + bin] += mag;
        }
      }
      // 每格归一化，抑制局部对比度差异
      let nrm = 0;
      for (let b = 0; b < BINS; b++) nrm += hog[base + b] * hog[base + b];
      nrm = Math.sqrt(nrm);
      if (nrm > 1e-12) for (let b = 0; b < BINS; b++) hog[base + b] /= nrm;
    }
  }
  // 梯度块整体单位化，与亮度块等权拼接
  let hogNorm = 0;
  for (let i = 0; i < hog.length; i++) hogNorm += hog[i] * hog[i];
  hogNorm = Math.sqrt(hogNorm);
  if (hogNorm > 1e-12) for (let i = 0; i < hog.length; i++) hog[i] /= hogNorm;

  const out = new Float32Array(D_VIEW);
  out.set(lum, 0);
  out.set(hog, LUM_DIM);
  let norm = 0;
  for (let i = 0; i < D_VIEW; i++) norm += out[i] * out[i];
  norm = Math.sqrt(norm);
  if (norm > 1e-12) for (let i = 0; i < D_VIEW; i++) out[i] /= norm;
  return out;
}

export function cosineView(a, b) {
  let dot = 0;
  for (let i = 0; i < D_VIEW; i++) dot += a[i] * b[i];
  return dot; // 两个描述子均整体 L2 归一化，点积即余弦
}

function l2normalizeInPlace(vec) {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 1e-12) for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  return vec;
}

/** 每视角质心（模板），由该视角的若干确定性参考渲染求均值。 */
export function buildViewTemplates(corpusItems, variants = 5) {
  const templates = {};
  corpusItems.forEach((item, idx) => {
    templates[item.id] = {};
    for (const view of VIEW_IDS) {
      const acc = new Float32Array(D_VIEW);
      for (let k = 0; k < variants; k++) {
        const rgba = renderStationView(item.rgba, item.width, item.height, view, 400 + idx * 89 + k * 19 + VIEW_IDS.indexOf(view) * 7);
        const desc = viewDescriptor(rgba, item.width, item.height);
        for (let i = 0; i < D_VIEW; i++) acc[i] += desc[i];
      }
      for (let i = 0; i < D_VIEW; i++) acc[i] /= variants;
      templates[item.id][view] = l2normalizeInPlace(acc);
    }
  });
  return templates;
}

/**
 * 单张图像对某器物四视角的比对结果。
 * @returns {{view:string, sims:Record<string,number>, gap:number, confidence:number,
 *   blank:boolean, blankStats:object}}
 */
export function inspectAgainstTemplates(descriptor, templatesForItem, blankStats) {
  const sims = {};
  for (const view of VIEW_IDS) sims[view] = cosineView(descriptor, templatesForItem[view]);
  let best = null;
  let second = null;
  for (const view of VIEW_IDS) {
    const s = sims[view];
    if (best === null || s > sims[best]) { second = best; best = view; }
    else if (second === null || s > sims[second]) { second = view; }
  }
  const gap = sims[best] - sims[second];

  const blank = Boolean(blankStats?.blank);
  // 置信度 = 0.5 + 0.5·σ(gap/TEMP)：间隔 0 → 0.75，间隔 0.033 → 0.85。
  // 空白帧描述子模≈0、四视角相似度均≈0、间隔≈0，此处落在 0.75，但 blank 标志
  // 会在覆盖判定里把它单独排除，不会抬高任何视角的覆盖置信度。
  const confidence = 0.5 + 0.5 / (1 + Math.exp(-gap / VIEW_TEMP));
  return { view: best, sims, gap, confidence, blank, blankStats };
}

/** 便捷：从像素直接逐图独立推断（不依赖任何批次上下文）。 */
export function inspectImage(templates, itemId, rgba, width, height) {
  const tpl = templates[itemId];
  if (!tpl) throw new Error(`器物模板不存在：${itemId}`);
  const { descriptor, blankStats } = describeForView(rgba, width, height);
  return inspectAgainstTemplates(descriptor, tpl, blankStats);
}

/**
 * 单趟切图：空白统计与视角描述子共用一次区域缩放与一份 16×16 亮度网格。
 * 数值与 analyzeImage() + viewDescriptor() 逐位一致，只省去重复缩放与重复取样。
 */
export function describeForView(rgba, width, height) {
  const n = width * height;
  let sum = 0, sumSq = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const l = luminance(rgba[o], rgba[o + 1], rgba[o + 2]);
    sum += l;
    sumSq += l * l;
  }
  const meanLum = sum / n;
  const std = Math.sqrt(Math.max(0, sumSq / n - meanLum * meanLum));

  const small = resizeArea(rgba, width, height, GRID, GRID);
  const lumRaw = new Float32Array(LUM_DIM);
  for (let i = 0; i < LUM_DIM; i++) {
    const o = i * 4;
    lumRaw[i] = luminance(small[o], small[o + 1], small[o + 2]);
  }

  // Sobel 边缘能量（与 analyzeImage 相同：用未去均值的亮度网格）
  let edgeSum = 0;
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const xm = Math.max(0, x - 1), xp = Math.min(GRID - 1, x + 1);
      const ym = Math.max(0, y - 1), yp = Math.min(GRID - 1, y + 1);
      const tl = lumRaw[ym * GRID + xm], tc = lumRaw[ym * GRID + x], tr = lumRaw[ym * GRID + xp];
      const ml = lumRaw[y * GRID + xm], mr = lumRaw[y * GRID + xp];
      const bl = lumRaw[yp * GRID + xm], bc = lumRaw[yp * GRID + x], br = lumRaw[yp * GRID + xp];
      const gx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const gy = (bl + 2 * bc + br) - (tl + 2 * tc + tr);
      edgeSum += Math.sqrt(gx * gx + gy * gy);
    }
  }
  const edgeEnergy = edgeSum / (GRID * GRID);
  const blankStats = {
    meanLum: Number(meanLum.toFixed(5)),
    std: Number(std.toFixed(5)),
    edgeEnergy: Number(edgeEnergy.toFixed(5)),
    blank: std < 0.075 && edgeEnergy < 0.12,
  };

  // 描述子：拷贝未去均值网格后去均值（与 viewDescriptor 一致），构建 HOG。
  const lum = lumRaw.slice();
  let mean = 0;
  for (let i = 0; i < LUM_DIM; i++) mean += lum[i];
  mean /= LUM_DIM;
  for (let i = 0; i < LUM_DIM; i++) lum[i] -= mean;
  l2normalizeInPlace(lum);

  const hog = new Float32Array(CELLS * CELLS * BINS);
  const cellW = GRID / CELLS;
  const cellH = GRID / CELLS;
  for (let cy = 0; cy < CELLS; cy++) {
    for (let cx = 0; cx < CELLS; cx++) {
      const x0 = Math.floor(cx * cellW);
      const x1 = Math.floor((cx + 1) * cellW);
      const y0 = Math.floor(cy * cellH);
      const y1 = Math.floor((cy + 1) * cellH);
      const base = (cy * CELLS + cx) * BINS;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const xm = Math.max(0, x - 1), xp = Math.min(GRID - 1, x + 1);
          const ym = Math.max(0, y - 1), yp = Math.min(GRID - 1, y + 1);
          const gx = lum[ym * GRID + xp] + 2 * lum[y * GRID + xp] + lum[yp * GRID + xp]
            - (lum[ym * GRID + xm] + 2 * lum[y * GRID + xm] + lum[yp * GRID + xm]);
          const gy = lum[yp * GRID + xm] + 2 * lum[yp * GRID + x] + lum[yp * GRID + xp]
            - (lum[ym * GRID + xm] + 2 * lum[ym * GRID + x] + lum[ym * GRID + xp]);
          const mag = Math.sqrt(gx * gx + gy * gy);
          if (mag < 1e-9) continue;
          let ang = Math.atan2(gy, gx);
          if (ang < 0) ang += Math.PI * 2;
          const bin = Math.floor((ang / (Math.PI * 2)) * BINS) % BINS;
          hog[base + bin] += mag;
        }
      }
      let nrm = 0;
      for (let b = 0; b < BINS; b++) nrm += hog[base + b] * hog[base + b];
      nrm = Math.sqrt(nrm);
      if (nrm > 1e-12) for (let b = 0; b < BINS; b++) hog[base + b] /= nrm;
    }
  }
  let hogNorm = 0;
  for (let i = 0; i < hog.length; i++) hogNorm += hog[i] * hog[i];
  hogNorm = Math.sqrt(hogNorm);
  if (hogNorm > 1e-12) for (let i = 0; i < hog.length; i++) hog[i] /= hogNorm;

  const descriptor = new Float32Array(D_VIEW);
  descriptor.set(lum, 0);
  descriptor.set(hog, LUM_DIM);
  let norm = 0;
  for (let i = 0; i < D_VIEW; i++) norm += descriptor[i] * descriptor[i];
  norm = Math.sqrt(norm);
  if (norm > 1e-12) for (let i = 0; i < D_VIEW; i++) descriptor[i] /= norm;

  return { descriptor, blankStats };
}

export { GRID };
