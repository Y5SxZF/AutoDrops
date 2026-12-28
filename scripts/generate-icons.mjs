import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = path.join(rootDir, 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

// Precompute CRC32 lookup table
const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter: None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildIco(entries) {
  // entries: [{ size, pngBuffer }]
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const entry of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = entry.size >= 256 ? 0 : entry.size;
    dir[1] = entry.size >= 256 ? 0 : entry.size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4); // planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(entry.png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    offset += entry.png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function roundedBoxSDF(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// Smooth water-drop SDF using exact tangent-continuous teardrop curve (zero seam/artifacts)
function dropSDF(x, y) {
  // Shift teardrop vertically so it sits balanced inside the badge
  const px = Math.abs(x);
  const py = y - 0.14;
  const r = 0.41;
  const tipY = -0.68;

  // Tangent point on circle (0, 0), radius r, from external point (0, tipY):
  // sin(theta) = r / |tipY|  ->  tanY = -r^2 / |tipY|,  tanX = r * sqrt(1 - (r/tipY)^2)
  const d = Math.abs(tipY);
  const tanY = -(r * r) / d;
  const tanX = r * Math.sqrt(Math.max(0, 1 - (r / d) ** 2));

  // If below the tangent normal line, exact circle distance
  const segX = tanX;
  const segY = tanY - tipY;
  const relX = px;
  const relY = py - tipY;
  const proj = clamp((relX * segX + relY * segY) / (segX * segX + segY * segY), 0, 1);

  if (py >= tanY && px * (tanY - tipY) >= (py - tipY) * tanX) {
    return Math.hypot(px, py) - r;
  }

  // Signed distance to tangent line segment from (0, tipY) to (tanX, tanY)
  const cx = relX - segX * proj;
  const cy = relY - segY * proj;
  const distToSeg = Math.hypot(cx, cy);

  // Inside test: left side of directed edge (0, tipY) -> (tanX, tanY) when y is downward
  const insideCircle = Math.hypot(px, py) <= r;
  const insideCone = py >= tipY && py <= tanY && px <= tanX * ((py - tipY) / (tanY - tipY));
  return insideCircle || insideCone ? -distToSeg : distToSeg;
}

function renderIcon(size, isTray = false) {
  const buf = Buffer.alloc(size * size * 4);
  const samples = size <= 32 ? 4 : 3;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = ((x + (sx + 0.5) / samples) / size) * 2 - 1;
          const v = ((y + (sy + 0.5) / samples) / size) * 2 - 1;

          // Rounded square background
          const bgHalf = isTray ? 0.92 : 0.90;
          const bgRad = isTray ? 0.28 : 0.34;
          const dBg = roundedBoxSDF(u, v, bgHalf, bgHalf, bgRad);
          const bgMask = 1 - smoothstep(-0.02, 0.02, dBg);

          if (bgMask <= 0) continue;

          // Obsidian gradient base (#0f141e -> #182234)
          const gradT = clamp((u + v + 2) * 0.25, 0, 1);
          let r = lerp(12, 24, gradT);
          let g = lerp(16, 33, gradT);
          let b = lerp(26, 52, gradT);
          let a = bgMask;

          // Subtle ambient emerald glow bottom-left, violet glow top-right
          const emGlow = Math.exp(-((u + 0.35) ** 2 + (v - 0.35) ** 2) * 2.2) * (isTray ? 0.35 : 0.42);
          const viGlow = Math.exp(-((u - 0.40) ** 2 + (v + 0.40) ** 2) * 2.6) * (isTray ? 0.30 : 0.36);
          r = clamp(r + emGlow * 16 + viGlow * 145, 0, 255);
          g = clamp(g + emGlow * 185 + viGlow * 70, 0, 255);
          b = clamp(b + emGlow * 129 + viGlow * 255, 0, 255);

          // Border stroke around rounded square
          const borderDist = Math.abs(dBg + 0.025);
          const borderMask = 1 - smoothstep(0.0, isTray ? 0.045 : 0.024, borderDist);
          if (borderMask > 0) {
            const bt = clamp((u - v + 2) * 0.25, 0, 1);
            const br = lerp(16, 145, bt);
            const bgc = lerp(185, 70, bt);
            const bb = lerp(129, 255, bt);
            const ba = borderMask * (isTray ? 0.75 : 0.55);
            r = lerp(r, br, ba);
            g = lerp(g, bgc, ba);
            b = lerp(b, bb, ba);
          }

          // Primary stylized drop emblem
          const scale = isTray ? 0.88 : 0.94;
          const dDrop = dropSDF(u * scale, v * scale);
          const dropMask = 1 - smoothstep(-0.02, 0.02, dDrop);
          if (dropMask > 0) {
            // Emerald -> Teal -> Violet diagonal gradient
            const dt = clamp((u * 0.65 - v * 0.55 + 0.65), 0, 1);
            const dr = lerp(16, 145, dt);
            const dg = lerp(210, 82, dt);
            const db = lerp(146, 255, dt);
            r = lerp(r, dr, dropMask);
            g = lerp(g, dg, dropMask);
            b = lerp(b, db, dropMask);
          }

          // Inner tactical lightning / chevron highlight inside drop (for 256 icon & crispness)
          if (!isTray) {
            // Checkmark-like crisp bright cutout in lower center of drop
            const cx1 = u + 0.08;
            const cy1 = v - 0.16;
            const dLeg1 = Math.hypot(cx1 - clamp((cx1 * 0.707 + cy1 * 0.707), -0.14, 0.0) * 0.707, cy1 - clamp((cx1 * 0.707 + cy1 * 0.707), -0.14, 0.0) * 0.707);
            const cx2 = u + 0.08;
            const cy2 = v - 0.16;
            const proj2 = clamp((cx2 * 0.707 - cy2 * 0.707), 0.0, 0.27);
            const dLeg2 = Math.hypot(cx2 - proj2 * 0.707, cy2 + proj2 * 0.707);
            const dCheck = Math.min(dLeg1, dLeg2) - 0.055;
            const checkMask = (1 - smoothstep(-0.015, 0.015, dCheck)) * dropMask;
            if (checkMask > 0) {
              r = lerp(r, 244, checkMask * 0.96);
              g = lerp(g, 252, checkMask * 0.96);
              b = lerp(b, 250, checkMask * 0.96);
            }

            // Specular droplet glint top-left of bulb
            const dGlint = Math.hypot((u + 0.14) * 1.4, (v - 0.02) * 0.9) - 0.065;
            const glintMask = (1 - smoothstep(-0.03, 0.05, dGlint)) * dropMask * 0.22;
            r = lerp(r, 255, glintMask);
            g = lerp(g, 255, glintMask);
            b = lerp(b, 255, glintMask);
          } else {
            // Crisp bright inner core dot for tray visibility at 16-32px
            const dCore = Math.hypot(u, v - 0.14) - 0.14;
            const coreMask = (1 - smoothstep(-0.03, 0.03, dCore)) * dropMask;
            r = lerp(r, 245, coreMask * 0.92);
            g = lerp(g, 255, coreMask * 0.92);
            b = lerp(b, 252, coreMask * 0.92);
          }

          accR += r * a;
          accG += g * a;
          accB += b * a;
          accA += a;
        }
      }

      const count = samples * samples;
      const outA = accA / count;
      const idx = (y * size + x) * 4;
      if (outA > 0) {
        buf[idx] = Math.round(clamp(accR / accA, 0, 255));
        buf[idx + 1] = Math.round(clamp(accG / accA, 0, 255));
        buf[idx + 2] = Math.round(clamp(accB / accA, 0, 255));
        buf[idx + 3] = Math.round(clamp(outA * 255, 0, 255));
      }
    }
  }

  return encodePng(size, size, buf);
}

const icon256 = renderIcon(256, false);
const tray32 = renderIcon(32, true);
const ico = buildIco([
  { size: 32, png: tray32 },
  { size: 256, png: icon256 },
]);

fs.writeFileSync(path.join(assetsDir, 'icon.png'), icon256);
fs.writeFileSync(path.join(assetsDir, 'tray.png'), tray32);
fs.writeFileSync(path.join(assetsDir, 'icon.ico'), ico);
console.log(`Generated icons: icon.png (${icon256.length}B), tray.png (${tray32.length}B), icon.ico (${ico.length}B)`);
