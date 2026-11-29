-- Genre and style tags for every artist.
--
-- tags: one row per tag name. A name is stored normalized: lower case, trimmed, with runs of spaces
-- collapsed. The ingest tool normalizes before it writes. The database refuses the plain mistakes
-- (empty, a space at either end, two spaces in a row, over 100 characters). It does not compare with
-- lower(), because Postgres and JavaScript can disagree on the case of a few characters.
--
-- artist_tags: one row for each artist, tag and source. `artist_id` is an items row of kind artist.
-- `source` is where the tag came from. Only musicbrainz is written today. `lastfm` is allowed now, so
-- adding Last.fm later needs no migration. `vote_count` is the source's own count of how many people
-- gave the tag. `is_genre` is true when the source lists the tag as a genre and not only a free tag.
-- `fetched_at` is when this row was last confirmed by a fetch.
--
-- artist_tag_fetches: one row for each artist and source, saying whether the last fetch worked.
-- An artist with no tags at all still has a row here, so it is not asked for again until it is due.
--   ok      `fetched_at` is the time of the fetch. The artist is due again 90 days later (the code sets that age).
--   failed  `failure_kind` is one plain word (http_503, timeout, ...), never a message or an address.
--           `failures` counts the failures in a row. `fetched_at` keeps the time of the last good fetch,
--           or stays null when there never was one, so a failed refetch loses no tags.
--           A failed row is due on the next run.
--
-- artist_id and kind form the pair the items table can be pointed at, so a track or an album can never hold tags.
-- Deleting an item, or a tag, deletes the rows that name it.
-- Same rule as every table: row-level security on and forced, nothing for the browser roles.

create table public.tags (
  id         bigint generated always as identity primary key,
  name       text        not null unique check (
               length(name) between 1 and 100
               and name = btrim(name)
               and position('  ' in name) = 0
             ),
  created_at timestamptz not null default now()
);

create table public.artist_tags (
  artist_id  bigint      not null,
  kind       text        not null default 'artist' check (kind = 'artist'),
  tag_id     bigint      not null references public.tags (id) on delete cascade,
  source     text        not null check (source in ('musicbrainz', 'lastfm')),
  vote_count integer     not null check (vote_count >= 0),
  is_genre   boolean     not null default false,
  fetched_at timestamptz not null default now(),
  primary key (artist_id, tag_id, source),
  foreign key (artist_id, kind) references public.items (id, kind) on delete cascade
);
create index artist_tags_tag_id_idx on public.artist_tags (tag_id);

create table public.artist_tag_fetches (
  artist_id       bigint      not null,
  kind            text        not null default 'artist' check (kind = 'artist'),
  source          text        not null check (source in ('musicbrainz', 'lastfm')),
  outcome         text        not null check (outcome in ('ok', 'failed')),
  fetched_at      timestamptz,
  last_attempt_at timestamptz not null default now(),
  failures        integer     not null default 0 check (failures >= 0),
  failure_kind    text        check (failure_kind ~ '^[a-z0-9_]{1,64}$'),
  primary key (artist_id, source),
  foreign key (artist_id, kind) references public.items (id, kind) on delete cascade,
  check (
    (outcome = 'ok' and fetched_at is not null and failure_kind is null)
    or (outcome = 'failed' and failure_kind is not null)
  )
);

alter table public.tags enable row level security;
alter table public.tags force row level security;
alter table public.artist_tags enable row level security;
alter table public.artist_tags force row level security;
alter table public.artist_tag_fetches enable row level security;
alter table public.artist_tag_fetches force row level security;
revoke all on public.tags from anon, authenticated, public;
revoke all on public.artist_tags from anon, authenticated, public;
revoke all on public.artist_tag_fetches from anon, authenticated, public;
revoke all on sequence public.tags_id_seq from anon, authenticated, public;
