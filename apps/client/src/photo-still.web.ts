import { gifAnimation, pngPoster, webpImage, type Animation } from "./photo-animation.web";
import { check, dimensions, heicHint, invalidPhoto, maxBytes, maxPixels, photoGps, pixelHint, videoHint, type Bytes } from "./photo-bytes";
import { checkHeic, jpegPrimary } from "./photo-primary.web";

const types = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/apng": "png",
  "image/gif": "gif", "image/heic": "heic", "image/heif": "heic" } as const;
export const photoAccept = [...Object.keys(types), ".jpg", ".jpeg", ".png", ".apng", ".webp", ".gif", ".heic", ".heif"].join(",");
export const supportsPhotoType = (type: string) => Object.hasOwn(types, type);
export const formatHint = "Choose JPEG, PNG, WebP or GIF, or a browser-supported HEIC/HEIF still.";
export function photoFormat(file: File) {
  if (supportsPhotoType(file.type)) return types[file.type as keyof typeof types];
  if (file.type) return;
  const ext = file.name.split(".").pop()?.toLowerCase();
  if (ext === "jpg" || ext === "jpeg") return "jpg";
  if (ext === "apng" || ext === "png") return "png";
  if (ext === "heif" || ext === "heic") return "heic";
  if (ext === "gif" || ext === "webp") return ext;
}

function read(blob: Blob, signal: AbortSignal) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    signal.throwIfAborted();
    const reader = new FileReader();
    const stop = () => reader.abort();
    signal.addEventListener("abort", stop, { once: true });
    reader.onloadend = () => {
      signal.removeEventListener("abort", stop);
      if (reader.result instanceof ArrayBuffer && !signal.aborted) resolve(reader.result);
      else reject(signal.reason ?? new Error(invalidPhoto));
    };
    reader.readAsArrayBuffer(blob);
  });
}

async function decode<T>(blob: Blob, signal: AbortSignal, draw: (image: HTMLImageElement) => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const image = new Image(), url = URL.createObjectURL(blob);
  const release = () => { image.removeAttribute("src"); URL.revokeObjectURL(url); };
  signal.addEventListener("abort", release, { once: true });
  try {
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    dimensions(image.naturalWidth, image.naturalHeight);
    return draw(image);
  } finally {
    signal.removeEventListener("abort", release);
    if (!signal.aborted) release();
  }
}

function surface(width: number, height: number) {
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  const ctx = canvas.getContext("2d");
  check(ctx);
  return ctx;
}
function fit(w: number, h: number) {
  const scale = Math.min(1, 1600 / Math.max(w, h));
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))] as const;
}
function paint(ctx: CanvasRenderingContext2D, color: string | undefined, x: number, y: number, w: number, h: number) {
  ctx.clearRect(x, y, w, h);
  if (color) { ctx.fillStyle = color; ctx.fillRect(x, y, w, h); }
}
function free(ctx: CanvasRenderingContext2D) { ctx.canvas.width = ctx.canvas.height = 0; }
const transforms: [number, number, number, number][] = [
  [1, 0, 0, 1], [-1, 0, 0, 1], [-1, 0, 0, -1], [1, 0, 0, -1],
  [0, 1, 1, 0], [0, 1, -1, 0], [0, -1, -1, 0], [0, -1, 1, 0],
];
async function encode(source: CanvasImageSource, w: number, h: number, rotation: number, type: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const ctx = surface(rotation > 4 ? h : w, rotation > 4 ? w : h);
  try {
    const [a, b, c, d] = transforms[rotation - 1];
    ctx.setTransform(a, b, c, d, a < 0 || c < 0 ? ctx.canvas.width : 0, b < 0 || d < 0 ? ctx.canvas.height : 0);
    ctx.drawImage(source, 0, 0, w, h);
    const blob = await new Promise<Blob | null>((resolve) => ctx.canvas.toBlob(resolve, type, 0.94));
    signal.throwIfAborted();
    check(blob && blob.type === type && blob.size && blob.size <= maxBytes);
    return blob;
  } finally { free(ctx); }
}

async function freeze(animation: Animation, signal: AbortSignal) {
  const { width, height, frames } = animation, [w, h] = fit(width, height);
  let base = surface(w, h), screen = surface(w, h);
  const best = surface(w, h), sample = surface(12, 12);
  try {
    paint(base, animation.background, 0, 0, w, h);
    // At most six successive frames / 48 MP of native decode work. Prefer a visible
    // composite nearest the middle of this bounded prefix; all-blank images still have a fallback.
    let count = 0, pixels = 0;
    while (count < Math.min(6, frames.length)) {
      pixels += frames[count].w * frames[count].h;
      if (pixels > 2 * maxPixels) break;
      count++;
    }
    let rank = -Infinity;
    for (let i = 0; i < count; i++) {
      const frame = frames[i];
      const x = frame.x * w / width, y = frame.y * h / height;
      const fw = frame.w * w / width, fh = frame.h * h / height;
      screen.clearRect(0, 0, w, h);
      screen.drawImage(base.canvas, 0, 0);
      if (frame.replace) screen.clearRect(x, y, fw, fh);
      await decode(frame.image(), signal, (image) => {
        check(image.naturalWidth === frame.w && image.naturalHeight === frame.h);
        screen.drawImage(image, x, y, fw, fh);
      });
      sample.clearRect(0, 0, 12, 12);
      sample.drawImage(screen.canvas, 0, 0, 12, 12);
      const rgba = sample.getImageData(0, 0, 12, 12).data;
      let visible = 0;
      for (let j = 0; j < rgba.length; j += 4) {
        if (rgba[j + 3] < 16) continue;
        visible = 1;
        if (Math.max(rgba[j], rgba[j + 1], rgba[j + 2]) > 12 && Math.min(rgba[j], rgba[j + 1], rgba[j + 2]) < 243) {
          visible = 2; break;
        }
      }
      const score = visible * 10 - Math.abs(i - Math.floor(count / 2));
      if (score > rank) {
        best.clearRect(0, 0, w, h); best.drawImage(screen.canvas, 0, 0);
        rank = score;
      }
      if (frame.dispose === "keep") [base, screen] = [screen, base];
      else if (frame.dispose === "background") paint(base, frame.background, x, y, fw, fh);
    }
    return await encode(best.canvas, w, h, animation.orientation, "image/png", signal);
  } finally { [base, screen, best, sample].forEach(free); }
}

async function raster(blob: Blob, rotation: number, type: string, signal: AbortSignal) {
  // Draw before releasing the decoder's URL. HTMLImageElement applies JPEG/HEIF orientation.
  return decode(blob, signal, (image) => {
    const [w, h] = fit(image.naturalWidth, image.naturalHeight);
    return encode(image, w, h, rotation, type, signal);
  });
}

export async function selectStill(file: File, signal: AbortSignal, location?: (point: NonNullable<ReturnType<typeof photoGps>["point"]>) => void,
  replacing = false) {
  check(file.size > 0, "This file is empty. Choose another photo.");
  check(file.size <= maxBytes, "This photo is larger than 10 MiB. Choose a smaller copy.");
  check(!file.type.startsWith("video/") && !/\.(mov|mp4|m4v)$/i.test(file.name), videoHint);
  check(!/^image\/hei[cf]-sequence$/.test(file.type) && !/\.hei[cf]s$/i.test(file.name), heicHint);
  const format = photoFormat(file);
  check(format, /\.hei[cf]$/i.test(file.name) ? heicHint : formatHint);
  const b = new Uint8Array(await read(file, signal));
  signal.throwIfAborted();
  let blob: Blob = file;
  let strip = false, seenGps = false;
  let point: ReturnType<typeof photoGps>["point"];
  const inspectExif = (exif: Bytes) => {
    const info = photoGps(exif);
    if (info.strip) {
      strip = true;
      point = seenGps ? undefined : info.point;
      seenGps = true;
    }
    return strip;
  };
  try {
    if (format === "jpg") {
      const end = jpegPrimary(b, inspectExif, () => { strip = true; });
      if (strip || end < b.length) blob = await raster(file.slice(0, end, "image/jpeg"), 1, "image/jpeg", signal);
    } else if (format === "png") {
      const poster = pngPoster(b, inspectExif, replacing);
      if (poster) blob = await raster(poster.blob, poster.rotation, "image/png", signal);
    } else if (format === "heic") {
      checkHeic(b);
      blob = await raster(file.slice(0, file.size, file.type || "image/heic"), 1, "image/png", signal);
    } else {
      const image = format === "gif" ? gifAnimation(b) : webpImage(b, inspectExif);
      if (image?.frames) blob = await freeze(image, signal);
      else if (image?.blob) blob = await raster(image.blob, image.rotation, "image/png", signal);
    }
    // Ordinary stills skip rasterization; valid container headers alone don't guarantee usable pixels.
    if (replacing && blob === file) await decode(blob, signal, () => undefined);
    signal.throwIfAborted();
    if (point) location?.(point);
  } catch (error) {
    signal.throwIfAborted();
    if (format === "heic" && !(error instanceof Error && [videoHint, pixelHint].includes(error.message)))
      throw new Error(heicHint);
    if (error instanceof DOMException) throw new Error(invalidPhoto);
    throw error;
  }
  const type = blob === file ? format === "jpg" ? "image/jpeg" : `image/${format}` : blob.type;
  return type === blob.type ? blob : blob.slice(0, blob.size, type);
}
