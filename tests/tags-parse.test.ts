import { describe, expect, it } from "vitest";
import { UserError } from "../src/files.ts";
import { normalizeTag, parseArtistTags, readTagList } from "../src/tags.ts";
import { TAG_MAX_LENGTH, TAGS_MAX_PER_ARTIST } from "../src/settings.ts";
import { id } from "./support/data.ts";
import { answer } from "./support/fake-mb.ts";

const body = (tags: { name: string; count: number }[], genres: { name: string; count: number }[] = []) =>
  answer.artistTags({ id: id(1), name: "SYNTH Artist", tags, genres });

describe("normalizeTag", () => {
  it.each([
    ["Indie Rock", "indie rock"],
    ["  indie rock  ", "indie rock"],
    ["indie    rock", "indie rock"],
    ["  INDIE \t\n  Rock ", "indie rock"],
    ["post-punk", "post-punk"],
    ["R&B", "r&b"],
    // A composed and a decomposed accent are one tag.
    ["cafe\u0301", "caf\u00e9"],
    ["CAFE\u0301", "caf\u00e9"],
    ["caf\u00e9", "caf\u00e9"],
    // A lone surrogate half is dropped. A pair is a real character and stays.
    ["ro\ud800ck", "rock"],
    ["ro\udc00ck", "rock"],
    ["\ud83c\udfb8 rock", "\ud83c\udfb8 rock"],
    ["\u3000rock\u00a0", "rock"],
    ["Électro", "électro"],
    ["ro\u0000ck", "rock"],
    ["", ""],
    ["   ", ""],
  ])("turns %j into %j", (input, expected) => {
    expect(normalizeTag(input)).toBe(expected);
  });

  it("is a fixed point: normalizing twice changes nothing", () => {
    for (const name of ["  A  B ", "x", "Y\tZ"]) expect(normalizeTag(normalizeTag(name))).toBe(normalizeTag(name));
  });
});

describe("parseArtistTags", () => {
  it("reads tags with their vote counts, normalized, most votes first", () => {
    const parsed = parseArtistTags(body([{ name: "Indie  Rock", count: 3 }, { name: "folk", count: 9 }]));
    expect(parsed).toEqual([
      { name: "folk", count: 9, genre: false },
      { name: "indie rock", count: 3, genre: false },
    ]);
  });

  it("marks a tag that MusicBrainz also lists as a genre", () => {
    const parsed = parseArtistTags(body([{ name: "rock", count: 5 }, { name: "seen live", count: 2 }], [{ name: "rock", count: 5 }]));
    expect(parsed).toEqual([
      { name: "rock", count: 5, genre: true },
      { name: "seen live", count: 2, genre: false },
    ]);
  });

  it("keeps a genre that is not among the tags, with the genre's own count", () => {
    const parsed = parseArtistTags(body([], [{ name: "Post-Punk", count: 4 }]));
    expect(parsed).toEqual([{ name: "post-punk", count: 4, genre: true }]);
  });

  it("adds the votes of two spellings that normalize to one name, and does not count a genre twice", () => {
    const parsed = parseArtistTags(body([{ name: "Rock", count: 2 }, { name: "rock ", count: 3 }], [{ name: "ROCK", count: 5 }]));
    expect(parsed).toEqual([{ name: "rock", count: 5, genre: true }]);
  });

  it("breaks a tie in votes by name, so the order never depends on the answer's order", () => {
    const one = parseArtistTags(body([{ name: "b", count: 1 }, { name: "a", count: 1 }]));
    const two = parseArtistTags(body([{ name: "a", count: 1 }, { name: "b", count: 1 }]));
    expect(one).toEqual(two);
    expect(one.map((tag) => tag.name)).toEqual(["a", "b"]);
  });

  it("leaves out a tag with no votes, a negative count, an empty name, and a name over the length limit", () => {
    const parsed = parseArtistTags(
      body([
        { name: "kept", count: 1 },
        { name: "zero", count: 0 },
        { name: "negative", count: -2 },
        { name: "   ", count: 4 },
        { name: "x".repeat(TAG_MAX_LENGTH + 1), count: 4 },
      ]),
    );
    expect(parsed.map((tag) => tag.name)).toEqual(["kept"]);
  });

  it("keeps a name of exactly the length limit", () => {
    const name = "x".repeat(TAG_MAX_LENGTH);
    expect(parseArtistTags(body([{ name, count: 1 }])).map((tag) => tag.name)).toEqual([name]);
  });

  it("keeps the TAGS_MAX_PER_ARTIST tags with the most votes", () => {
    const many = Array.from({ length: TAGS_MAX_PER_ARTIST + 20 }, (_, index) => ({ name: `tag ${String(index).padStart(3, "0")}`, count: index + 1 }));
    const parsed = parseArtistTags(body(many));
    expect(parsed).toHaveLength(TAGS_MAX_PER_ARTIST);
    expect(parsed[0]?.count).toBe(TAGS_MAX_PER_ARTIST + 20);
    expect(parsed.at(-1)?.count).toBe(21);
  });

  it("clamps the votes of merged spellings, so the sum cannot overflow a database integer", () => {
    const parsed = parseArtistTags(body([{ name: "Rock", count: 1e9 }, { name: "rock ", count: 1e9 }, { name: " ROCK", count: 1e9 }]));
    expect(parsed).toEqual([{ name: "rock", count: 1e9, genre: false }]);
    expect(parsed[0]!.count).toBeLessThan(2 ** 31);
  });

  it("merges a composed and a decomposed spelling of one name into one tag", () => {
    const parsed = parseArtistTags(body([{ name: "Caf\u00e9", count: 2 }, { name: "cafe\u0301", count: 3 }]));
    expect(parsed).toEqual([{ name: "caf\u00e9", count: 5, genre: false }]);
  });

  it("drops a lone surrogate from a name, so the database never gets text it cannot hold", () => {
    const parsed = parseArtistTags(body([{ name: "ro\ud800ck", count: 1 }]));
    expect(parsed.map((tag) => tag.name)).toEqual(["rock"]);
    expect(JSON.parse(JSON.stringify(parsed))[0].name).toBe("rock");
  });

  it("reads an artist with no tags as an empty list", () => {
    expect(parseArtistTags(body([]))).toEqual([]);
  });

  it("reads an answer that has only one of the two lists, or neither, as the other list or an empty one", () => {
    expect(parseArtistTags({ id: id(1), tags: [{ name: "rock", count: 1 }] })).toEqual([{ name: "rock", count: 1, genre: false }]);
    expect(parseArtistTags({ id: id(1), genres: [{ name: "rock", count: 1 }] })).toEqual([{ name: "rock", count: 1, genre: true }]);
    expect(parseArtistTags({ id: id(1), name: "SYNTH Artist" })).toEqual([]);
  });

  it.each([
    ["null", null],
    ["a list", []],
    ["text", "tags"],
    ["an object with no id, such as an error body", { error: "Not Found" }],
    ["an object whose id is not a UUID", { id: "x", tags: [] }],
    ["tags that are not a list", { id: id(1), tags: { rock: 1 } }],
    ["genres that are not a list", { id: id(1), genres: "rock" }],
    ["a tag that is not an object", { id: id(1), tags: ["rock"] }],
    ["a tag with no name", { id: id(1), tags: [{ count: 1 }] }],
    ["a tag with a name that is not text", { id: id(1), tags: [{ name: 7, count: 1 }] }],
    ["a tag with no count", { id: id(1), tags: [{ name: "rock" }] }],
    ["a tag with a count that is not a number", { id: id(1), tags: [{ name: "rock", count: "many" }] }],
    ["a tag with a count that is not a whole number", { id: id(1), tags: [{ name: "rock", count: 1.5 }] }],
    ["a tag with a count above a billion", { id: id(1), tags: [{ name: "rock", count: 1e9 + 1 }] }],
    ["a genre that is not an object", { id: id(1), genres: [null] }],
  ])("throws a UserError on %s, so nothing is stored for the answer", (_label, value) => {
    expect(() => parseArtistTags(value)).toThrow(UserError);
  });

  it("never puts the answer's text in the error", () => {
    try {
      parseArtistTags({ id: id(1), tags: [{ name: "SECRET-NAME", count: "x" }] });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("SECRET-NAME");
    }
  });
});

describe("readTagList", () => {
  it("reads back what parseArtistTags made", () => {
    const parsed = parseArtistTags(body([{ name: "rock", count: 5 }], [{ name: "rock", count: 5 }]));
    expect(readTagList(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it.each([
    ["null", null],
    ["an object", {}],
    ["an entry that is not an object", ["rock"]],
    ["an entry with no name", [{ count: 1, genre: false }]],
    ["an entry with a name that is not normalized", [{ name: "Rock", count: 1, genre: false }]],
    ["an entry with an empty name", [{ name: "", count: 1, genre: false }]],
    ["an entry with a count that is not a whole number", [{ name: "rock", count: 1.5, genre: false }]],
    ["an entry with a count under 1", [{ name: "rock", count: 0, genre: false }]],
    ["an entry with no genre flag", [{ name: "rock", count: 1 }]],
    // A cached list of search candidates is a list too, but not this shape.
    ["a cached search answer", [{ mbid: id(1), score: 100, name: "SYNTH Artist", aliases: [], credits: [] }]],
  ])("throws on %s, so the cache row is dropped and fetched again", (_label, value) => {
    expect(() => readTagList(value)).toThrow(UserError);
  });
});
