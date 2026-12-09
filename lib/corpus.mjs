// 确定性藏品样本库：48 件藏品各含一张程序化渲染的小图（96x96 PNG）
// 与一段中文著录文字。渲染只用固定种子与基元绘制，任何进程/批大小下结果一致。

import { encodePNG } from './png.mjs';
import { extractImageFeatures } from './imaging.mjs';
import { textFeatures } from './text.mjs';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rgb(c, alpha = 255) {
  return [c[0], c[1], c[2], alpha];
}

class Raster {
  constructor(width, height, bg) {
    this.w = width;
    this.h = height;
    this.data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        this.data[o] = bg[0]; this.data[o + 1] = bg[1]; this.data[o + 2] = bg[2]; this.data[o + 3] = 255;
      }
    }
  }

  blend(x, y, c, alpha = 255) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const o = (y * this.w + x) * 4;
    const a = alpha / 255;
    const sa = (c[3] ?? 255) / 255 * a;
    if (sa <= 0) return;
    const da = this.data[o + 3] / 255;
    const outA = sa + da * (1 - sa);
    if (outA <= 0) return;
    this.data[o] = (c[0] * sa + this.data[o] * da * (1 - sa)) / outA;
    this.data[o + 1] = (c[1] * sa + this.data[o + 1] * da * (1 - sa)) / outA;
    this.data[o + 2] = (c[2] * sa + this.data[o + 2] * da * (1 - sa)) / outA;
    this.data[o + 3] = outA * 255;
  }

  rect(x0, y0, x1, y1, c, alpha = 255) {
    const [r, g, b] = c;
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(this.h, Math.ceil(y1)); y++) {
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(this.w, Math.ceil(x1)); x++) {
        this.blend(x, y, [r, g, b], alpha);
      }
    }
  }

  circle(cx, cy, radius, c, alpha = 255) {
    const r2 = radius * radius;
    const x0 = Math.max(0, Math.floor(cx - radius));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + radius));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
        if (dx * dx + dy * dy <= r2) this.blend(x, y, c, alpha);
      }
    }
  }

  ellipse(cx, cy, rx, ry, c, alpha = 255) {
    const x0 = Math.max(0, Math.floor(cx - rx));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + rx));
    const y0 = Math.max(0, Math.floor(cy - ry));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + ry));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = (x + 0.5 - cx) / rx, dy = (y + 0.5 - cy) / ry;
        if (dx * dx + dy * dy <= 1) this.blend(x, y, c, alpha);
      }
    }
  }

  polygon(points, c, alpha = 255) {
    let minY = Infinity, maxY = -Infinity;
    for (const [, y] of points) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    for (let y = Math.max(0, Math.floor(minY)); y < Math.min(this.h, Math.ceil(maxY)); y++) {
      const ys = y + 0.5;
      const xs = [];
      for (let i = 0; i < points.length; i++) {
        const [x1, y1] = points[i];
        const [x2, y2] = points[(i + 1) % points.length];
        if ((y1 <= ys && y2 > ys) || (y2 <= ys && y1 > ys)) {
          xs.push(x1 + ((ys - y1) / (y2 - y1)) * (x2 - x1));
        }
      }
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        this.rect(xs[i], y, xs[i + 1] + 1, y + 1, c, alpha);
      }
    }
  }

  line(x0, y0, x1, y1, c, width = 1, alpha = 255) {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2));
    const rad = width / 2;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = x0 + (x1 - x0) * t;
      const y = y0 + (y1 - y0) * t;
      if (rad <= 0.6) this.blend(Math.round(x), Math.round(y), c, alpha);
      else this.circle(x, y, rad, c, alpha);
    }
  }

  polyline(points, c, width = 1, alpha = 255, close = false) {
    for (let i = 0; i < points.length - 1; i++) this.line(points[i][0], points[i][1], points[i + 1][0], points[i + 1][1], c, width, alpha);
    if (close && points.length > 2) {
      this.line(points[points.length - 1][0], points[points.length - 1][1], points[0][0], points[0][1], c, width, alpha);
    }
  }

  arc(cx, cy, r, a0, a1, c, width = 1, alpha = 255, segments = 24) {
    const pts = [];
    for (let i = 0; i <= segments; i++) {
      const a = a0 + ((a1 - a0) * i) / segments;
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
    this.polyline(pts, c, width, alpha);
  }

  grain(rng, sigma) {
    for (let i = 0; i < this.data.length; i += 4) {
      const n = (rng() + rng() + rng() - 1.5) * sigma * 2;
      this.data[i] = Math.max(0, Math.min(255, this.data[i] + n));
      this.data[i + 1] = Math.max(0, Math.min(255, this.data[i + 1] + n));
      this.data[i + 2] = Math.max(0, Math.min(255, this.data[i + 2] + n));
    }
  }

  toPNG() {
    const rgb = new Uint8Array(this.w * this.h * 3);
    for (let i = 0, j = 0; i < this.data.length; i += 4, j += 3) {
      rgb[j] = this.data[i]; rgb[j + 1] = this.data[i + 1]; rgb[j + 2] = this.data[i + 2];
    }
    return encodePNG(rgb, this.w, this.h, 3);
  }
}

export const PALETTES = {
  qinghua:  { label: '青花', body: [243, 245, 248], ink: [26, 70, 148], accent: [150, 182, 226], bg: [236, 230, 218] },
  youlihong:{ label: '釉里红', body: [247, 241, 233], ink: [176, 50, 36], accent: [222, 156, 138], bg: [237, 229, 216] },
  qingci:   { label: '青釉', body: [198, 222, 206], ink: [62, 116, 92], accent: [224, 238, 228], bg: [231, 230, 221] },
  baici:    { label: '白釉', body: [249, 248, 243], ink: [132, 132, 122], accent: [206, 206, 196], bg: [234, 231, 223] },
  sancai:   { label: '三彩', body: [240, 228, 198], ink: [190, 112, 36], accent: [64, 118, 88], bg: [233, 225, 207] },
  yubi:     { label: '白玉', body: [229, 239, 233], ink: [142, 168, 152], accent: [198, 218, 208], bg: [230, 228, 220] },
  qingtong: { label: '青铜', body: [112, 130, 98], ink: [44, 56, 42], accent: [178, 142, 82], bg: [223, 219, 207] },
  qiqi:     { label: '朱漆', body: [40, 22, 20], ink: [198, 54, 42], accent: [216, 180, 96], bg: [228, 222, 210] },
  shuhua:   { label: '水墨', body: [233, 223, 197], ink: [38, 36, 32], accent: [178, 48, 40], bg: [225, 217, 197] },
};

export const FORMS = {
  vase:    { label: '瓷瓶', desc: '撇口长颈，鼓腹收底' },
  bowl:    { label: '瓷碗', desc: '敞口弧壁，圈足' },
  plate:   { label: '瓷盘', desc: '浅腹宽沿，平底' },
  jar:     { label: '瓷罐', desc: '直口短颈，丰肩敛腹' },
  burner:  { label: '三足炉', desc: '立耳鼓腹，下承三足' },
  bi:      { label: '玉璧', desc: '扁平圆器，中有好孔' },
  scroll:  { label: '立轴', desc: '绢本纸本，上下装杆' },
  box:     { label: '漆盒', desc: '子母口，盖面隆起' },
};

export const MOTIFS = {
  chanzhi:  { label: '缠枝莲纹', phrase: '缠枝莲花连绵不绝' },
  lianban:  { label: '莲瓣纹', phrase: '仰覆莲瓣环绕器身' },
  long:     { label: '龙纹', phrase: '游龙蜿蜒，鳞爪分明' },
  yun:      { label: '云纹', phrase: '如意云头回旋层叠' },
  shanshui: { label: '山水图', phrase: '远山近水，笔墨苍润' },
  jihe:     { label: '几何纹', phrase: '菱形锦地与弦纹相间' },
  huaniao:  { label: '花鸟纹', phrase: '花枝栖鸟，生趣盎然' },
  guwen:    { label: '谷纹', phrase: '谷粒凸起，排列有序' },
  sumian:   { label: '素面', phrase: '光素无纹，仅饰弦纹' },
};

const DYNASTIES = ['唐', '宋', '元', '明', '清', '汉', '周'];

function paintBackdrop(cv, pal, rng) {
  const [br, bgc, bb] = pal.bg;
  for (let y = 0; y < cv.h; y++) {
    for (let x = 0; x < cv.w; x++) {
      const dx = (x - 48) / 62, dy = (y - 44) / 62;
      const d = Math.min(1, Math.sqrt(dx * dx + dy * dy));
      const shade = 1 - d * 0.16;
      const o = (y * cv.w + x) * 4;
      cv.data[o] = br * shade + rng() * 2;
      cv.data[o + 1] = bgc * shade + rng() * 2;
      cv.data[o + 2] = bb * shade + rng() * 2;
    }
  }
}

function drawFlower(cv, x, y, r, pal) {
  cv.circle(x, y, r * 0.42, pal.ink);
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2 - Math.PI / 2;
    cv.circle(x + Math.cos(a) * r * 0.72, y + Math.sin(a) * r * 0.72, r * 0.42, pal.ink, 235);
  }
  cv.circle(x, y, r * 0.22, pal.accent);
}

function motifChanzhi(cv, cx, cy, w, h, pal, rng) {
  const pts = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    pts.push([cx - w / 2 + w * t, cy + Math.sin(t * Math.PI * 3) * h * 0.22]);
  }
  cv.polyline(pts, pal.ink, 1.6, 235);
  for (let i = 1; i < 10; i += 2) {
    const [x, y] = pts[i];
    const side = i % 4 === 1 ? -1 : 1;
    cv.ellipse(x + side * 5, y - 4, 4.5, 2.2, pal.ink, 220);
    if (i < 9) drawFlower(cv, x + side * 7, y + 5, 4.2 + rng() * 1.2, pal);
  }
}

function motifLianban(cv, cx, cy, w, h, pal) {
  const n = 7;
  for (let k = 0; k < n; k++) {
    const x = cx - w / 2 + (w * (k + 0.5)) / n;
    cv.ellipse(x, cy + h * 0.18, w / n / 2.4, h * 0.3, pal.ink, 225);
    cv.ellipse(x, cy + h * 0.22, w / n / 4.2, h * 0.2, pal.body, 255);
  }
  cv.line(cx - w / 2, cy - h * 0.12, cx + w / 2, cy - h * 0.12, pal.ink, 1.4);
  cv.line(cx - w / 2, cy + h * 0.46, cx + w / 2, cy + h * 0.46, pal.ink, 1.4);
}

function motifJihe(cv, cx, cy, w, h, pal) {
  cv.line(cx - w / 2, cy - h * 0.32, cx + w / 2, cy - h * 0.32, pal.ink, 1.3);
  cv.line(cx - w / 2, cy + h * 0.32, cx + w / 2, cy + h * 0.32, pal.ink, 1.3);
  const rows = 2, cols = 6;
  for (let r = 0; r < rows; r++) {
    const y = cy - h * 0.12 + r * h * 0.26;
    for (let k = 0; k < cols; k++) {
      const x = cx - w / 2 + (w * (k + 0.5)) / cols;
      const s = Math.min(w / cols, h / rows) * 0.32;
      cv.polygon([[x, y - s], [x + s, y], [x, y + s], [x - s, y]], pal.ink, 230);
      cv.polygon([[x, y - s * 0.45], [x + s * 0.45, y], [x, y + s * 0.45], [x - s * 0.45, y]], pal.accent, 255);
    }
  }
}

function motifYun(cv, cx, cy, w, h, pal) {
  for (let k = 0; k < 4; k++) {
    const x = cx - w / 2 + w * (0.18 + k * 0.22);
    const y = cy + (k % 2 ? h * 0.12 : -h * 0.1);
    cv.arc(x, y, 6, Math.PI * 0.1, Math.PI * 1.7, pal.ink, 1.6);
    cv.arc(x + 5, y + 2, 4, Math.PI * 0.9, Math.PI * 2.4, pal.ink, 1.4);
    cv.circle(x - 5, y + 3, 3.4, pal.ink, 200);
    cv.circle(x + 6, y - 3, 3, pal.ink, 200);
  }
}

function motifLong(cv, cx, cy, w, h, pal) {
  const pts = [];
  for (let i = 0; i <= 14; i++) {
    const t = i / 14;
    pts.push([cx - w / 2 + w * t, cy + Math.sin(t * Math.PI * 2.2) * h * 0.26]);
  }
  cv.polyline(pts, pal.ink, 3.4, 240);
  for (let i = 2; i < 14; i += 2) {
    const [x, y] = pts[i];
    cv.circle(x, y, 1.5, pal.accent);
    cv.line(x, y, x + (i % 4 === 0 ? 4 : -4), y + 5, pal.ink, 1.2);
  }
  const [hx, hy] = pts[pts.length - 1];
  cv.circle(hx + 2, hy - 1, 5.2, pal.ink);
  cv.circle(hx + 3.5, hy - 2.5, 1.3, pal.accent);
  cv.line(hx + 1, hy - 5, hx - 3, hy - 10, pal.ink, 1.4);
  cv.line(hx + 4, hy - 5, hx + 8, hy - 10, pal.ink, 1.4);
  cv.polygon([[hx + 6, hy], [hx + 11, hy + 2], [hx + 6, hy + 3]], pal.ink);
}

function motifShanshui(cv, cx, cy, w, h, pal) {
  cv.polygon([[cx - w / 2, cy + h * 0.3], [cx - w * 0.12, cy - h * 0.35], [cx + w * 0.18, cy + h * 0.3]], pal.ink, 200);
  cv.polygon([[cx - w * 0.1, cy + h * 0.3], [cx + w * 0.22, cy - h * 0.18], [cx + w / 2, cy + h * 0.3]], pal.ink, 150);
  cv.circle(cx + w * 0.3, cy - h * 0.28, 4.5, pal.accent, 220);
  for (let i = 0; i < 4; i++) {
    const y = cy + h * (0.36 + i * 0.08);
    cv.line(cx - w / 2, y, cx + w / 2, y + (i % 2 ? 1.5 : -1.5), pal.ink, 1, 180);
  }
  cv.line(cx - w * 0.3, cy + h * 0.3, cx - w * 0.28, cy + h * 0.05, pal.ink, 1.6);
}

function motifHuaniao(cv, cx, cy, w, h, pal) {
  cv.line(cx - w / 2, cy + h * 0.35, cx + w / 2, cy - h * 0.25, pal.ink, 1.8);
  drawFlower(cv, cx - w * 0.28, cy + h * 0.18, 5.5, pal);
  drawFlower(cv, cx + w * 0.3, cy - h * 0.18, 5, pal);
  const bx = cx + w * 0.05, by = cy + h * 0.02;
  cv.ellipse(bx, by, 7, 5, pal.ink, 235);
  cv.circle(bx + 6, by - 4, 3.6, pal.ink);
  cv.polygon([[bx + 9, by - 4], [bx + 14, by - 3], [bx + 9, by - 1]], pal.accent);
  cv.line(bx - 6, by, bx - 12, by - 4, pal.ink, 1.6);
  cv.line(bx - 6, by + 1, bx - 12, by + 4, pal.ink, 1.6);
}

function motifGuwen(cv, cx, cy, w, h, pal) {
  for (let r = 0; r < 3; r++) {
    for (let k = 0; k < 7; k++) {
      const x = cx - w / 2 + (w * (k + 0.5)) / 7 + (r % 2 ? w / 14 : 0);
      const y = cy - h * 0.28 + r * h * 0.28;
      cv.circle(x, y, 2.6, pal.ink, 230);
      cv.arc(x, y, 2.6, 0.4, Math.PI * 1.6, pal.accent, 0.9, 255, 10);
    }
  }
}

const MOTIF_PAINTERS = {
  chanzhi: motifChanzhi, lianban: motifLianban, jihe: motifJihe, yun: motifYun,
  long: motifLong, shanshui: motifShanshui, huaniao: motifHuaniao, guwen: motifGuwen,
  sumian: null,
};

function drawForm(cv, spec, pal, rng) {
  const ink = pal.ink, body = pal.body, accent = pal.accent;
  const shadow = [60, 50, 40];
  switch (spec.form) {
    case 'vase': {
      cv.ellipse(48, 87, 24, 5, shadow, 60);
      cv.ellipse(48, 58, 23, 27, body);
      cv.rect(42, 22, 54, 44, body);
      cv.ellipse(48, 84, 14, 4, body);
      cv.ellipse(48, 21, 9.5, 3.6, body);
      cv.ellipse(48, 21, 6.5, 2, ink, 200);
      cv.line(42, 24, 42, 42, ink, 1.2, 200);
      cv.line(54, 24, 54, 42, ink, 1.2, 200);
      cv.arc(48, 58, 23, Math.PI * 0.15, Math.PI * 0.85, ink, 1.3, 180);
      cv.line(30, 40, 66, 40, ink, 1.3, 220);
      cv.line(34, 78, 62, 78, ink, 1.3, 220);
      MOTIF_PAINTERS[spec.motif]?.(cv, 48, 58, 34, 34, pal, rng);
      break;
    }
    case 'bowl': {
      cv.ellipse(48, 84, 16, 4, shadow, 60);
      cv.polygon([[20, 44], [76, 44], [66, 80], [30, 80]], body);
      cv.ellipse(48, 44, 28, 7.5, body);
      cv.ellipse(48, 44, 23, 5, ink, 60);
      cv.ellipse(48, 80, 10, 3.2, body);
      cv.line(22, 46, 32, 78, ink, 1.2, 190);
      cv.line(74, 46, 64, 78, ink, 1.2, 190);
      cv.line(26, 52, 70, 52, ink, 1.2, 220);
      cv.line(31, 74, 65, 74, ink, 1.2, 220);
      MOTIF_PAINTERS[spec.motif]?.(cv, 48, 62, 36, 22, pal, rng);
      break;
    }
    case 'plate': {
      cv.ellipse(48, 58, 36, 13, shadow, 55);
      cv.ellipse(48, 52, 35, 13, body);
      cv.ellipse(48, 52, 35, 13, ink, 200, 1.4);
      cv.ellipse(48, 52, 27, 9, accent, 120);
      cv.ellipse(48, 52, 27, 9, ink, 180, 1.2);
      MOTIF_PAINTERS[spec.motif]?.(cv, 48, 52, 34, 12, pal, rng);
      break;
    }
    case 'jar': {
      cv.ellipse(48, 87, 22, 5, shadow, 60);
      cv.ellipse(48, 59, 24, 25, body);
      cv.rect(40, 27, 56, 42, body);
      cv.ellipse(48, 27, 11, 3.6, body);
      cv.ellipse(48, 23, 12, 4, body);
      cv.circle(48, 19, 3.4, ink);
      cv.ellipse(48, 84, 13, 3.6, body);
      cv.line(28, 42, 68, 42, ink, 1.3, 220);
      cv.line(32, 78, 64, 78, ink, 1.3, 220);
      MOTIF_PAINTERS[spec.motif]?.(cv, 48, 60, 36, 32, pal, rng);
      break;
    }
    case 'burner': {
      cv.ellipse(48, 88, 26, 5, shadow, 60);
      cv.arc(24, 42, 7, -Math.PI * 0.5, Math.PI * 0.5, ink, 2.6);
      cv.arc(72, 42, 7, Math.PI * 0.5, Math.PI * 1.5, ink, 2.6);
      cv.polygon([[26, 44], [70, 44], [64, 72], [32, 72]], body);
      cv.ellipse(48, 44, 22, 6, body);
      cv.ellipse(48, 44, 17, 4, ink, 70);
      cv.rect(34, 70, 40, 88, body); cv.circle(37, 88, 3.4, body);
      cv.rect(56, 70, 62, 88, body); cv.circle(59, 88, 3.4, body);
      cv.rect(45, 70, 51, 86, body); cv.circle(48, 87, 3, body);
      cv.line(30, 52, 66, 52, ink, 1.3, 220);
      MOTIF_PAINTERS[spec.motif]?.(cv, 48, 60, 30, 16, pal, rng);
      break;
    }
    case 'bi': {
      cv.ellipse(48, 84, 26, 5, shadow, 55);
      cv.circle(48, 48, 31, body);
      cv.circle(48, 48, 31, ink, 200, 1.6);
      cv.arc(48, 48, 27, 0, Math.PI * 2, accent, 1.1, 200);
      MOTIF_PAINTERS[spec.motif]?.(cv, 48, 48, 40, 40, pal, rng);
      cv.circle(48, 48, 10.5, pal.bg);
      cv.circle(48, 48, 10.5, ink, 220, 1.5);
      break;
    }
    case 'scroll': {
      cv.rect(22, 12, 74, 19, [96, 64, 38]);
      cv.circle(22, 15.5, 3.4, [70, 46, 26]); cv.circle(74, 15.5, 3.4, [70, 46, 26]);
      cv.rect(27, 19, 69, 82, pal.accent);
      cv.rect(33, 25, 63, 76, body);
      cv.rect(22, 80, 74, 88, [96, 64, 38]);
      cv.circle(22, 84, 3.4, [70, 46, 26]); cv.circle(74, 84, 3.4, [70, 46, 26]);
      MOTIF_PAINTERS[spec.motif]?.(cv, 48, 50, 26, 44, pal, rng) ?? motifShanshui(cv, 48, 50, 26, 44, pal, rng);
      cv.rect(58, 66, 62, 70, [178, 48, 40], 230);
      break;
    }
    case 'box': {
      cv.ellipse(48, 86, 28, 5, shadow, 60);
      cv.rect(22, 48, 74, 82, body);
      cv.ellipse(48, 82, 26, 5, body);
      cv.rect(20, 40, 76, 52, body);
      cv.ellipse(48, 40, 28, 7, body);
      cv.ellipse(48, 40, 28, 7, ink, 200, 1.3);
      cv.line(22, 52, 74, 52, ink, 1.4, 230);
      cv.circle(48, 35, 3.6, pal.accent);
      MOTIF_PAINTERS[spec.motif]?.(cv, 48, 44, 36, 10, pal, rng);
      MOTIF_PAINTERS[spec.motif]?.(cv, 48, 66, 40, 22, pal, rng);
      break;
    }
  }
}

function makeSpecs() {
  const specs = [];
  const anchors = [
    { id: 'C01', dynasty: '明', palette: 'qinghua', form: 'vase', motif: 'chanzhi', queryText: '青花缠枝莲纹瓷瓶' },
    { id: 'C02', dynasty: '宋', palette: 'qingci', form: 'bowl', motif: 'lianban', queryText: '青釉莲瓣纹碗' },
    { id: 'C03', dynasty: '汉', palette: 'yubi', form: 'bi', motif: 'guwen', queryText: '白玉谷纹璧' },
    { id: 'C04', dynasty: '周', palette: 'qingtong', form: 'burner', motif: 'yun', queryText: '青铜云纹三足炉' },
    { id: 'C05', dynasty: '明', palette: 'qiqi', form: 'box', motif: 'chanzhi', queryText: '朱漆描金缠枝莲纹盒' },
    { id: 'C06', dynasty: '清', palette: 'shuhua', form: 'scroll', motif: 'shanshui', queryText: '水墨山水轴 远山 宣纸 立轴' },
  ];
  specs.push(...anchors.map((a, i) => ({ ...a, seed: 1000 + i * 77 })));

  const formKeys = Object.keys(FORMS);
  const paletteKeys = Object.keys(PALETTES);
  const motifKeys = Object.keys(MOTIFS).filter((k) => k !== 'sumian');
  for (let i = 0; i < 42; i++) {
    const form = formKeys[i % formKeys.length];
    const palette = paletteKeys[(i * 5 + 2) % paletteKeys.length];
    const motif = motifKeys[(i * 3 + 1) % motifKeys.length];
    const dynasty = DYNASTIES[(i * 2 + 1) % DYNASTIES.length];
    specs.push({ id: `C${String(i + 7).padStart(2, '0')}`, dynasty, palette, form, motif, seed: 5000 + i * 131 });
  }
  return specs;
}

export function renderSpec(spec) {
  const pal = PALETTES[spec.palette];
  const rng = mulberry32(spec.seed);
  const cv = new Raster(96, 96, pal.bg);
  paintBackdrop(cv, pal, rng);
  drawForm(cv, spec, pal, rng);
  cv.grain(rng, 2.2);
  return cv;
}

let corpusCache = null;

export function buildCorpus() {
  if (corpusCache) return corpusCache;
  const specs = makeSpecs();
  corpusCache = specs.map((spec) => {
    const pal = PALETTES[spec.palette];
    const form = FORMS[spec.form];
    const motif = MOTIFS[spec.motif];
    const name = `${spec.dynasty}${pal.label}${motif.label}${form.label}`;
    const text = `${name}。${spec.dynasty}代藏品，${pal.label}釉色，${motif.phrase}，器型为${form.label}，${form.desc}。`;
    const keywords = `${pal.label} ${motif.label} ${form.label} ${spec.dynasty}`;
    const cv = renderSpec(spec);
    const png = cv.toPNG();
    const imageFeatures = extractImageFeatures(cv.data, cv.w, cv.h);
    const textFeaturesVec = textFeatures(`${text} ${keywords}`);
    return {
      id: spec.id,
      name,
      dynasty: spec.dynasty,
      category: pal.label,
      form: spec.form,
      formLabel: form.label,
      paletteKey: spec.palette,
      paletteLabel: pal.label,
      motifKey: spec.motif,
      motifLabel: motif.label,
      text,
      keywords,
      queryText: spec.queryText ?? null,
      seed: spec.seed,
      width: cv.w,
      height: cv.h,
      rgba: cv.data,
      png,
      imageFeatures,
      textFeatures: textFeaturesVec,
    };
  });
  return corpusCache;
}

export function getCorpusItem(id) {
  return buildCorpus().find((it) => it.id === id) ?? null;
}
