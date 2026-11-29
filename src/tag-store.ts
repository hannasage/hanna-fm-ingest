import type { SupabaseClient } from "@supabase/supabase-js";
import { UserError } from "./files.ts";
import { PAGE_SIZE, TAGS_WRITE_BATCH } from "./settings.ts";
import { printableCode } from "./store.ts";
import type { ArtistTag } from "./tags.ts";

type DbError = { code?: unknown };

/** A database failure is reported by a plain code only: its text can quote a row or the address. */
function refused(what: string, error: DbError): UserError {
  return new UserError(
    `The database refused ${what} (code ${printableCode(error.code)}). Check SUPABASE_URL and SUPABASE_SECRET_KEY, then run the command again: tags already stored are kept.`,
  );
}

/** An artist that resolved to a MusicBrainz ID: the row's id in `items`, and the ID to ask MusicBrainz for. */
export type TagTarget = { id: number; mbid: string };

/** What the last fetch for one artist and source left behind. */
export type FetchState = {
  artist_id: number;
  outcome: "ok" | "failed";
  fetched_at: string | null;
  last_attempt_at: string;
  failures: number;
  failure_kind: string | null;
};

/**
 * Every artist item that holds a MusicBrainz ID, a page at a time, in id order. An artist that merged into another
 * has no ID of its own and is left out: its tags belong to the row that holds the ID.
 */
export async function loadTagTargets(client: SupabaseClient): Promise<TagTarget[]> {
  const all: TagTarget[] = [];
  let after = 0;
  for (;;) {
    const { data, error } = await client
      .from("items")
      .select("id, mbid")
      .eq("kind", "artist")
      .eq("state", "resolved")
      .not("mbid", "is", null)
      .gt("id", after)
      .order("id")
      .limit(PAGE_SIZE);
    if (error) throw refused("a read of the artists", error);
    const rows = data as TagTarget[];
    all.push(...rows);
    const last = rows.at(-1);
    if (rows.length < PAGE_SIZE || !last) return all;
    after = last.id;
  }
}

/** The fetch record of every artist for one source, by artist id. */
export async function loadFetchStates(client: SupabaseClient, source: string): Promise<Map<number, FetchState>> {
  const all = new Map<number, FetchState>();
  let after = 0;
  for (;;) {
    const { data, error } = await client
      .from("artist_tag_fetches")
      .select("artist_id, outcome, fetched_at, last_attempt_at, failures, failure_kind")
      .eq("source", source)
      .gt("artist_id", after)
      .order("artist_id")
      .limit(PAGE_SIZE);
    if (error) throw refused("a read of the tag fetch records", error);
    const rows = data as FetchState[];
    for (const row of rows) all.set(row.artist_id, row);
    const last = rows.at(-1);
    if (rows.length < PAGE_SIZE || !last) return all;
    after = last.artist_id;
  }
}

/**
 * Stores the tags of one artist, then the record that the fetch worked. The record goes last, so a run that stops
 * half way leaves the artist due, and the next run does the whole job again. Every step can be repeated.
 *
 * `at` is the fetch time. It stamps every row this call writes, and a row of this artist and source with any other
 * stamp is a tag the answer no longer lists, so it is deleted. "Any other", not "older": a clock that ran fast on an
 * earlier run must not keep a tag alive. Only one run works at a time (see job-lock.ts), so no other stamp is
 * from a run in progress. A tag's own row in `tags` is never deleted here.
 * Returns how many tags the artist now holds.
 */
export async function storeTags(client: SupabaseClient, artistId: number, source: string, tags: ArtistTag[], at: string): Promise<number> {
  for (let start = 0; start < tags.length; start += TAGS_WRITE_BATCH) {
    const batch = tags.slice(start, start + TAGS_WRITE_BATCH);
    // An upsert that changes nothing still returns the row, so a new name and an old one both come back with their id.
    const named = await client.from("tags").upsert(batch.map((tag) => ({ name: tag.name })), { onConflict: "name" }).select("id, name");
    if (named.error) throw refused("a batch of tag names", named.error);
    const ids = new Map((named.data as { id: number; name: string }[]).map((row) => [row.name, row.id]));

    const rows = batch.flatMap((tag) => {
      const tagId = ids.get(tag.name);
      if (tagId === undefined) throw new UserError("The database did not return the id of a tag it was given. Run the command again.");
      return [{ artist_id: artistId, tag_id: tagId, source, vote_count: tag.count, is_genre: tag.genre, fetched_at: at }];
    });
    const linked = await client.from("artist_tags").upsert(rows, { onConflict: "artist_id,tag_id,source" });
    if (linked.error) throw refused("a batch of artist tags", linked.error);
  }

  const stale = await client.from("artist_tags").delete().eq("artist_id", artistId).eq("source", source).neq("fetched_at", at);
  if (stale.error) throw refused("a delete of old artist tags", stale.error);

  const record = await client
    .from("artist_tag_fetches")
    .upsert(
      { artist_id: artistId, source, outcome: "ok", fetched_at: at, last_attempt_at: at, failures: 0, failure_kind: null },
      { onConflict: "artist_id,source" },
    );
  if (record.error) throw refused("a tag fetch record", record.error);
  return tags.length;
}

/**
 * Records that a fetch failed. `kind` is one fixed word (http_503, timeout, ...). The time of the last good fetch,
 * and the tags it stored, stay as they were. The artist is due again on the next run.
 */
export async function recordTagFailure(
  client: SupabaseClient,
  artistId: number,
  source: string,
  kind: string,
  before: FetchState | undefined,
  at: string,
): Promise<void> {
  const { error } = await client.from("artist_tag_fetches").upsert(
    {
      artist_id: artistId,
      source,
      outcome: "failed",
      fetched_at: before?.fetched_at ?? null,
      last_attempt_at: at,
      failures: (before?.outcome === "failed" ? before.failures : 0) + 1,
      failure_kind: kind,
    },
    { onConflict: "artist_id,source" },
  );
  if (error) throw refused("a tag fetch record", error);
}

/**
 * Every tag with the artists that carry it, from every source, as `propose-families` reads them. Rows are read in a fixed
 * order a page at a time. An artist counts once for a tag, even when two sources give it.
 */
export async function loadTagUse(client: SupabaseClient): Promise<Map<string, Set<number>>> {
  const use = new Map<string, Set<number>>();
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await client
      .from("artist_tags")
      .select("artist_id, tags(name)")
      .order("artist_id")
      .order("tag_id")
      .order("source")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw refused("a read of the artist tags", error);
    const rows = data as unknown as { artist_id: number; tags: { name: string } | null }[];
    for (const row of rows) {
      if (row.tags === null) continue;
      const artists = use.get(row.tags.name) ?? new Set<number>();
      artists.add(row.artist_id);
      use.set(row.tags.name, artists);
    }
    if (rows.length < PAGE_SIZE) return use;
  }
}
