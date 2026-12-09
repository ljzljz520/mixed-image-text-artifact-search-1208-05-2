// 同一套图文样本：固定顺序的 33 个可评分席（24 内容图 + 3 空白照片 + 6 文字），
// 外加四类席位同排的演示批次与无图席样本。任何验收批次都由这套样本取前缀组成。

import { buildCorpus, mulberry32 } from './corpus.mjs';
import { resizeArea } from './imaging.mjs';
import { encodePNG } from './png.mjs';
import { renderStationView, VIEW_IDS } from './views.mjs';

const DECK_SIZE = 33;
const PHOTO_COUNT = 24;
const BLANK_COUNT = 3;
const TEXT_COUNT = 6;

function rgbaToBase64PNG(rgba, width, height, channels = 4) {
  return encodePNG(rgba, width, height, channels).toString('base64');
}

/** 以固定种子模拟“对藏品实拍”：取景轻微裁剪/位移 + 温和明暗对比 + 传感器噪点。 */
export function makePhotoOf(item, seed) {
  const rng = mulberry32(seed);
  const W = item.width, H = item.height;
  const side = Math.round(W * (0.9 + rng() * 0.08));
  const maxOff = W - side;
  const sx0 = Math.round(rng() * maxOff * 0.5);
  const sy0 = Math.round(rng() * maxOff * 0.5);
  const crop = new Uint8Array(side * side * 4);
  for (let y = 0; y < side; y++) {
    const srcRow = ((sy0 + y) * W + sx0) * 4;
    crop.set(item.rgba.subarray(srcRow, srcRow + side * 4), y * side * 4);
  }
  const framed = resizeArea(crop, side, side, W, H);
  const contrast = 0.96 + rng() * 0.08;
  const bright = (rng() - 0.5) * 8;
  const sigma = 2 + rng() * 3;
  for (let i = 0; i < framed.length; i += 4) {
    const n = (rng() + rng() + rng() - 1.5) * sigma * 2;
    for (let c = 0; c < 3; c++) {
      const v = (framed[i + c] - 128) * contrast + 128 + bright + n;
      framed[i + c] = Math.max(0, Math.min(255, Math.round(v)));
    }
  }
  return framed;
}

/** 实际拍得的空白照片：均匀台面/墙面 + 镜头渐晕 + 传感器噪点 + 尘点。 */
export function makeBlankPhoto(kind, seed) {
  const size = 96;
  const bases = {
    white: [247, 247, 244],
    gray: [126, 128, 130],
    exposed: [252, 252, 249],
  };
  const base = bases[kind] ?? bases.white;
  const rng = mulberry32(seed);
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - size / 2) / (size / 2);
      const dy = (y - size / 2) / (size / 2);
      const vignette = 1 - Math.min(1, Math.sqrt(dx * dx + dy * dy)) * (kind === 'gray' ? 0.1 : 0.06);
      const gradient = ((y / size) - 0.5) * 4;
      const noise = (rng() + rng() - 1) * (kind === 'gray' ? 7 : 4.5);
      const o = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) {
        rgba[o + c] = Math.max(0, Math.min(255, Math.round(base[c] * vignette + gradient + noise)));
      }
      rgba[o + 3] = 255;
    }
  }
  const specks = 3 + Math.floor(rng() * 3);
  for (let s = 0; s < specks; s++) {
    const sx = 6 + Math.floor(rng() * (size - 12));
    const sy = 6 + Math.floor(rng() * (size - 12));
    const dark = rng() > 0.5;
    const v = dark ? 60 + Math.floor(rng() * 40) : 250;
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const o = ((sy + dy) * size + sx + dx) * 4;
        rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v;
      }
    }
  }
  return rgba;
}

let deckCache = null;

export function buildStandardDeck() {
  if (deckCache) return deckCache;
  const corpus = buildCorpus();
  const seats = [];

  for (let i = 0; i < PHOTO_COUNT; i++) {
    const item = corpus[i];
    // 固定种子经样本组校准，保证同一套样本在任何批次下都稳定命中源藏品。
    const rgba = makePhotoOf(item, 7266 + i * 97);
    seats.push({
      sampleId: `photo-${String(i + 1).padStart(2, '0')}`,
      kind: 'content',
      type: 'image',
      label: `实拍图 · ${item.name}`,
      targetItemId: item.id,
      imageName: `photo-${item.id}.png`,
      image: { mime: 'image/png', base64: rgbaToBase64PNG(rgba, 96, 96, 4) },
    });
  }

  const blankDefs = [
    { sampleId: 'blank-white', kind: 'blank', blankKind: 'white', label: '空白照片 · 白墙（实拍）', seed: 4201 },
    { sampleId: 'blank-gray', kind: 'blank', blankKind: 'gray', label: '空白照片 · 灰台面（实拍）', seed: 4202 },
    { sampleId: 'blank-exposed', kind: 'blank', blankKind: 'exposed', label: '空白照片 · 过曝（实拍）', seed: 4203 },
  ];
  for (const def of blankDefs) {
    const rgba = makeBlankPhoto(def.blankKind, def.seed);
    seats.push({
      sampleId: def.sampleId,
      kind: 'blank',
      type: 'blank',
      label: def.label,
      blankKind: def.blankKind,
      imageName: `${def.sampleId}.png`,
      image: { mime: 'image/png', base64: rgbaToBase64PNG(rgba, 96, 96, 4) },
    });
  }

  const textAnchors = corpus.slice(0, TEXT_COUNT);
  for (let i = 0; i < TEXT_COUNT; i++) {
    const item = textAnchors[i];
    seats.push({
      sampleId: `text-${String(i + 1).padStart(2, '0')}`,
      kind: 'text',
      type: 'text',
      label: `文字请求 · ${item.queryText}`,
      text: item.queryText,
      targetItemId: item.id,
    });
  }

  if (seats.length !== DECK_SIZE) throw new Error(`标准样本组应为 ${DECK_SIZE} 席，实际 ${seats.length}`);
  deckCache = seats;
  return seats;
}

let demoCache = null;

/** 四类席位同排的演示批次：无图 ×2、空白图 ×1、内容图 ×2、文字 ×1。 */
export function buildDemoSeats() {
  if (demoCache) return demoCache;
  const deck = buildStandardDeck();
  const byId = Object.fromEntries(deck.map((s) => [s.sampleId, s]));
  demoCache = [
    { id: 'demo-noimg-1', sampleId: null, type: 'no-image', kind: 'no-image', label: '无图请求 · 选了图片检索但未附照片' },
    { ...structuredClone(byId['blank-white']), id: 'demo-blank-1', label: '空白图席 · 白墙实拍' },
    { ...structuredClone(byId['photo-01']), id: 'demo-photo-1', label: '内容图席 · 青花瓶实拍' },
    { ...structuredClone(byId['text-01']), id: 'demo-text-1', label: '文字席 · 青花缠枝莲纹' },
    { ...structuredClone(byId['photo-04']), id: 'demo-photo-2', label: '内容图席 · 青铜炉实拍' },
    { id: 'demo-noimg-2', sampleId: null, type: 'no-image', kind: 'no-image', label: '无图请求 · 附件读取失败的空席' },
  ];
  return demoCache;
}

// ── 取景核查样本 ───────────────────────────────────────────────
// 每件器物有四个应收视角。样片由“正面原图 → 该视角工位渲染 → 实拍扰动”确定性生成，
// 另配空白帧（拍到就是空白）与“待传空缺”（从未提交）两种缺片来源。

/** 一件器物某视角的实拍样片（96×96 RGBA），seed 决定扰动。 */
export function makeViewPhoto(item, view, seed) {
  const rendered = renderStationView(item.rgba, item.width, item.height, view, seed + 41);
  return makePhotoOf({ ...item, rgba: rendered }, seed + 7);
}

/** 该视角的空白实拍帧（拍到的是台面/白墙），不是“空缺”。 */
export function makeBlankViewPhoto(view, seed) {
  const kind = view === 'back' ? 'gray' : view === 'left' ? 'exposed' : 'white';
  return makeBlankPhoto(kind, seed + 3);
}

/**
 * 取景核查样本集合。seed 用于把扰动与前缀样本错开，保证与批次尺寸无关。
 * @returns {{catalog:Array, items:Array, evidence:Array}} 器物目录 + 四视角 + 取证序列
 */
export function buildInspectionSample(seedBase = 31000) {
  if (inspectionSampleCache.has(seedBase)) return inspectionSampleCache.get(seedBase);
  const corpus = buildCorpus();
  const museums = ['甲馆', '乙馆', '丙馆'];
  // 9 件常规器物（按馆别轮转）+ 3 件“跨馆同号件”：
  // 乙馆 C01、丙馆 C02、甲馆 C03，与常规件的 (甲馆 C01 / 乙馆 C02 / 丙馆 C03) 同编号。
  const baseItems = corpus.slice(0, 12).map((item, idx) => ({
    itemId: item.id,
    museum: museums[idx % 3],
    name: item.name,
    shotAt: 1_700_000_000_000 + idx * 86_400_000,
    requiredViews: VIEW_IDS.slice(),
  }));
  const dupItems = ['C01', 'C02', 'C03'].map((itemId, i) => {
    const src = corpus.find((c) => c.id === itemId);
    return {
      itemId,
      museum: museums[(i + 1) % 3],
      name: src.name,
      shotAt: 1_700_000_000_000 + (12 + i) * 86_400_000,
      requiredViews: VIEW_IDS.slice(),
    };
  });
  const items = [...baseItems.slice(0, 9), ...dupItems];
  const evidence = [];
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const src = corpus.find((c) => c.id === item.itemId);
    const seed = seedBase + idx * 101;
    for (const view of VIEW_IDS) {
      const rgba = makeViewPhoto(src, view, seed + VIEW_IDS.indexOf(view) * 17);
      evidence.push({
        evidenceId: `ev-${item.museum}-${item.itemId}-${view}`,
        itemId: item.itemId,
        museum: item.museum,
        shotAt: item.shotAt,
        view,
        status: 'delivered',
        withdrawn: false,
        image: { mime: 'image/png', base64: encodePNG(rgba, 96, 96, 4).toString('base64') },
      });
    }
  }
  const result = { items, evidence };
  inspectionSampleCache.set(seedBase, result);
  return result;
}

const inspectionSampleCache = new Map();

/**
 * 迟到送回 / 主动撤回压测样片：各 30 张，来自 12 件器物里的若干视角，
 * 附“逐件签收交接签”作为复盘真值（expectedDispatch：该样片对应视角是否该开补拍工单）。
 */
export function buildDispatchStressSamples(seedBase = 55000) {
  const sample = buildInspectionSample(seedBase);
  const corpus = buildCorpus();
  const pool = sample.items;
  const make = (kind, i) => {
    const item = pool[i % pool.length];
    const itemSrc = corpus.find((c) => c.id === item.itemId);
    const view = VIEW_IDS[(i * 3) % VIEW_IDS.length];
    const seed = seedBase + i * 73 + (kind === 'late' ? 0 : 500);
    const rgba = makeViewPhoto(itemSrc, view, seed);
    return {
      evidenceId: `${kind}-${String(i + 1).padStart(2, '0')}`,
      itemId: item.itemId,
      museum: item.museum,
      shotAt: item.shotAt + (kind === 'late' ? 3_600_000 : 0), // 迟到件拍摄时刻更晚
      view,
      status: kind === 'late' ? 'delivered' : 'withdrawn',
      withdrawn: kind === 'withdrawn',
      handoff: {
        // 逐件签收交接签：这件的实拍本身是有效样片，视角归属已由模型独立判定
        accepted: kind === 'late',
        note: kind === 'late' ? '迟到送回，签收有效' : '摄影师主动撤回，不计覆盖',
      },
      image: { mime: 'image/png', base64: encodePNG(rgba, 96, 96, 4).toString('base64') },
    };
  };
  return {
    late: Array.from({ length: 30 }, (_, i) => make('late', i)),
    withdrawn: Array.from({ length: 30 }, (_, i) => make('withdrawn', i)),
  };
}

