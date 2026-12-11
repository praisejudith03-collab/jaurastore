-- Supplier stock CHANGE alerts (owner directive 2026-12-11).
--
-- Run this once in the Supabase SQL editor (or let auto_migrate create it on
-- the next Render boot when SUPABASE_DB_URL is configured). It is additive and
-- idempotent: re-running writes nothing and removes nothing.
--
-- Why a table at all?
--   * the diagnostic products.supplier_status flag says only the CURRENT state,
--     so the Admin cannot see "went out of stock", "12 -> 3" or "back in stock"
--     as separate events;
--   * the owner asked for a durable status (unread / resolved), an exact
--     timestamp, the old and new supplier quantity and the supplier URL.
--
-- The application ALSO mirrors these rows into growth_settings
-- (supplier_stock_alert_events_json) so the Admin screen and the email queue
-- keep working until this migration has run. Once the table exists it is the
-- source of truth.
begin;

create table if not exists public.supplier_stock_alerts (
  id            text primary key,
  product_id    text not null,
  product_name  text,
  sku           text,
  variant       text,
  variant_key   text,
  change_type   text not null check (change_type in ('out_of_stock','reduced','back_in_stock')),
  old_stock     integer,
  new_stock     integer,
  supplier_url  text,
  status        text not null default 'unread' check (status in ('unread','resolved')),
  created_at    timestamptz not null default now(),
  emailed_at    timestamptz,
  resolved_at   timestamptz,
  resolved_by   text
);

create index if not exists idx_supplier_stock_alerts_status
  on public.supplier_stock_alerts(status, change_type, created_at);
create index if not exists idx_supplier_stock_alerts_product
  on public.supplier_stock_alerts(product_id, created_at);

-- Last supplier quantity seen per product+variant (the change detector's
-- baseline). The application mirrors this in growth_settings as well.
create table if not exists public.supplier_watch_readings (
  key           text primary key,
  product_id    text not null,
  variant_key   text,
  qty           integer not null,
  checked_at    timestamptz,
  product_name  text,
  supplier_url  text
);
create index if not exists idx_supplier_watch_readings_product
  on public.supplier_watch_readings(product_id);

commit;

-- PostgREST caches the schema; without this the Admin screen would not see the
-- new table until the project's schema cache reloads.
notify pgrst, 'reload schema';
