import { z } from "zod";
import { isSupportedRationalFrameRate } from "../core/rational-clock.js";

/**
 * Shared contract primitives, enums and payload safety guards (Stage 1.2).
 */

export const NonEmptyStringSchema = z.string().min(1);
export const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "Expected 64-character lowercase hexadecimal SHA-256 digest.");
export const IsoDatetimeSchema = z.iso.datetime({ offset: true });

export const RunModeSchema = z.enum(["approved_production", "draft_preview"]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const AttestationStatusSchema = z.enum([
  "verified",
  "unverified_unsigned",
  "verification_failed",
  "not_applicable_draft",
  "standalone_local",
]);
export type AttestationStatus = z.infer<typeof AttestationStatusSchema>;

export const LanguageSchema = z.enum(["en", "hi", "hinglish"]);
export type EngineLanguage = z.infer<typeof LanguageSchema>;

export const PlatformTargetSchema = z.enum(["Instagram", "Facebook", "YouTube", "X"]);
export type PlatformTarget = z.infer<typeof PlatformTargetSchema>;

export const SegmentModeSchema = z.enum([
  "talking_head",
  "voice_over",
  "existing_footage",
  "screen_recording",
  "ui_demo",
  "product_demo",
  "b_roll",
  "text_card",
  "image_screenshot",
  "carousel_slide",
  "custom",
]);
export type SegmentMode = z.infer<typeof SegmentModeSchema>;

export const AssetRoleKindSchema = z.enum(["required_asset", "reference", "brand_visual"]);
export type AssetRoleKind = z.infer<typeof AssetRoleKindSchema>;

export const RationalFrameRateSchema = z
  .strictObject({
    numerator: z.number().int().positive(),
    denominator: z.number().int().positive(),
  })
  .superRefine((fps, ctx) => {
    if (!isSupportedRationalFrameRate(fps)) {
      ctx.addIssue({
        code: "custom",
        message: `Unsupported rational frame rate ${fps.numerator}/${fps.denominator}. Expected standard rates such as 24/1, 25/1, 30/1, 60/1, 24000/1001, 30000/1001, or 60000/1001.`,
      });
    }
  });
export type RationalFrameRateContract = z.infer<typeof RationalFrameRateSchema>;

export const RationalDurationSchema = z.strictObject({
  numerator: z.number().int().nonnegative(),
  denominator: z.number().int().positive(),
});
export type RationalDurationContract = z.infer<typeof RationalDurationSchema>;

const UNSAFE_MARKUP_OR_CODE_PATTERNS: readonly RegExp[] = [
  /<\s*script\b/i,
  /<\/\s*script\s*>/i,
  /<\s*iframe\b/i,
  /<\s*style\b/i,
  /\bjavascript\s*:/i,
  /\bvbscript\s*:/i,
  /data\s*:\s*text\/html/i,
  /\bon(?:click|error|load|mouseover|focus)\s*=/i,
];

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype", "$$typeof"]);

export function containsUnsafeMarkupOrCode(input: string): boolean {
  return UNSAFE_MARKUP_OR_CODE_PATTERNS.some((pattern) => pattern.test(input));
}

export type SafeJsonValue =
  | string
  | number
  | boolean
  | null
  | SafeJsonValue[]
  | { [key: string]: SafeJsonValue };

/**
 * Recursive JSON value schema enforcing strict JSON purity and rejecting
 * executable code markers, React element shapes (`$$typeof`), HTML/script tags,
 * prototype-pollution keys, and non-finite numbers.
 */
export const SafeJsonValueSchema: z.ZodType<SafeJsonValue> = z.lazy(() =>
  z.union([
    z.string().refine((val) => !containsUnsafeMarkupOrCode(val), {
      message: "External contract strings must not contain HTML/script/CSS code injection patterns.",
    }),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(SafeJsonValueSchema),
    z
      .record(z.string(), SafeJsonValueSchema)
      .superRefine((obj, ctx) => {
        for (const key of Object.keys(obj)) {
          if (FORBIDDEN_OBJECT_KEYS.has(key)) {
            ctx.addIssue({
              code: "custom",
              path: [key],
              message: `Forbidden object property '${key}' in external contract data.`,
            });
          }
        }
      }),
  ])
);

export const SafeMetadataRecordSchema = z
  .record(z.string(), SafeJsonValueSchema)
  .superRefine((obj, ctx) => {
    for (const key of Object.keys(obj)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `Forbidden object property '${key}' in contract record.`,
        });
      }
    }
  });
export type SafeMetadataRecord = z.infer<typeof SafeMetadataRecordSchema>;

export const RelativeBundlePathSchema = NonEmptyStringSchema.refine(
  (p) => {
    if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) {
      return false;
    }
    const parts = p.split(/[\\/]/);
    return parts.every((part) => part !== "" && part !== "." && part !== "..");
  },
  { message: "bundleRelativePath must be a normalized relative path without parent traversal." }
);
