import { beforeEach, describe, expect, it } from "vitest";
import { UserError } from "../src/files.ts";
import { MB_BACKOFF_BASE_MS, MB_CACHE_MAX_AGE_MS, MB_MAX_ATTEMPTS, MB_MAX_RESPONSE_BYTES } from "../src/settings.ts";
import { requestHash } from "../src/item-store.ts";
import { clearTables, id } from "./support/data.ts";
import { adminClient } from "./support/env.ts";
import { answer } from "./support/fake-mb.ts";
import { inProcess, networkError, USER_AGENT } from "./support/inproc.ts";

const db = adminClient();
const OK = { status: 200, body: answer.artistTags({ id: id(1), name: "SYNTH Artist", tags: [{ name: "Rock", count: 4 }], genres: [{ name: "rock", count: 4 }] }) };

beforeEach(async () => {
  await clearTables(db);
});

describe("artistTags request", () => {
  it("asks the artist's own page for tags and genres, as JSON, with the User-Agent, and refuses redirects", async () => {
    const { musicbrainz, calls } = inProcess(db, () => OK);

    await musicbrainz.artistTags(id(1));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe(`/ws/2/artist/${id(1)}`);
    // MusicBrainz joins the parts of `inc` with a plus sign. It must reach the server as a plus, not as %2B.
    expect(calls[0]?.url).toContain("inc=tags+genres");
    expect(calls[0]?.url).not.toContain("%2B");
    expect(calls[0]?.params.get("fmt")).toBe("json");
    expect(calls[0]?.userAgent).toBe(USER_AGENT);
    expect(calls[0]?.accept).toBe("application/json");
    expect(calls[0]?.redirect).toBe("error");
  });

  it("returns the parsed tags, and says whether they came from the cache", async () => {
    const { musicbrainz } = inProcess(db, () => OK);

    const first = await musicbrainz.artistTags(id(1));
    const second = await musicbrainz.artistTags(id(1));

    expect(first).toEqual({ outcome: "ok", tags: [{ name: "rock", count: 4, genre: true }], cached: false });
    expect(second).toEqual({ outcome: "ok", tags: [{ name: "rock", count: 4, genre: true }], cached: true });
    expect(musicbrainz.cacheHits).toBe(1);
    expect(musicbrainz.requests).toBe(1);
  });

  it("refuses an id that is not a UUID, before it asks anything", async () => {
    const { musicbrainz, calls } = inProcess(db, () => OK);
    await expect(musicbrainz.artistTags("../recording?x=1")).rejects.toThrow(UserError);
    expect(calls).toHaveLength(0);
  });
});

describe("artistTags cache", () => {
  it("keeps the parsed tags in mb_cache under the SHA-256 of the request URL, never the whole answer", async () => {
    const { musicbrainz, calls } = inProcess(db, () => OK);

    await musicbrainz.artistTags(id(1));

    const { data, error } = await db.from("mb_cache").select("*");
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    expect(data?.[0]?.request_hash).toBe(requestHash(calls[0]!.url));
    expect(data?.[0]?.candidates).toEqual([{ name: "rock", count: 4, genre: true }]);
  });

  it("reads a row older than MB_CACHE_MAX_AGE_MS as a miss and asks again", async () => {
    const { musicbrainz, calls } = inProcess(db, () => OK);
    await musicbrainz.artistTags(id(1));
    const old = new Date(Date.now() - MB_CACHE_MAX_AGE_MS - 60_000).toISOString();
    await db.from("mb_cache").update({ fetched_at: old }).not("request_hash", "is", null);

    const again = await musicbrainz.artistTags(id(1));

    expect(again).toMatchObject({ outcome: "ok", cached: false });
    expect(calls).toHaveLength(2);
  });

  it("drops a cached row that is not a tag list, and asks again", async () => {
    const { musicbrainz, calls } = inProcess(db, () => OK);
    await musicbrainz.artistTags(id(1));
    await db.from("mb_cache").update({ candidates: [{ mbid: id(1), score: 1, name: "x", aliases: [], credits: [] }] }).not("request_hash", "is", null);

    const again = await musicbrainz.artistTags(id(1));

    expect(again).toMatchObject({ outcome: "ok", cached: false });
    expect(calls).toHaveLength(2);
    const { data } = await db.from("mb_cache").select("candidates");
    expect(data?.[0]?.candidates).toEqual([{ name: "rock", count: 4, genre: true }]);
  });

  it("does not cache an answer it could not read", async () => {
    const { musicbrainz } = inProcess(db, () => ({ status: 200, body: { id: id(1), tags: "rock" } }));
    expect(await musicbrainz.artistTags(id(1))).toMatchObject({ outcome: "bad_shape" });
    const { data } = await db.from("mb_cache").select("*");
    expect(data).toEqual([]);
  });

  it("does not cache a failure", async () => {
    const { musicbrainz } = inProcess(db, () => ({ status: 503 }));
    expect(await musicbrainz.artistTags(id(1))).toEqual({ outcome: "unavailable", kind: "http_503" });
    const { data } = await db.from("mb_cache").select("*");
    expect(data).toEqual([]);
  });
});

describe("artistTags with refresh", () => {
  it("skips the cache, asks MusicBrainz, and replaces the cached answer", async () => {
    const { musicbrainz, calls } = inProcess(db, (_call, count) =>
      count === 1 ? OK : { status: 200, body: answer.artistTags({ id: id(1), name: "SYNTH", tags: [{ name: "jazz", count: 2 }] }) },
    );
    await musicbrainz.artistTags(id(1));

    const refreshed = await musicbrainz.artistTags(id(1), { refresh: true });

    expect(calls).toHaveLength(2);
    expect(refreshed).toEqual({ outcome: "ok", tags: [{ name: "jazz", count: 2, genre: false }], cached: false });
    expect(await musicbrainz.artistTags(id(1))).toEqual({ outcome: "ok", tags: [{ name: "jazz", count: 2, genre: false }], cached: true });
  });
});

describe("artistTags goes through the one queue", () => {
  it("sends requests no closer than the queue's interval, search and tag lookups alike", async () => {
    const { musicbrainz, calls } = inProcess(db, (call) =>
      call.path.endsWith("/artist") ? { status: 200, body: answer.empty("artists") } : OK,
    );

    await musicbrainz.search("artist", 'artist:"SYNTH Artist"', () => []);
    await musicbrainz.artistTags(id(1));
    await musicbrainz.artistTags(id(2));

    expect(calls).toHaveLength(3);
    const gaps = calls.slice(1).map((call, index) => call.at - (calls[index]?.at ?? 0));
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(1000);
    expect(musicbrainz.requests).toBe(3);
  });

  it("answers many concurrent lookups one at a time", async () => {
    const { musicbrainz, calls } = inProcess(db, () => OK);
    await Promise.all([1, 2, 3, 4].map((n) => musicbrainz.artistTags(id(n))));
    const gaps = calls.slice(1).map((call, index) => call.at - (calls[index]?.at ?? 0));
    expect(gaps).toHaveLength(3);
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(1000);
  });

  it("runs the before-attempt hook before every try", async () => {
    let hooks = 0;
    const { musicbrainz } = inProcess(db, () => ({ status: 503 }), { beforeAttempt: async () => void (hooks += 1) });
    await musicbrainz.artistTags(id(1));
    expect(hooks).toBe(MB_MAX_ATTEMPTS);
  });
});

describe("artistTags failures", () => {
  it("tries MB_MAX_ATTEMPTS times on a 503, waiting the growing backoff, then reports it as unavailable", async () => {
    const { musicbrainz, calls } = inProcess(db, () => ({ status: 503 }));

    const result = await musicbrainz.artistTags(id(1));

    expect(result).toEqual({ outcome: "unavailable", kind: "http_503" });
    expect(calls).toHaveLength(MB_MAX_ATTEMPTS);
    expect((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0)).toBeGreaterThanOrEqual(MB_BACKOFF_BASE_MS);
  });

  it("succeeds when a later try gets an answer", async () => {
    const { musicbrainz, calls } = inProcess(db, (_call, count) => (count === 1 ? { status: 503 } : OK));
    expect(await musicbrainz.artistTags(id(1))).toMatchObject({ outcome: "ok", cached: false });
    expect(calls).toHaveLength(2);
  });

  it("names a network failure with a fixed word, never its text", async () => {
    const { musicbrainz } = inProcess(db, () => ({ fail: networkError("ECONNREFUSED", "connect ECONNREFUSED 10.1.2.3:443") }));
    expect(await musicbrainz.artistTags(id(1))).toEqual({ outcome: "unavailable", kind: "connection_refused" });
  });

  it("reports a 404 as rejected, after one try", async () => {
    const { musicbrainz, calls } = inProcess(db, () => ({ status: 404 }));
    expect(await musicbrainz.artistTags(id(1))).toEqual({ outcome: "rejected", status: 404 });
    expect(calls).toHaveLength(1);
  });

  it.each([401, 403])("stops with a UserError on a %s", async (status) => {
    const { musicbrainz } = inProcess(db, () => ({ status }));
    await expect(musicbrainz.artistTags(id(1))).rejects.toThrow(UserError);
  });

  it("reports an answer that is not JSON, one in the wrong shape, one that is too large, and an unexpected status as an answer it cannot read, never as a stop", async () => {
    expect(await inProcess(db, () => ({ status: 200, text: "<html>" })).musicbrainz.artistTags(id(1))).toEqual({ outcome: "bad_shape", kind: "bad_shape" });
    expect(await inProcess(db, () => ({ status: 200, body: [] })).musicbrainz.artistTags(id(1))).toEqual({ outcome: "bad_shape", kind: "bad_shape" });
    expect(await inProcess(db, () => ({ status: 200, body: { error: "Not Found" } })).musicbrainz.artistTags(id(1))).toEqual({ outcome: "bad_shape", kind: "bad_shape" });
    expect(await inProcess(db, () => ({ status: 200, text: "x".repeat(MB_MAX_RESPONSE_BYTES + 1) })).musicbrainz.artistTags(id(1))).toEqual({
      outcome: "bad_shape",
      kind: "too_large",
    });
    expect(await inProcess(db, () => ({ status: 302 })).musicbrainz.artistTags(id(1))).toEqual({ outcome: "rejected", status: 302 });
  });

  it("still stops a search on an answer it cannot read, as before", async () => {
    await expect(inProcess(db, () => ({ status: 200, text: "<html>" })).musicbrainz.search("artist", "x", () => [])).rejects.toThrow(UserError);
  });

  it("holds the whole queue for a Retry-After, so the next lookup waits too", async () => {
    const { musicbrainz, calls } = inProcess(db, (_call, count) => (count === 1 ? { status: 429, headers: { "retry-after": "20" } } : OK));
    await musicbrainz.artistTags(id(1));
    expect((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0)).toBeGreaterThanOrEqual(20_000);
  });
});
