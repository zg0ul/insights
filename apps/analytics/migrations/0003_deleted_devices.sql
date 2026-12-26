-- Players of an app who asked for their data to be deleted. The code itself is
-- kept only until PostHog has accepted the deletion; the hash stays, so data
-- that turns up later under that code can be recognised.
create table deleted_devices (
  hash text primary key,
  code text,
  requested_at timestamptz not null default now()
);
