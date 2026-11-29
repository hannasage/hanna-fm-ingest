-- Tightens the tags tables from 20261124000000_tags.sql. Nothing is dropped or renamed.
--
-- tags.name: the ingest tool turns every run of white space into one plain space. The first check refused only plain
-- spaces at the ends and two in a row. The new one also refuses a tab, a new line, a no-break space and the other
-- Unicode spaces, anywhere in the name, so a name that was not normalized cannot be stored.
--
-- artist_tag_fetches: a good fetch holds no failures, and a failed one holds at least one. Rows that break the rule
-- are corrected first, so the new check can be added.

alter table public.tags drop constraint tags_name_check;
alter table public.tags add constraint tags_name_check check (
  length(name) between 1 and 100
  and name = btrim(name)
  and position('  ' in name) = 0
  and name !~ '[\t\n\r\f\v   -     　﻿]'
);

update public.artist_tag_fetches set failures = 0 where outcome = 'ok' and failures <> 0;
update public.artist_tag_fetches set failures = 1 where outcome = 'failed' and failures < 1;

alter table public.artist_tag_fetches drop constraint artist_tag_fetches_check;
alter table public.artist_tag_fetches add constraint artist_tag_fetches_check check (
  (outcome = 'ok' and fetched_at is not null and failure_kind is null and failures = 0)
  or (outcome = 'failed' and failure_kind is not null and failures >= 1)
);
