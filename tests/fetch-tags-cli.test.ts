import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock } from "../src/job-lock.ts";
import { MB_MIN_INTERVAL_MS, RESOLVE_LOCK_NAME, RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE } from "../src/settings.ts";
import { counts, runFetchTags, type CliResult } from "./support/cli.ts";
import { addArtists, clearTables, id } from "./support/data.ts";
import { adminClient, localStack } from "./support/env.ts";
import { answer, startFakeMb, type FakeMb, type Reply, type Seen } from "./support/fake-mb.ts";
import { USER_AGENT } from "./support/inproc.ts";

/**
 * The real command, run as a person runs it, against the local database and a fake MusicBrainz server.
 * What is stored, and when, is tested faster, in this process, in fetch-tags.test.ts.
 */
const db = adminClient();

let servers: FakeMb[] = [];
async function fake(respond: (request: Seen, count: number) => Reply): Promise<FakeMb> {
  const server = await startFakeMb(respond);
  servers.push(server);
  return server;
}

const A = { name: "SYNTH Artist A", mbid: id(11) };
const B = { name: "SYNTH Artist B", mbid: id(12) };
const C = { name: "SYNTH Artist C", mbid: id(13) };
const TAGS = [{ name: "Synthetic Rock", count: 4 }];

const good: (request: Seen) => Reply = (request) => ({
  status: 200,
  body: answer.artistTags({ id: request.path.split("/").at(-1) ?? "", name: "SYNTH", tags: TAGS, genres: [] }),
});

function fetchTags(server: FakeMb, env: Record<string, string | undefined> = {}, args: string[] = []): Promise<CliResult> {
  return runFetchTags({ MB_USER_AGENT: USER_AGENT, MB_API_BASE: server.base, ...env }, args);
}

async function lockedUntil(): Promise<string | null | undefined> {
  const { data } = await db.from("job_locks").select("locked_until").eq("name", RESOLVE_LOCK_NAME).maybeSingle();
  return data === null ? undefined : (data as { locked_until: string | null }).locked_until;
}

beforeEach(async () => {
  await clearTables(db);
});

afterEach(async () => {
  await Promise.all(servers.map((server) => server.close()));
  servers = [];
});

describe("fetch-tags", () => {
  it("stores the tags of every resolved artist, prints counts only, and exits 0", async () => {
    await addArtists(db, [A, B]);
    const server = await fake(good);

    const result = await fetchTags(server);

    expect(result.status, result.output).toBe(0);
    expect(counts(result.stdout)).toMatchObject({ artists: 2, fresh: 0, due: 2, fetched: 2, failed: 0, remaining: 0, tags_stored: 2, requests: 2, cache_hits: 0 });
    const { data } = await db.from("tags").select("name");
    expect(data).toEqual([{ name: "synthetic rock" }]);
    // No tag, artist name or MusicBrainz ID is ever printed.
    for (const secret of ["synthetic rock", "SYNTH Artist", A.mbid, B.mbid]) expect(result.output.toLowerCase()).not.toContain(secret.toLowerCase());
  });

  it("asks each artist's own page with the User-Agent and inc=tags+genres, and never sends a key to MusicBrainz", async () => {
    await addArtists(db, [A]);
    const server = await fake(good);

    await fetchTags(server);

    expect(server.seen).toHaveLength(1);
    expect(server.seen[0]?.path).toBe(`/ws/2/artist/${A.mbid}`);
    // The server decodes the plus sign in the query to a space, which MusicBrainz reads as the same separator.
    expect(server.seen[0]?.params.get("inc")).toBe("tags genres");
    expect(server.seen[0]?.params.get("fmt")).toBe("json");
    expect(server.seen[0]?.userAgent).toBe(USER_AGENT);
  });

  it("a repeat run sends nothing to MusicBrainz and says so", async () => {
    await addArtists(db, [A, B]);
    const server = await fake(good);
    await fetchTags(server);
    const sent = server.seen.length;

    const again = await fetchTags(server);

    expect(again.status, again.output).toBe(0);
    expect(server.seen).toHaveLength(sent);
    expect(counts(again.stdout)).toMatchObject({ fresh: 2, due: 0, fetched: 0, requests: 0 });
  });

  it("never sends more than one request a second, measured at the server", async () => {
    await addArtists(db, [A, B, C]);
    const server = await fake(good);

    const result = await fetchTags(server);

    expect(result.status, result.output).toBe(0);
    expect(server.seen).toHaveLength(3);
    for (const gap of server.gaps()) expect(gap).toBeGreaterThanOrEqual(MB_MIN_INTERVAL_MS);
  });

  it("exits 1 when MusicBrainz was unavailable for an artist, says so, and the next run retries it and exits 0", async () => {
    await addArtists(db, [A, B]);
    const down = await fake((request) => (request.path.endsWith(A.mbid) ? { status: 503, headers: { "retry-after": "0" } } : good(request)));

    const first = await fetchTags(down);

    expect(first.status).toBe(1);
    expect(counts(first.stdout)).toMatchObject({ fetched: 1, failed: 1, refused: 0 });
    expect(first.stderr).toMatch(/1 artists failed to fetch because MusicBrainz was unavailable/);
    expect(await lockedUntil()).toBeNull();

    const up = await fake(good);
    const second = await fetchTags(up);

    expect(second.status, second.output).toBe(0);
    expect(counts(second.stdout)).toMatchObject({ due: 1, fetched: 1, failed: 0, fresh: 1 });
    expect(up.seen).toHaveLength(1);
    expect(up.seen[0]?.path).toBe(`/ws/2/artist/${A.mbid}`);
  }, 120_000);

  it("exits 0 when MusicBrainz refused an artist, says so, and leaves that artist waiting on the next run", async () => {
    await addArtists(db, [A, B]);
    const refusing = await fake((request) => (request.path.endsWith(A.mbid) ? { status: 404 } : good(request)));

    const first = await fetchTags(refusing);

    expect(first.status, first.output).toBe(0);
    expect(counts(first.stdout)).toMatchObject({ fetched: 1, failed: 1, refused: 1 });
    expect(first.stderr).toMatch(/1 artists were refused/);

    const second = await fetchTags(refusing);

    expect(second.status, second.output).toBe(0);
    expect(counts(second.stdout)).toMatchObject({ fresh: 1, waiting: 1, due: 0, requests: 0 });
    expect(refusing.seen).toHaveLength(2);
  });

  it("stops after enough failures in a row, prints the partial counts on stderr, and frees the lock", async () => {
    const specs = Array.from({ length: RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE + 1 }, (_, n) => ({ name: `SYNTH Artist ${n}`, mbid: id(100 + n) }));
    await addArtists(db, specs);
    const server = await fake(() => ({ status: 503, headers: { "retry-after": "0" } }));

    const result = await fetchTags(server);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/partial: true/);
    expect(result.stderr).toMatch(/MusicBrainz was unavailable: http_503/);
    expect(await lockedUntil()).toBeNull();
  }, 120_000);

  it("--limit fetches that many and reports the rest as remaining, exit 0", async () => {
    await addArtists(db, [A, B, C]);
    const server = await fake(good);

    const result = await fetchTags(server, {}, ["--limit", "1"]);

    expect(result.status, result.output).toBe(0);
    expect(counts(result.stdout)).toMatchObject({ due: 3, fetched: 1, remaining: 2 });
    expect(result.stderr).toMatch(/2 artists remain/);
  });

  it("exits 3, and changes nothing, while another run holds the lock", async () => {
    await addArtists(db, [A]);
    await acquireLock(db, RESOLVE_LOCK_NAME, 600_000);
    const server = await fake(good);

    const result = await fetchTags(server);

    expect(result.status).toBe(3);
    expect(server.seen).toHaveLength(0);
    expect((await db.from("artist_tag_fetches").select("*")).data).toEqual([]);
  });

  it("frees the lock at the end of a good run", async () => {
    await addArtists(db, [A]);
    const server = await fake(good);
    await fetchTags(server);
    expect(await lockedUntil()).toBeNull();
  });

  it("exits 1 with a plain message on a 403, and records nothing", async () => {
    const [a] = await addArtists(db, [A]);
    const server = await fake(() => ({ status: 403 }));

    const result = await fetchTags(server);

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/refused a request/);
    expect((await db.from("artist_tag_fetches").select("*").eq("artist_id", a!.id)).data).toEqual([]);
  });

  it("exits 2 without MB_USER_AGENT, with a bad MB_API_BASE, and with a bad argument, and sends nothing", async () => {
    await addArtists(db, [A]);
    const server = await fake(good);

    const noAgent = await fetchTags(server, { MB_USER_AGENT: undefined });
    const badBase = await fetchTags(server, { MB_API_BASE: "http://musicbrainz.example.invalid/ws/2" });
    const noKey = await fetchTags(server, { SUPABASE_SECRET_KEY: "" });
    const badLimit = await fetchTags(server, {}, ["--limit", "0"]);
    const unknown = await fetchTags(server, {}, ["--retry-failed"]);

    for (const result of [noAgent, badBase, noKey, badLimit, unknown]) expect(result.status, result.output).toBe(2);
    expect(noAgent.stderr).toMatch(/MB_USER_AGENT/);
    expect(badLimit.stderr).toMatch(/--limit/);
    expect(server.seen).toHaveLength(0);
  });

  it("never prints the database key", async () => {
    await addArtists(db, [A]);
    const server = await fake(good);
    const result = await fetchTags(server);
    expect(result.output.includes(localStack().key)).toBe(false);
  });
});
