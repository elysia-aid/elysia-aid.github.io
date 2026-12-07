// 금고 아이콘(PNG)을 의존성 없이 만든다. 결과는 public/icons에 커밋한다.
// 사용법: node scripts/make-icons.mjs
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

// 금고 색(짙은 청록) 바탕 + 자물쇠 모양(몸통 사각형 + 고리)
function pixel(x, y, s) {
  const u = x / s, v = y / s;
  const bg = [11, 95, 89], fg = [236, 247, 244];
  const body = u > 0.28 && u < 0.72 && v > 0.46 && v < 0.78;
  const dx = u - 0.5, dy = v - 0.46, r = Math.hypot(dx, dy);
  const shackle = dy < 0 && r > 0.12 && r < 0.17;
  const legs = v >= 0.40 && v <= 0.46 && ((u > 0.33 && u < 0.38) || (u > 0.62 && u < 0.67));
  const hole = Math.hypot(u - 0.5, v - 0.6) < 0.04 || (Math.abs(u - 0.5) < 0.015 && v > 0.6 && v < 0.7);
  return (body && !hole) || shackle || legs ? fg : bg;
}

function png(size) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b] = pixel(x + 0.5, y + 0.5, size);
      const o = y * (size * 3 + 1) + 1 + x * 3;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

const dir = fileURLToPath(new URL("../public/icons/", import.meta.url));
for (const s of [180, 192, 512]) writeFileSync(`${dir}icon-${s}.png`, png(s));
console.log("icons written:", dir);
