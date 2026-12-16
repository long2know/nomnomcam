import { check, dimensions, le16, le24, le32, orientation, tag, u32, type Bytes } from "./photo-bytes";

type Frame = {
  x: number; y: number; w: number; h: number; image: () => Blob;
  replace: boolean; dispose: "keep" | "background" | "previous"; background?: string;
};
export type Animation = { width: number; height: number; frames: Frame[]; orientation: number; background?: string };
const maxFrames = 256;
const complex = "This animation is too complex to prepare here. Export one still frame instead.";
const rect = (w: number, h: number, x: number, y: number, fw: number, fh: number) =>
  check(fw > 0 && fh > 0 && x + fw <= w && y + fh <= h);

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
  return value >>> 0;
});
function crc(b: Bytes, start: number, end: number) {
  let c = 0xffffffff;
  for (let p = start; p < end; p++) c = crcTable[(c ^ b[p]) & 255] ^ c >>> 8;
  return (c ^ 0xffffffff) >>> 0;
}

// The PNG specification always provides a complete, static default image in IDAT,
// even when that poster isn't one of the animation frames. No fdAT pixels belong to it.
export function pngPoster(b: Bytes, inspectExif?: (exif: Bytes) => boolean, replacing = false) {
  check(tag(b, 0, 8) === "\x89PNG\r\n\x1a\n" && tag(b, 12) === "IHDR" && u32(b, 8) === 13);
  const w = u32(b, 16), h = u32(b, 20);
  dimensions(w, h);
  const parts: BlobPart[] = [b.subarray(0, 8)];
  let frames = 0, controls = 0, sequence = 0, idat = false, endIdat = false, needFdat = false, frameData = false, rotation = 1, strip = false;
  for (let p = 8, count = 0; p < b.length;) {
    const n = u32(b, p), type = tag(b, p + 4), d = p + 8, end = d + n + 4;
    check(++count <= 16384 && end <= b.length);
    if (idat && type !== "IDAT") endIdat = true;
    check(type !== "IHDR" || p === 8);
    check(b[p + 4] & 32 || ["IHDR", "PLTE", "IDAT", "IEND"].includes(type));
    if (type === "acTL") {
      check(!frames && !idat && n === 8);
      frames = u32(b, d);
      check(frames > 0 && frames <= maxFrames, complex);
    } else if (type === "fcTL") {
      check(frames && n === 26 && u32(b, d) === sequence++ && (!controls || frameData));
      const fw = u32(b, d + 4), fh = u32(b, d + 8);
      rect(w, h, u32(b, d + 12), u32(b, d + 16), fw, fh);
      check((idat || fw === w && fh === h) && b[d + 24] <= 2 && b[d + 25] <= 1);
      controls++;
      frameData = false;
      needFdat = idat;
    } else if (type === "fdAT") {
      check(needFdat && n >= 4 && u32(b, d) === sequence++);
      frameData ||= n > 4;
    } else {
      if (type === "IDAT") {
        check(!endIdat);
        idat = true;
        if (controls && n) frameData = true;
      }
      if (type === "eXIf") {
        const exif = b.subarray(d, d + n);
        rotation = orientation(exif);
        if (inspectExif?.(exif)) strip = true;
      }
      if (["tEXt", "zTXt", "iTXt"].includes(type)) strip = true;
      if (["IHDR", "PLTE", "tRNS", "sRGB", "gAMA", "cHRM", "iCCP", "IDAT", "IEND"].includes(type))
        parts.push(b.subarray(p, end));
      if (type === "IEND") {
        check(!n && idat && end === b.length && controls === frames && (!frames || frameData));
        // A tolerant decoder can report success for corrupt pixels. Check before replacing a working image.
        if (frames || replacing) {
          for (let q = 8; q < end;) {
            const next = q + 12 + u32(b, q);
            check(crc(b, q + 4, next - 4) === u32(b, next - 4));
            q = next;
          }
        }
        if (!frames && !strip) return;
        return { blob: new Blob(parts, { type: "image/png" }), rotation };
      }
    }
    p = end;
  }
  check(false);
}

function* riff(b: Bytes, start: number, end: number) {
  for (let p = start, count = 0; p < end;) {
    const n = le32(b, p + 4), d = p + 8, next = d + n + (n & 1);
    check(++count <= 2048 && next <= end);
    yield { type: tag(b, p), n, d, p, next };
    p = next;
  }
}

function webpSize(b: Bytes, d: number, n: number, lossless: boolean) {
  if (lossless) {
    check(n >= 5 && b[d] === 0x2f && !(b[d + 4] & 0xe0));
    const bits = le32(b, d + 1);
    return [1 + (bits & 0x3fff), 1 + (bits >>> 14 & 0x3fff)];
  }
  check(n >= 10 && !(b[d] & 1) && tag(b, d + 3, 3) === "\x9d\x01\x2a");
  return [le16(b, d + 6) & 0x3fff, le16(b, d + 8) & 0x3fff];
}

export function webpImage(b: Bytes, inspectExif: (exif: Bytes) => boolean) {
  check(tag(b, 0) === "RIFF" && tag(b, 8) === "WEBP" && le32(b, 4) === b.length - 8);
  let width = 0, height = 0, flags = 0, animated = false, still = false, rotation = 1, strip = false, background: string | undefined;
  const frames: Frame[] = [];
  for (const { type, n, d, p } of riff(b, 12, b.length)) {
    if (type === "VP8X") {
      check(p === 12 && n === 10);
      flags = b[d];
      width = le24(b, d + 4) + 1; height = le24(b, d + 7) + 1;
      dimensions(width, height);
    } else if (type === "VP8 " || type === "VP8L") {
      check(!still && !(flags & 2));
      const [w, h] = webpSize(b, d, n, type === "VP8L");
      dimensions(w, h);
      check(!width || w === width && h === height);
      still = true;
    } else if (type === "ANIM") {
      check(flags & 2 && !animated && n === 6);
      animated = true;
      if (b[d + 3]) background = `rgba(${b[d + 2]},${b[d + 1]},${b[d]},${b[d + 3] / 255})`;
    } else if (type === "EXIF") {
      const exif = b.subarray(d, d + n);
      rotation = orientation(exif);
      if (inspectExif(exif)) strip = true;
    }
    else if (type === "XMP ") strip = true;
    else if (type === "ANMF") {
      check(animated && n >= 24 && b[d + 15] < 4);
      check(frames.length < maxFrames, complex);
      const x = le24(b, d) * 2, y = le24(b, d + 3) * 2;
      const w = le24(b, d + 6) + 1, h = le24(b, d + 9) + 1;
      rect(width, height, x, y, w, h);
      const chunks = [...riff(b, d + 16, d + n)];
      const pixel = chunks.at(-1), alpha = chunks.length === 2;
      check(pixel && (pixel.type === "VP8L" || pixel.type === "VP8 ") &&
        (chunks.length === 1 || alpha && chunks[0].type === "ALPH" && pixel.type === "VP8 "));
      const [pw, ph] = webpSize(b, pixel.d, pixel.n, pixel.type === "VP8L");
      check(pw === w && ph === h);
      frames.push({ x, y, w, h, replace: !!(b[d + 15] & 2), dispose: b[d + 15] & 1 ? "background" : "keep", background,
        image() {
          const header = new Uint8Array(alpha ? 30 : 12);
          const put = (p: number, text: string) => header.set(new TextEncoder().encode(text), p);
          const body = b.subarray(d + 16, d + n);
          put(0, "RIFF"); put(8, "WEBP");
          new DataView(header.buffer).setUint32(4, header.length + body.length - 8, true);
          if (alpha) {
            put(12, "VP8X"); header[16] = 10; header[20] = 16;
            header.set(b.subarray(d + 6, d + 12), 24);
          }
          return new Blob([header, body], { type: "image/webp" });
        } });
    }
  }
  check(animated ? frames.length > 0 : still);
  if (!animated && strip) {
    // Let our common rasterizer apply the EXIF transform once, independently of native WebP metadata support.
    const header = b.slice(0, 12), parts = [header];
    for (const { type, p, next } of riff(b, 12, b.length)) {
      if (type === "VP8X") {
        const ext = b.slice(p, next); ext[8] &= ~0x0c; parts.push(ext);
      } else if (["ICCP", "ALPH", "VP8 ", "VP8L"].includes(type)) parts.push(b.subarray(p, next));
    }
    new DataView(header.buffer).setUint32(4, parts.reduce((n, part) => n + part.length, -8), true);
    return { blob: new Blob(parts, { type: "image/webp" }), rotation };
  }
  return animated ? { width, height, frames, orientation: rotation, background } : undefined;
}

export function gifAnimation(b: Bytes): Animation {
  check(["GIF87a", "GIF89a"].includes(tag(b, 0, 6)));
  const width = le16(b, 6), height = le16(b, 8);
  dimensions(width, height);
  const tableSize = (flags: number) => flags & 128 ? 3 * (2 << (flags & 7)) : 0;
  const table = tableSize(b[10]), head = 13 + table;
  let p = head, control = 0, transparent = 0, blocks = 0;
  const frames: Frame[] = [];
  const rgb = 13 + b[11] * 3;
  const bg = rgb + 3 <= head ? `rgb(${b[rgb]},${b[rgb + 1]},${b[rgb + 2]})` : undefined;
  const skipBlocks = () => {
    while (p < b.length && b[p]) { check(++blocks <= 150000, complex); p += 1 + b[p]; }
    check(p < b.length); p++;
  };
  while (p < b.length) {
    const kind = b[p++];
    if (kind === 0x3b) {
      check(frames.length && p === b.length);
      return { width, height, frames, orientation: 1, background: frames[0].background };
    }
    if (kind === 0x21) {
      const label = b[p++];
      if (label === 0xf9) {
        check(b[p] === 4 && b[p + 5] === 0);
        control = b[p + 1]; transparent = b[p + 4]; p += 6;
      } else {
        check(label === 0xff || label === 0xfe); // no plain-text rendering extension
        skipBlocks();
      }
      continue;
    }
    check(kind === 0x2c && p + 9 < b.length);
    check(frames.length < maxFrames, complex);
    const desc = p - 1, x = le16(b, p), y = le16(b, p + 2), w = le16(b, p + 4), h = le16(b, p + 6);
    rect(width, height, x, y, w, h);
    const local = tableSize(b[p + 8]);
    p += 9 + local;
    check((table || local) && b[p] >= 2 && b[p++] <= 8);
    skipBlocks();
    const end = p, flags = control, index = transparent, disposal = flags >> 2 & 7;
    check(disposal <= 3);
    frames.push({ x, y, w, h, replace: false, dispose: disposal === 3 ? "previous" : disposal === 2 ? "background" : "keep",
      background: flags & 1 ? undefined : bg,
      image() {
        // Give the native GIF decoder one rectangle, its palette, interlace and transparency.
        const header = b.slice(0, head), descriptor = b.slice(desc, desc + 10);
        header.set(descriptor.subarray(5, 9), 6);
        descriptor.fill(0, 1, 5);
        return new Blob([header, Uint8Array.of(0x21, 0xf9, 4, flags & 1, 0, 0, index, 0),
          descriptor, b.subarray(desc + 10, end), Uint8Array.of(0x3b)], { type: "image/gif" });
      } });
    control = transparent = 0;
  }
  check(false);
}
