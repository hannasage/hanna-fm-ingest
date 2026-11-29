import { beforeEach, describe, expect, it } from "vitest";
import { UserError } from "../src/files.ts";
import { emptyTagCounts, fetchArtistTags, formatTagReport, type FetchTagsOptions } from "../src/fetch-tags.ts";
import {
  MB_CACHE_MAX_AGE_MS,
  MB_MAX_ATTEMPTS,
  MB_MAX_RESPONSE_BYTES,
  RESOLVE_MAX_CONSECUTIVE_REFUSED,
  RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE,
  TAG_SOURCE,
  TAGS_MAX_AGE_MS,
} from "../src/settings.ts";
import { addArtists, clearTables, id } from "./support/data.ts";
import { adminClient } from "./support/env.ts";
import { answer } from "./support/fake-mb.ts";
import { inProcess, networkError, type Call, type Fail, type FetchReply } from "./support/inproc.ts";

/**
 * These tests run the tag fetch in this process, against the local database, with a fake MusicBrainz and a fake
 * clock. The command line (exit codes, the lock, output) is tested in fetch-tags-cli.test.ts.
 */
const db = adminClient();

type Respond = (call: Call, count: number) => FetchReply | Fail;
type TagTable = Record<string, { tags?: { name: string; count: number }[]; genres?: { name: string; count: number }[] }>;

const DAY_MS = 24 * 60 * 60 * 1000;
const A = { name: "SYNTH Artist A", mbid: id(11) };
const B = { name: "SYNTH Artist B", mbid: id(12) };
const C = { name: "SYNTH Artist C", mbid: id(13) };

/** Answers `/artist/<mbid>` from a table. An artist not in the table is a 404. */
function fromTable(table: TagTable): Respond {
  return (call) => {
    const mbid = call.path.split("/").at(-1) ?? "";
    const entry = table[mbid];
    if (!entry) return { status: 404 };
    return { status: 200, body: answer.artistTags({ id: mbid, name: "SYNTH", ...entry }) };
  };
}

const TABLE: TagTable = {
  [A.mbid]: { tags: [{ name: "Rock", count: 5 }, { name: "indie  rock", count: 2 }], genres: [{ name: "rock", count: 5 }] },
  [B.mbid]: { tags: [{ name: "rock", count: 1 }, { name: "jazz", count: 7 }] },
  [C.mbid]: { tags: [] },
};

async function run(respond: Respond, options: FetchTagsOptions = {}) {
  const harness = inProcess(db, respond);
  const counts = emptyTagCounts();
  const outcome = await fetchArtistTags(db, harness.musicbrainz, counts, options).then(
    () => undefined,
    (error: unknown) => error,
  );
  return { ...harness, counts, outcome };
}

async function tagNames(): Promise<string[]> {
  const { data } = await db.from("tags").select("name").order("name");
  return (data as { name: string }[]).map((row) => row.name);
}

type LinkRow = { artist_id: number; source: string; vote_count: number; is_genre: boolean; fetched_at: string; tags: { name: string } };
async function links(artistId: number): Promise<{ name: string; votes: number; genre: boolean }[]> {
  const { data, error } = await db.from("artist_tags").select("artist_id, source, vote_count, is_genre, fetched_at, tags(name)").eq("artist_id", artistId);
  expect(error).toBeNull();
  return (data as unknown as LinkRow[])
    .map((row) => ({ name: row.tags.name, votes: row.vote_count, genre: row.is_genre }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

type FetchRow = { artist_id: number; source: string; outcome: string; fetched_at: string | null; last_attempt_at: string; failures: number; failure_kind: string | null };
async function fetchRow(artistId: number): Promise<FetchRow | undefined> {
  const { data, error } = await db.from("artist_tag_fetches").select("*").eq("artist_id", artistId).maybeSingle();
  expect(error).toBeNull();
  return (data as FetchRow | null) ?? undefined;
}

/** Every count is of artists, and the ones that partition add up. `refused` is a part of `failed`. */
function expectPartition(counts: ReturnType<typeof emptyTagCounts>): void {
  expect(counts.fresh + counts.waiting + counts.due).toBe(counts.artists);
  expect(counts.fetched + counts.failed + counts.remaining).toBe(counts.due);
  expect(counts.refused).toBeLessThanOrEqual(counts.failed);
}

/** Moves an artist's last attempt back in time, as if the failure were `days` old. */
async function ageAttempt(artistId: number, days: number): Promise<void> {
  const at = new Date(Date.now() - days * DAY_MS).toISOString();
  expect((await db.from("artist_tag_fetches").update({ last_attempt_at: at }).eq("artist_id", artistId)).error).toBeNull();
}

beforeEach(async () => {
  await clearTables(db);
});

describe("a first run", () => {
  it("stores each resolved artist's tags and genres, normalized, with votes and the genre flag", async () => {
    const [a, b] = await addArtists(db, [A, B]);

    const { counts, outcome, calls } = await run(fromTable(TABLE));

    expect(outcome).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(await links(a!.id)).toEqual([
      { name: "indie rock", votes: 2, genre: false },
      { name: "rock", votes: 5, genre: true },
    ]);
    expect(await links(b!.id)).toEqual([
      { name: "jazz", votes: 7, genre: false },
      { name: "rock", votes: 1, genre: false },
    ]);
    expect(counts).toMatchObject({ artists: 2, fresh: 0, due: 2, fetched: 2, failed: 0, remaining: 0, tags_stored: 4, requests: 2, cache_hits: 0 });
    expectPartition(counts);
  });

  it("stores one tags row for a name that two artists share, and labels every row with its source", async () => {
    await addArtists(db, [A, B]);
    await run(fromTable(TABLE));

    expect(await tagNames()).toEqual(["indie rock", "jazz", "rock"]);
    const { data } = await db.from("artist_tags").select("source");
    expect((data as { source: string }[]).every((row) => row.source === TAG_SOURCE)).toBe(true);
    expect(TAG_SOURCE).toBe("musicbrainz");
  });

  it("records each good fetch, with its time", async () => {
    const [a] = await addArtists(db, [A]);
    const before = Date.now();
    await run(fromTable(TABLE));

    const row = await fetchRow(a!.id);
    expect(row).toMatchObject({ source: "musicbrainz", outcome: "ok", failures: 0, failure_kind: null });
    expect(new Date(row!.fetched_at!).getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("records an artist with no tags as fetched, so it is not asked for again", async () => {
    const [c] = await addArtists(db, [C]);

    const first = await run(fromTable(TABLE));
    const second = await run(fromTable(TABLE));

    expect(await links(c!.id)).toEqual([]);
    expect((await fetchRow(c!.id))?.outcome).toBe("ok");
    expect(first.counts.fetched).toBe(1);
    expect(second.calls).toHaveLength(0);
  });

  it("asks only for artists that resolved to an MBID: not pending, unresolved, merged, track or album items", async () => {
    await addArtists(db, [A]);
    const now = new Date().toISOString();
    const blank = { state: "pending", mbid: null, reason: null, resolved_at: null };
    const rows = [
      { kind: "artist", name: "SYNTH Pending", source_key: "pending", ...blank },
      { kind: "artist", name: "SYNTH Unresolved", source_key: "unresolved", ...blank, state: "unresolved", reason: "no_match", resolved_at: now },
      { kind: "track", name: "SYNTH Track", source_key: "track", ...blank, state: "resolved", mbid: id(41), resolved_at: now },
      { kind: "album", name: "SYNTH Album", source_key: "album", ...blank, state: "resolved", mbid: id(42), resolved_at: now },
    ];
    expect((await db.from("items").insert(rows)).error).toBeNull();
    const owner = await db.from("items").select("id").eq("source_key", A.name.toLowerCase()).single();
    const merged = await db.from("items").insert({
      kind: "artist", name: "SYNTH Alias", source_key: "alias", state: "resolved", merged_into: (owner.data as { id: number }).id, resolved_at: new Date().toISOString(),
    });
    expect(merged.error).toBeNull();

    const { counts, calls } = await run(fromTable(TABLE));

    expect(calls.map((call) => call.path)).toEqual([`/ws/2/artist/${A.mbid}`]);
    expect(counts.artists).toBe(1);
  });

  it("does nothing when no artist has resolved", async () => {
    const { counts, calls, outcome } = await run(fromTable(TABLE));
    expect(outcome).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(counts).toEqual(emptyTagCounts());
  });

  it("sends its requests no closer than one second apart", async () => {
    await addArtists(db, [A, B, C]);
    const { calls } = await run(fromTable(TABLE));
    expect(calls).toHaveLength(3);
    const gaps = calls.slice(1).map((call, index) => call.at - (calls[index]?.at ?? 0));
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(1000);
  });
});

describe("a repeat run", () => {
  it("makes no request, and changes nothing", async () => {
    const [a] = await addArtists(db, [A, B]);
    await run(fromTable(TABLE));
    const before = { fetch: await fetchRow(a!.id), tags: await db.from("artist_tags").select("*").order("artist_id").order("tag_id") };

    const again = await run(fromTable(TABLE));

    expect(again.calls).toHaveLength(0);
    expect(again.counts).toMatchObject({ artists: 2, fresh: 2, due: 0, fetched: 0, requests: 0 });
    expectPartition(again.counts);
    expect(await fetchRow(a!.id)).toEqual(before.fetch);
    expect((await db.from("artist_tags").select("*").order("artist_id").order("tag_id")).data).toEqual(before.tags.data);
  });

  it("fetches only the artist that is new", async () => {
    await addArtists(db, [A]);
    await run(fromTable(TABLE));
    await addArtists(db, [B]);

    const again = await run(fromTable(TABLE));

    expect(again.calls.map((call) => call.path)).toEqual([`/ws/2/artist/${B.mbid}`]);
    expect(again.counts).toMatchObject({ artists: 2, fresh: 1, due: 1, fetched: 1 });
  });
});

describe("a failed fetch", () => {
  it("is recorded with a fixed word for its kind, and stores no tags", async () => {
    const [a] = await addArtists(db, [A]);

    const { counts, calls } = await run(() => ({ status: 503 }));

    expect(calls).toHaveLength(MB_MAX_ATTEMPTS);
    expect(counts).toMatchObject({ artists: 1, due: 1, fetched: 0, failed: 1, remaining: 0 });
    expectPartition(counts);
    expect(await fetchRow(a!.id)).toMatchObject({ outcome: "failed", failure_kind: "http_503", failures: 1, fetched_at: null });
    expect(await links(a!.id)).toEqual([]);
  });

  it("is retried on the next run, and recovers: tags stored, failures back to zero", async () => {
    const [a] = await addArtists(db, [A]);
    await run(() => ({ status: 503 }));

    const second = await run(fromTable(TABLE));

    expect(second.calls).toHaveLength(1);
    expect(second.counts).toMatchObject({ fetched: 1, failed: 0 });
    expect(await fetchRow(a!.id)).toMatchObject({ outcome: "ok", failures: 0, failure_kind: null });
    expect((await links(a!.id)).length).toBe(2);

    const third = await run(fromTable(TABLE));
    expect(third.calls).toHaveLength(0);
  });

  it("counts the failures in a row", async () => {
    const [a] = await addArtists(db, [A]);
    await run(() => ({ status: 503 }));
    await run(() => ({ fail: networkError("ETIMEDOUT", "timed out") }));
    await run(() => ({ status: 500 }));

    expect(await fetchRow(a!.id)).toMatchObject({ outcome: "failed", failure_kind: "http_500", failures: 3 });
  });

  it.each([
    ["a network failure", () => ({ fail: networkError("ECONNREFUSED", "connect ECONNREFUSED 10.1.2.3:443") }), "connection_refused"],
    ["a timeout", () => ({ fail: networkError("ETIMEDOUT", "timed out") }), "timeout"],
    ["a refusal of this artist (404)", () => ({ status: 404 }), "http_404"],
  ] as [string, Respond, string][])("records %s as %s, never its text", async (_label, respond, kind) => {
    const [a] = await addArtists(db, [A]);
    await run(respond);
    const row = await fetchRow(a!.id);
    expect(row).toMatchObject({ outcome: "failed", failure_kind: kind });
    expect(JSON.stringify(row)).not.toContain("10.1.2.3");
  });

  it("waits before it asks again about an artist MusicBrainz refused: the wait doubles with each failure, up to 90 days", async () => {
    const [a] = await addArtists(db, [A]);
    await run(() => ({ status: 404 }));

    // One failure: due again after 2 days.
    const sooner = await run(fromTable(TABLE));
    expect(sooner.calls).toHaveLength(0);
    expect(sooner.counts).toMatchObject({ artists: 1, fresh: 0, waiting: 1, due: 0 });
    expectPartition(sooner.counts);

    await ageAttempt(a!.id, 2.1);
    const second = await run(() => ({ status: 404 }));
    expect(second.calls).toHaveLength(1);
    expect(await fetchRow(a!.id)).toMatchObject({ outcome: "failed", failure_kind: "http_404", failures: 2 });

    // Two failures: 4 days.
    await ageAttempt(a!.id, 3.9);
    expect((await run(fromTable(TABLE))).calls).toHaveLength(0);
    await ageAttempt(a!.id, 4.1);
    expect((await run(() => ({ status: 404 }))).calls).toHaveLength(1);
  });

  it.each([204, 302, 404])("waits after a %s, the same as after any other refusal", async (status) => {
    const [a] = await addArtists(db, [A]);
    const first = await run(() => ({ status }));
    expect(first.counts).toMatchObject({ failed: 1, refused: 1 });

    const second = await run(fromTable(TABLE));

    expect(second.calls).toHaveLength(0);
    expect(second.counts).toMatchObject({ waiting: 1, due: 0 });
    await ageAttempt(a!.id, 2.1);
    expect((await run(fromTable(TABLE))).calls).toHaveLength(1);
  });

  it("caps the wait at 90 days", async () => {
    const [a] = await addArtists(db, [A]);
    await db.from("artist_tag_fetches").insert({
      artist_id: a!.id, source: "musicbrainz", outcome: "failed", failure_kind: "http_404", failures: 30, last_attempt_at: new Date().toISOString(),
    });
    await ageAttempt(a!.id, 89);
    expect((await run(fromTable(TABLE))).calls).toHaveLength(0);
    await ageAttempt(a!.id, 91);
    expect((await run(fromTable(TABLE))).calls).toHaveLength(1);
  });

  it("retries a failure of MusicBrainz itself on every run, however many there have been", async () => {
    const [a] = await addArtists(db, [A]);
    await db.from("artist_tag_fetches").insert({
      artist_id: a!.id, source: "musicbrainz", outcome: "failed", failure_kind: "http_503", failures: 12, last_attempt_at: new Date().toISOString(),
    });
    const again = await run(fromTable(TABLE));
    expect(again.calls).toHaveLength(1);
    expect(again.counts).toMatchObject({ fetched: 1, waiting: 0 });
  });

  it("counts a refusal apart from a failure of MusicBrainz, so the command can tell them apart", async () => {
    await addArtists(db, [A, B]);
    const { counts } = await run((call) => (call.path.endsWith(A.mbid) ? { status: 404 } : { status: 503 }));
    expect(counts).toMatchObject({ failed: 2, refused: 1 });
    expectPartition(counts);
  });

  it("does not hold up the other artists", async () => {
    const [a, b] = await addArtists(db, [A, B]);
    const { counts } = await run((call, count) => (call.path.endsWith(A.mbid) ? { status: 404 } : fromTable(TABLE)(call, count)));
    expect(counts).toMatchObject({ fetched: 1, failed: 1 });
    expect((await fetchRow(a!.id))?.outcome).toBe("failed");
    expect((await fetchRow(b!.id))?.outcome).toBe("ok");
  });

  it("tries an artist never tried before an artist that has failed, so a bad artist cannot block the rest", async () => {
    const [a, b] = await addArtists(db, [A, B]);
    await run(() => ({ status: 503 }));
    // Both failed. Give B an older attempt time than A, and add an artist that was never tried.
    const old = new Date(Date.now() - DAY_MS).toISOString();
    await db.from("artist_tag_fetches").update({ last_attempt_at: old }).eq("artist_id", b!.id);
    await addArtists(db, [C]);

    const { calls } = await run(fromTable(TABLE), { limit: 2 });

    expect(calls.map((call) => call.path.split("/").at(-1))).toEqual([C.mbid, B.mbid]);
    expect((await fetchRow(a!.id))?.outcome).toBe("failed");
  });
});

describe("a refetch after 90 days", () => {
  async function makeStale(artistId: number, days: number): Promise<void> {
    const at = new Date(Date.now() - days * DAY_MS).toISOString();
    expect((await db.from("artist_tag_fetches").update({ fetched_at: at }).eq("artist_id", artistId)).error).toBeNull();
    expect((await db.from("artist_tags").update({ fetched_at: at }).eq("artist_id", artistId)).error).toBeNull();
    // The cached answer is as old as the fetch, so the refetch reaches MusicBrainz.
    expect((await db.from("mb_cache").update({ fetched_at: at }).not("request_hash", "is", null)).error).toBeNull();
  }

  it("is not made at 89 days", async () => {
    const [a] = await addArtists(db, [A]);
    await run(fromTable(TABLE));
    await makeStale(a!.id, TAGS_MAX_AGE_MS / DAY_MS - 1);

    const { calls } = await run(fromTable(TABLE));

    expect(calls).toHaveLength(0);
  });

  it("is made after 90 days: new tags in, tags no longer listed out, the tag name itself kept", async () => {
    const [a] = await addArtists(db, [A]);
    await run(fromTable(TABLE));
    await makeStale(a!.id, TAGS_MAX_AGE_MS / DAY_MS + 1);

    const changed: TagTable = { [A.mbid]: { tags: [{ name: "rock", count: 9 }, { name: "shoegaze", count: 3 }] } };
    const { calls, counts } = await run(fromTable(changed));

    expect(calls).toHaveLength(1);
    expect(counts).toMatchObject({ due: 1, fetched: 1 });
    expect(await links(a!.id)).toEqual([
      { name: "rock", votes: 9, genre: false },
      { name: "shoegaze", votes: 3, genre: false },
    ]);
    expect(await tagNames()).toContain("indie rock");
    const row = await fetchRow(a!.id);
    expect(Date.now() - new Date(row!.fetched_at!).getTime()).toBeLessThan(60_000);
  });

  it("goes to MusicBrainz even when the cache still holds an answer, so a longer cache can never stamp old tags as new", async () => {
    const [a] = await addArtists(db, [A]);
    await run(fromTable(TABLE));
    // The fetch record is old, but the cached answer is young, as it would be if the cache age were raised.
    const at = new Date(Date.now() - (TAGS_MAX_AGE_MS + DAY_MS)).toISOString();
    await db.from("artist_tag_fetches").update({ fetched_at: at }).eq("artist_id", a!.id);
    const changed: TagTable = { [A.mbid]: { tags: [{ name: "shoegaze", count: 6 }] } };

    const { calls, counts } = await run(fromTable(changed));

    expect(calls).toHaveLength(1);
    expect(counts).toMatchObject({ fetched: 1, requests: 1, cache_hits: 0 });
    expect(await links(a!.id)).toEqual([{ name: "shoegaze", votes: 6, genre: false }]);
    // The cache now holds the new answer.
    const { data } = await db.from("mb_cache").select("candidates");
    expect(data).toEqual([{ candidates: [{ name: "shoegaze", count: 6, genre: false }] }]);
  });

  it("does not ask for more than the cache keeps: the cache is no younger than the refetch age", () => {
    expect(MB_CACHE_MAX_AGE_MS).toBeLessThanOrEqual(TAGS_MAX_AGE_MS);
  });

  it("removes a tag the new answer no longer lists even when its stamp is in the future, as a fast clock would leave it", async () => {
    const [a] = await addArtists(db, [A]);
    await run(fromTable(TABLE));
    const ghost = await db.from("tags").insert({ name: "ghost" }).select("id").single();
    const future = new Date(Date.now() + 5 * DAY_MS).toISOString();
    expect(
      (await db.from("artist_tags").insert({ artist_id: a!.id, tag_id: (ghost.data as { id: number }).id, source: "musicbrainz", vote_count: 1, fetched_at: future })).error,
    ).toBeNull();
    const at = new Date(Date.now() - (TAGS_MAX_AGE_MS + DAY_MS)).toISOString();
    await db.from("artist_tag_fetches").update({ fetched_at: at }).eq("artist_id", a!.id);

    await run(fromTable(TABLE));

    expect((await links(a!.id)).map((tag) => tag.name)).toEqual(["indie rock", "rock"]);
  });

  it("keeps the old tags and the last good time when the refetch fails, and retries next run", async () => {
    const [a] = await addArtists(db, [A]);
    await run(fromTable(TABLE));
    await makeStale(a!.id, TAGS_MAX_AGE_MS / DAY_MS + 5);
    const good = (await fetchRow(a!.id))!.fetched_at;

    const failed = await run(() => ({ status: 503 }));

    expect(failed.counts).toMatchObject({ failed: 1, fetched: 0 });
    expect((await links(a!.id)).map((tag) => tag.name)).toEqual(["indie rock", "rock"]);
    expect(await fetchRow(a!.id)).toMatchObject({ outcome: "failed", failure_kind: "http_503", failures: 1, fetched_at: good });

    const again = await run(fromTable(TABLE));
    expect(again.counts).toMatchObject({ fetched: 1 });
    expect((await fetchRow(a!.id))?.outcome).toBe("ok");
  });
});

describe("the cache", () => {
  it("is never read for tags: a lookup that is due is sent to MusicBrainz even when the cache holds an answer", async () => {
    const [a] = await addArtists(db, [A]);
    await run(fromTable(TABLE));
    await db.from("artist_tag_fetches").delete().eq("artist_id", a!.id);
    await db.from("artist_tags").delete().eq("artist_id", a!.id);

    const { calls, counts } = await run(fromTable(TABLE));

    expect(calls).toHaveLength(1);
    expect(counts).toMatchObject({ fetched: 1, requests: 1, cache_hits: 0 });
    expect((await links(a!.id)).length).toBe(2);
  });

  it("cannot stamp old tags as new after a stop between the cache write and the tag write", async () => {
    // A crash left an old answer in the cache and no fetch record. The next run must not take that answer as today's.
    const [a] = await addArtists(db, [A]);
    await run(fromTable(TABLE));
    await db.from("artist_tag_fetches").delete().eq("artist_id", a!.id);
    await db.from("artist_tags").delete().eq("artist_id", a!.id);
    const old = new Date(Date.now() - 80 * DAY_MS).toISOString();
    await db.from("mb_cache").update({ fetched_at: old }).not("request_hash", "is", null);
    const current: TagTable = { [A.mbid]: { tags: [{ name: "shoegaze", count: 6 }] } };

    const { calls } = await run(fromTable(current));

    expect(calls).toHaveLength(1);
    expect(await links(a!.id)).toEqual([{ name: "shoegaze", votes: 6, genre: false }]);
  });

  it("is still written, so the answer is kept", async () => {
    await addArtists(db, [A]);
    await run(fromTable(TABLE));
    const { data } = await db.from("mb_cache").select("candidates");
    expect(data).toHaveLength(1);
  });
});

describe("the run's limits", () => {
  it("--limit stops after that many artists and counts the rest as remaining", async () => {
    await addArtists(db, [A, B, C]);
    const { counts, calls } = await run(fromTable(TABLE), { limit: 2 });
    expect(calls).toHaveLength(2);
    expect(counts).toMatchObject({ artists: 3, due: 3, fetched: 2, remaining: 1 });
    expectPartition(counts);
  });

  it(`stops after ${RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE} artists in a row that MusicBrainz could not answer, with the counts true`, async () => {
    const specs = Array.from({ length: RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE + 2 }, (_, n) => ({ name: `SYNTH Artist ${n}`, mbid: id(100 + n) }));
    await addArtists(db, specs);
    const kinds: string[] = [];

    const { counts, outcome, calls } = await run(() => ({ status: 503 }), { onUnavailableKind: (kind) => kinds.push(kind) });

    expect(outcome).toBeInstanceOf(UserError);
    expect(calls).toHaveLength(RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE * MB_MAX_ATTEMPTS);
    expect(counts).toMatchObject({ failed: RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE, remaining: 2 });
    expectPartition(counts);
    expect(kinds).toEqual(["http_503"]);
  });

  it(`stops after ${RESOLVE_MAX_CONSECUTIVE_REFUSED} artists in a row that MusicBrainz refused`, async () => {
    const specs = Array.from({ length: RESOLVE_MAX_CONSECUTIVE_REFUSED + 2 }, (_, n) => ({ name: `SYNTH Artist ${n}`, mbid: id(100 + n) }));
    await addArtists(db, specs);

    const { counts, outcome } = await run(() => ({ status: 404 }));

    expect(outcome).toBeInstanceOf(UserError);
    expect(counts).toMatchObject({ failed: RESOLVE_MAX_CONSECUTIVE_REFUSED, remaining: 2 });
    expectPartition(counts);
  });

  it("does not stop when good answers come between the failures", async () => {
    const specs = Array.from({ length: 12 }, (_, n) => ({ name: `SYNTH Artist ${n}`, mbid: id(100 + n) }));
    await addArtists(db, specs);
    const table: TagTable = Object.fromEntries(specs.filter((_, n) => n % 2 === 0).map((spec) => [spec.mbid, { tags: [{ name: "rock", count: 1 }] }]));

    const { counts, outcome } = await run(fromTable(table));

    expect(outcome).toBeUndefined();
    expect(counts).toMatchObject({ fetched: 6, failed: 6, remaining: 0 });
  });

  it("records an answer in the wrong shape as a failure of that artist, and goes on to the others", async () => {
    const [a, b] = await addArtists(db, [A, B]);
    const respond: Respond = (call, count) => (call.path.endsWith(A.mbid) ? { status: 200, body: { id: A.mbid, tags: { rock: 1 } } } : fromTable(TABLE)(call, count));

    const { counts, outcome } = await run(respond);

    expect(outcome).toBeUndefined();
    expect(counts).toMatchObject({ fetched: 1, failed: 1, refused: 1, remaining: 0 });
    expectPartition(counts);
    expect(await fetchRow(a!.id)).toMatchObject({ outcome: "failed", failure_kind: "bad_shape", failures: 1 });
    expect(await links(a!.id)).toEqual([]);
    expect((await fetchRow(b!.id))?.outcome).toBe("ok");
    const { data } = await db.from("mb_cache").select("*");
    expect(data).toHaveLength(1);
  });

  it("does not let one bad artist block the run again: next run it waits, and a later artist is fetched", async () => {
    const [a] = await addArtists(db, [A]);
    const bad: Respond = (call) => (call.path.endsWith(A.mbid) ? { status: 200, body: { id: A.mbid, genres: "rock" } } : { status: 404 });
    await run(bad);
    await addArtists(db, [B, C]);

    const second = await run((call, count) => (call.path.endsWith(A.mbid) ? bad(call, count) : fromTable(TABLE)(call, count)));

    expect(second.outcome).toBeUndefined();
    expect(second.calls.map((call) => call.path.split("/").at(-1))).toEqual([B.mbid, C.mbid]);
    expect(second.counts).toMatchObject({ artists: 3, waiting: 1, due: 2, fetched: 2, failed: 0 });
    expectPartition(second.counts);

    // When its wait is over it is tried once more, and a second failure doubles the wait.
    await ageAttempt(a!.id, 2.1);
    const third = await run(bad);
    expect(third.calls.map((call) => call.path.split("/").at(-1))).toEqual([A.mbid]);
    expect(await fetchRow(a!.id)).toMatchObject({ failure_kind: "bad_shape", failures: 2 });
  });

  it.each([
    ["an answer that is not JSON", { status: 200, text: "<html>" }, "bad_shape"],
    ["an answer over 1 MB", { status: 200, text: "x".repeat(MB_MAX_RESPONSE_BYTES + 1) }, "too_large"],
    ["a vote count over a billion", { status: 200, body: { id: A.mbid, tags: [{ name: "rock", count: 2e9 }] } }, "bad_shape"],
    ["an error body with status 200", { status: 200, body: { error: "Not Found" } }, "bad_shape"],
    ["a redirect status", { status: 302 }, "http_302"],
    ["a success status that is not 200", { status: 204 }, "http_204"],
  ] as [string, FetchReply, string][])("records %s as %s and goes on", async (_label, reply, kind) => {
    const [a, b] = await addArtists(db, [A, B]);
    const { counts, outcome } = await run((call, count) => (call.path.endsWith(A.mbid) ? reply : fromTable(TABLE)(call, count)));
    expect(outcome).toBeUndefined();
    expect(await fetchRow(a!.id)).toMatchObject({ outcome: "failed", failure_kind: kind });
    expect((await fetchRow(b!.id))?.outcome).toBe("ok");
    expect(counts).toMatchObject({ fetched: 1, failed: 1, refused: 1 });
  });

  it("reads an answer with neither list as an artist with no tags", async () => {
    const [a] = await addArtists(db, [A]);
    const { counts } = await run(() => ({ status: 200, body: { id: A.mbid, name: "SYNTH" } }));
    expect(counts).toMatchObject({ fetched: 1, failed: 0, tags_stored: 0 });
    expect((await fetchRow(a!.id))?.outcome).toBe("ok");
  });

  it(`stops after ${RESOLVE_MAX_CONSECUTIVE_REFUSED} answers in a row that cannot be read, so a wrong address is not walked through every artist`, async () => {
    const specs = Array.from({ length: RESOLVE_MAX_CONSECUTIVE_REFUSED + 2 }, (_, n) => ({ name: `SYNTH Artist ${n}`, mbid: id(100 + n) }));
    await addArtists(db, specs);
    const { counts, outcome } = await run(() => ({ status: 200, text: "<html>" }));
    expect(outcome).toBeInstanceOf(UserError);
    expect(counts).toMatchObject({ failed: RESOLVE_MAX_CONSECUTIVE_REFUSED, remaining: 2 });
  });

  it("does not stop when refusals and failures of MusicBrainz take turns, because neither runs on in a row", async () => {
    const specs = Array.from({ length: 14 }, (_, n) => ({ name: `SYNTH Artist ${n}`, mbid: id(100 + n) }));
    await addArtists(db, specs);
    const status = new Map(specs.map((spec, n) => [spec.mbid, n % 2 === 0 ? 404 : 503]));

    const { counts, outcome } = await run((call) => ({ status: status.get(call.path.split("/").at(-1) ?? "") ?? 404 }));

    expect(outcome).toBeUndefined();
    expect(counts).toMatchObject({ failed: 14, refused: 7, remaining: 0 });
  });

  it.each([401, 403])("stops on a %s and records nothing for the artist", async (status) => {
    const [a] = await addArtists(db, [A, B]);
    const { counts, outcome } = await run(() => ({ status }));
    expect(outcome).toBeInstanceOf(UserError);
    expect(await fetchRow(a!.id)).toBeUndefined();
    expect(counts).toMatchObject({ fetched: 0, failed: 0, remaining: 2 });
  });

  it("runs the heartbeat before each artist, and stops when it throws", async () => {
    await addArtists(db, [A, B, C]);
    let beats = 0;
    const heartbeat = async () => {
      beats += 1;
      if (beats === 3) throw new UserError("lost the lock");
    };

    const { counts, outcome } = await run(fromTable(TABLE), { heartbeat });

    expect(outcome).toBeInstanceOf(UserError);
    expect(beats).toBe(3);
    expect(counts).toMatchObject({ fetched: 2, remaining: 1 });
  });

  it("reports progress with counts only", async () => {
    await addArtists(db, Array.from({ length: 26 }, (_, n) => ({ name: `SYNTH Artist ${n}`, mbid: id(100 + n) })));
    const lines: string[] = [];
    await run(() => ({ status: 200, body: answer.artistTags({ id: id(1), name: "SYNTH", tags: [] }) }), { progress: (line) => lines.push(line) });
    expect(lines).toEqual(["progress: 25 of 26 artists"]);
  });
});

describe("the report", () => {
  it("holds counts and nothing else", () => {
    const counts = { ...emptyTagCounts(), artists: 6, fresh: 2, waiting: 1, due: 3, fetched: 2, failed: 1, refused: 1, tags_stored: 9, requests: 4, cache_hits: 1 };
    expect(formatTagReport(counts)).toBe(
      "artists: 6\nfresh: 2\nwaiting: 1\ndue: 3\nfetched: 2\nfailed: 1\nrefused: 1\nremaining: 0\ntags_stored: 9\nrequests: 4\ncache_hits: 1\n",
    );
    expect(formatTagReport(counts, { partial: true })).toMatch(/partial: true\n$/);
  });
});
