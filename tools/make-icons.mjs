#!/usr/bin/env node
// Draws the Linraya mark (from "Logo Linraya.png", right-hand symbol) as PNG
// app icons. Run once; the PNGs are committed. No image library needed.
import fs from 'node:fs';
import zlib from 'node:zlib';

const NAVY = [0x22, 0x3d, 0x58], GREEN = [0x44, 0x87, 0x69], WHITE = [255, 255, 255];
const inPoly = (x, y, pts) => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [xi, yi] = pts[i], [xj, yj] = pts[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; };
const navyPoly = [[0, 0], [536, 0], [971, 535], [0, 535]];
const greenPoly = [[386, 179], [601, 179], [776, 394], [386, 394]];
function colourAt(x, y) { // mark coordinates
  if ((x - 502) ** 2 + (y - 280) ** 2 <= 64 ** 2) return WHITE;
  if (inPoly(x, y, greenPoly)) return GREEN;
  if (inPoly(x, y, navyPoly)) return NAVY;
  return WHITE;
}
function crc32(buf) { let c, crc = ~0; for (const b of buf) { c = (crc ^ b) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return ~crc >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function png(size, maskable) {
  const pad = size * (maskable ? 0.2 : 0.1);
  const scale = (size - 2 * pad) / 971, offY = (size - 535 * scale) / 2;
  const raw = Buffer.alloc(size * (size * 3 + 1));
  const SS = 3;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const mx = (x + (sx + 0.5) / SS - pad) / scale, my = (y + (sy + 0.5) / SS - offY) / scale;
        const c = mx < 0 || my < 0 || mx > 971 || my > 535 ? WHITE : colourAt(mx, my);
        r += c[0]; g += c[1]; b += c[2];
      }
      const o = y * (size * 3 + 1) + 1 + x * 3;
      raw[o] = r / SS / SS; raw[o + 1] = g / SS / SS; raw[o + 2] = b / SS / SS;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
for (const [name, size, maskable] of [['icon-192.png', 192, false], ['icon-512.png', 512, false], ['icon-maskable-512.png', 512, true]]) {
  fs.writeFileSync(`app/icons/${name}`, png(size, maskable));
  console.log(`app/icons/${name}`);
}
