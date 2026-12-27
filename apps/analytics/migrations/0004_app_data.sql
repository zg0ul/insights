create table apps (
  id text primary key,
  name text not null,
  copied_until timestamptz
);
insert into apps(id, name) values ('suuuperxo','suuuperXO');

create table devices (
  app text not null references apps(id),
  device text not null,
  id uuid unique not null default gen_random_uuid(),
  first_seen timestamptz not null,
  last_seen timestamptz not null,
  platform text,
  os_version text,
  model text,
  app_version text,
  language text,
  country text,
  state jsonb,
  best jsonb,
  state_at timestamptz,
  state_received_at timestamptz,
  state_event_id text,
  excluded boolean not null default false,
  primary key (app, device)
);
create index devices_last_seen on devices(app, last_seen desc);

create table device_installs (
  app text not null,
  device text not null,
  install text not null,
  first_seen timestamptz not null,
  primary key (app, device, install),
  foreign key (app, device) references devices on delete cascade
);
create table device_accounts (
  app text not null,
  device text not null,
  account text not null,
  first_seen timestamptz not null,
  primary key (app, device, account),
  foreign key (app, device) references devices on delete cascade
);
create table app_events (
  app text not null,
  device text not null,
  event_id text not null,
  install text not null,
  happened_at timestamptz not null,
  received_at timestamptz not null,
  app_version text,
  name text not null,
  properties jsonb not null,
  primary key (app, device, event_id),
  foreign key (app, device) references devices on delete cascade
);
create index app_events_period on app_events(app, happened_at);
create index app_events_timeline on app_events(app, device, happened_at desc);
create index app_events_received on app_events(app, received_at);
