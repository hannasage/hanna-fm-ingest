-- Writes the tags.name check again with every white space character as an escape.
--
-- 20261124010000_tags_hardening.sql holds the characters themselves inside the pattern. They are invisible in most
-- viewers, so a reader could not see what the rule refuses. The rule is the same here: the name is 1 to 100 characters,
-- has no plain space at either end, no two plain spaces in a row, and none of these white space characters anywhere:
-- tab, new line, carriage return, form feed, vertical tab, U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F,
-- U+205F, U+3000 and U+FEFF. The check is dropped only if it is there, so the file can be run again.
-- Rows that already hold a name pass: the old check refused the same set.

alter table public.tags drop constraint if exists tags_name_check;
alter table public.tags add constraint tags_name_check check (
  length(name) between 1 and 100
  and name = btrim(name)
  and position('  ' in name) = 0
  and name !~ '[\t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
);
