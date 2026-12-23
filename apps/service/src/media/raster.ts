import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { mediaLimits, type MediaAsset, type MediaFrame } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";

export const encoderVersion = sharp.versions.sharp;
export type MediaFile = { asset: MediaAsset; bytes: Buffer };
const invalid = () => new AppError(400, "IMAGE_INVALID", "请输入完整的静态 PNG、JPEG 或 WebP，文件不超过 12 MiB 和 1678 万像素");
const identical = () => new AppError(400, "GIF_STATIC", "合成后的画面没有变化，请更换帧素材");
const totalPixels = 24_000_000;

export function decodeData(data: unknown): Buffer {
  if (typeof data !== "string" || !data || data.length > Math.ceil(mediaLimits.bytes / 3) * 4) throw invalid();
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data) throw invalid();
  return bytes;
}

function image(bytes: Buffer) {
  // Reject document decoders and vector inputs before invoking libvips.
  if (!bytes.length || bytes.length > mediaLimits.bytes || !(
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) ||
    (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP")
  )) throw invalid();
  return sharp(bytes, { limitInputPixels: mediaLimits.pixels, failOn: "error" })
    .timeout({ seconds: 20 }).rotate().toColourspace("srgb");
}

export async function still(bytes: Buffer, name?: string): Promise<MediaFile> {
  try {
    const input = image(bytes);
    const meta = await input.metadata();
    if ((meta.pages ?? 1) !== 1 || !["png", "webp", "jpeg"].includes(meta.format)) throw invalid();
    // Re-encoding a reference image discards EXIF, comments and trailing data before any external call.
    const { data, info } = await input.png().toBuffer({ resolveWithObject: true });
    if (data.length > mediaLimits.bytes) throw invalid();
    const id = randomUUID();
    const stem = name?.replace(/\.[^.]*$/, "").slice(0, 120);
    return {
      asset: {
        id, name: (stem || "image-" + id.slice(0, 8)) + ".png", mimeType: "image/png",
        width: info.width, height: info.height, size: data.length, source: name ? "upload" : "result",
      },
      bytes: data,
    };
  } catch { throw invalid(); }
}

export async function encodeGif(
  frames: MediaFrame[], loop: number, read: (frame: MediaFrame) => Promise<Buffer>, signal: AbortSignal,
): Promise<MediaFile> {
  let width = 0, height = 0;
  let pixels = Buffer.alloc(0);
  for (const [index, frame] of frames.entries()) {
    signal.throwIfAborted();
    const input = image(await read(frame));
    signal.throwIfAborted();
    const info = await input.metadata().catch(() => { throw invalid(); });
    if ((info.pages ?? 1) !== 1 || !["png", "webp", "jpeg"].includes(info.format)) throw invalid();
    if (!index) {
      const rotated = [5, 6, 7, 8].includes(info.orientation ?? 0);
      const w = rotated ? info.height : info.width, h = rotated ? info.width : info.height;
      const scale = Math.min(1, 1024 / Math.max(w, h), Math.sqrt(totalPixels / (frames.length * w * h)));
      width = Math.max(1, Math.floor(w * scale));
      height = Math.max(1, Math.floor(h * scale));
      pixels = Buffer.alloc(width * height * 4 * frames.length);
    }
    const rgba = await input.resize(width, height, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .ensureAlpha().raw().toBuffer().catch(() => { throw invalid(); });
    if (rgba.length !== width * height * 4) throw invalid();
    rgba.copy(pixels, index * rgba.length);
  }
  signal.throwIfAborted();
  const frameSize = width * height * 4;
  const staticFrames = (raw: Buffer) => frames.every((_, i) =>
    raw.subarray(0, frameSize).equals(raw.subarray(i * frameSize, (i + 1) * frameSize)));
  if (staticFrames(pixels)) throw identical();
  const delay = frames.map(frame => frame.durationMs);
  const bytes = await sharp(pixels, { raw: { width, height: height * frames.length, pageHeight: height, channels: 4 } })
    .timeout({ seconds: 30 }).gif({ loop, delay, effort: 2, keepDuplicateFrames: true }).toBuffer();
  signal.throwIfAborted();
  if (bytes.length > mediaLimits.bytes) throw new AppError(400, "GIF_SIZE", "GIF 超过 12 MiB，请减少帧数或缩小素材");
  const check = sharp(bytes, { animated: true, limitInputPixels: totalPixels });
  const meta = await check.metadata();
  if (meta.pages !== frames.length || meta.loop !== loop || !meta.delay || delay.some((ms, i) => meta.delay![i] !== ms))
    throw new AppError(400, "GIF_FRAMES", "GIF 编码未保留帧、时长或循环设置");
  if (staticFrames(await check.ensureAlpha().raw().toBuffer())) throw identical();
  const id = randomUUID();
  return {
    asset: {
      id, name: "animation-" + id.slice(0, 8) + ".gif", mimeType: "image/gif", source: "result",
      width, height, size: bytes.length, frames: frames.length, loop, durationMs: delay.reduce((sum, ms) => sum + ms, 0),
    },
    bytes,
  };
}
