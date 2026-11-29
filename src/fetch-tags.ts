import type { SupabaseClient } from "@supabase/supabase-js";
import { UserError } from "./files.ts";
import type { MusicBrainz } from "./musicbrainz.ts";
import {
  RESOLVE_MAX_CONSECUTIVE_REFUSED,
  RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE,
  RESOLVE_PROGRESS_EVERY,
  TAG_SOURCE,
  TAGS_MAX_AGE_MS,
} from "./settings.ts";
import { loadFetchStates, loadTagTargets, recordTagFailure, storeTags, type FetchState, type TagTarget } from "./tag-store.ts";

/**
 * Every count is of artists, except the last three.
 * `artists` is `fresh` plus `waiting` plus `due`. Each due artist lands in exactly one of fetched, failed or remaining.
 */
export type TagCounts = {
  /** Artists that hold a MusicBrainz ID. */
  artists: number;
  /** Artists with a good fetch within the last 90 days, so not asked for. */
  fresh: number;
  /** Artists whose last fetch was refused or unreadable and whose wait (2 days, doubling, at most 90) is not over. */
  waiting: number;
  /** Artists never fetched, whose last fetch failed and whose wait is over, or whose last good fetch is over 90 days old. */
  due: number;
  /** Due artists whose tags were stored this run. An artist with no tags counts: its record is stored. */
  fetched: number;
  /** Due artists whose fetch failed this run. Each is recorded. */
  failed: number;
  /** Of `failed`, the artists MusicBrainz refused (a 4xx) or answered in a shape this command cannot read. They wait before the next try, and do not make the command exit 1. */
  refused: number;
  /** Due artists this run did not reach: the run stopped, or reached its --limit. */
  remaining: number;
  /** Tags written, over all artists fetched this run. */
  tags_stored: number;
  /** Requests sent to MusicBrainz, retries included. */
  requests: number;
  /** Lookups answered from the cache. */
  cache_hits: number;
};

export function emptyTagCounts(): TagCounts {
  return { artists: 0, fresh: 0, waiting: 0, due: 0, fetched: 0, failed: 0, refused: 0, remaining: 0, tags_stored: 0, requests: 0, cache_hits: 0 };
}

/** Counts only. No artist, tag or ID and no response text ever goes in this report. */
export function formatTagReport(counts: TagCounts, options: { partial?: boolean } = {}): string {
  return [
    `artists: ${counts.artists}`,
    `fresh: ${counts.fresh}`,
    `waiting: ${counts.waiting}`,
    `due: ${counts.due}`,
    `fetched: ${counts.fetched}`,
    `failed: ${counts.failed}`,
    `refused: ${counts.refused}`,
    `remaining: ${counts.remaining}`,
    `tags_stored: ${counts.tags_stored}`,
    `requests: ${counts.requests}`,
    `cache_hits: ${counts.cache_hits}`,
    ...(options.partial ? ["partial: true"] : []),
    "",
  ].join("\n");
}

export type FetchTagsOptions = {
  /** Fetch at most this many artists. The rest stay due and are counted as remaining. */
  limit?: number;
  /** Gets a progress line, with counts only, after every RESOLVE_PROGRESS_EVERY artists. */
  progress?: (line: string) => void;
  /** Gets each failure kind (http_503, dns, ...) the first time it is seen in the run, and never again. */
  onUnavailableKind?: (kind: string) => void;
  /** Runs before each artist. The command uses it to refresh its lock, and it throws when the lock is lost. (The client also refreshes it before every request.) */
  heartbeat?: () => Promise<void>;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A failure kind that is the artist's own problem, not MusicBrainz's: a refusal (any status below 500 except 200 and 429:
 * 1xx, 2xx other than 200, 3xx, 4xx. A 429 is a busy server, and a 5xx is retried and ends as a failure of MusicBrainz)
 * or an answer that cannot be read. This matches what `MusicBrainz.artistTags` reports as `rejected`. Trying again at once changes nothing, so these wait.
 */
export function isRefusal(kind: string | null): boolean {
  if (kind === null) return false;
  if (kind === "bad_shape" || kind === "too_large") return true;
  const match = /^http_([1-4]\d\d)$/.exec(kind);
  return match !== null && match[1] !== "429";
}

/** How long a refused artist waits after its `failures`th failure: 2 days, doubling, never more than TAGS_MAX_AGE_MS. */
export function refusalWaitMs(failures: number): number {
  return Math.min(2 ** Math.min(failures, 30) * DAY_MS, TAGS_MAX_AGE_MS);
}

type Standing = "fresh" | "waiting" | "due";

/**
 * Where an artist stands. Never fetched: due. A good fetch: fresh until it is over TAGS_MAX_AGE_MS old. A failed fetch:
 * due on the next run when MusicBrainz was at fault (it may be back), and after a wait that doubles with each failure
 * when the artist was refused or its answer could not be read.
 */
function standing(state: FetchState | undefined, nowMs: number): Standing {
  if (state === undefined) return "due";
  if (state.outcome === "failed") {
    if (!isRefusal(state.failure_kind)) return "due";
    return nowMs - new Date(state.last_attempt_at).getTime() >= refusalWaitMs(state.failures) ? "due" : "waiting";
  }
  if (state.fetched_at === null) return "due";
  return nowMs - new Date(state.fetched_at).getTime() > TAGS_MAX_AGE_MS ? "due" : "fresh";
}

/**
 * Fetches the genre and style tags of every artist that resolved to a MusicBrainz ID, and stores them.
 * Every request goes through the one MusicBrainz client, so it keeps the one queue (one request a second), the cache and
 * the retries that `resolve-items` uses. Callers hold the same lock as `resolve-items`, so the two never run at once.
 *
 * An artist is fetched once, and again when its last good fetch is over 90 days old. A failed fetch is recorded, with a
 * fixed word for its kind: nothing is dropped, and a failed refetch keeps the tags already stored. When MusicBrainz was
 * at fault (busy, down, no answer) the artist is due again on the next run. When it refused the artist or sent an answer
 * that cannot be read, the artist waits 2 days, doubling with each failure up to 90, so one bad artist is not asked for on
 * every run. The cache is written but never read for tags, so no old answer can be stamped as new. Artists never tried come first,
 * then the ones whose last attempt is oldest.
 *
 * The run stops, with a UserError, on a 401 or 403, a lost lock, and after RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE artists in
 * a row that MusicBrainz could not answer, or RESOLVE_MAX_CONSECUTIVE_REFUSED that it refused or answered unreadably.
 * The two kinds reset each other, so only an unbroken run of one kind stops it. The counts are filled in as the run goes,
 * so they are true when it stops.
 */
export async function fetchArtistTags(
  client: SupabaseClient,
  musicbrainz: MusicBrainz,
  counts: TagCounts = emptyTagCounts(),
  options: FetchTagsOptions = {},
): Promise<TagCounts> {
  const targets = await loadTagTargets(client);
  const states = await loadFetchStates(client, TAG_SOURCE);

  const nowMs = Date.now();
  const stands = new Map(targets.map((target) => [target.id, standing(states.get(target.id), nowMs)]));
  const due = targets.filter((target) => stands.get(target.id) === "due");
  const attempted = (target: TagTarget): string => states.get(target.id)?.last_attempt_at ?? "";
  // An empty string sorts before any time, so the artists never tried come first.
  due.sort((a, b) => (attempted(a) < attempted(b) ? -1 : attempted(a) > attempted(b) ? 1 : a.id - b.id));

  counts.artists = targets.length;
  counts.due = due.length;
  counts.fresh = targets.filter((target) => stands.get(target.id) === "fresh").length;
  counts.waiting = targets.length - due.length - counts.fresh;
  const planned = options.limit === undefined ? due.length : Math.min(due.length, options.limit);

  const kinds = new Set<string>();
  let processed = 0;
  let unavailableInARow = 0;
  let refusedInARow = 0;

  try {
    for (const target of due) {
      if (processed >= planned) break;
      processed += 1;
      await options.heartbeat?.();

      const result = // The cache is never read: a cached answer may be older than the stamp this fetch would give it, as after a stop
      // between the cache write and the tag write. It is still written, so the answer is kept.
      await musicbrainz.artistTags(target.mbid, { refresh: true });
      const at = new Date().toISOString();

      if (result.outcome === "unavailable") {
        await recordTagFailure(client, target.id, TAG_SOURCE, result.kind, states.get(target.id), at);
        counts.failed += 1;
        // Two kinds of failure take turns without either running on in a row, so each resets the other.
        unavailableInARow += 1;
        refusedInARow = 0;
        if (!kinds.has(result.kind)) {
          kinds.add(result.kind);
          options.onUnavailableKind?.(result.kind);
        }
        if (unavailableInARow >= RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE) {
          throw new UserError(
            `MusicBrainz could not answer ${unavailableInARow} lookups in a row, so the run stopped. Tags already stored are kept. Run the command again later.`,
          );
        }
      } else if (result.outcome === "rejected" || result.outcome === "bad_shape") {
        // A refusal of this artist (a 404, say), or an answer that cannot be read, is its own problem: it is recorded and
        // the artist waits. But many in a row mean the address or the request is wrong, so the run stops.
        const kind = result.outcome === "rejected" ? `http_${result.status}` : result.kind;
        await recordTagFailure(client, target.id, TAG_SOURCE, kind, states.get(target.id), at);
        counts.failed += 1;
        counts.refused += 1;
        unavailableInARow = 0;
        refusedInARow += 1;
        if (refusedInARow >= RESOLVE_MAX_CONSECUTIVE_REFUSED) {
          throw new UserError(
            `MusicBrainz refused or sent an unreadable answer for ${refusedInARow} lookups in a row, so the run stopped. Check MB_API_BASE and MB_USER_AGENT. Tags already stored are kept.`,
          );
        }
      } else {
        // A fresh answer means MusicBrainz is up and is not refusing. An answer from the cache says nothing about MusicBrainz.
        if (!result.cached) {
          unavailableInARow = 0;
          refusedInARow = 0;
        }
        counts.tags_stored += await storeTags(client, target.id, TAG_SOURCE, result.tags, at);
        counts.fetched += 1;
      }

      if (processed % RESOLVE_PROGRESS_EVERY === 0) options.progress?.(`progress: ${processed} of ${planned} artists`);
    }
  } finally {
    counts.requests = musicbrainz.requests;
    counts.cache_hits = musicbrainz.cacheHits;
    counts.remaining = counts.due - counts.fetched - counts.failed;
  }
  return counts;
}
