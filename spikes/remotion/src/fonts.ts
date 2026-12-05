import { staticFile } from "remotion";
import { loadFont } from "@remotion/fonts";

export const FONT_FAMILY = "PlusJakartaSansSpike";

let loadedPromise: Promise<void> | null = null;

export function ensureSpikeFontsLoaded(): Promise<void> {
  if (!loadedPromise) {
    loadedPromise = Promise.all([
      loadFont({
        family: FONT_FAMILY,
        url: staticFile("fonts/plus-jakarta-sans-latin-400-normal.woff2"),
        weight: "400",
        format: "woff2",
      }),
      loadFont({
        family: FONT_FAMILY,
        url: staticFile("fonts/plus-jakarta-sans-latin-600-normal.woff2"),
        weight: "600",
        format: "woff2",
      }),
      loadFont({
        family: FONT_FAMILY,
        url: staticFile("fonts/plus-jakarta-sans-latin-700-normal.woff2"),
        weight: "700",
        format: "woff2",
      }),
      loadFont({
        family: FONT_FAMILY,
        url: staticFile("fonts/plus-jakarta-sans-latin-800-normal.woff2"),
        weight: "800",
        format: "woff2",
      }),
    ]).then(() => undefined);
  }
  return loadedPromise;
}
