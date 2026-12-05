import { extname } from "node:path";
import { EngineError } from "../core/errors.js";
import type { MediaKind } from "../db/repositories/asset-repo.js";

export interface SupportedAssetFormat {
  extension: string;
  mediaKind: MediaKind;
  mimeType: string;
  requiresFfprobe: boolean;
}

const SUPPORTED_FORMATS: readonly SupportedAssetFormat[] = [
  // Audio
  { extension: ".wav", mediaKind: "audio", mimeType: "audio/wav", requiresFfprobe: true },
  { extension: ".mp3", mediaKind: "audio", mimeType: "audio/mpeg", requiresFfprobe: true },
  { extension: ".m4a", mediaKind: "audio", mimeType: "audio/mp4", requiresFfprobe: true },
  { extension: ".aac", mediaKind: "audio", mimeType: "audio/aac", requiresFfprobe: true },
  { extension: ".flac", mediaKind: "audio", mimeType: "audio/flac", requiresFfprobe: true },
  { extension: ".ogg", mediaKind: "audio", mimeType: "audio/ogg", requiresFfprobe: true },
  // Video
  { extension: ".mp4", mediaKind: "video", mimeType: "video/mp4", requiresFfprobe: true },
  { extension: ".mov", mediaKind: "video", mimeType: "video/quicktime", requiresFfprobe: true },
  { extension: ".webm", mediaKind: "video", mimeType: "video/webm", requiresFfprobe: true },
  { extension: ".mkv", mediaKind: "video", mimeType: "video/x-matroska", requiresFfprobe: true },
  // Image
  { extension: ".png", mediaKind: "image", mimeType: "image/png", requiresFfprobe: true },
  { extension: ".jpg", mediaKind: "image", mimeType: "image/jpeg", requiresFfprobe: true },
  { extension: ".jpeg", mediaKind: "image", mimeType: "image/jpeg", requiresFfprobe: true },
  { extension: ".webp", mediaKind: "image", mimeType: "image/webp", requiresFfprobe: true },
  { extension: ".gif", mediaKind: "image", mimeType: "image/gif", requiresFfprobe: true },
  // Subtitles / Timing / Documents
  { extension: ".srt", mediaKind: "subtitle", mimeType: "application/x-subrip", requiresFfprobe: false },
  { extension: ".vtt", mediaKind: "subtitle", mimeType: "text/vtt", requiresFfprobe: false },
  { extension: ".json", mediaKind: "timing_json", mimeType: "application/json", requiresFfprobe: false },
  { extension: ".txt", mediaKind: "document", mimeType: "text/plain", requiresFfprobe: false },
  { extension: ".md", mediaKind: "document", mimeType: "text/markdown", requiresFfprobe: false },
];

const FORMAT_BY_EXT = new Map<string, SupportedAssetFormat>(
  SUPPORTED_FORMATS.map((f) => [f.extension, f])
);

export function resolveSupportedAssetFormat(
  filePath: string,
  expectedMediaKind?: MediaKind
): SupportedAssetFormat {
  const ext = extname(filePath).toLowerCase();
  const base = FORMAT_BY_EXT.get(ext);
  if (!base) {
    throw new EngineError({
      code: "ERR_UNSUPPORTED_MEDIA_TYPE",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Unsupported asset file extension '${ext || "(none)"}' for '${filePath}'.`,
      remediation: "Supply a supported audio, video, image, subtitle, timing JSON, or document file.",
      details: { extension: ext || null },
    });
  }

  // Allow .json files declared explicitly as 'document' instead of 'timing_json'
  const resolvedKind: MediaKind =
    ext === ".json" && expectedMediaKind === "document" ? "document" : base.mediaKind;

  if (expectedMediaKind && expectedMediaKind !== resolvedKind) {
    throw new EngineError({
      code: "ERR_UNSUPPORTED_MEDIA_TYPE",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Asset extension '${ext}' resolves to '${resolvedKind}', which conflicts with expected kind '${expectedMediaKind}'.`,
      details: { extension: ext, resolvedKind, expectedMediaKind },
    });
  }

  return {
    ...base,
    mediaKind: resolvedKind,
  };
}
