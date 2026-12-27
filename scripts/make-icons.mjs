// Writes client/public/icon-192.png and icon-512.png (no image dependencies).
import zlib from 'node:zlib';
import fs from 'node:fs';

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };

function icon(size) {
  const px = Buffer.alloc(size * (size * 4 + 1));
  const cx = size / 2, r = size * 0.3, seam = size * 0.13;
  for (let y = 0; y < size; y++) {
    px[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const i = y * (size * 4 + 1) + 1 + x * 4;
      let col = [11, 18, 32];
      const d = Math.hypot(x - cx, y - cx);
      if (d < r) {
        col = [225, 29, 72];
        const sx = Math.abs(Math.abs(x - cx) - seam - Math.pow((y - cx) / r, 2) * seam * 0.6);
        if (sx < size * 0.012 && Math.floor(y / (size * 0.03)) % 2 === 0) col = [253, 230, 138];
      }
      px[i] = col[0]; px[i + 1] = col[1]; px[i + 2] = col[2]; px[i + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(px)), chunk('IEND', Buffer.alloc(0))]);
}
for (const s of [192, 512]) fs.writeFileSync(`client/public/icon-${s}.png`, icon(s));

// Notification badge: Android draws it from the alpha channel only, so it must be a white
// glyph on a transparent background.
function badge(size) {
  const px = Buffer.alloc(size * (size * 4 + 1));
  const cx = size / 2, r = size * 0.42, seam = size * 0.16;
  for (let y = 0; y < size; y++) {
    px[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const i = y * (size * 4 + 1) + 1 + x * 4;
      const d = Math.hypot(x - cx, y - cx);
      const onSeam = Math.abs(Math.abs(x - cx) - seam) < size * 0.035;
      const a = d < r && !onSeam ? 255 : 0;
      px[i] = 255; px[i + 1] = 255; px[i + 2] = 255; px[i + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(px)), chunk('IEND', Buffer.alloc(0))]);
}
fs.writeFileSync('client/public/badge-96.png', badge(96));
console.log('icons written');
