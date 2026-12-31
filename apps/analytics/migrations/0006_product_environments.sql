-- Keep all foreign keys and existing checkpoints intact. The id is an
-- internal storage key, never inferred from an incoming environment string.
alter table apps add column product text, add column environment text;
update apps set product='suuuperxo',
    environment=case id when 'suuuperxo' then 'production' else 'legacy' end
    where id in ('suuuperxo','suuuperxo-dev');
alter table apps alter column product set not null, alter column environment set not null;
create unique index apps_product_environment on apps(product,environment);
insert into apps (id,product,environment,name) values
  ('suuuperxo:staging','suuuperxo','staging','suuuperXO (Staging)'),
  ('suuuperxo:development','suuuperxo','development','suuuperXO (Development)');
update apps set name='suuuperXO (Legacy tests)' where id='suuuperxo-dev';
alter table app_events add column schema_version integer not null default 1;
