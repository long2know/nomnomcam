import { boxes, check, dimensions, heicHint, maxBytes, maxPixels, tag, u16, u32, videoHint, type Bytes } from "./photo-bytes";

const camera = "http://ns.google.com/photos/1.0/camera/";
const container = "http://ns.google.com/photos/1.0/container/";
const item = `${container}item/`;
const rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const xmpHeader = "http://ns.adobe.com/xap/1.0/\0";

// Find an actual JPEG EOI, skipping marker payloads, stuffed entropy bytes and restart markers.
function jpeg(b: Bytes, start: number, end: number, inspectExif?: (exif: Bytes) => void) {
  check(u16(b, start) === 0xffd8);
  let scan = false, sawScan = false, width = 0, height = 0;
  const packets: Bytes[] = [];
  for (let p = start + 2; p < end;) {
    if (scan) p = b.indexOf(255, p);
    check(p >= 0 && p < end && b[p++] === 255);
    while (p < end && b[p] === 255) p++;
    const m = b[p++];
    if (scan && (m === 0 || m >= 0xd0 && m <= 0xd7)) continue;
    if (m === 0xd9) {
      check(sawScan && width && height);
      return { end: p, packets };
    }
    const length = u16(b, p);
    check(m && !(m >= 0xd0 && m <= 0xd8) && length >= 2 && length <= end - p);
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) {
      check(length >= 8 && !width);
      height = u16(b, p + 3); width = u16(b, p + 5);
      dimensions(width, height);
    }
    if (m === 0xe1 && length >= 8 && tag(b, p + 2, 6) === "Exif\0\0") inspectExif?.(b.subarray(p + 2, p + length));
    if (m === 0xe1 && length >= xmpHeader.length + 2 && tag(b, p + 2, xmpHeader.length) === xmpHeader) {
      check(packets.length < 4);
      packets.push(b.subarray(p + 2 + xmpHeader.length, p + length));
    }
    scan = m === 0xda;
    sawScan ||= scan;
    p += length;
  }
  throw new Error("The JPEG is incomplete. Choose an intact copy.");
}

function isClip(b: Bytes, start: number) {
  const list = [...boxes(b, start, b.length)];
  const first = list[0];
  if (first?.type !== "ftyp" || first.end - first.data < 8 ||
      first.end - first.data > 256 || (first.end - first.data) % 4 ||
      list.filter((x) => x.type === "ftyp").length !== 1 || list.filter((x) => x.type === "moov").length !== 1 ||
      !list.every((x) => ["ftyp", "moov", "mdat", "free", "wide", "skip"].includes(x.type)) ||
      !list.some((x) => x.type === "mdat" && x.end > x.data)) return false;
  const brands = [tag(b, first.data)];
  for (let p = first.data + 8; p < first.end; p += 4) brands.push(tag(b, p));
  if (!brands.some((v) => /^(isom|iso[2-9]|mp4[12]|qt  |avc1|hvc1|av01)$/.test(v))) return false;
  const moov = list.find((x) => x.type === "moov");
  if (!moov) return false;
  for (const track of boxes(b, moov.data, moov.end)) {
    if (track.type !== "trak") continue;
    for (const mdia of boxes(b, track.data, track.end)) {
      if (mdia.type !== "mdia") continue;
      const children = [...boxes(b, mdia.data, mdia.end)], minf = children.find((x) => x.type === "minf");
      if (!minf || !children.some((x) => x.type === "hdlr" && x.end - x.data >= 12 && tag(b, x.data + 8) === "vide")) continue;
      const stbl = [...boxes(b, minf.data, minf.end)].find((x) => x.type === "stbl");
      if (!stbl) continue;
      const table = [...boxes(b, stbl.data, stbl.end)], stsd = table.find((x) => x.type === "stsd");
      const offsets = table.find((x) => x.type === "stco" || x.type === "co64");
      if (!stsd || !offsets || !table.some((x) => ["stsz", "stz2"].includes(x.type) && x.end - x.data >= 12 && u32(b, x.data + 8) > 0)) continue;
      const wide = offsets.type === "co64";
      if (offsets.end - offsets.data < (wide ? 16 : 12) || !u32(b, offsets.data + 4) || wide && u32(b, offsets.data + 8)) continue;
      const chunk = start + u32(b, offsets.data + (wide ? 12 : 8));
      if (list.some((x) => x.type === "mdat" && chunk >= x.data && chunk < x.end) &&
          [...boxes(b, stsd.data + 8, stsd.end)].some((x) =>
            ["avc1", "avc3", "hvc1", "hev1", "av01"].includes(x.type) && x.end - x.data >= 78)) return true;
    }
  }
  return false;
}

function length(value: string | null, optional = false) {
  if (value === null && optional) return 0;
  check(value !== null && /^\d{1,8}$/.test(value) && Number(value) <= maxBytes);
  return Number(value);
}

// Some Google Camera JPEGs put named AEC, AF and AWB diagnostic records between
// EOI and the XMP-indexed movie (see marsfan/gcamera_tools, DebugComponents).
// Accept only the observed three-record layout. AEC/AWB are length-delimited
// protobufs; AF is opaque up to the AWB record. Never search the photo for a movie.
function pixelRecords(b: Bytes, start: number, end: number) {
  if (end - start < 32 || end - start > 128 * 1024 || tag(b, start, 8) !== "aecDebug") return false;
  const recordEnd = (p: number) => {
    let limit = end;
    const number = () => {
      let n = 0;
      for (let shift = 0; shift <= 28 && p < limit; shift += 7) {
        const byte = b[p++]; n += (byte & 127) * 2 ** shift;
        if (byte < 128) return shift && !byte ? NaN : n;
      }
      return NaN;
    };
    const size = number();
    if (!(size > 0 && p + size <= end)) return -1;
    limit = p + size;
    while (p < limit) {
      const key = number();
      if (!(key >= 8 && key <= 0xffffffff)) return -1;
      switch (key % 8) {
        case 0: {
          let i = 0;
          while (p < limit && b[p] >= 128 && i++ < 9) p++;
          if (p >= limit || b[p++] >= 128) return -1;
          break;
        }
        case 1: p += 8; break;
        case 2: { const n = number(); p += n; break; }
        case 5: p += 4; break;
        default: return -1;
      }
    }
    return p === limit ? p : -1;
  };
  const af = recordEnd(start + 8);
  if (af < 0 || tag(b, af, 7) !== "afDebug") return false;
  let awb = -1;
  for (let p = start; p < end; p++) {
    // Not a general-purpose envelope for concatenated images, clips or other camera files.
    if (b[p] === 255 && b[p + 1] === 216 && b[p + 2] === 255 ||
        b[p] === 0x89 && tag(b, p, 8) === "\x89PNG\r\n\x1a\n" ||
        b[p] === 71 && ["GIF87a", "GIF89a"].includes(tag(b, p, 6)) ||
        b[p] === 82 && tag(b, p) === "RIFF" || b[p] === 102 && tag(b, p) === "ftyp") return false;
    if (b[p] === 97 && tag(b, p, 8) === "awbDebug") {
      if (awb >= 0) return false;
      awb = p;
    }
  }
  return awb > af + 7 && recordEnd(awb + 8) === end;
}

export function jpegPrimary(b: Bytes, inspectExif?: (exif: Bytes) => void, stripXmp?: () => void) {
  const primary = jpeg(b, 0, b.length, inspectExif);
  if (primary.packets.length) stripXmp?.();
  if (primary.end === b.length) return primary.end; // ordinary JPEG (even if it has stale XMP)
  const hint = "This JPEG has an unrecognized attachment. Export the key photo as an ordinary JPEG.";
  check(primary.packets.length === 1, hint);
  const xml = new TextDecoder().decode(primary.packets[0]).replace(/\0+$/, "");
  check(!/<!DOCTYPE|<!ENTITY/i.test(xml), hint);
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  check(!doc.getElementsByTagName("parsererror").length, hint);
  const descriptions = Array.from(doc.getElementsByTagNameNS(rdf, "Description"));
  const attr = (name: string) => {
    const values = descriptions.map((el) => el.getAttributeNS(camera, name)).filter((v) => v !== null);
    check(values.length <= 1, hint);
    return values[0];
  };
  const dirs = doc.getElementsByTagNameNS(container, "Directory");
  let p = primary.end;
  if (!dirs.length) {
    // Legacy Google Camera: MicroVideoOffset is measured backwards from EOF.
    check(attr("MotionPhoto") === undefined && attr("MicroVideo") === "1" &&
      length(attr("MicroVideoOffset") ?? null) === b.length - p && isClip(b, p), hint);
  } else {
    const seq = dirs[0].firstElementChild;
    check(dirs.length === 1 && seq?.namespaceURI === rdf && seq.localName === "Seq", hint);
    const entries = Array.from(seq.children, (li) => {
      const el = li.firstElementChild;
      check(li.namespaceURI === rdf && li.localName === "li" && el?.namespaceURI === container && el.localName === "Item", hint);
      return { semantic: el.getAttributeNS(item, "Semantic"), mime: el.getAttributeNS(item, "Mime"),
        length: length(el.getAttributeNS(item, "Length"), true), padding: length(el.getAttributeNS(item, "Padding"), true) };
    });
    const [cover, ...rest] = entries;
    check(rest.length >= 1 && rest.length <= 2 && cover.semantic === "Primary" && cover.mime === "image/jpeg" &&
      !cover.length && p + cover.padding <= b.length && b.subarray(p, p + cover.padding).every((v) => v === 0), hint);
    p += cover.padding;
    if (rest[0].semantic === "GainMap") {
      const gain = rest.shift()!;
      check(gain.mime === "image/jpeg" && !gain.padding && gain.length > 0 && p + gain.length <= b.length &&
        jpeg(b, p, p + gain.length).end === p + gain.length, hint);
      p += gain.length;
    }
    if (rest.length) {
      const [clip] = rest;
      const clipStart = b.length - clip.length;
      check(rest.length === 1 && attr("MotionPhoto") === "1" && clip.semantic === "MotionPhoto" &&
        (clip.mime === "video/mp4" || clip.mime === "video/quicktime") && !clip.padding &&
        (p === clipStart || entries.length === 2 && !cover.padding && pixelRecords(b, p, clipStart)) &&
        isClip(b, clipStart), hint);
    } else check(p === b.length, hint);
  }
  return primary.end;
}

// Only an HEVC still-image file, never a sequence or a movie. Bound the declared image
// properties (including tiled/grid images) before giving the file to the native image decoder.
export function checkHeic(b: Bytes) {
  const list = [...boxes(b, 0, b.length)], ftyp = list[0];
  check(ftyp?.type === "ftyp" && ftyp.end - ftyp.data >= 8 && ftyp.end - ftyp.data <= 256 && !(ftyp.end - ftyp.data & 3), heicHint);
  const brands = [tag(b, ftyp.data)];
  for (let p = ftyp.data + 8; p < ftyp.end; p += 4) brands.push(tag(b, p));
  const still = brands.some((v) => ["heic", "heix"].includes(v));
  check(still || !list.some((x) => x.type === "moov"), videoHint);
  check(still && !list.some((x) => x.type === "moov" || x.type === "mpvd") &&
    !brands.some((v) => ["msf1", "hevc", "hevx"].includes(v)), heicHint);
  const meta = list.find((x) => x.type === "meta");
  check(meta && list.every((x) => ["ftyp", "meta", "mdat", "free", "skip", "wide"].includes(x.type)), heicHint);
  const children = [...boxes(b, meta.data + 4, meta.end)];
  const props = children.find((x) => x.type === "iprp"), primary = children.find((x) => x.type === "pitm");
  check(props && primary && b[primary.data] <= 1 && primary.end - primary.data === (b[primary.data] ? 8 : 6), heicHint);
  const primaryId = (b[primary.data] ? u32 : u16)(b, primary.data + 4);
  const propertyBoxes = [...boxes(b, props.data, props.end)];
  const group = propertyBoxes.find((x) => x.type === "ipco");
  check(group && primaryId, heicHint);
  const sizes: number[] = [0]; // HEIF property indexes are one-based.
  for (const x of boxes(b, group.data, group.end)) {
    if (x.type !== "ispe") { sizes.push(0); continue; }
    const w = u32(b, x.data + 4), h = u32(b, x.data + 8);
    check(x.end - x.data === 12, heicHint); dimensions(w, h);
    sizes.push(w * h);
  }
  let primarySized = false, total = 0;
  for (const { type, data, end } of propertyBoxes) {
    if (type !== "ipma") continue;
    const version = b[data], wide = b[data + 3] & 1, entries = u32(b, data + 4);
    check(version <= 1 && entries <= 2048, heicHint);
    let p = data + 8;
    for (let i = 0; i < entries; i++) {
      const id = (version ? u32 : u16)(b, p);
      p += version ? 4 : 2;
      const n = b[p++];
      check(p + n * (wide ? 2 : 1) <= end, heicHint);
      for (let j = 0; j < n; j++) {
        const index = wide ? u16(b, p) & 0x7fff : b[p] & 0x7f;
        p += wide ? 2 : 1;
        check(index < sizes.length, heicHint);
        total += sizes[index];
        if (id === primaryId && sizes[index]) primarySized = true;
      }
    }
    check(p === end, heicHint);
  }
  // A grid, its tiles, thumbnail and auxiliary plane can refer to the same ispe repeatedly.
  check(primarySized && total <= 3 * maxPixels, heicHint);
}
