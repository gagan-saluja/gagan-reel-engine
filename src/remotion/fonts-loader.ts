import { loadFont } from "@remotion/fonts";
import { cancelRender, continueRender, delayRender, staticFile } from "remotion";
import type { StagedFontFace } from "./types";

const loadedKeys = new Set<string>();

function missingFontFaces(fonts: readonly StagedFontFace[]): StagedFontFace[] {
  return fonts.filter(
    (f) => !loadedKeys.has(`${f.family}|${f.weight}|${f.style}|${f.publicRelPath}`)
  );
}

/**
 * Synchronously registers a Remotion `delayRender` handle BEFORE React finishes
 * initial frame-0 render so frame 0 can never race font loading.
 */
export function acquireFontDelayRenderHandle(fonts: readonly StagedFontFace[]): number | null {
  if (fonts.length === 0 || missingFontFaces(fonts).length === 0) {
    return null;
  }
  return delayRender("Loading verified Stage 3 local fonts");
}

/**
 * Loads staged local font faces and settles the pre-created `delayRender` handle
 * cleanly via `continueRender` or `cancelRender` on error.
 */
export async function loadStagedFontsBlocking(
  fonts: readonly StagedFontFace[],
  existingHandle?: number | null
): Promise<void> {
  const missing = missingFontFaces(fonts);
  if (missing.length === 0) {
    if (existingHandle !== null && existingHandle !== undefined) {
      continueRender(existingHandle);
    }
    return;
  }

  const handle =
    existingHandle !== null && existingHandle !== undefined
      ? existingHandle
      : delayRender("Loading verified Stage 3 local fonts");

  try {
    await Promise.all(
      missing.map(async (f) => {
        const key = `${f.family}|${f.weight}|${f.style}|${f.publicRelPath}`;
        await loadFont({
          family: f.family,
          url: staticFile(f.publicRelPath),
          weight: f.weight,
          style: f.style,
          format: f.format,
        });
        loadedKeys.add(key);
      })
    );
    continueRender(handle);
  } catch (err) {
    cancelRender(err instanceof Error ? err : new Error(String(err)));
  }
}
