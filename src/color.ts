/**
 * Colors for the genre family drafts: the contrast check and the placeholder palette. Pure functions.
 * Contrast is WCAG 2: the ratio of two relative luminances, each with 0.05 added, the lighter one over the darker one.
 * The site repository holds the same functions (`src/lib/color.ts`) for its own check of `config/genre-families.json`.
 */

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** `#rgb` or `#rrggbb`, in either case, as three whole numbers from 0 to 255. Throws on anything else. */
export function parseHexColor(color: string): [number, number, number] {
  if (typeof color !== "string" || !HEX.test(color)) throw new Error(`"${String(color)}" is not a hex color (#rgb or #rrggbb).`);
  const digits = color.length === 4 ? [...color.slice(1)].map((digit) => digit + digit).join("") : color.slice(1);
  return [0, 2, 4].map((at) => parseInt(digits.slice(at, at + 2), 16)) as [number, number, number];
}

/** The light a color gives off, from 0 (black) to 1 (white), as WCAG 2 defines it. */
export function relativeLuminance(color: string): number {
  const [red, green, blue] = parseHexColor(color).map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** The WCAG 2 contrast ratio of two colors, from 1 (the same) to 21 (black on white). It does not matter which comes first. */
export function contrastRatio(a: string, b: string): number {
  const first = relativeLuminance(a);
  const second = relativeLuminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** The hue of a color in degrees, 0 to 360. A grey has no hue and reads as 0. */
export function hexToHue(color: string): number {
  const [red, green, blue] = parseHexColor(color).map((channel) => channel / 255) as [number, number, number];
  const high = Math.max(red, green, blue);
  const low = Math.min(red, green, blue);
  const spread = high - low;
  if (spread === 0) return 0;
  const sector = high === red ? ((green - blue) / spread) % 6 : high === green ? (blue - red) / spread + 2 : (red - green) / spread + 4;
  return ((sector * 60) % 360 + 360) % 360;
}

/** The shorter way round the colour circle between two hues, in degrees, 0 to 180. */
export function hueDistance(a: number, b: number): number {
  const apart = Math.abs(a - b) % 360;
  return Math.min(apart, 360 - apart);
}

/** Hue in degrees, saturation and lightness from 0 to 1, as `#rrggbb`. */
export function hslToHex(hue: number, saturation: number, lightness: number): string {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const part = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const match = lightness - chroma / 2;
  const sector = Math.floor((((hue % 360) + 360) % 360) / 60);
  const [red, green, blue] = [
    [chroma, part, 0],
    [part, chroma, 0],
    [0, chroma, part],
    [0, part, chroma],
    [part, 0, chroma],
    [chroma, 0, part],
  ][sector]!;
  const hex = (value: number): string => Math.round((value + match) * 255).toString(16).padStart(2, "0");
  return `#${hex(red!)}${hex(green!)}${hex(blue!)}`;
}

/**
 * The color of this hue and saturation whose relative luminance is `target`, found by halving the lightness range 40
 * times. The same inputs give the same color. Hues differ a lot in how light they look at one lightness, so the palette
 * fixes the luminance instead, which is what the contrast against a page depends on.
 */
export function colorWithLuminance(hue: number, saturation: number, target: number): string {
  let low = 0.05;
  let high = 0.95;
  for (let step = 0; step < 40; step += 1) {
    const middle = (low + high) / 2;
    if (relativeLuminance(hslToHex(hue, saturation, middle)) < target) low = middle;
    else high = middle;
  }
  return hslToHex(hue, saturation, (low + high) / 2);
}
