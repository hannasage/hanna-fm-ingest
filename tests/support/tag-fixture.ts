import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { id } from "./data.ts";

/** The synthetic seed: invented artists, each with a few tags. `clusters` says which tags were made to co-occur. */
export type TagFixture = {
  clusters: string[][];
  artists: { name: string; tags: { name: string; count: number; genre: boolean }[] }[];
};

export function readTagFixture(): TagFixture {
  return JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "tags-seed.fixture.json"), "utf8")) as TagFixture;
}

/** The tag use of a fixture, as `proposeFamilies` takes it: each tag name with the set of artist numbers that carry it. */
export function useOf(fixture: TagFixture): Map<string, Set<number>> {
  const use = new Map<string, Set<number>>();
  fixture.artists.forEach((artist, index) => {
    for (const tag of artist.tags) {
      const set = use.get(tag.name) ?? new Set<number>();
      set.add(index + 1);
      use.set(tag.name, set);
    }
  });
  return use;
}

function expectOk(error: { code?: string } | null, what: string): void {
  if (error) throw new Error(`could not seed ${what}: ${error.code}`);
}

/** Stores a fixture in the local database the way a fetch would leave it: resolved artists, tags, links and fetch records. */
export async function seedTagFixture(db: SupabaseClient, fixture: TagFixture): Promise<void> {
  const now = new Date().toISOString();
  const items = fixture.artists.map((artist, index) => ({
    kind: "artist",
    name: artist.name,
    source_key: artist.name.toLowerCase(),
    state: "resolved",
    mbid: id(1000 + index),
    resolved_at: now,
  }));
  const added = await db.from("items").insert(items).select("id, name");
  expectOk(added.error, "artists");
  const itemId = new Map((added.data as { id: number; name: string }[]).map((row) => [row.name, row.id]));

  const names = [...new Set(fixture.artists.flatMap((artist) => artist.tags.map((tag) => tag.name)))];
  const tagged = await db.from("tags").insert(names.map((name) => ({ name }))).select("id, name");
  expectOk(tagged.error, "tags");
  const tagId = new Map((tagged.data as { id: number; name: string }[]).map((row) => [row.name, row.id]));

  const links = fixture.artists.flatMap((artist) =>
    artist.tags.map((tag) => ({
      artist_id: itemId.get(artist.name)!,
      tag_id: tagId.get(tag.name)!,
      source: "musicbrainz",
      vote_count: tag.count,
      is_genre: tag.genre,
      fetched_at: now,
    })),
  );
  for (let start = 0; start < links.length; start += 500) {
    expectOk((await db.from("artist_tags").insert(links.slice(start, start + 500))).error, "artist tags");
  }
  const fetches = fixture.artists.map((artist) => ({
    artist_id: itemId.get(artist.name)!,
    source: "musicbrainz",
    outcome: "ok",
    fetched_at: now,
    last_attempt_at: now,
  }));
  expectOk((await db.from("artist_tag_fetches").insert(fetches)).error, "fetch records");
}
