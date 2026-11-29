-- Tightens the tags tables from 20261124000000_tags.sql. Nothing is dropped or renamed.
--
-- tags.name: the ingest tool turns every run of white space into one plain space. The first check refused only plain
-- spaces at the ends and two in a row. The new one also refuses a tab, a new line, a no-break space and the other
-- Unicode spaces, anywhere in the name, so a name that was not normalized cannot be stored.
-- A row that the new check would refuse is repaired first, so the migration cannot fail on old data: its white space is
-- made one plain space and its ends are trimmed. When another row already holds the repaired name (or an earlier repair
-- made it), the row is merged into that one: its artist links move over, a link the survivor already has is kept as it
-- is, and the row is deleted. A name that is nothing but white space is deleted, with its links.
--
-- artist_tag_fetches: a good fetch holds no failures, and a failed one holds at least one. Rows that break the rule
-- are corrected first, so the new check can be added.

do $repair$
declare
  untidy record;
  fixed  text;
  target bigint;
begin
  for untidy in
    select id, name from public.tags
     where name ~ '[\t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
        or name <> btrim(name)
        or position('  ' in name) > 0
     order by id
  loop
    fixed := btrim(regexp_replace(untidy.name, '[ \t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+', ' ', 'g'));
    if fixed = '' then
      delete from public.tags where id = untidy.id;
      continue;
    end if;
    select id into target from public.tags where name = fixed and id <> untidy.id;
    if target is null then
      update public.tags set name = fixed where id = untidy.id;
    else
      insert into public.artist_tags (artist_id, kind, tag_id, source, vote_count, is_genre, fetched_at)
        select artist_id, kind, target, source, vote_count, is_genre, fetched_at
          from public.artist_tags
         where tag_id = untidy.id
        on conflict (artist_id, tag_id, source) do nothing;
      delete from public.tags where id = untidy.id;
    end if;
  end loop;
end
$repair$;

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
