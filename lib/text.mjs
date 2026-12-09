// 确定性文字特征：NFKC 归一化后切分中文单字/相邻二元组与拉丁词，
// 用带符号特征哈希落入固定维向量并 L2 归一化。无词典依赖、无随机数。

export const D_TEXT = 512;

export function tokenizeText(raw) {
  const text = String(raw ?? '').normalize('NFKC').toLowerCase();
  const tokens = [];
  const cjkRun = /[㐀-鿿]+/g;
  let m;
  const consumed = [];
  while ((m = cjkRun.exec(text)) !== null) {
    const run = m[0];
    consumed.push([m.index, m.index + run.length]);
    for (let i = 0; i < run.length; i++) {
      tokens.push(run[i]);
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
    }
  }
  const latin = /[a-z0-9]+/g;
  while ((m = latin.exec(text)) !== null) {
    const inCjk = consumed.some(([s, e]) => m.index >= s && m.index < e);
    if (!inCjk) tokens.push(m[0]);
  }
  return tokens;
}

function fnv1a(token) {
  let h = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function textFeatures(text, dim = D_TEXT) {
  const tokens = tokenizeText(text);
  const vec = new Float32Array(dim);
  for (const tok of tokens) {
    const h = fnv1a(tok);
    const idx = h % dim;
    const sign = (h >>> 31) ? -1 : 1;
    vec[idx] += sign;
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 1e-12) for (let i = 0; i < dim; i++) vec[i] /= norm;
  return vec;
}
