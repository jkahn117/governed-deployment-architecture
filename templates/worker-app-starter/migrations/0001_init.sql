-- Initial schema + seed for the worker-app starter's D1 database.
--
-- The control plane applies migrations against the platform-provisioned,
-- per-app D1 database (bound as DB) during deploy. Tenants extend the schema by
-- adding new numbered migration files in this directory; they never manage the
-- database id or binding, which the platform owns.

create table if not exists products (
  id integer primary key autoincrement,
  name text not null,
  description text not null,
  price_cents integer not null
);

-- Seed rows so the deployed app shows a populated catalog out of the box.
insert into products (name, description, price_cents) values
  ('Starter Mug', 'A sturdy ceramic mug for long build queues.', 1500),
  ('Deploy Hoodie', 'Cozy hoodie for waiting on canonical builds.', 5500),
  ('Policy Sticker Pack', 'Govern your laptop lid. Six vinyl stickers.', 800);
