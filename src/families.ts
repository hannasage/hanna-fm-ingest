import { colorDistance, colorWithLuminance, contrastRatio, hexToHue, hueDistance } from "./color.ts";
import {
  FAMILIES_ANCHOR_MAX_OVERLAP,
  FAMILIES_COLOR_LUMINANCES,
  FAMILIES_COLOR_SATURATIONS,
  FAMILIES_HUE_STEP,
  FAMILIES_MIN_COLOR_DISTANCE,
  FAMILIES_MIN_CONTRAST,
  FAMILIES_PALETTE_DISTANCE,
  FAMILIES_ORANGE_CLEARANCE,
  PAGE_BACKGROUNDS,
  SELECTED_DOT_COLORS,
  FAMILIES_DEFAULT_COUNT,
  FAMILIES_MIN_FAMILY_TAGS,
  FAMILIES_MIN_TAG_ARTISTS,
  TAG_MAX_LENGTH,
} from "./settings.ts";
import { normalizeTag } from "./tags.ts";

/** One genre family, as the site repository's `config/genre-families.json` holds it. The owner renames and recolors by hand. */
export type Family = { slug: string; name: string; color: string; tags: string[] };

export type FamiliesFile = { families: Family[] };

/** Counts of one proposal. Nothing else about the data leaves the command. */
export type ProposalReport = {
  /** Families proposed. */
  families: number;
  /** Tags that took part: each is used by at least FAMILIES_MIN_TAG_ARTISTS artists. */
  tags: number;
  /** Tags placed in a family. */
  assigned: number;
  /** Tags left out because they share no artist with any family. */
  unassigned: number;
  /** Tags left out of the proposal because too few artists use them. */
  rare: number;
};

/** The names of the tags with the artists that carry each, as the proposal reads them. Artists are told apart by a whole number. */
export type TagUse = ReadonlyMap<string, ReadonlySet<number>>;

export type ProposeOptions = { count?: number; minArtists?: number; minFamilyTags?: number };

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** How many artists two sets share. It walks the smaller set. */
function shared(a: ReadonlySet<number>, b: ReadonlySet<number>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let both = 0;
  for (const artist of small) if (large.has(artist)) both += 1;
  return both;
}

/** Of all the artists that carry either tag, the share that carry both: 0 for no overlap, 1 for the same artists. */
function jaccard(a: ReadonlySet<number>, b: ReadonlySet<number>): number {
  const both = shared(a, b);
  return both === 0 ? 0 : both / (a.size + b.size - both);
}

/**
 * Groups tags into about `count` families by how often they share artists. It is deterministic: the same data gives the
 * same families in the same order, whatever order the data comes in, because every choice is broken by the tag's name.
 *
 * 1. A tag takes part when at least `minArtists` artists carry it. Tags are taken most-used first, then by name.
 * 2. Each family starts from an anchor, a tag whose overlap with every earlier anchor is under
 *    FAMILIES_ANCHOR_MAX_OVERLAP. If too few such tags exist, the most-used tags left fill the count.
 * 3. Every other tag joins the anchor it overlaps most (the earlier anchor on a tie).
 * 4. A tag that overlaps no anchor joins the family whose members, together, carry the biggest share of the tag's
 *    artists. A tag that still shares no artist with any family is left out.
 * 5. A family with fewer than `minFamilyTags` tags is split up: each of its tags joins the larger family whose members
 *    carry the biggest share of the tag's artists, or is left out when it shares none. This is skipped when every family
 *    is that small. Families are then numbered in order.
 *
 * Names and colors are placeholders: `Family 01` with the slug `family-01`, and a color from `placeholderColor`.
 */
export function proposeFamilies(use: TagUse, options: ProposeOptions = {}): { file: FamiliesFile; report: ProposalReport } {
  // Never more families than there are colors that can be kept apart.
  const count = Math.min(options.count ?? FAMILIES_DEFAULT_COUNT, placeholderColorCount());
  const minArtists = options.minArtists ?? FAMILIES_MIN_TAG_ARTISTS;
  const minFamilyTags = options.minFamilyTags ?? FAMILIES_MIN_FAMILY_TAGS;

  const tags = [...use.entries()]
    .filter(([, artists]) => artists.size >= minArtists)
    .map(([name, artists]) => ({ name, artists }))
    .sort((a, b) => b.artists.size - a.artists.size || byName(a.name, b.name));
  const rare = use.size - tags.length;
  const wanted = Math.min(count, tags.length);

  // Anchors: spread out first, then the most used of what is left.
  const anchors: number[] = [];
  for (let index = 0; index < tags.length && anchors.length < wanted; index += 1) {
    const candidate = tags[index]!;
    if (anchors.every((anchor) => jaccard(candidate.artists, tags[anchor]!.artists) < FAMILIES_ANCHOR_MAX_OVERLAP)) anchors.push(index);
  }
  if (anchors.length < wanted) {
    const taken = new Set(anchors);
    for (let index = 0; index < tags.length && anchors.length < wanted; index += 1) if (!taken.has(index)) anchors.push(index);
    anchors.sort((a, b) => a - b);
  }

  const members: number[][] = anchors.map((anchor) => [anchor]);
  const placed = new Set(anchors);
  const homeless: number[] = [];
  tags.forEach((tag, index) => {
    if (placed.has(index)) return;
    let best = -1;
    let bestScore = 0;
    anchors.forEach((anchor, family) => {
      const score = jaccard(tag.artists, tags[anchor]!.artists);
      if (score > bestScore) {
        best = family;
        bestScore = score;
      }
    });
    if (best < 0) homeless.push(index);
    else {
      members[best]!.push(index);
      placed.add(index);
    }
  });

  /** The artists of a family's members, together. */
  const reachOf = (family: number[]): Set<number> => {
    const artists = new Set<number>();
    for (const member of family) for (const artist of tags[member]!.artists) artists.add(artist);
    return artists;
  };

  // Second pass: the artists of each family's members, together.
  const reach = members.map(reachOf);
  let unassigned = 0;
  for (const index of homeless) {
    const tag = tags[index]!;
    let best = -1;
    let bestScore = 0;
    reach.forEach((artists, family) => {
      const score = shared(tag.artists, artists) / tag.artists.size;
      if (score > bestScore) {
        best = family;
        bestScore = score;
      }
    });
    if (best < 0) unassigned += 1;
    else members[best]!.push(index);
  }

  // Small families are split up, into the families that are big enough.
  const big = members.flatMap((family, position) => (family.length >= minFamilyTags ? [position] : []));
  if (big.length > 0 && big.length < members.length) {
    const bigReach = big.map((position) => reachOf(members[position]!));
    members.forEach((family, position) => {
      if (big.includes(position)) return;
      for (const index of family) {
        const tag = tags[index]!;
        let best = -1;
        let bestScore = 0;
        bigReach.forEach((artists, slot) => {
          const score = shared(tag.artists, artists) / tag.artists.size;
          if (score > bestScore) {
            best = slot;
            bestScore = score;
          }
        });
        if (best < 0) unassigned += 1;
        else members[big[best]!]!.push(index);
      }
      members[position] = [];
    });
  }

  const families = members.filter((family) => family.length > 0).map((family, position): Family => {
    const number = String(position + 1).padStart(2, "0");
    const names = family
      .map((index) => tags[index]!)
      .sort((a, b) => b.artists.size - a.artists.size || byName(a.name, b.name))
      .map((tag) => tag.name);
    return { slug: `family-${number}`, name: `Family ${number}`, color: placeholderColor(position), tags: names };
  });
  const assigned = families.reduce((sum, family) => sum + family.tags.length, 0);
  return { file: { families }, report: { families: families.length, tags: tags.length, assigned, unassigned, rare } };
}

/**
 * The placeholder palette, built once. Candidates are every combination of a hue (every FAMILIES_HUE_STEP degrees, none
 * within FAMILIES_ORANGE_CLEARANCE of the selected-dot orange), a saturation and a relative luminance from the settings, so
 * each reaches 3:1 on both pages. The palette is picked from them farthest first: it starts with the first candidate, and
 * each next color is the candidate whose nearest chosen color is farthest away (CIE76, the first in order on a tie). It
 * stops when that distance falls under FAMILIES_PALETTE_DISTANCE. So every pair is well apart in lightness and saturation
 * as well as hue, and the palette holds as many colors as can be kept apart, no more.
 */
let palette: string[] | undefined;

function buildPalette(): string[] {
  const signals = SELECTED_DOT_COLORS.map(hexToHue);
  const candidates: string[] = [];
  for (const luminance of FAMILIES_COLOR_LUMINANCES) {
    for (const saturation of FAMILIES_COLOR_SATURATIONS) {
      for (let hue = 0; hue < 360; hue += FAMILIES_HUE_STEP) {
        if (signals.some((signal) => hueDistance(hue, signal) < FAMILIES_ORANGE_CLEARANCE)) continue;
        const color = colorWithLuminance(hue, saturation, luminance);
        if (!candidates.includes(color)) candidates.push(color);
      }
    }
  }
  const chosen: string[] = [candidates[0]!];
  for (;;) {
    let best = -1;
    let bestGap = FAMILIES_PALETTE_DISTANCE;
    candidates.forEach((candidate, position) => {
      const gap = Math.min(...chosen.map((color) => colorDistance(candidate, color)));
      if (gap > bestGap || (gap === bestGap && best < 0)) {
        best = position;
        bestGap = gap;
      }
    });
    if (best < 0) return chosen;
    chosen.push(candidates[best]!);
  }
}

/** How many placeholder colors there are: the most families that can have colors kept apart. */
export function placeholderColorCount(): number {
  palette ??= buildPalette();
  return palette.length;
}

/**
 * A placeholder color for the family at `index`, as `#rrggbb`. Every color reaches 3:1 against both page backgrounds,
 * keeps FAMILIES_ORANGE_CLEARANCE degrees of hue from the selected-dot orange, and is at least FAMILIES_PALETTE_DISTANCE
 * from every other color. Past `placeholderColorCount()` there is no such color, so it throws a RangeError rather than make
 * one that looks like another. The owner replaces these by hand.
 */
export function placeholderColor(index: number): string {
  palette ??= buildPalette();
  const color = Number.isInteger(index) && index >= 0 ? palette[index] : undefined;
  if (color === undefined) {
    throw new RangeError(`Only ${palette.length} family colors can be kept apart, so there is no color for family ${index + 1}. Ask for ${palette.length} families or fewer.`);
  }
  return color;
}

/** The file as it is written: two-space indents, keys in a fixed order, one newline at the end. */
export function formatFamiliesFile(file: FamiliesFile): string {
  const families = file.families.map(({ slug, name, color, tags }) => ({ slug, name, color, tags }));
  return `${JSON.stringify({ families }, null, 2)}\n`;
}

/** Counts only. No tag name goes in this report. */
export function formatFamiliesReport(report: ProposalReport): string {
  return [
    `families: ${report.families}`,
    `tags: ${report.tags}`,
    `assigned: ${report.assigned}`,
    `unassigned: ${report.unassigned}`,
    `rare: ${report.rare}`,
    "",
  ].join("\n");
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const FAMILY_KEYS = new Set(["slug", "name", "color", "tags"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What is wrong with a families file, in plain lines. An empty list means it is valid. The command checks its own
 * output with this before it writes, so it can never write a file the site's validator would refuse. The site
 * repository holds the validator of record (`validateGenreFamilies`). The two run the same cases, kept in
 * `tests/fixtures/family-validation-cases.fixture.json` in both repositories.
 *
 * The rules: an object with a non-empty `families` list; each family an object with only the keys slug, name, color and
 * tags; a unique slug of lower case letters and digits with single hyphens; a name that is not blank; a hex color (`#rgb`
 * or `#rrggbb`) that reaches FAMILIES_MIN_CONTRAST (3:1) against both PAGE_BACKGROUNDS and is at least FAMILIES_MIN_COLOR_DISTANCE
 * (CIE76) from every other family's color; a list of tags, each text that is already normalized (`normalizeTag`), not empty, at most
 * TAG_MAX_LENGTH characters, and in one family only, once.
 */
export function problemsIn(value: unknown): string[] {
  if (!isRecord(value) || !Array.isArray(value.families)) return ["The file must be an object with a `families` list."];
  if (value.families.length === 0) return ["The `families` list is empty."];
  const problems: string[] = [];
  const slugs = new Set<string>();
  const owners = new Map<string, number>();
  /** The colors seen so far, with the name each family goes by in a message. */
  const seenColors: { who: string; color: string }[] = [];
  value.families.forEach((entry: unknown, index) => {
    if (!isRecord(entry)) {
      problems.push(`families[${index}]: a family must be an object.`);
      return;
    }
    for (const key of Object.keys(entry)) if (!FAMILY_KEYS.has(key)) problems.push(`families[${index}]: unknown key "${key}".`);
    const { slug, name, color, tags } = entry;
    if (typeof slug !== "string" || !SLUG.test(slug)) problems.push(`families[${index}]: slug is not valid.`);
    else if (slugs.has(slug)) problems.push(`slug "${slug}" is used more than once.`);
    else slugs.add(slug);
    if (typeof name !== "string" || name.trim() === "") problems.push(`families[${index}]: name must not be empty.`);
    if (typeof color !== "string" || !HEX_COLOR.test(color)) problems.push(`families[${index}]: color must be a hex color.`);
    else {
      const who = typeof slug === "string" ? slug : `families[${index}]`;
      for (const other of seenColors) {
        const apart = colorDistance(color, other.color);
        if (apart < FAMILIES_MIN_COLOR_DISTANCE) {
          problems.push(
            `${other.who} (${other.color}) and ${who} (${color}) are ${(Math.floor(apart * 10) / 10).toFixed(1)} apart, and ${FAMILIES_MIN_COLOR_DISTANCE} is the least that keeps two colors easy to tell apart.`,
          );
        }
      }
      seenColors.push({ who, color });
      for (const theme of ["light", "dark"] as const) {
        const ratio = contrastRatio(color, PAGE_BACKGROUNDS[theme]);
        // Rounded down, so a color just under the line never shows as "3.00:1".
        if (ratio < FAMILIES_MIN_CONTRAST) {
          problems.push(
            `${who}: color ${color} has a contrast of ${(Math.floor(ratio * 100) / 100).toFixed(2)}:1 against the ${theme} page background ${PAGE_BACKGROUNDS[theme]}, and ${FAMILIES_MIN_CONTRAST}:1 is needed.`,
          );
        }
      }
    }
    if (!Array.isArray(tags)) {
      problems.push(`families[${index}]: tags must be a list.`);
      return;
    }
    for (const tag of tags as unknown[]) {
      if (typeof tag !== "string" || tag === "" || tag !== normalizeTag(tag)) {
        problems.push(`families[${index}]: a tag is not normalized text.`);
        continue;
      }
      if (Array.from(tag).length > TAG_MAX_LENGTH) problems.push(`families[${index}]: a tag is longer than ${TAG_MAX_LENGTH} characters.`);
      const owner = owners.get(tag);
      if (owner === undefined) owners.set(tag, index);
      else problems.push(`tag "${tag}" is ${owner === index ? "listed more than once" : "in two families"}.`);
    }
  });
  return problems;
}
