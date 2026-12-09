// 检索引擎：单席查询的唯一实现路径。批量（含 worker 线程）与逐件参考都调用
// querySeat，因此批次大小、并发顺序不会改变任何一席的分数。

import { buildCorpus } from './corpus.mjs';
import { decodeImage } from './png.mjs';
import { extractImageFeatures, analyzeImage, cosine } from './imaging.mjs';
import { textFeatures } from './text.mjs';

let corpusIndex = null;

export function getCorpusIndex() {
  if (!corpusIndex) corpusIndex = buildCorpus();
  return corpusIndex;
}

export function resolveSeatImage(seat) {
  if (seat.image?.base64) {
    const buf = Buffer.from(String(seat.image.base64), 'base64');
    return decodeImage(buf);
  }
  if (seat.image?.data && seat.image.w && seat.image.h) {
    const raw = Buffer.isBuffer(seat.image.data)
      ? seat.image.data
      : Buffer.from(String(seat.image.data), 'base64');
    return { width: seat.image.w, height: seat.image.h, rgba: new Uint8Array(raw) };
  }
  if (seat.image?.rgba && seat.image.w && seat.image.h) {
    return { width: seat.image.w, height: seat.image.h, rgba: seat.image.rgba };
  }
  if (seat.png) {
    return decodeImage(Buffer.isBuffer(seat.png) ? seat.png : Buffer.from(seat.png));
  }
  throw new Error('该图像席没有可用的图像数据');
}

function compareRanked(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  return a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0;
}

function rankAgainstImage(queryVector, corpus) {
  const ranking = corpus.map((item) => ({
    itemId: item.id,
    name: item.name,
    score: cosine(queryVector, item.imageFeatures),
  }));
  ranking.sort(compareRanked);
  return ranking;
}

function rankAgainstText(queryVector, corpus) {
  const ranking = corpus.map((item) => ({
    itemId: item.id,
    name: item.name,
    score: cosine(queryVector, item.textFeatures),
  }));
  ranking.sort(compareRanked);
  return ranking;
}

/**
 * Evaluate one seat independently.
 * @returns {{sid:string|null,sampleId:string|null,index:number|null,type:string,
 *   status:'no_image'|'done'|'error',modality:'image'|'text'|null,score:number|null,
 *   ranking:Array<{itemId:string,name:string,score:number}>|null,blank:object|null,
 *   message?:string,error?:string}}
 */
export function querySeat(seat) {
  const corpus = getCorpusIndex();
  const identity = {
    sid: seat.sid ?? seat.id ?? null,
    sampleId: seat.sampleId ?? null,
    index: Number.isInteger(seat.index) ? seat.index : null,
    type: seat.type ?? null,
    label: seat.label ?? null,
  };

  if (seat.type === 'no-image') {
    // 无图席：即时终态，不出相似榜，也不进入图像/文字打分。
    return {
      ...identity,
      status: 'no_image',
      modality: null,
      score: null,
      ranking: null,
      blank: null,
      message: '无图请求未携带图像，按规则不生成相似榜',
    };
  }

  try {
    if (seat.type === 'text') {
      const queryVector = textFeatures(seat.text ?? '');
      const ranking = rankAgainstText(queryVector, corpus);
      return {
        ...identity,
        status: 'done',
        modality: 'text',
        text: String(seat.text ?? ''),
        score: ranking[0]?.score ?? 0,
        ranking,
        blank: null,
      };
    }

    if (seat.type === 'image' || seat.type === 'blank') {
      const image = resolveSeatImage(seat);
      const features = extractImageFeatures(image.rgba, image.width, image.height);
      const blank = analyzeImage(image.rgba, image.width, image.height);
      const ranking = rankAgainstImage(features, corpus);
      return {
        ...identity,
        status: 'done',
        modality: 'image',
        score: ranking[0]?.score ?? 0,
        ranking,
        blank,
      };
    }

    return {
      ...identity,
      status: 'error',
      modality: null,
      score: null,
      ranking: null,
      blank: null,
      error: `未知席别类型：${String(seat.type)}`,
    };
  } catch (err) {
    return {
      ...identity,
      status: 'error',
      modality: seat.type === 'text' ? 'text' : 'image',
      score: null,
      ranking: null,
      blank: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
