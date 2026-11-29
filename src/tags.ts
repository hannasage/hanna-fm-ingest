import { UserError } from "./files.ts";
import { stripNul } from "./names.ts";
import { TAG_MAX_LENGTH, TAGS_MAX_PER_ARTIST } from "./settings.ts";

/** One tag of one artist, as it is stored: a normalized name, the votes for it, and whether MusicBrainz lists it as a genre. */
export type ArtistTag = { name: string; count: number; genre: boolean };

const WRONG_SHAPE = "MusicBrainz sent an answer in a shape this command does not know. Nothing was stored for it.";
/** A vote count above this is not believable, and would overflow the database's whole number column when added up. */
const MAX_VOTES = 1_000_000_000;

const WRONG_CACHE = "A cached MusicBrainz answer is not in the shape this command stores.";

/**
 * The name a tag is stored under: lower case, trimmed, and every run of white space made one space.
 * Accents and punctuation stay, so `r&b` and `post-punk` keep their spelling. The site repository's validator
 * applies the same rule to the names in `config/genre-families.json`.
 */
export function normalizeTag(name: string): string {
  return stripNul(name).toLowerCase().replace(/\s+/g, " ").trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads one entry of a `tags` or `genres` list. Throws when it is not `{ name: text, count: number }`. */
function readEntry(entry: unknown): { name: string; count: number } {
  if (!isRecord(entry) || typeof entry.name !== "string" || !Number.isInteger(entry.count) || (entry.count as number) > MAX_VOTES) {
    throw new UserError(WRONG_SHAPE);
  }
  return { name: normalizeTag(entry.name), count: entry.count as number };
}

/**
 * Reads an artist lookup made with `inc=tags+genres`: its `tags` list (free tags, each with the votes for it) and its
 * `genres` list (the tags MusicBrainz also lists as genres). At least one of the two must be a list, so a renamed key
 * is not read as an artist with no tags. An entry that is not `{ name, count }` throws a UserError.
 *
 * The names are normalized. Two spellings that become one name add their votes. A genre sets the `genre` flag, and
 * brings its own count only when the name is not among the tags. A name that is empty or longer than TAG_MAX_LENGTH,
 * and a tag with fewer than one vote, is left out. At most TAGS_MAX_PER_ARTIST are kept, the ones with the most
 * votes, so the result does not depend on the order of the answer.
 */
export function parseArtistTags(body: unknown): ArtistTag[] {
  if (!isRecord(body)) throw new UserError(WRONG_SHAPE);
  const { tags, genres } = body;
  if (!Array.isArray(tags) && !Array.isArray(genres)) throw new UserError(WRONG_SHAPE);
  if ((tags !== undefined && !Array.isArray(tags)) || (genres !== undefined && !Array.isArray(genres))) throw new UserError(WRONG_SHAPE);

  const found = new Map<string, ArtistTag>();
  const keep = (name: string, count: number): boolean => name !== "" && Array.from(name).length <= TAG_MAX_LENGTH && count >= 1;

  for (const entry of (tags as unknown[] | undefined) ?? []) {
    const { name, count } = readEntry(entry);
    if (!keep(name, count)) continue;
    const have = found.get(name);
    if (have) have.count += count;
    else found.set(name, { name, count, genre: false });
  }
  for (const entry of (genres as unknown[] | undefined) ?? []) {
    const { name, count } = readEntry(entry);
    if (!keep(name, count)) continue;
    const have = found.get(name);
    if (have) have.genre = true;
    else found.set(name, { name, count, genre: true });
  }

  return [...found.values()]
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, TAGS_MAX_PER_ARTIST);
}

/** Checks a cached tag list, which is a list of tags as parseArtistTags made them. Throws when it is not. */
export function readTagList(value: unknown): ArtistTag[] {
  if (!Array.isArray(value)) throw new UserError(WRONG_CACHE);
  return value.map((entry: unknown): ArtistTag => {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.genre !== "boolean") throw new UserError(WRONG_CACHE);
    const { name, count } = entry;
    if (name === "" || normalizeTag(name) !== name || Array.from(name).length > TAG_MAX_LENGTH) throw new UserError(WRONG_CACHE);
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1) throw new UserError(WRONG_CACHE);
    return { name, count, genre: entry.genre };
  });
}
