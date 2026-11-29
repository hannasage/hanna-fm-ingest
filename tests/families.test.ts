import { describe, expect, it } from "vitest";
import {
  formatFamiliesFile,
  formatFamiliesReport,
  placeholderColor,
  problemsIn,
  proposeFamilies,
  type FamiliesFile,
} from "../src/families.ts";
import { FAMILIES_DEFAULT_COUNT, FAMILIES_MIN_TAG_ARTISTS } from "../src/settings.ts";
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
  it("gives the same color each time, and a different one for each of the first hundred", () => {
    const colors = Array.from({ length: 100 }, (_, index) => placeholderColor(index));
    expect(colors).toEqual(Array.from({ length: 100 }, (_, index) => placeholderColor(index)));
    expect(new Set(colors).size).toBe(100);
    for (const color of colors) expect(color).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("keeps the first three colors fixed, so a draft never changes by accident", () => {
    expect([0, 1, 2].map(placeholderColor)).toEqual(["#c24747", "#47c26b", "#8f47c2"]);
  });
});

describe("problemsIn", () => {
  const family = (overrides: Record<string, unknown> = {}) => ({ slug: "family-01", name: "Family 01", color: "#3a7bd5", tags: ["a"], ...overrides });

  it("accepts a good file", () => {
    expect(problemsIn({ families: [family(), family({ slug: "family-02", tags: ["b"] })] })).toEqual([]);
  });

  it("rejects a repeated slug, a bad color and a tag in two families", () => {
    expect(problemsIn({ families: [family(), family()] }).join("\n")).toMatch(/slug "family-01"/);
    expect(problemsIn({ families: [family({ color: "blue" })] }).join("\n")).toMatch(/color/);
    expect(problemsIn({ families: [family(), family({ slug: "family-02" })] }).join("\n")).toMatch(/tag "a"/);
  });

  it("rejects what is not a file of families", () => {
    expect(problemsIn(null).length).toBeGreaterThan(0);
    expect(problemsIn({}).length).toBeGreaterThan(0);
    expect(problemsIn({ families: [null] }).length).toBeGreaterThan(0);
  });
});
