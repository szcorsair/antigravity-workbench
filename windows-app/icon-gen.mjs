#!/usr/bin/env node
/**
 * windows-app/icon-gen.mjs — Zero-Dependency Multi-Resolution Windows .ico Generator
 *
 * Renders the exact Antigravity Workbench Control visual mark (rounded navy-to-blue gradient,
 * outer subtle context ring, cyan progress arc with round caps, emerald pulse center dot)
 * with analytic SDF anti-aliasing and encodes 16..256px PNG frames into a standard .ico file.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0))
  ]);
}

function clamp01(v) {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function blendOver(dst, r, g, b, a) {
  const srcA = clamp01(a);
  if (srcA <= 0) return;
  const outA = srcA + dst[3] * (1 - srcA);
  if (outA <= 0) return;
  dst[0] = (r * srcA + dst[0] * dst[3] * (1 - srcA)) / outA;
  dst[1] = (g * srcA + dst[1] * dst[3] * (1 - srcA)) / outA;
  dst[2] = (b * srcA + dst[2] * dst[3] * (1 - srcA)) / outA;
  dst[3] = outA;
}

/**
 * Render one square icon frame in RGBA using analytic signed distance fields.
 */
export function renderIconRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const s = size;
  const pad = s * 0.09;
  const halfBox = s * 0.5 - pad;
  const cornerR = s * 0.225;
  const cx = s * 0.5;
  const cy = s * 0.5;
  const ringR = s * 0.255;
  const halfStroke = s * 0.034;
  const dotR = s * 0.085;
  const aa = Math.max(0.75, s * 0.006);

  // Arc from 12 o'clock (-pi/2 in screen coords where +Y is down) clockwise ~243 deg (+0.85*pi)
  const startAngle = -Math.PI * 0.5;
  const sweepAngle = Math.PI * 1.35; // 243 degrees clockwise
  const endAngle = startAngle + sweepAngle;
  const cap1x = cx + ringR * Math.cos(startAngle);
  const cap1y = cy + ringR * Math.sin(startAngle);
  const cap2x = cx + ringR * Math.cos(endAngle);
  const cap2y = cy + ringR * Math.sin(endAngle);

  for (let py = 0; py < s; py++) {
    const y = py + 0.5;
    for (let px = 0; px < s; px++) {
      const x = px + 0.5;
      const dx = x - cx;
      const dy = y - cy;

      // 1. Rounded rectangle background SDF
      const qx = Math.abs(dx) - (halfBox - cornerR);
      const qy = Math.abs(dy) - (halfBox - cornerR);
      const bgDist =
        Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - cornerR;
      const bgAlpha = 1 - smoothstep(-aa, aa, bgDist);

      const pixel = [0, 0, 0, 0];
      if (bgAlpha > 0) {
        // Diagonal linear gradient from bottom-left (dark navy) to top-right (royal blue)
        const t = clamp01((x / s + (1 - y / s)) * 0.5);
        const bgR = 0.11 + (0.16 - 0.11) * t;
        const bgG = 0.14 + (0.34 - 0.14) * t;
        const bgB = 0.20 + (0.72 - 0.20) * t;
        blendOver(pixel, bgR, bgG, bgB, bgAlpha);

        // 2. Subtle outer track ring
        const rad = Math.hypot(dx, dy);
        const trackDist = Math.abs(rad - ringR) - halfStroke;
        const trackAlpha = (1 - smoothstep(-aa, aa, trackDist)) * 0.18 * bgAlpha;
        if (trackAlpha > 0) {
          blendOver(pixel, 1.0, 1.0, 1.0, trackAlpha);
        }

        // 3. Cyan progress arc with round caps
        let theta = Math.atan2(dy, dx);
        let rel = theta - startAngle;
        while (rel < 0) rel += Math.PI * 2;
        while (rel >= Math.PI * 2) rel -= Math.PI * 2;

        let arcDist;
        if (rel <= sweepAngle) {
          arcDist = Math.abs(rad - ringR) - halfStroke;
        } else {
          const d1 = Math.hypot(x - cap1x, y - cap1y) - halfStroke;
          const d2 = Math.hypot(x - cap2x, y - cap2y) - halfStroke;
          arcDist = Math.min(d1, d2);
        }
        const arcAlpha = (1 - smoothstep(-aa, aa, arcDist)) * bgAlpha;
        if (arcAlpha > 0) {
          blendOver(pixel, 0.36, 0.78, 0.98, arcAlpha);
        }

        // 4. Center emerald pulse dot
        const dotDist = rad - dotR;
        const dotAlpha = (1 - smoothstep(-aa, aa, dotDist)) * bgAlpha;
        if (dotAlpha > 0) {
          blendOver(pixel, 0.30, 0.88, 0.56, dotAlpha);
        }
      }

      const idx = (py * s + px) * 4;
      rgba[idx] = Math.round(clamp01(pixel[0]) * 255);
      rgba[idx + 1] = Math.round(clamp01(pixel[1]) * 255);
      rgba[idx + 2] = Math.round(clamp01(pixel[2]) * 255);
      rgba[idx + 3] = Math.round(clamp01(pixel[3]) * 255);
    }
  }
  return rgba;
}

export function buildIcoBuffer(sizes = [16, 24, 32, 48, 64, 128, 256]) {
  const frames = sizes.map((sz) => ({
    size: sz,
    png: encodeRgbaPng(sz, sz, renderIconRgba(sz))
  }));

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = 1 (ICO)
  header.writeUInt16LE(frames.length, 4);

  const dirEntries = [];
  let offset = 6 + frames.length * 16;
  for (const frame of frames) {
    const entry = Buffer.alloc(16);
    entry[0] = frame.size >= 256 ? 0 : frame.size;
    entry[1] = frame.size >= 256 ? 0 : frame.size;
    entry[2] = 0; // palette colors
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(frame.png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += frame.png.length;
    dirEntries.push(entry);
  }

  return Buffer.concat([header, ...dirEntries, ...frames.map((f) => f.png)]);
}

export function writeIcoFile(destPath, sizes = [16, 24, 32, 48, 64, 128, 256]) {
  const buf = buildIcoBuffer(sizes);
  fs.writeFileSync(destPath, buf);
  return { path: destPath, bytes: buf.length, count: sizes.length };
}

if (process.argv[1] && process.argv[1].endsWith('icon-gen.mjs') && process.argv[2]) {
  const info = writeIcoFile(process.argv[2]);
  console.log(JSON.stringify({ ok: true, ...info }));
}
