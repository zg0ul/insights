-- Where a visit came from more exactly, its language, and how much of a page
-- was read. Older rows stay empty. 0005 to 0007 belong to the change that
-- splits the game's environments; files are applied by name, in any order.
alter table events
  add column region text,
  add column city text,
  add column language text,
  add column scroll_depth smallint;
