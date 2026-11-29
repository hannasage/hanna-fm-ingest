/** Named settings. Each has one home here, so a change is one edit. */

/** A play shorter than this many milliseconds is dropped as too_short. */
export const MIN_PLAY_MS = 30_000;

/** The largest export file the command will read: 500 MB. */
export const MAX_FILE_BYTES = 500 * 1024 * 1024;

/** How many plays go to the database in one request. */
export const BATCH_SIZE = 500;

/**
 * A poll play counts as one already stored when the same track has a stored end time within
 * this many seconds of it, either side (the edge counts). This is in addition to the table's
 * exact-match key. Ticket 7 measures the right window with real data.
 */
export const DEDUPE_WINDOW_SECONDS = 10;

/** How many plays one poll asks Spotify for. 50 is the most the endpoint gives. */
export const POLL_LIMIT = 50;

/** How long one Spotify request may take before the poll gives up. */
export const SPOTIFY_TIMEOUT_MS = 30_000;

/** Where Spotify's token and API calls go, unless a test points the poll elsewhere. */
export const DEFAULT_SPOTIFY_ACCOUNTS_BASE = "https://accounts.spotify.com";
export const DEFAULT_SPOTIFY_API_BASE = "https://api.spotify.com/v1";

/** The most pages one poll reads. A page holds up to POLL_LIMIT plays. Reaching this is a failure, not a quiet stop. */
export const POLL_MAX_PAGES = 20;

/** The most bytes the poll reads from one Spotify response: 1 MB. A larger one is refused. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

/** The most characters a track, artist or album name may hold. A longer one makes the item malformed. */
export const MAX_TEXT_CHARS = 500;

/** A play stamped more than this many seconds ahead of the clock is malformed. */
export const FUTURE_TOLERANCE_SECONDS = 60;

/**
 * A MusicBrainz match counts only when MusicBrainz's own score, 0 to 100, is at least this.
 * A lower score leaves the item unresolved. The score and the matched name are stored either way.
 */
export const MATCH_MIN_SCORE = 90;

/** Where MusicBrainz lookups go unless MB_API_BASE says otherwise (tests only). */
export const DEFAULT_MB_API_BASE = "https://musicbrainz.org/ws/2";

/**
 * The least time between one MusicBrainz request ending and the next one starting.
 * MusicBrainz allows one request a second, so this is the whole guarantee.
 */
export const MB_MIN_INTERVAL_MS = 1000;

/** Tries per lookup when MusicBrainz is busy or down (503, 429, other server errors, no answer). */
export const MB_MAX_ATTEMPTS = 3;

/** Wait after the first failed try. It doubles after each one. A Retry-After header can lengthen it. */
export const MB_BACKOFF_BASE_MS = 1000;

/**
 * The longest Retry-After wait the command accepts: 120 seconds. A longer one is cut to this.
 * The wait applies to the whole queue, so the next lookup waits too. The run refreshes its lock lease before every
 * try, and the lease (RESOLVE_LOCK_LEASE_MS) is far longer than this wait and a request together, so one item
 * can never outlive it.
 */
export const MB_RETRY_AFTER_MAX_MS = 120 * 1000;

/** How long one MusicBrainz request may take before it counts as no answer. */
export const MB_REQUEST_TIMEOUT_MS = 30_000;

/** Rows read from the database in one request. The API returns at most 1000 a request. */
export const PAGE_SIZE = 1000;

/** Hits asked of MusicBrainz for each search. More than one, so a second hit with the same score shows the match is not clear. */
export const MB_MATCH_FETCH_LIMIT = 5;

/** The most bytes read from one MusicBrainz answer: 1 MB. A larger answer stops the run. */
export const MB_MAX_RESPONSE_BYTES = 1024 * 1024;

/** A cached answer older than this, measured from its fetched_at, is fetched again: 90 days. */
export const MB_CACHE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** A name longer than this many characters is not searched: it is unresolved with reason name_too_long. */
export const MB_MAX_NAME_LENGTH = 200;

/** The run stops, with exit 1, after this many lookups in a row that MusicBrainz could not answer. */
export const RESOLVE_MAX_CONSECUTIVE_UNAVAILABLE = 5;

/**
 * The run stops, with exit 1, after this many lookups in a row that MusicBrainz refused (a 4xx other than 401 and 403).
 * One refused lookup is that item's problem. Many in a row mean the address or the request is wrong.
 */
export const RESOLVE_MAX_CONSECUTIVE_REFUSED = 5;

/** An item that has been left pending this many times is skipped, unless the run is given --retry-failed. */
export const RESOLVE_MAX_ATTEMPTS = 5;

/** A progress line goes to stderr after every this many items. */
export const RESOLVE_PROGRESS_EVERY = 25;

/** The name of the lock that keeps resolve-items to one run at a time. */
export const RESOLVE_LOCK_NAME = "resolve-items";

/** How long a run holds the lock before it must refresh it: 30 minutes. A run that dies frees it by running out. */
export const RESOLVE_LOCK_LEASE_MS = 30 * 60 * 1000;

/** A poll run record older than this many days is deleted at the end of a run. */
export const POLLER_RUNS_KEEP_DAYS = 90;

/**
 * The run that sees the Spotify login this many days old, or older, prints a warning.
 * The refresh token lasts about six months, so 150 days leaves a month to renew it.
 */
export const LOGIN_WARN_DAYS = 150;

/** The age, in days, at which the Spotify login is taken to expire. The warning names it. */
export const LOGIN_EXPIRY_DAYS = 180;

/**
 * When the runner's clock is more than this many milliseconds behind the newest run record, the delete of old
 * records is skipped: a clock that is wrong would put the cutoff in the wrong place. 5 minutes.
 */
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

/** How long the poll waits for the database when it records a run or deletes old records. A stuck call must not hold the run open. */
export const RECORD_TIMEOUT_MS = 10_000;

/** The keys `set-state` may write to the poller_state table. Add a key here to allow it. */
export const ALLOWED_STATE_KEYS = ["spotify_authorized_at"] as const;

/**
 * The address Spotify sends the browser back to after the login. The app owner registered exactly this address
 * in the Spotify app, and Spotify requires the one sent in the request to match it exactly: same scheme, host,
 * port, path, and no trailing slash. A loopback address must be the IP literal, because Spotify refuses `localhost`.
 * `SPOTIFY_LOGIN_PORT` may change the port, and then the address registered in the app must be changed to match.
 */
export const SPOTIFY_REDIRECT_URI = "http://127.0.0.1:8765/callback";

/** The lowest port `SPOTIFY_LOGIN_PORT` may name. Lower ports are reserved for the system. */
export const LOGIN_PORT_MIN = 1024;

/** How long `spotify-login` waits for the browser to come back: 5 minutes. */
export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

/** Random bytes in the `state` value that ties the callback to this run. 32 bytes is 256 bits. OAuth asks for unguessable. */
export const LOGIN_STATE_BYTES = 32;

/**
 * Random bytes behind the PKCE code verifier. 96 bytes written in base64url is exactly 128 characters, the most
 * Spotify's PKCE page allows (43 to 128, "the longer the better"), with no padding and no bias from a modulo.
 */
export const LOGIN_VERIFIER_BYTES = 96;

/**
 * The scopes `spotify-login` requests. Each name is on Spotify's Scopes page. The refresh token carries exactly
 * these, so a scope added here means logging in again. Request the least that works: only the poller's scope now.
 */
export const LOGIN_SCOPES = [
  // The poller: GET /me/player/recently-played.
  "user-read-recently-played",
] as const;

/**
 * Scopes that a later feature adds. NOT requested today, and the login never reads this list. It is here so the
 * names are checked against Spotify's Scopes page now and are ready when the feature is built.
 * To add one: move its name into LOGIN_SCOPES in the same change as the feature, then run `spotify-login` again
 * (that also restarts the six month clock) and store the new token as the SPOTIFY_REFRESH_TOKEN secret.
 */
export const LATER_LOGIN_SCOPES = [
  // A later Now playing strip: GET /me/player/currently-playing.
  "user-read-currently-playing",
  // A later playlist picker: the list of the person's private playlists.
  "playlist-read-private",
] as const;

/** Where a tag came from. Only MusicBrainz is fetched today. The table also allows `lastfm`, for later, with no migration. */
export const TAG_SOURCE = "musicbrainz";

/** An artist's tags are fetched again once the last good fetch is older than this: 90 days. A failed fetch is due on the next run. */
export const TAGS_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** The most tags kept for one artist, the ones with the most votes. MusicBrainz sends far fewer in practice. */
export const TAGS_MAX_PER_ARTIST = 100;

/** The most characters a tag name may hold, after it is normalized. A longer name is left out. The database refuses a longer one. */
export const TAG_MAX_LENGTH = 100;

/** The most artists fetched in one request to the database when tags are stored. */
export const TAGS_WRITE_BATCH = 200;

/** `propose-families` aims at about this many families. */
export const FAMILIES_DEFAULT_COUNT = 15;


/** A tag used by fewer artists than this takes no part in the proposal: it shares no artist with another tag, so it says nothing about grouping. */
export const FAMILIES_MIN_TAG_ARTISTS = 2;

/**
 * A tag can start a family only when its overlap with every family already started is under this. The overlap is
 * the share of artists the two tags have together that have both (Jaccard, 0 to 1). It keeps two near-copies, such as
 * a genre and its biggest sub-genre, from starting two families.
 */
export const FAMILIES_ANCHOR_MAX_OVERLAP = 0.2;

/** The file `propose-families` writes unless `--out` says otherwise. It is a draft: copy it to `config/genre-families.json` in the site repository. */
export const FAMILIES_DEFAULT_OUT = "genre-families.draft.json";

/**
 * A family with fewer tags than this is merged into the family it shares the most artists with, or dropped when it shares
 * none. It is not applied when every family is that small, so a small library still gets families.
 */
export const FAMILIES_MIN_FAMILY_TAGS = 3;

/**
 * The page backgrounds of the site, light and dark: `--bg` in the site repository's `src/app/globals.css`. A family color
 * must reach FAMILIES_MIN_CONTRAST against both. The site owns the values and this is a copy, so a test compares it with
 * a site clone when HANNA_FM_PATH is set.
 */
export const PAGE_BACKGROUNDS = { light: "#e9ecec", dark: "#0f1213" } as const;

/** The map's selected-dot orange, light and dark: `--signal` in the same stylesheet. A family color keeps clear of its hue. */
export const SELECTED_DOT_COLORS = ["#b4380a", "#ff8a4c"] as const;

/** The least contrast a family color must have against each page background: 3:1, the WCAG 2 figure for graphics. */
export const FAMILIES_MIN_CONTRAST = 3;

/**
 * Every two family colors keep at least this distance apart (CIE76, see `colorDistance`). The check of a written file
 * refuses a pair closer than this.
 */
export const FAMILIES_MIN_COLOR_DISTANCE = 15;

/**
 * The palette is built with a margin: a color joins it only when it is at least this far from every color already in it.
 * The margin keeps rounding to a hex code, and a hand edit of a few steps, from crossing FAMILIES_MIN_COLOR_DISTANCE.
 */
export const FAMILIES_PALETTE_DISTANCE = 18;

/**
 * The relative luminances a placeholder color may have. The light page has 0.83 and the dark 0.006, so 0.14 to 0.21 gives
 * between 3.4:1 and 4.6:1 on each, over the 3:1 line. Three levels, with the saturations and hues below, make the
 * candidates the palette is picked from.
 */
export const FAMILIES_COLOR_LUMINANCES = [0.17, 0.14, 0.21] as const;

/** The saturations of the candidates. */
export const FAMILIES_COLOR_SATURATIONS = [0.62, 0.9, 0.38] as const;

/** The candidate hues are this many degrees apart. */
export const FAMILIES_HUE_STEP = 15;

/** A placeholder hue within this many degrees of the selected-dot orange is skipped. */
export const FAMILIES_ORANGE_CLEARANCE = 28;
