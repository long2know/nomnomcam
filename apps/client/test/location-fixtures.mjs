import { phoneFile } from "./phone-fixtures.mjs";
import { crc32 } from "node:zlib";

// Synthetic DMS, at a coarse public grid point in the regional venue fixture, not a capture.
export function gpsExif({ little = true, lat = "N", lon = "W", invalid } = {}) {
  const b = Buffer.alloc(140);
  b.write(little ? "II" : "MM");
  const u16 = (p, v) => little ? b.writeUInt16LE(v, p) : b.writeUInt16BE(v, p);
  const u32 = (p, v) => little ? b.writeUInt32LE(v, p) : b.writeUInt32BE(v, p);
  const entry = (p, id, type, count) => { u16(p, id); u16(p + 2, type); u32(p + 4, count); };
  u16(2, 42); u32(4, 8); u16(8, 2);
  entry(10, 274, 3, 1); u16(18, 6);
  entry(22, invalid === "missing" ? 999 : 0x8825, 4, 1); u32(30, invalid === "offset" ? 9999 : 38);
  u16(38, 4);
  entry(40, 1, 2, 2); b.write(lat, 48);
  entry(52, 2, 5, 3); u32(60, 92);
  entry(64, 3, 2, 2); b.write(lon, 72);
  entry(76, invalid === "partial" ? 9 : 4, 5, 3); u32(84, 116);
  const values = [invalid === "latitude" ? 90 : 47, 22, 552, 122, invalid === "minutes" ? 60 : 14, 24];
  values.forEach((v, i) => { u32(92 + i * 8, v); u32(96 + i * 8, invalid === "denominator" && i === 3 ? 0 : i % 3 === 2 ? 10 : 1); });
  return Buffer.concat([Buffer.from("Exif\0\0"), b]);
}

export async function gpsJpeg(options) {
  const plain = await phoneFile("cover.jpg", "image/jpeg");
  const exif = gpsExif(options), old = plain.buffer.indexOf(Buffer.from("Exif\0\0")) - 4;
  if (old < 2 || plain.buffer.readUInt16BE(old) !== 0xffe1) throw Error("Synthetic cover needs its orientation segment.");
  const marker = Buffer.from([255, 225, 0, 0]); marker.writeUInt16BE(exif.length + 2, 2);
  return { ...plain, name: "synthetic-grid.jpg", buffer: Buffer.concat([
    plain.buffer.subarray(0, old), marker, exif, plain.buffer.subarray(old + 2 + plain.buffer.readUInt16BE(old + 2)),
  ]) };
}

export async function gpsStill(format) {
  const exif = gpsExif({ little: false }).subarray(6);
  if (format === "png") {
    const { buffer } = await phoneFile("poster.png", "image/png");
    const parts = [buffer.subarray(0, 8)], chunk = Buffer.alloc(exif.length + 12);
    chunk.writeUInt32BE(exif.length); chunk.write("eXIf", 4); exif.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
    for (let p = 8; p < buffer.length;) {
      const type = buffer.toString("ascii", p + 4, p + 8), end = p + 12 + buffer.readUInt32BE(p);
      if (!["acTL", "fcTL", "fdAT"].includes(type)) parts.push(buffer.subarray(p, end));
      if (type === "IHDR") parts.push(chunk);
      p = end;
    }
    return { name: "synthetic-grid.png", mimeType: "image/png", buffer: Buffer.concat(parts) };
  }
  const { buffer } = await phoneFile("delta.webp", "image/webp");
  const frame = buffer.indexOf("ANMF"), end = frame + 8 + buffer.readUInt32LE(frame + 4);
  const header = Buffer.from(buffer.subarray(0, 30)), chunk = Buffer.alloc(8 + exif.length + (exif.length % 2));
  header[20] = 24; buffer.copy(header, 24, frame + 14, frame + 20);
  chunk.write("EXIF"); chunk.writeUInt32LE(exif.length, 4); exif.copy(chunk, 8);
  const data = Buffer.concat([header, buffer.subarray(frame + 24, end), chunk]);
  data.writeUInt32LE(data.length - 8, 4);
  return { name: "synthetic-grid.webp", mimeType: "image/webp", buffer: data };
}
