-- Parts of a site's addresses that must never be stored, such as a room code:
-- with '/join/*', /join/ABCD2345 is saved as /join/*.
alter table sites add column path_masks text[] not null default '{}';
