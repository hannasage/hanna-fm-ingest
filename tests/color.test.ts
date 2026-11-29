import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { colorWithLuminance, contrastRatio, hexToHue, hslToHex, hueDistance, parseHexColor, relativeLuminance } from "../src/color.ts";
import { PAGE_BACKGROUNDS, SELECTED_DOT_COLORS } from "../src/settings.ts";

describe("parseHexColor", () => {
  it("reads #rrggbb and #rgb, in either case", () => {
    expect(parseHexColor("#3a7bd5")).toEqual([0x3a, 0x7b, 0xd5]);
    expect(parseHexColor("#3A7BD5")).toEqual([0x3a, 0x7b, 0xd5]);
    expect(parseHexColor("#a1b")).toEqual([0xaa, 0x11, 0xbb]);
  });

  it.each(["", "red", "3a7bd5", "#3a7b", "#3a7bd5ff", "#ggg"])("throws on %j", (value) => {
    expect(() => parseHexColor(value)).toThrow(/hex color/);
  });
});

describe("relativeLuminance and contrastRatio, as WCAG 2 defines them", () => {
  it("gives 0 for black, 1 for white, 21:1 between them and 1:1 for a color with itself", () => {
    expect(relativeLuminance("#000000")).toBe(0);
    expect(relativeLuminance("#ffffff")).toBe(1);
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 10);
    expect(contrastRatio("#3a7bd5", "#3a7bd5")).toBe(1);
  });

  it("does not depend on the order, and matches the published 4.54:1 for #767676 on white", () => {
    expect(contrastRatio("#3a7bd5", "#e9ecec")).toBe(contrastRatio("#e9ecec", "#3a7bd5"));
    expect(contrastRatio("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
  });
});

describe("hexToHue, hslToHex and hueDistance", () => {
  it("reads the hue in degrees", () => {
    expect([hexToHue("#ff0000"), hexToHue("#00ff00"), hexToHue("#0000ff"), hexToHue("#808080")]).toEqual([0, 120, 240, 0]);
  });

  it("turns hue, saturation and lightness into a color, and back", () => {
    expect(hslToHex(0, 1, 0.5)).toBe("#ff0000");
    expect(hslToHex(120, 1, 0.5)).toBe("#00ff00");
    expect(hslToHex(240, 1, 0.5)).toBe("#0000ff");
    expect(hslToHex(0, 0, 0.5)).toBe("#808080");
    expect(hueDistance(hexToHue(hslToHex(200, 0.6, 0.4)), 200)).toBeLessThan(1);
  });

  it("measures the shorter way round the circle", () => {
    expect([hueDistance(350, 10), hueDistance(10, 350), hueDistance(0, 180), hueDistance(90, 90)]).toEqual([20, 20, 180, 0]);
  });
});

describe("colorWithLuminance", () => {
  it.each([0, 45, 120, 200, 240, 300, 359])("finds a color of hue %i with the luminance asked for, within a tenth", (hue) => {
    const color = colorWithLuminance(hue, 0.62, 0.17);
    expect(color).toMatch(/^#[0-9a-f]{6}$/);
    expect(Math.abs(relativeLuminance(color) - 0.17)).toBeLessThan(0.01);
  });

  it("gives the same color each time", () => {
    expect(colorWithLuminance(210, 0.62, 0.17)).toBe(colorWithLuminance(210, 0.62, 0.17));
  });
});

describe("the page backgrounds and the selected-dot colors", () => {
  it("are hex colors, light above dark", () => {
    expect(relativeLuminance(PAGE_BACKGROUNDS.light)).toBeGreaterThan(relativeLuminance(PAGE_BACKGROUNDS.dark));
    for (const color of SELECTED_DOT_COLORS) expect(() => parseHexColor(color)).not.toThrow();
  });

  it("are the site stylesheet's own, when a site clone is at HANNA_FM_PATH", () => {
    // The site repository owns them (src/app/globals.css, --bg and --signal). This copy must follow it.
    const site = process.env.HANNA_FM_PATH;
    const path = site ? join(site, "src", "app", "globals.css") : "";
    if (!site || !existsSync(path)) return;
    const css = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const dark = /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(css)![1]!;
    const light = /:root\s*\{([^}]*)\}/.exec(css.replace(/@media[\s\S]*$/, ""))![1]!;
    const read = (block: string, name: string): string => new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]{3,6})`).exec(block)![1]!.toLowerCase();
    expect(PAGE_BACKGROUNDS).toEqual({ light: read(light, "--bg"), dark: read(dark, "--bg") });
    expect([...SELECTED_DOT_COLORS]).toEqual([read(light, "--signal"), read(dark, "--signal")]);
  });
});
