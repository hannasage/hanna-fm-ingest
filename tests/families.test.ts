import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  formatFamiliesFile,
  formatFamiliesReport,
  placeholderColor,
  placeholderColorCount,
  problemsIn,
  proposeFamilies,
  type FamiliesFile,
} from "../src/families.ts";
import { colorDistance, contrastRatio, hexToHue, hueDistance } from "../src/color.ts";
import {
  FAMILIES_DEFAULT_COUNT,
  FAMILIES_MIN_COLOR_DISTANCE,
  FAMILIES_MIN_CONTRAST,
  FAMILIES_MIN_FAMILY_TAGS,
  FAMILIES_MIN_TAG_ARTISTS,
  PAGE_BACKGROUNDS,
  SELECTED_DOT_COLORS,
} from "../src/settings.ts";
import { readTagFixture, useOf } from "./support/tag-fixture.ts";

const fixture = readTagFixture();

/** The same use with its tags, and the artists inside each tag, put in another order. */
function shuffled(use: Map<string, Set<number>>, seed: number): Map<string, Set<number>> {
  let state = seed;
  const next = (): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state;
  };
  const order = <T>(items: T[]): T[] => items.map((item) => ({ item, key: next() })).sort((a, b) => a.key - b.key).map((entry) => entry.item);
  return new Map(order([...use.entries()]).map(([tag, artists]) => [tag, new Set(order([...artists]))]));
}

const allTags = (file: FamiliesFile): string[] => file.families.flatMap((family) => family.tags);

describe("proposeFamilies on the seed data", () => {
  const { file, report } = proposeFamilies(useOf(fixture));

  it("proposes about fifteen families", () => {
    expect(FAMILIES_DEFAULT_COUNT).toBe(15);
    expect(file.families).toHaveLength(15);
  });

  it("puts the tags that were made to co-occur in one family, and each group in its own", () => {
    const familyOf = new Map<string, number>();
    file.families.forEach((family, index) => family.tags.forEach((tag) => familyOf.set(tag, index)));
    const homes = fixture.clusters.map((cluster) => {
      const set = new Set(cluster.map((tag) => familyOf.get(tag)));
      expect([...set], `cluster of ${cluster[0]}`).toHaveLength(1);
      return [...set][0];
    });
    expect(new Set(homes).size).toBe(fixture.clusters.length);
  });

  it("holds every tag once, and no tag in two families", () => {
    const tags = allTags(file);
    expect(new Set(tags).size).toBe(tags.length);
    expect(tags.length).toBe(report.assigned);
    expect(report.assigned + report.unassigned).toBe(report.tags);
  });

  it("names and colors each family with a placeholder, in order", () => {
    file.families.forEach((family, index) => {
      const number = String(index + 1).padStart(2, "0");
      expect(family.slug).toBe(`family-${number}`);
      expect(family.name).toBe(`Family ${number}`);
      expect(family.color).toMatch(/^#[0-9a-f]{6}$/);
    });
    expect(new Set(file.families.map((family) => family.color)).size).toBe(file.families.length);
  });

  it("passes its own check", () => {
    expect(problemsIn(file)).toEqual([]);
  });

  it("is the same for the same data, whatever order the data comes in", () => {
    const first = formatFamiliesFile(file);
    const again = formatFamiliesFile(proposeFamilies(useOf(fixture)).file);
    expect(again).toBe(first);
    for (const seed of [1, 2, 3, 99]) {
      expect(formatFamiliesFile(proposeFamilies(shuffled(useOf(fixture), seed)).file), `seed ${seed}`).toBe(first);
    }
  });

  it("lists each family's tags with the most artists first, then by name", () => {
    const use = useOf(fixture);
    for (const family of file.families) {
      const sizes = family.tags.map((tag) => use.get(tag)!.size);
      expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
      family.tags.slice(1).forEach((tag, index) => {
        const before = family.tags[index]!;
        if (use.get(before)!.size === use.get(tag)!.size) expect(before < tag).toBe(true);
      });
    }
  });
});

describe("proposeFamilies options and edges", () => {
  const use = useOf(fixture);

  it("aims at the count it is given, and no higher than the tags allow", () => {
    expect(proposeFamilies(use, { count: 5 }).file.families).toHaveLength(5);
    expect(proposeFamilies(use, { count: 1 }).file.families).toHaveLength(1);
    const tiny = new Map([["a", new Set([1, 2])], ["b", new Set([3, 4])]]);
    expect(proposeFamilies(tiny, { count: 15 }).file.families).toHaveLength(2);
  });

  it("never makes more families than there are colors that can be kept apart", () => {
    const { file } = proposeFamilies(use, { count: placeholderColorCount() + 40 });
    expect(file.families.length).toBeLessThanOrEqual(placeholderColorCount());
    const colors = file.families.map((family) => family.color);
    colors.forEach((first, index) => {
      for (const second of colors.slice(index + 1)) expect(colorDistance(first, second)).toBeGreaterThanOrEqual(15);
    });
  });

  it("with one family, holds only the tags that share artists with it, and counts the rest as unassigned", () => {
    const { file, report } = proposeFamilies(use, { count: 1 });
    expect(file.families[0]?.tags).toHaveLength(report.assigned);
    expect(report.unassigned).toBe(report.tags - report.assigned);
    expect(report.unassigned).toBeGreaterThan(0);
  });

  it("leaves out a tag used by fewer artists than FAMILIES_MIN_TAG_ARTISTS, and counts it", () => {
    expect(FAMILIES_MIN_TAG_ARTISTS).toBe(2);
    const withRare = new Map(use);
    withRare.set("only one artist has this", new Set([1]));
    const base = proposeFamilies(use);
    const { file, report } = proposeFamilies(withRare);
    expect(allTags(file)).not.toContain("only one artist has this");
    expect(report.rare).toBe(base.report.rare + 1);
    expect(formatFamiliesFile(file)).toBe(formatFamiliesFile(base.file));
  });

  it("makes no family from no data", () => {
    const { file, report } = proposeFamilies(new Map());
    expect(file.families).toEqual([]);
    expect(report).toEqual({ families: 0, tags: 0, assigned: 0, unassigned: 0, rare: 0 });
  });

  it("makes no family when every tag is rare", () => {
    expect(proposeFamilies(new Map([["a", new Set([1])], ["b", new Set([2])]])).file.families).toEqual([]);
  });

  it("splits tags that share all their artists into the families asked for, with no tag twice", () => {
    const same = new Map(["a", "b", "c", "d"].map((tag) => [tag, new Set([1, 2, 3])] as const));
    const { file } = proposeFamilies(same, { count: 3 });
    expect(file.families.length).toBeGreaterThanOrEqual(1);
    expect(file.families.length).toBeLessThanOrEqual(3);
    expect(allTags(file).sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("places a tag that shares no artist with a family's first tag by the artists of the tags already in that family", () => {
    const ten = Array.from({ length: 10 }, (_, n) => n + 1);
    const tags = new Map<string, Set<number>>([
      ["first", new Set(ten)],
      // Overlaps `first` a lot, so it joins its family, and brings artists 30 and 31 with it.
      ["second", new Set([...ten.slice(0, 8), 30, 31])],
      // Shares no artist with `first`. Only `second` knows it.
      ["third", new Set([30, 31])],
    ]);
    const { file } = proposeFamilies(tags, { count: 1 });
    expect(file.families).toHaveLength(1);
    expect(file.families[0]?.tags).toEqual(["first", "second", "third"]);
  });

  it("leaves a tag out, and counts it, when it shares no artist with any family", () => {
    const tags = new Map<string, Set<number>>([
      ["a", new Set([1, 2, 3])],
      ["b", new Set([1, 2])],
      ["lonely", new Set([40, 41])],
    ]);
    const { file, report } = proposeFamilies(tags, { count: 1 });
    expect(allTags(file)).toEqual(["a", "b"]);
    expect(report).toMatchObject({ tags: 3, assigned: 2, unassigned: 1 });
  });
});

describe("a family too small to stand alone", () => {
  const ten = Array.from({ length: 10 }, (_, n) => n + 1);
  const twenty = Array.from({ length: 10 }, (_, n) => n + 11);
  /** Two big families of six tags each, and a pair of tags carried by three other artists. */
  function withPair(extraOnArtists: number[]): Map<string, Set<number>> {
    const use = new Map<string, Set<number>>();
    ["a1", "a2", "a3", "a4", "a5", "a6"].forEach((tag, n) => use.set(tag, new Set(ten.filter((artist) => (artist + n) % 5 !== 0))));
    ["b1", "b2", "b3", "b4", "b5", "b6"].forEach((tag, n) => use.set(tag, new Set(twenty.filter((artist) => (artist + n) % 5 !== 0))));
    use.set("t1", new Set([30, 31, 32, ...extraOnArtists]));
    use.set("t2", new Set([30, 31, 32]));
    return use;
  }

  it("is merged into the family it shares artists with, and the rest are renumbered", () => {
    expect(FAMILIES_MIN_FAMILY_TAGS).toBe(3);
    // Artist 1 carries t1 as well as a-tags, so t1 and t2 have a home.
    const use = withPair([1]);
    use.get("t2")!.add(1);
    const { file, report } = proposeFamilies(use, { count: 3 });

    expect(file.families).toHaveLength(2);
    expect(file.families.map((family) => family.slug)).toEqual(["family-01", "family-02"]);
    const home = file.families.find((family) => family.tags.includes("a1"));
    expect(home?.tags).toEqual(expect.arrayContaining(["t1", "t2"]));
    expect(allTags(file).sort()).toEqual([...use.keys()].sort());
    expect(report).toMatchObject({ families: 2, assigned: 14, unassigned: 0 });
  });

  it("is dropped, and its tags counted as unassigned, when it shares no artist with any other family", () => {
    const { file, report } = proposeFamilies(withPair([]), { count: 3 });
    expect(file.families).toHaveLength(2);
    expect(allTags(file)).not.toContain("t1");
    expect(allTags(file)).not.toContain("t2");
    expect(report).toMatchObject({ families: 2, assigned: 12, unassigned: 2 });
  });

  it("stays when every family is small, so small data still gives families", () => {
    const small = new Map([["a", new Set([1, 2])], ["b", new Set([3, 4])]]);
    expect(proposeFamilies(small, { count: 2 }).file.families).toHaveLength(2);
  });

  it("can be turned off with a minimum of 1", () => {
    expect(proposeFamilies(withPair([]), { count: 3, minFamilyTags: 1 }).file.families).toHaveLength(3);
  });

  it("gives the same bytes whatever order the data comes in", () => {
    const first = formatFamiliesFile(proposeFamilies(withPair([1]), { count: 3 }).file);
    for (const seed of [4, 5, 6]) expect(formatFamiliesFile(proposeFamilies(shuffled(withPair([1]), seed), { count: 3 }).file)).toBe(first);
  });

  it("leaves no family under the minimum on the seed data, when up to twice the usual number are asked for", () => {
    const use = useOf(fixture);
    for (const count of [15, 20, 30]) {
      const { file } = proposeFamilies(use, { count });
      for (const family of file.families) expect(family.tags.length, `count ${count}`).toBeGreaterThanOrEqual(FAMILIES_MIN_FAMILY_TAGS);
    }
  });
});

describe("formatFamiliesFile", () => {
  it("is JSON that reads back to the same file, ends with one newline, and has two-space indents", () => {
    const { file } = proposeFamilies(useOf(fixture), { count: 3 });
    const text = formatFamiliesFile(file);
    expect(JSON.parse(text)).toEqual(file);
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text).toContain('\n  "families": [\n');
  });

  it("writes the keys of a family in the order slug, name, color, tags", () => {
    const { file } = proposeFamilies(useOf(fixture), { count: 1 });
    expect(Object.keys(JSON.parse(formatFamiliesFile(file)).families[0])).toEqual(["slug", "name", "color", "tags"]);
  });
});

describe("formatFamiliesReport", () => {
  it("holds counts only", () => {
    expect(formatFamiliesReport({ families: 15, tags: 100, assigned: 96, unassigned: 4, rare: 7 })).toBe(
      "families: 15\ntags: 100\nassigned: 96\nunassigned: 4\nrare: 7\n",
    );
  });
});

describe("placeholderColor", () => {
  const count = placeholderColorCount();
  const colors = Array.from({ length: count }, (_, index) => placeholderColor(index));

  it("has colors for at least the fifteen families asked for by default", () => {
    expect(count).toBeGreaterThanOrEqual(FAMILIES_DEFAULT_COUNT);
  });

  it("gives the same color each time, and a different one for each", () => {
    expect(colors).toEqual(Array.from({ length: count }, (_, index) => placeholderColor(index)));
    expect(new Set(colors).size).toBe(count);
    for (const color of colors) expect(color).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("reaches 3:1 on the light and the dark page, for every color", () => {
    expect(FAMILIES_MIN_CONTRAST).toBe(3);
    colors.forEach((color, index) => {
      expect(contrastRatio(color, PAGE_BACKGROUNDS.light), `${index} on the light page`).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(color, PAGE_BACKGROUNDS.dark), `${index} on the dark page`).toBeGreaterThanOrEqual(3);
    });
  });

  it("keeps every pair of colors at least FAMILIES_MIN_COLOR_DISTANCE apart (CIE76), so none can be mistaken for another", () => {
    expect(FAMILIES_MIN_COLOR_DISTANCE).toBe(15);
    colors.forEach((first, index) => {
      for (const second of colors.slice(index + 1)) {
        expect(colorDistance(first, second), `${first} and ${second}`).toBeGreaterThanOrEqual(15);
      }
    });
  });

  it("keeps every color away from the selected-dot orange, in hue", () => {
    for (const color of colors) {
      for (const signal of SELECTED_DOT_COLORS) expect(hueDistance(hexToHue(color), hexToHue(signal)), color).toBeGreaterThanOrEqual(25);
    }
  });

  it("refuses a color beyond the ones that can be kept apart, instead of making one that looks like another", () => {
    expect(() => placeholderColor(count)).toThrow(RangeError);
    expect(() => placeholderColor(count)).toThrow(new RegExp(`${count}`));
    expect(() => placeholderColor(-1)).toThrow(RangeError);
  });

  it("keeps the first three colors fixed, so a draft never changes by accident", () => {
    expect([0, 1, 2].map(placeholderColor)).toEqual(FIRST_THREE);
  });
});

const FIRST_THREE = ["#77771c", "#8f29f4", "#f32457"];

describe("problemsIn", () => {
  // The same cases run in the site repository, against its own validator. Keep the two copies identical.
  const path = join(process.cwd(), "tests", "fixtures", "family-validation-cases.fixture.json");
  const { cases } = JSON.parse(readFileSync(path, "utf8")) as { cases: { name: string; valid: boolean; value: unknown }[] };

  it.each(cases.map((each) => [each.name, each] as const))("%s", (_name, each) => {
    const problems = problemsIn(each.value);
    if (each.valid) expect(problems).toEqual([]);
    else expect(problems.length).toBeGreaterThan(0);
  });

  // CI sets HANNA_FM_PATH to its clone of the site. A run without it (a local one) skips this check, and a path that is
  // set but holds no such file fails it, so a wrong path is never taken for a pass.
  const site = process.env.HANNA_FM_PATH;
  it.skipIf(!site)("is the same file as the site repository's, at HANNA_FM_PATH", () => {
    const other = join(site!, "tests", "fixtures", "family-validation-cases.fixture.json");
    expect(existsSync(other), `${other} is missing: is HANNA_FM_PATH a clone of the site on a branch that has the shared cases?`).toBe(true);
    expect(readFileSync(other, "utf8")).toBe(readFileSync(path, "utf8"));
  });

  it("names the family, the color, the ratio and the page when a color is under 3:1", () => {
    const family = { slug: "family-07", name: "Family 07", color: "#c0c0c0", tags: ["a"] };
    const problems = problemsIn({ families: [family] });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("family-07");
    expect(problems[0]).toContain("#c0c0c0");
    expect(problems[0]).toMatch(/\d\.\d\d:1/);
    expect(problems[0]).toMatch(/light/);
    expect(problems[0]).toContain(PAGE_BACKGROUNDS.light);
    expect(problemsIn({ families: [{ ...family, color: "#222222" }] })[0]).toMatch(/dark/);
  });

  it("names both families, both colors and the distance when two colors are too alike", () => {
    const base = { name: "x", tags: [] as string[] };
    const problems = problemsIn({
      families: [
        { ...base, slug: "family-06", color: "#38821f" },
        { ...base, slug: "family-13", color: "#1f8528" },
      ],
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("family-06");
    expect(problems[0]).toContain("family-13");
    expect(problems[0]).toContain("#38821f");
    expect(problems[0]).toContain("#1f8528");
    expect(problems[0]).toMatch(/\d+\.\d/);
    expect(problems[0]).toContain("15");
  });

  it("names the problem in plain words", () => {
    const family = { slug: "family-01", name: "Family 01", color: "#3a7bd5", tags: ["a"] };
    expect(problemsIn({ families: [family, family] }).join("\n")).toMatch(/slug "family-01"/);
    expect(problemsIn({ families: [{ ...family, color: "blue" }] }).join("\n")).toMatch(/color/);
    expect(problemsIn({ families: [family, { ...family, slug: "family-02" }] }).join("\n")).toMatch(/tag "a"/);
  });
});
