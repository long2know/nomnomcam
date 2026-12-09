// Container inspection only. Entropy/pixel decoding is always done by the browser or server.
export type Bytes = Uint8Array<ArrayBuffer>;
export const maxBytes = 10 * 1024 * 1024;
export const maxPixels = 24_000_000;
export const invalidPhoto = "This file isn’t an intact supported photo. Choose another copy or export the key photo as JPEG.";
export const heicHint = "This browser couldn’t read the HEIC/HEIF still. In Photos, choose the key photo and export a JPEG, not the separate MOV.";
export const videoHint = "This is a video, not the still photo. Choose the companion photo or export the key photo as JPEG.";
export const pixelHint = "This photo exceeds 24 megapixels. Choose a smaller copy.";
export function check(ok: unknown, message = invalidPhoto): asserts ok {
  if (!ok) throw new Error(message);
}
export function dimensions(w: number, h: number) {
  check(w > 0 && h > 0);
  check(w * h <= maxPixels, pixelHint);
}
export function tag(b: Bytes, p: number, n = 4) {
  return String.fromCharCode(...b.subarray(p, p + n));
}
export const u16 = (b: Bytes, p: number) => b[p] * 256 + b[p + 1];
export const le16 = (b: Bytes, p: number) => b[p] + b[p + 1] * 256;
export const le24 = (b: Bytes, p: number) => le16(b, p) + b[p + 2] * 65536;
export const u32 = (b: Bytes, p: number) => u16(b, p) * 65536 + u16(b, p + 2);
export const le32 = (b: Bytes, p: number) => le16(b, p) + le16(b, p + 2) * 65536;

export function* boxes(b: Bytes, start: number, end: number) {
  let count = 0;
  for (let p = start; p < end;) {
    check(++count <= 2048 && p + 8 <= end);
    let size = u32(b, p), head = 8;
    if (size === 1) {
      check(p + 16 <= end && u32(b, p + 8) === 0);
      size = u32(b, p + 12);
      head = 16;
    }
    check(size >= head && size <= end - p);
    yield { type: tag(b, p + 4), data: p + head, end: p + size };
    p += size;
  }
}

export function orientation(exif: Bytes) {
  const b = tag(exif, 0, 6) === "Exif\0\0" ? exif.subarray(6) : exif;
  const little = tag(b, 0, 2) === "II";
  const short = little ? le16 : u16, long = little ? le32 : u32;
  if ((!little && tag(b, 0, 2) !== "MM") || short(b, 2) !== 42) return 1;
  const ifd = long(b, 4), count = short(b, ifd);
  if (ifd < 8 || ifd + 2 + count * 12 > b.length) return 1;
  for (let p = ifd + 2; p < ifd + 2 + count * 12; p += 12) {
    if (short(b, p) === 274 && short(b, p + 2) === 3 && long(b, p + 4) === 1) {
      const value = short(b, p + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

// Inspect only IFD0 and its GPS IFD, never thumbnails, maker notes, EXIF strings or a sidecar.
// Malformed metadata can require stripping but must not prevent use of the image itself.
export function photoGps(exif: Bytes): { strip: boolean; point?: { latitude: number; longitude: number } } {
  const b = tag(exif, 0, 6) === "Exif\0\0" ? exif.subarray(6) : exif;
  const little = tag(b, 0, 2) === "II";
  const short = little ? le16 : u16, long = little ? le32 : u32;
  const invalid = { strip: true };
  if ((!little && tag(b, 0, 2) !== "MM") || short(b, 2) !== 42) return invalid;
  const entries = (offset: number) => {
    const count = short(b, offset);
    if (!(offset >= 8 && count <= 512 && offset + 2 + count * 12 + 4 <= b.length)) return;
    return Array.from({ length: count }, (_, i) => offset + 2 + i * 12);
  };
  const first = long(b, 4), root = entries(first);
  if (!root) return invalid;
  const pointers = root.filter(p => short(b, p) === 0x8825);
  if (!pointers.length) return { strip: long(b, first + 2 + root.length * 12) !== 0 ||
    root.some(p => [0x014a, 0x8769, 0xa005].includes(short(b, p))) };
  const [pointer] = pointers;
  if (pointers.length !== 1 || short(b, pointer + 2) !== 4 || long(b, pointer + 4) !== 1) return invalid;
  const gps = entries(long(b, pointer + 8));
  if (!gps) return invalid;
  const field = (id: number, type: number, count: number) => {
    const matches = gps.filter(p => short(b, p) === id);
    const [p] = matches;
    return matches.length === 1 && short(b, p + 2) === type && long(b, p + 4) === count ? p + 8 : undefined;
  };
  const axis = (id: number, positive: string, negative: string, max: number) => {
    const ref = field(id, 2, 2), values = field(id + 1, 5, 3);
    if (!ref || !values || b[ref + 1] !== 0) return;
    const direction = tag(b, ref, 1), offset = long(b, values);
    if ((direction !== positive && direction !== negative) || offset < 8 || offset + 24 > b.length) return;
    const [d, m, s] = [0, 8, 16].map(i => long(b, offset + i) / long(b, offset + i + 4));
    const total = d + m / 60 + s / 3600;
    if (!(m < 60 && s < 60 && total <= max)) return;
    return direction === negative ? -total : total;
  };
  const latitude = axis(1, "N", "S", 90), longitude = axis(3, "E", "W", 180);
  return latitude === undefined || longitude === undefined ? invalid : { strip: true, point: { latitude, longitude } };
}
