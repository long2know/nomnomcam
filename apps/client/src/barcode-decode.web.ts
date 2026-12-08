import BarcodeFormat from "@zxing/library/esm/core/BarcodeFormat";
import BinaryBitmap from "@zxing/library/esm/core/BinaryBitmap";
import DecodeHintType from "@zxing/library/esm/core/DecodeHintType";
import NotFoundException from "@zxing/library/esm/core/NotFoundException";
import RGBLuminanceSource from "@zxing/library/esm/core/RGBLuminanceSource";
import HybridBinarizer from "@zxing/library/esm/core/common/HybridBinarizer";
import MultiFormatUPCEANReader from "@zxing/library/esm/core/oned/MultiFormatUPCEANReader";
import UPCEReader from "@zxing/library/esm/core/oned/UPCEReader";
import { normalizeGtin } from "./barcode-normalize";

const hints = new Map<DecodeHintType, unknown>([
  [DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.UPC_A, BarcodeFormat.UPC_E, BarcodeFormat.EAN_13, BarcodeFormat.EAN_8]],
  [DecodeHintType.TRY_HARDER, true],
]);

export function barcodeFrame(source: CanvasImageSource, width: number, height: number) {
  const scale = Math.min(1, 1600 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Could not read the image.");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  return { data, width: canvas.width, height: canvas.height };
}

export function decodeProductBarcode({ data, width, height }: ReturnType<typeof barcodeFrame>) {
  const luminance = new Uint8ClampedArray(width * height);
  for (let pixel = 0, channel = 0; pixel < luminance.length; pixel++, channel += 4) {
    luminance[pixel] = (data[channel] + 2 * data[channel + 1] + data[channel + 2]) / 4;
  }
  const decode = (pixels: Uint8ClampedArray, w: number, h: number) => {
    try {
      const bitmap = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(pixels, w, h)));
      const hit = new MultiFormatUPCEANReader(hints).decode(bitmap, hints);
      const text = hit.getText();
      const code = hit.getBarcodeFormat() === BarcodeFormat.UPC_E ? UPCEReader.convertUPCEtoUPCA(text) : text;
      return normalizeGtin(code) ? code : null;
    } catch (error) {
      if (error instanceof NotFoundException) return null;
      throw error;
    }
  };

  const horizontal = decode(luminance, width, height);
  if (horizontal) return horizontal;

  // The reader scans rows both ways; rotating once also handles upright bars in a sideways photo.
  const rotated = new Uint8ClampedArray(luminance.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rotated[(width - 1 - x) * height + y] = luminance[y * width + x];
  }
  return decode(rotated, height, width);
}
