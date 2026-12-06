import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { StylePackV1 } from "../contracts/index.js";
import { EngineError } from "../core/errors.js";

export interface LocalFontFaceSpec {
  family: string;
  weight: string;
  style: "normal" | "italic";
  sourcePath: string;
  publicRelPath: string;
  format: "woff2" | "truetype" | "opentype";
}

function builtInFontsourceDir(): string {
  return resolve(process.cwd(), "node_modules/@fontsource/plus-jakarta-sans/files");
}

function getBuiltInPlusJakartaFaces(requestedFamily: string): LocalFontFaceSpec[] {
  const dir = builtInFontsourceDir();
  const weights = ["400", "500", "600", "700", "800"] as const;
  return weights.map((w) => ({
    family: requestedFamily,
    weight: w,
    style: "normal",
    sourcePath: resolve(dir, `plus-jakarta-sans-latin-${w}-normal.woff2`),
    publicRelPath: `fonts/plus-jakarta-sans-latin-${w}-normal.woff2`,
    format: "woff2",
  }));
}

const BUILTIN_JAKARTA_ALIASES = new Set([
  "plus jakarta sans",
  "plusjakartasans",
  "plusjakartasansspike",
]);

/**
 * Resolves and verifies every typography font family referenced by a `StylePackV1`
 * against local bundled or explicitly registered font files. Fails loudly with
 * `ERR_FONT_MISSING_OR_UNSUPPORTED` rather than falling back silently to system fonts.
 */
export function resolveAndVerifyStyleFonts(
  style: StylePackV1,
  customFonts?: ReadonlyMap<string, readonly Omit<LocalFontFaceSpec, "publicRelPath">[]>
): LocalFontFaceSpec[] {
  const familyRoles = new Map<string, Set<string>>();
  const addRole = (familyRaw: string, weight: number) => {
    const family = familyRaw.trim();
    if (!familyRoles.has(family)) familyRoles.set(family, new Set());
    familyRoles.get(family)!.add(String(weight));
  };
  addRole(style.typography.headingFontFamily, style.typography.headingWeight);
  addRole(style.typography.bodyFontFamily, style.typography.bodyWeight);
  addRole(style.typography.captionFontFamily, style.typography.captionWeight);

  const uniqueFamilies = Array.from(familyRoles.keys());
  const resolved: LocalFontFaceSpec[] = [];

  for (const family of uniqueFamilies) {
    const requiredWeights = familyRoles.get(family)!;
    const custom = customFonts?.get(family);
    if (custom && custom.length > 0) {
      const availableWeights = new Set<string>();
      for (const face of custom) {
        if (!existsSync(face.sourcePath)) {
          throw new EngineError({
            code: "ERR_FONT_MISSING_OR_UNSUPPORTED",
            category: "asset_integrity",
            stage: "video_render",
            retryable: false,
            message: `Custom font file '${face.sourcePath}' for family '${family}' does not exist.`,
          });
        }
        availableWeights.add(String(face.weight));
        resolved.push({
          ...face,
          family,
          publicRelPath: `fonts/${encodeURIComponent(family)}-${face.weight}-${face.style}.${face.format === "woff2" ? "woff2" : face.format === "opentype" ? "otf" : "ttf"}`,
        });
      }
      for (const reqWeight of requiredWeights) {
        if (!availableWeights.has(reqWeight)) {
          throw new EngineError({
            code: "ERR_FONT_MISSING_OR_UNSUPPORTED",
            category: "validation",
            stage: "video_render",
            retryable: false,
            message: `Custom font family '${family}' is missing required weight '${reqWeight}' (available: ${Array.from(availableWeights).join(", ")}).`,
          });
        }
      }
      continue;
    }

    if (BUILTIN_JAKARTA_ALIASES.has(family.toLowerCase())) {
      const faces = getBuiltInPlusJakartaFaces(family);
      const availableWeights = new Set(faces.map((f) => String(f.weight)));
      for (const reqWeight of requiredWeights) {
        if (!availableWeights.has(reqWeight)) {
          throw new EngineError({
            code: "ERR_FONT_MISSING_OR_UNSUPPORTED",
            category: "validation",
            stage: "video_render",
            retryable: false,
            message: `Built-in font family '${family}' does not include requested weight '${reqWeight}' (available normal weights: 400, 500, 600, 700, 800).`,
          });
        }
      }
      for (const face of faces) {
        if (!existsSync(face.sourcePath)) {
          throw new EngineError({
            code: "ERR_FONT_MISSING_OR_UNSUPPORTED",
            category: "asset_integrity",
            stage: "video_render",
            retryable: false,
            message: `Required local font file '${face.sourcePath}' for built-in family '${family}' is missing. Install '@fontsource/plus-jakarta-sans'.`,
          });
        }
      }
      resolved.push(...faces);
      continue;
    }

    throw new EngineError({
      code: "ERR_FONT_MISSING_OR_UNSUPPORTED",
      category: "validation",
      stage: "video_render",
      retryable: false,
      message: `Font family '${family}' is not bundled locally or registered in FontRegistry.`,
      remediation: "Use 'Plus Jakarta Sans' or register local WOFF2/TTF files in customFonts.",
      details: { fontFamily: family },
    });
  }

  return resolved;
}
