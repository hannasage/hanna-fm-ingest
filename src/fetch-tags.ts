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
 * Every count is of artists that hold a MusicBrainz ID, except the last three.
 * `artists` is `fresh` plus `due`. Each due artist lands in exactly one of fetched, failed or remaining.
 */
export type TagCounts = {
  /** Artists that hold a MusicBrainz ID. */
  artists: number;
  /** Artists fetched within the last 90 days, so not asked for. */
  fresh: number;
  /** Artists never fetched, whose last fetch failed, or whose last good fetch is over 90 days old. */
  due: number;
  /** Due artists whose tags were stored this run. An artist with no tags counts: its record is stored. */
  fetched: number;
  /** Due artists whose fetch failed this run. Each is recorded and tried again next run. */
  failed: number;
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
  return { artists: 0, fresh: 0, due: 0, fetched: 0, failed: 0, remaining: 0, tags_stored: 0, requests: 0, cache_hits: 0 };
}

/** Counts only. No artist, tag or ID and no response text ever goes in this report. */
export function formatTagReport(counts: TagCounts, options: { partial?: boolean } = {}): string {
  return [
    `artists: ${counts.artists}`,
    `fresh: ${counts.fresh}`,
    `due: ${counts.due}`,
    `fetched: ${counts.fetched}`,
    `failed: ${counts.failed}`,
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

/** An artist is due when it was never fetched, its last fetch failed, or its last good fetch is over TAGS_MAX_AGE_MS old. */
function isDue(state: FetchState | undefined, nowMs: number): boolean {
  if (state === undefined || state.outcome === "failed" || state.fetched_at === null) return true;
  return nowMs - new Date(state.fetched_at).getTime() > TAGS_MAX_AGE_MS;
}

/**
 * Fetches the genre and style tags of every artist that resolved to a MusicBrainz ID, and stores them.
 * Every request goes through the one MusicBrainz client, so it keeps the one queue (one request a second), the cache and
 * the retries that `resolve-items` uses. Callers hold the same lock as `resolve-items`, so the two never run at once.
 *
 * An artist is fetched once, and again when its last good fetch is over 90 days old. A failed fetch is recorded, with a
 * fixed word for its kind, and the artist is due again on the next run: nothing is dropped, and a failed refetch keeps
 * the tags already stored. Artists never tried come first, then the ones whose last attempt is oldest, so an artist
 * that always fails cannot keep the others from being reached.
 *
 * The run stops, with a UserError, on a 401 or 403, a lost lock, an answer in the wrong shape, and after
 * RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE artists in a row that MusicBrainz could not answer, or
 * RESOLVE_MAX_CONSECUTIVE_REFUSED that it refused. The counts are filled in as the run goes, so they are true when it stops.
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
  const due = targets.filter((target) => isDue(states.get(target.id), nowMs));
  const attempted = (target: TagTarget): string => states.get(target.id)?.last_attempt_at ?? "";
  // An empty string sorts before any time, so the artists never tried come first.
  due.sort((a, b) => (attempted(a) < attempted(b) ? -1 : attempted(a) > attempted(b) ? 1 : a.id - b.id));

  counts.artists = targets.length;
  counts.due = due.length;
  counts.fresh = targets.length - due.length;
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

      const result = await musicbrainz.artistTags(target.mbid);
      const at = new Date().toISOString();

      if (result.outcome === "unavailable") {
        await recordTagFailure(client, target.id, TAG_SOURCE, result.kind, states.get(target.id), at);
        counts.failed += 1;
        unavailableInARow += 1;
        if (!kinds.has(result.kind)) {
          kinds.add(result.kind);
          options.onUnavailableKind?.(result.kind);
        }
        if (unavailableInARow >= RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE) {
          throw new UserError(
            `MusicBrainz could not answer ${unavailableInARow} lookups in a row, so the run stopped. Tags already stored are kept. Run the command again later.`,
          );
        }
      } else if (result.outcome === "rejected") {
        // A refusal of this artist (a 404, say) is its own problem, but many in a row mean the address or the request is wrong.
        await recordTagFailure(client, target.id, TAG_SOURCE, `http_${result.status}`, states.get(target.id), at);
        counts.failed += 1;
        unavailableInARow = 0;
        refusedInARow += 1;
        if (refusedInARow >= RESOLVE_MAX_CONSECUTIVE_REFUSED) {
          throw new UserError(
            `MusicBrainz refused ${refusedInARow} lookups in a row, so the run stopped. Check MB_API_BASE and MB_USER_AGENT. Tags already stored are kept.`,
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
