import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBuf.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 8 + data.length);
  return out;
}

/**
 * Encode an opaque RGB or RGBA raster as a non-interlaced 8-bit PNG.
 * @param {Uint8Array|Buffer} pixels RGB (3ch) or RGBA (4ch)
 */
export function encodePNG(pixels, width, height, channels = 3) {
  const colorType = channels === 4 ? 6 : 2;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(
      raw,
      y * (stride + 1) + 1,
    );
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace: none
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PAETH = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** Decode PNG (8/16-bit, grayscale/RGB/palette/GA/RGBA, non-interlaced) to RGBA. */
export function decodePNG(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8 || buf.subarray(0, 8).toString('latin1') !== '\x89PNG\r\n\x1a\n') {
    throw new Error('不是有效的 PNG 数据');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  let palette = null;
  let trns = null;

  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const data = buf.subarray(dataStart, dataStart + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataStart + len + 4;
  }

  if (interlace !== 0) throw new Error('暂不支持 Adam7 隔行扫描 PNG');
  if (![1, 2, 4, 8, 16].includes(bitDepth)) throw new Error(`不支持的 PNG 位深 ${bitDepth}`);

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : -1;
  if (channels < 0) throw new Error(`不支持的 PNG 颜色类型 ${colorType}`);

  const inflated = idat.length === 1 ? zlib.inflateSync(idat[0]) : zlib.inflateSync(Buffer.concat(idat));
  const bytesPerPixel = Math.max(1, Math.ceil((bitDepth * channels) / 8));
  const stride = Math.ceil((width * bitDepth * channels) / 8);
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const row = new Uint8Array(stride);

  // 快路径：8 位 RGBA/RGB 且无调色板。缩略样片绝大多数是 filter 0（逐行直拷），
  // 这里绕过通用逐字节滤波与闭包取样，直接铺到 RGBA 输出。
  const fast8 = bitDepth === 8 && (colorType === 2 || colorType === 6);
  const rowBytes = width * (colorType === 6 ? 4 : 3);
  const deFilter = (filter, rowStart) => {
    row.set(inflated.subarray(rowStart, rowStart + stride));
    for (let x = 0; x < stride; x++) {
      const cur = row[x];
      const left = x >= bytesPerPixel ? row[x - bytesPerPixel] : 0;
      const up = prev[x];
      const upLeft = x >= bytesPerPixel ? prev[x - bytesPerPixel] : 0;
      let val;
      switch (filter) {
        case 0: val = cur; break;
        case 1: val = cur + left; break;
        case 2: val = cur + up; break;
        case 3: val = cur + ((left + up) >> 1); break;
        case 4: val = cur + PAETH(left, up, upLeft); break;
        default: throw new Error(`未知 PNG 过滤器 ${filter}`);
      }
      row[x] = val & 0xff;
    }
    prev.set(row);
  };

  if (fast8) {
    let src = 0;
    for (let y = 0; y < height; y++) {
      const filter = inflated[src++];
      const rowStart = src;
      src += stride;
      const out = y * width * 4;
      if (filter === 0) {
        if (colorType === 6) {
          rgba.set(inflated.subarray(rowStart, rowStart + rowBytes), out);
        } else {
          for (let x = 0; x < width; x++) {
            const s = rowStart + x * 3;
            const o = out + x * 4;
            rgba[o] = inflated[s];
            rgba[o + 1] = inflated[s + 1];
            rgba[o + 2] = inflated[s + 2];
            rgba[o + 3] = 255;
          }
        }
        prev.set(inflated.subarray(rowStart, rowStart + stride));
      } else {
        deFilter(filter, rowStart);
        if (colorType === 6) {
          rgba.set(row.subarray(0, rowBytes), out);
        } else {
          for (let x = 0; x < width; x++) {
            const s = x * 3;
            const o = out + x * 4;
            rgba[o] = row[s];
            rgba[o + 1] = row[s + 1];
            rgba[o + 2] = row[s + 2];
            rgba[o + 3] = 255;
          }
        }
      }
    }
    return { width, height, rgba };
  }

  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[src++];
    inflated.copy(row, 0, src, src + stride);
    src += stride;
    for (let x = 0; x < stride; x++) {
      const cur = row[x];
      const left = x >= bytesPerPixel ? row[x - bytesPerPixel] : 0;
      const up = prev[x];
      const upLeft = x >= bytesPerPixel ? prev[x - bytesPerPixel] : 0;
      let val;
      switch (filter) {
        case 0: val = cur; break;
        case 1: val = cur + left; break;
        case 2: val = cur + up; break;
        case 3: val = cur + ((left + up) >> 1); break;
        case 4: val = cur + PAETH(left, up, upLeft); break;
        default: throw new Error(`未知 PNG 过滤器 ${filter}`);
      }
      row[x] = val & 0xff;
    }
    prev.set(row);

    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0, a = 255;
      const sample = (byteIndex) => {
        if (bitDepth === 16) return row[byteIndex * 2] ?? 0; // high byte
        if (bitDepth < 8) {
          const bitsPerPixel = bitDepth * channels;
          const bitStart = x * bitsPerPixel;
          const byteIdx = bitStart >> 3;
          const shift = 8 - bitDepth - (bitStart & 7);
          const raw = (row[byteIdx] >> shift) & ((1 << bitDepth) - 1);
          return Math.round((raw * 255) / ((1 << bitDepth) - 1));
        }
        return row[x * channels + byteIndex];
      };

      if (colorType === 0) {
        r = g = b = sample(0);
      } else if (colorType === 2) {
        r = sample(0); g = sample(1); b = sample(2);
      } else if (colorType === 3) {
        const idx = bitDepth === 8 ? row[x] : (() => {
          const bitStart = x * bitDepth;
          const byteIdx = bitStart >> 3;
          const shift = 8 - bitDepth - (bitStart & 7);
          return (row[byteIdx] >> shift) & ((1 << bitDepth) - 1);
        })();
        r = palette[idx * 3]; g = palette[idx * 3 + 1]; b = palette[idx * 3 + 2];
        if (trns && idx < trns.length) a = trns[idx];
      } else if (colorType === 4) {
        r = g = b = sample(0);
        a = sample(1);
      } else {
        r = sample(0); g = sample(1); b = sample(2); a = sample(3);
      }
      const o = (y * width + x) * 4;
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
    }
  }
  return { width, height, rgba };
}

/** Decode 24/32-bit uncompressed BMP (BI_RGB / BI_BITFIELDS for 32bpp). */
export function decodeBMP(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.toString('ascii', 0, 2) !== 'BM') throw new Error('不是有效的 BMP 数据');
  const dataOffset = buf.readUInt32LE(10);
  const headerSize = buf.readUInt32LE(14);
  const width = buf.readInt32LE(18);
  let height = buf.readInt32LE(22);
  const topDown = height < 0;
  height = Math.abs(height);
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);
  if (compression !== 0 && compression !== 3) throw new Error(`暂不支持的 BMP 压缩方式 ${compression}`);
  if (bpp !== 24 && bpp !== 32) throw new Error(`暂不支持 ${bpp} 位 BMP`);

  let rMask = 0x00ff0000, gMask = 0x0000ff00, bMask = 0x000000ff, aMask = 0;
  if (compression === 3 && headerSize >= 56) {
    rMask = buf.readUInt32LE(54);
    gMask = buf.readUInt32LE(58);
    bMask = buf.readUInt32LE(62);
    aMask = buf.readUInt32LE(66) || 0;
  }
  const shift = (mask) => {
    if (!mask) return 0;
    let s = 0;
    while (((mask >> s) & 1) === 0 && s < 32) s++;
    return s;
  };
  const rs = shift(rMask), gs = shift(gMask), bs = shift(bMask), as = shift(aMask);
  const rowSize = Math.floor((bpp * width + 31) / 32) * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = topDown ? y : height - 1 - y;
    const rowStart = dataOffset + srcRow * rowSize;
    for (let x = 0; x < width; x++) {
      const p = rowStart + x * (bpp / 8);
      let r, g, b, a = 255;
      if (bpp === 24) {
        b = buf[p]; g = buf[p + 1]; r = buf[p + 2];
      } else {
        const v = buf.readUInt32LE(p);
        r = (v & rMask) >>> rs;
        g = (v & gMask) >>> gs;
        b = (v & bMask) >>> bs;
        if (aMask) a = (v & aMask) >>> as;
      }
      const o = (y * width + x) * 4;
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
    }
  }
  return { width, height, rgba };
}

/** Decode an image buffer by magic bytes. Returns { width, height, rgba }. */
export function decodeImage(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return decodePNG(buf);
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return decodeBMP(buf);
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) {
    throw new Error('JPEG 图片请先在检索窗中选择（浏览器会自动转成 PNG），或直接提供 PNG/BMP');
  }
  throw new Error('无法识别的图片格式（仅支持 PNG/BMP）');
}
