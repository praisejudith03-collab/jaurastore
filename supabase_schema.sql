-- Jaura Store Supabase schema (run once in the SQL editor; idempotent).
-- PostgreSQL is the source of truth; SQLite is only a boot cache.

-- SECTION: products
-- ------------------------------------------------------------ products
-- Canonical columns first; legacy aliases (image, stock) ride along.
-- camelCase MUST be quoted or Postgres folds it to lowercase (PGRST204).
create table if not exists products (
  id               text primary key,
  "legacyId"       text,
  sku              text,
  slug             text,
  name             text not null,
  "nameFr"         text,
  "descriptionFr"  text,
  category         text,
  category_id      text,
  "priceCfa"       numeric,
  "compareCfa"     numeric,
  "priceNgn"       numeric,
  "compareNgn"     numeric,
  image            text,
  image_url        text,
  images           jsonb,
  description      text,
  stock            integer default 0,
  stock_quantity   integer not null default 0,
  badge            text,
  featured         boolean default false,
  online           boolean default true,
  colors           jsonb,
  options          jsonb,
  "optionStock"    jsonb,
  "optionPrices"   jsonb,
  "optionCompareAt" jsonb,
  "optionSupplierSku" jsonb,
  "optionSku"      jsonb,
  reviews          jsonb,
  "enableCustomNote" boolean not null default false,
  "customNotePrompt" text not null default '',
  dimensions       text,
  "bulkQty"        integer,
  "bulkPercent"    integer,
  "placeholderImage" text,
  "usesPlaceholder"  boolean default false,
  source           text default 'admin',
  "supplierId" text not null default '',
  "supplierSku" text not null default '',
  "supplierCost" numeric,
  "optionSupplierCost" jsonb,
  supplier_status text not null default 'ok' check (supplier_status in ('out_of_stock','low_stock','ok')),
  is_deleted boolean not null default false,
  -- When the piece was ADDED to the catalogue. The admin Products desk's
  -- Newest / Oldest sort reads this first; updated_at moves every time the
  -- owner edits a row, so it can never answer "what did I add last?".
  created_at       timestamptz default now(),
  updated_at       timestamptz default now(),
  constraint products_price_positive check ("priceCfa" >= 0 and "priceNgn" >= 0
    and "compareCfa" is null or "compareCfa" >= 0
    and "compareNgn" is null or "compareNgn" >= 0),
  constraint products_stock_nonnegative check (stock_quantity >= 0
    and stock is null or stock >= 0)
);

-- Repair an older table: add-only (covers _CRITICAL_PRODUCT_COLUMNS).
alter table products add column if not exists name               text;
alter table products add column if not exists "nameFr"           text;
alter table products add column if not exists "descriptionFr"    text;
alter table products add column if not exists "priceCfa"         numeric;
alter table products add column if not exists "compareCfa"       numeric;
alter table products add column if not exists "priceNgn"         numeric;
alter table products add column if not exists "compareNgn"       numeric;
alter table products add column if not exists stock              integer default 0;
alter table products add column if not exists images             jsonb;
alter table products add column if not exists "optionStock"      jsonb;
alter table products add column if not exists "optionPrices"     jsonb;
alter table products add column if not exists "optionCompareAt"  jsonb;
alter table products add column if not exists "optionSupplierSku" jsonb;
alter table products add column if not exists "optionSku"         jsonb;
alter table products add column if not exists reviews             jsonb;
alter table products add column if not exists "enableCustomNote" boolean not null default false;
alter table products add column if not exists "customNotePrompt" text not null default '';
alter table products add column if not exists dimensions         text;
alter table products add column if not exists "bulkQty"      integer;
alter table products add column if not exists "bulkPercent"  integer;
alter table products add column if not exists "placeholderImage" text;
alter table products add column if not exists "usesPlaceholder"  boolean default false;
alter table products add column if not exists "supplierCost" numeric;
alter table products add column if not exists "optionSupplierCost" jsonb;
alter table products add column if not exists is_deleted boolean not null default false;
alter table products add column if not exists badge              text;
alter table products add column if not exists featured           boolean default false;
alter table products add column if not exists online             boolean default true;
alter table products add column if not exists colors             jsonb;
alter table products add column if not exists options            jsonb;
alter table products add column if not exists source             text default 'admin';
-- Added WITHOUT a default on purpose: an older table's rows keep NULL (the
-- desk then falls back to updated_at) while every row inserted from now on
-- gets the timestamp. SET DEFAULT below makes it automatic for new pieces.
alter table products add column if not exists created_at         timestamptz;
alter table products alter column created_at set default now();
alter table products add column if not exists updated_at         timestamptz default now();

-- Dead leftovers (price_cfa, price_ngn, name_fr, compare_cfa, compare_ngn,
-- option_stock) are harmless legacy junk. Never drop them and never rename
-- them - the app uses camelCase only; live production rows still exist.

-- SECTION: orders
-- -------------------------------------------------------------- orders
create table if not exists orders (
  id            text primary key,
  email         text,
  customer_name text,
  phone         text,
  country       text,
  city          text,
  zone          text,
  address       text,
  note          text,
  payment       text,
  proof_url     text,
  items_count   integer default 0,
  total         numeric,
  currency      text,
  source        text default 'web',
  status        text default 'pending',
  payload       jsonb,
  at            timestamptz,
  updated_at    timestamptz default now(),
  customer_user_id text,
  -- True when a payment proof was provided at checkout but could not be
  -- uploaded to Storage. The sale still completes; admin re-requests the file.
  proof_upload_failed boolean default false
);
-- Repair an older orders table that may be narrower. Add-only, idempotent,
-- preserves every existing order row, ids and values. Columns are added
-- nullable (or with a harmless default) so legacy rows are not given invented
-- data, and they are added before the indexes that reference them.
alter table orders add column if not exists email         text;
alter table orders add column if not exists customer_name text;
alter table orders add column if not exists phone         text;
alter table orders add column if not exists country       text;
alter table orders add column if not exists city          text;
alter table orders add column if not exists zone          text;
alter table orders add column if not exists address       text;
alter table orders add column if not exists note          text;
alter table orders add column if not exists payment       text;
alter table orders add column if not exists proof_url     text;
alter table orders add column if not exists items_count   integer default 0;
alter table orders add column if not exists total         numeric;
alter table orders add column if not exists currency      text;
alter table orders add column if not exists source        text default 'web';
alter table orders add column if not exists status        text default 'pending';
alter table orders add column if not exists payload       jsonb;
alter table orders add column if not exists at            timestamptz;
alter table orders add column if not exists updated_at    timestamptz default now();
alter table orders add column if not exists customer_user_id text;
alter table orders add column if not exists proof_upload_failed boolean default false;
create index if not exists idx_orders_at on orders (at desc);
create index if not exists idx_orders_status on orders (status);
-- Owner dashboards list one status in newest-first order; the composite index
-- answers both predicates without a sort.
create index if not exists idx_orders_status_at on orders (status, at desc);
create index if not exists idx_orders_customer on orders (customer_user_id);
-- Review gating and the customer order history both look an order up by
-- email; without this index each lookup scanned the whole orders table.
create index if not exists idx_orders_email on orders (email);

-- Carts that reached checkout with an email but were not completed. The
-- scheduler sends at most one reminder after twenty minutes without activity.
create table if not exists abandoned_carts (
  token             text primary key,
  email             text not null,
  customer_name     text,
  items             jsonb not null default '[]'::jsonb,
  currency          text,
  total             numeric,
  last_activity_at  timestamptz not null,
  reminder_sent     boolean not null default false,
  reminder_sent_at  timestamptz,
  converted_at      timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists idx_abandoned_due on abandoned_carts (reminder_sent, last_activity_at);
create index if not exists idx_abandoned_email on abandoned_carts (email);

-- SECTION: receipts
-- ------------------------------------------------------------ receipts
create table if not exists receipts (
  id         text primary key,
  order_id   text,
  name       text,
  phone      text,
  email      text,
  method     text,
  items      text,
  quantity   text,
  amount     text,
  note       text,
  file_url   text,
  file_name  text,
  file_size  bigint,
  file_type  text,
  created_at timestamptz default now()
);
-- Repair an older receipts table. Add-only, preserves all existing receipt
-- rows. Added before the index that uses order_id.
alter table receipts add column if not exists order_id   text;
alter table receipts add column if not exists name       text;
alter table receipts add column if not exists phone      text;
alter table receipts add column if not exists email      text;
alter table receipts add column if not exists method     text;
alter table receipts add column if not exists items      text;
alter table receipts add column if not exists quantity   text;
alter table receipts add column if not exists amount     text;
alter table receipts add column if not exists note       text;
alter table receipts add column if not exists file_url   text;
alter table receipts add column if not exists file_name  text;
alter table receipts add column if not exists file_size  bigint;
alter table receipts add column if not exists file_type  text;
alter table receipts add column if not exists created_at timestamptz default now();
create index if not exists idx_receipts_order on receipts (order_id);

-- SECTION: referrals
-- ------------------------------------------------- referral programme
create table if not exists referral_codes (
  code          text primary key,
  email         text not null,
  name          text,
  uses          integer default 0,
  reward_issued integer default 0,
  reward_coupon text,
  created_at    timestamptz default now()
);
-- Repair older referral_codes tables. Add-only, preserves existing codes.
alter table referral_codes add column if not exists email         text;
alter table referral_codes add column if not exists name          text;
alter table referral_codes add column if not exists uses          integer default 0;
alter table referral_codes add column if not exists reward_issued integer default 0;
alter table referral_codes add column if not exists reward_coupon text;
alter table referral_codes add column if not exists created_at    timestamptz default now();
create index if not exists idx_referral_email on referral_codes (email);

-- one row per successful purchase made with a referral code
create table if not exists referral_uses (
  id          bigint generated always as identity primary key,
  code        text not null,
  order_id    text,
  buyer_email text,
  at          timestamptz default now()
);
-- Repair older referral_uses tables. Add-only, before the index.
alter table referral_uses add column if not exists code        text;
alter table referral_uses add column if not exists order_id    text;
alter table referral_uses add column if not exists buyer_email text;
alter table referral_uses add column if not exists at          timestamptz default now();
create index if not exists idx_referral_uses_code on referral_uses (code);

-- SECTION: coupons
-- ------------------------------------------------------------- coupons
create table if not exists coupons (
  code       text primary key,
  percent    integer not null,
  kind       text default 'manual',       -- manual | reward
  email      text,
  note       text,
  active     integer default 1,
  max_uses   integer,
  uses       integer default 0,
  expires_at text,
  created_at timestamptz default now()
);
-- Repair older coupons tables. Add-only, idempotent, preserves existing rows.
alter table coupons add column if not exists percent    integer;
alter table coupons add column if not exists kind       text default 'manual';
alter table coupons add column if not exists email      text;
alter table coupons add column if not exists note       text;
alter table coupons add column if not exists active     integer default 1;
alter table coupons add column if not exists max_uses   integer;
alter table coupons add column if not exists uses       integer default 0;
alter table coupons add column if not exists expires_at text;
alter table coupons add column if not exists created_at timestamptz default now();

-- SECTION: growth_settings
-- ----------------------------------------------------- growth settings
-- key/value map: referralEnabled, minSpendNgn, cfaRate,
-- buyerPercent, referrerPercent, milestone
create table if not exists growth_settings (
  key   text primary key,
  value text
);
-- Repair an older growth_settings table that may be missing the value column.
alter table growth_settings add column if not exists value text;

-- Campaign audit log. Recipient addresses are intentionally not stored here;
-- the count is enough for reporting without duplicating customer contact data.
create table if not exists marketing_campaigns (
  id                text primary key,
  campaign_type     text not null,
  subject           text not null,
  content           text not null,
  recipient_count   integer not null default 0,
  sent_count        integer not null default 0,
  failed_count      integer not null default 0,
  status            text not null default 'sent',
  sent_at           timestamptz not null,
  created_at        timestamptz not null default now()
);
create index if not exists idx_campaigns_sent_at on marketing_campaigns (sent_at desc);
-- Register the polymorphic discriminator on existing as well as new tables.
-- The named constraint makes this migration safe to re-apply.
do $$
begin
  alter table marketing_campaigns
    add constraint marketing_campaign_type_check
    check (campaign_type in ('abandoned_cart', 'price_drop', 'new_arrivals', 'customer_appreciation'));
exception when duplicate_object then null;
end $$;

-- Addresses that asked not to receive promotional campaigns. Retaining only
-- this suppression key prevents a later contact import from re-subscribing it.
create table if not exists marketing_suppressions (
  email       text primary key,
  created_at  timestamptz not null default now()
);

-- SECTION: site_settings
-- ===================================================== Jaura production tables
-- These are the source of truth for runtime configuration.
create table if not exists site_settings (
  id bigint primary key check (id = 1),
  store_active boolean not null default true,
  bank_name text not null default '',
  account_number text not null default '',
  account_name text not null default '',
  referral_commission_percentage numeric(5,2) not null default 0 check (referral_commission_percentage between 0 and 100),
  hero_banner_title text not null default '',
  hero_banner_subtitle text not null default '',
  contact_email text not null default '',
  contact_phone text not null default '',
  site_logo_url text not null default '',
  hero_video_url text not null default '',
  hero_poster_url text not null default '',
  hero_doc_url text not null default '',
  shop_banner_url text not null default '',
  shipping_note text not null default '',
  banner_from text not null default '',
  banner_to text not null default '',
  conv_banner text not null default '',
  conv_banner_fr text not null default '',
  conv_bold text not null default '',
  updated_at timestamptz not null default now()
);
insert into site_settings (id) values (1) on conflict (id) do nothing;
-- Repair an older site_settings table that predates newer columns. Add-only,
-- preserves the single id=1 row and all Admin-edited settings.
alter table site_settings add column if not exists store_active boolean not null default true;
alter table site_settings add column if not exists bank_name text not null default '';
alter table site_settings add column if not exists account_number text not null default '';
alter table site_settings add column if not exists account_name text not null default '';
alter table site_settings add column if not exists referral_commission_percentage numeric(5,2) not null default 0;
alter table site_settings add column if not exists hero_banner_title text not null default '';
alter table site_settings add column if not exists hero_banner_subtitle text not null default '';
alter table site_settings add column if not exists contact_email text not null default '';
alter table site_settings add column if not exists contact_phone text not null default '';
alter table site_settings add column if not exists site_logo_url text not null default '';
alter table site_settings add column if not exists hero_video_url text not null default '';
alter table site_settings add column if not exists hero_poster_url text not null default '';
alter table site_settings add column if not exists hero_doc_url text not null default '';
alter table site_settings add column if not exists shop_banner_url text not null default '';
alter table site_settings add column if not exists shipping_note text not null default '';
alter table site_settings add column if not exists banner_from text not null default '';
alter table site_settings add column if not exists banner_to text not null default '';
alter table site_settings add column if not exists conv_banner text not null default '';
alter table site_settings add column if not exists conv_banner_fr text not null default '';
alter table site_settings add column if not exists conv_bold text not null default '';
alter table site_settings add column if not exists updated_at timestamptz not null default now();

-- Payment details shown at checkout. These were hardcoded in checkout.html /
-- js/app.js (bank "UBA", account 23474678931, the MoMo Benin and Moov Togo
-- numbers) which meant changing an account number needed a redeploy and the
-- values were visible in the shipped bundle. They are now columns on the
-- id=1 site_settings row, served by GET /api/site and edited from the Admin
-- Portal, so the storefront never carries a payment fallback.
alter table site_settings add column if not exists cfa_payment_provider     text not null default '';
alter table site_settings add column if not exists cfa_payment_name         text not null default '';
alter table site_settings add column if not exists cfa_payment_account      text not null default '';
alter table site_settings add column if not exists cfa_payment_instructions text not null default '';
alter table site_settings add column if not exists togo_payment_provider     text not null default '';
alter table site_settings add column if not exists togo_payment_name         text not null default '';
alter table site_settings add column if not exists togo_payment_account      text not null default '';
alter table site_settings add column if not exists togo_payment_instructions text not null default '';
alter table site_settings add column if not exists naira_payment_bank         text not null default '';
alter table site_settings add column if not exists naira_payment_name         text not null default '';
alter table site_settings add column if not exists naira_payment_account      text not null default '';
alter table site_settings add column if not exists naira_payment_instructions text not null default '';

-- Admin write access to site_settings (the moving banner, the payment
-- details). The server reaches Supabase with SUPABASE_SERVICE_ROLE_KEY, which
-- bypasses Row Level Security, so the Admin Portal can always write this row
-- and no policy is required for it. RLS is deliberately NOT enabled here: the
-- table is never queried with the anon key (the storefront reads it only
-- through GET /api/site), and enabling RLS without a service-role policy is
-- the one configuration that would silently turn every Admin save into a
-- no-op. Verify with:
--   select relrowsecurity from pg_class where relname = 'site_settings';
-- It must be false. If a future change turns RLS on, this policy is what
-- keeps the Admin Portal writing:
--   create policy "service role writes site settings" on site_settings
--     for all to service_role using (true) with check (true);


-- SECTION: categories
create table if not exists categories (
  id text primary key,
  name text not null,
  name_fr text not null default '',
  image_url text not null default '',
  hidden boolean not null default false,
  updated_at timestamptz not null default now()
);
-- Repair an older categories table. Add-only, preserves all existing rows.
alter table categories add column if not exists name       text;
alter table categories add column if not exists name_fr    text not null default '';
alter table categories add column if not exists image_url  text not null default '';
alter table categories add column if not exists hidden     boolean not null default false;
alter table categories add column if not exists updated_at timestamptz not null default now();
do $$ begin
  alter table products add constraint products_category_id_fkey
    foreign key (category_id) references categories(id) on update cascade not valid;
exception when duplicate_object then null;
end $$;

-- SECTION: product_compatibility
-- Legacy id alias. A product's `id` is its primary key and is NEVER renamed
-- while orders, reviews, carts or analytics still reference it. When a row is
-- eventually given a canonical jau-* id, the previous wix-* id is copied here
-- so old product links, order lines, reviews and cart entries keep resolving
-- through catalog.product_index() / supabase_store.product_by_id(). It stays
-- NULL for rows that were created with a canonical id and have no history.
-- Additional repair for any older table missing the remaining non-key columns.
-- These are add-only and nullable for legacy rows so no invented values are
-- written and every existing row keeps its id, name, prices and stock.
alter table products add column if not exists "legacyId"       text;
alter table products add column if not exists sku              text;
alter table products add column if not exists slug             text;
alter table products add column if not exists category         text;
alter table products add column if not exists category_id      text;
alter table products add column if not exists image            text;
alter table products add column if not exists image_url        text;
alter table products add column if not exists description      text;
alter table products add column if not exists stock_quantity   integer not null default 0;
alter table products add column if not exists "supplierId" text not null default '';
alter table products add column if not exists "supplierSku" text not null default '';
-- Variant supplier costing + the Trash Bin soft-delete flag.
alter table products add column if not exists "supplierCost" numeric;
alter table products add column if not exists "optionSupplierCost" jsonb;
alter table products add column if not exists supplier_status text not null default 'ok';
do $$ begin
  alter table products add constraint products_supplier_status_check
    check (supplier_status in ('out_of_stock','low_stock','ok')) not valid;
exception when duplicate_object then null;
end $$;
alter table products validate constraint products_supplier_status_check;
alter table products add column if not exists is_deleted boolean not null default false;

alter table products add column if not exists "legacyId" text;
create unique index if not exists products_legacy_id_key
  on products ("legacyId") where "legacyId" is not null;

alter table products add column if not exists image_url text;
alter table products add column if not exists stock_quantity integer not null default 0;
do $$ begin
  alter table products add constraint products_stock_nonnegative check (stock_quantity >= 0) not valid;
exception when duplicate_object then null;
end $$;

-- Read-path indexes. The products table is the shop's hot path: every page
-- load filters online / is_deleted and the admin desk filters by category.
-- Without these, PostgREST scans the whole table on each catalogue rebuild.
-- The partial online index is the exact predicate merged() uses.
create index if not exists products_online_live_idx
  on products (online, updated_at desc) where is_deleted is not true;
create index if not exists products_category_live_idx
  on products (category) where is_deleted is not true;
create index if not exists products_deleted_idx
  on products (is_deleted);
create index if not exists products_updated_idx
  on products (updated_at desc);

-- Supplier watchdogs may change only this isolated diagnostic flag.
create or replace function set_supplier_status(p_id text, p_status text)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if p_id is null or btrim(p_id)='' or p_status not in ('out_of_stock','low_stock','ok') then return false; end if;
 update products set supplier_status=p_status where id=p_id and is_deleted is not true;
 return found;
end $$;
revoke all on function set_supplier_status(text,text) from public;
do $$ begin
  execute 'grant execute on function public.set_supplier_status(text,text) to service_role';
exception when undefined_object then null;
end $$;

create or replace function sync_supplier_stock(p_id text,p_stock integer,
 p_option_stock_changes jsonb,p_allow_increase boolean,
 p_option_snapshot_keys jsonb)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
declare status_value text;
begin
 -- Compatibility RPC: ignore all observed quantities and touch only status.
 if p_id is null or btrim(p_id)='' then return false; end if;
 if p_option_stock_changes is not null and jsonb_typeof(p_option_stock_changes)<>'object' then return false; end if;
 if p_option_stock_changes is null then
   if p_stock is null or p_stock<0 then return false; end if;
   status_value := case when p_stock=0 then 'out_of_stock' when p_stock<=9 then 'low_stock' else 'ok' end;
 else
   if exists (select 1 from jsonb_each(p_option_stock_changes) x(k,v)
     where coalesce(v #>> '{}','') !~ '^[0-9]+$' or (v #>> '{}')::numeric<0) then return false; end if;
   status_value := case when not exists(select 1 from jsonb_each(p_option_stock_changes) x(k,v) where (v #>> '{}')::numeric>0)
     then 'out_of_stock'
     when exists(select 1 from jsonb_each(p_option_stock_changes) x(k,v) where (v #>> '{}')::numeric<=9)
     then 'low_stock' else 'ok' end;
 end if;
 update products set supplier_status=status_value where id=p_id and is_deleted is not true;
 return found;
end $$;

-- SECTION: customer_accounts
create table if not exists customers (
  id text primary key,
  email text not null unique,
  password_hash text not null,
  name text,
  phone text,
  country text,
  city text,
  delivery_address text,
  preferred_currency text default 'NGN',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table customers add column if not exists email text;
alter table customers add column if not exists password_hash text;
alter table customers add column if not exists name text;
alter table customers add column if not exists phone text;
alter table customers add column if not exists country text;
alter table customers add column if not exists city text;
alter table customers add column if not exists delivery_address text;
alter table customers add column if not exists preferred_currency text default 'NGN';
alter table customers add column if not exists created_at timestamptz not null default now();
alter table customers add column if not exists updated_at timestamptz not null default now();
create index if not exists idx_customers_email on customers(email);
-- SECTION: delivery_zones
-- Delivery zones and their fare ranges. Admin-editable, served to the
-- storefront by GET /api/site so checkout no longer hardcodes the list.
-- The fare is a RANGE because transport varies with weight; the exact figure
-- is agreed with the customer after payment. `kind`:
--   delivery = a published min..max range in `currency`
--   pickup   = free collection, no fare
--   quote    = fare agreed per order, no range published
create table if not exists delivery_zones (
  id          text primary key,
  name        text not null unique,
  currency    text not null default 'CFA' check (currency in ('CFA','NGN')),
  fare_min    integer not null default 0 check (fare_min >= 0),
  fare_max    integer not null default 0 check (fare_max >= 0),
  kind        text not null default 'delivery'
                check (kind in ('delivery','pickup','quote')),
  active      boolean not null default true,
  sort_order  integer not null default 0,
  note        text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
-- REPAIR an older delivery_zones table that predates these columns. A hand-made
-- or earlier table can be missing `active` / `sort_order`, and then the index
-- and the seed below fail with "column does not exist". Every statement is
-- add-only and idempotent: existing rows keep their ids, names, fares, active
-- and sort_order values, and no row is ever rewritten, dropped or removed.
alter table delivery_zones add column if not exists name        text;
alter table delivery_zones add column if not exists currency    text not null default 'CFA';
alter table delivery_zones add column if not exists fare_min    integer not null default 0;
alter table delivery_zones add column if not exists fare_max    integer not null default 0;
alter table delivery_zones add column if not exists kind        text not null default 'delivery';
alter table delivery_zones add column if not exists active      boolean not null default true;
alter table delivery_zones add column if not exists sort_order  integer not null default 0;
alter table delivery_zones add column if not exists note        text;
alter table delivery_zones add column if not exists created_at  timestamptz not null default now();
alter table delivery_zones add column if not exists updated_at  timestamptz not null default now();
-- `name` is added nullable on purpose: a legacy row must keep whatever name it
-- already has, and a row without one is left for a human to name rather than
-- being given an invented value here.
create unique index if not exists delivery_zones_name
  on delivery_zones(name) where name is not null;
create index if not exists delivery_zones_active on delivery_zones(active, sort_order);

-- SECTION: coupon_redemptions
-- Coupon redemption log. `coupons.uses` is a counter and stays the fast path
-- for the max_uses check, but a counter cannot answer "which order used this
-- code" and cannot stop a retried order from counting twice. The unique pair
-- (code, order_id) makes a redemption idempotent, so a confirm/retry loop
-- cannot inflate the usage count.
create table if not exists coupon_uses (
  id        bigint generated always as identity primary key,
  code      text not null,
  email     text,
  order_id  text not null,
  percent   integer,
  used_at   timestamptz not null default now(),
  unique (code, order_id)
);
-- REPAIR an older coupon_uses table that predates required columns. An
-- existing table hand-built with fewer columns would otherwise fail on
-- inserts and on the indexes below with "column does not exist". Every
-- statement is add-only and idempotent: existing rows keep their ids and
-- values, no row is rewritten, dropped or given an invented coupon code or
-- order id. code and order_id are added nullable so legacy rows without them
-- are preserved and can be left for human review rather than being given
-- fake values here.
alter table coupon_uses add column if not exists code     text;
alter table coupon_uses add column if not exists email    text;
alter table coupon_uses add column if not exists order_id text;
alter table coupon_uses add column if not exists percent  integer;
alter table coupon_uses add column if not exists used_at  timestamptz default now();
-- Preserve idempotency for any table that already exists without the unique
-- pair. The constraint in the create-table above only applies to fresh tables;
-- an older table needs this index added separately. It is a unique index on
-- (code, order_id) so a retry cannot insert the same order twice.
create unique index if not exists coupon_uses_code_order on coupon_uses(code, order_id);
create index if not exists coupon_uses_code on coupon_uses(code, used_at desc);
-- Reversing a redemption (order deleted / declined) deletes by order_id.
create index if not exists coupon_uses_order on coupon_uses(order_id);

-- SECTION: product_reviews
-- Product reviews. Mirrors the SQLite product_reviews table one-for-one so
-- the same shape can be read from either side. unique(product_id, email) is
-- what enforces one review per customer per product - the same rule the
-- purchase-verified check relies on.
-- Product reviews. unique(product_id, email) is what enforces one review per
-- customer per product - the same rule the purchase-verified check relies on.
--
-- Column names are the agreed contract: rating / title / body / created_at /
-- updated_at. An earlier draft shipped this table as stars / note / at; the
-- guarded renames below move any database that already has it, preserving
-- every row. A column rename rewrites no data and drops no row.
create table if not exists product_reviews (
  id          bigint generated always as identity primary key,
  product_id  text not null,
  order_id    text,
  email       text not null,
  name        text,
  rating      integer not null default 5 check (rating between 1 and 5),
  title       text,
  body        text,
  hidden      boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (product_id, email)
);

-- Idempotent upgrade path for a database created from the earlier draft.
-- Each step is guarded so re-running the file changes nothing.
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_name = 'product_reviews' and column_name = 'stars') then
    alter table product_reviews rename column stars to rating;
  end if;
  if exists (select 1 from information_schema.columns
             where table_name = 'product_reviews' and column_name = 'note') then
    alter table product_reviews rename column note to body;
  end if;
  if exists (select 1 from information_schema.columns
             where table_name = 'product_reviews' and column_name = 'at') then
    alter table product_reviews rename column at to created_at;
  end if;
end $$;

-- Repair an older product_reviews table that is missing columns added after
-- the first release. Add-only, preserves every existing review, ids, product
-- ids, emails, names, ratings and text. Added before indexes and the unique
-- rule that depends on these columns. Each column is added nullable (or with
-- a harmless default) so legacy rows are not given invented data.
do $$
begin
  if not exists (select 1 from information_schema.columns
                 where table_name = 'product_reviews' and column_name = 'product_id') then
    alter table product_reviews add column product_id text;
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_name = 'product_reviews' and column_name = 'order_id') then
    alter table product_reviews add column order_id text;
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_name = 'product_reviews' and column_name = 'email') then
    alter table product_reviews add column email text;
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_name = 'product_reviews' and column_name = 'name') then
    alter table product_reviews add column name text;
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_name = 'product_reviews' and column_name = 'rating') then
    alter table product_reviews add column rating integer not null default 5;
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_name = 'product_reviews' and column_name = 'body') then
    alter table product_reviews add column body text;
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_name = 'product_reviews' and column_name = 'title') then
    alter table product_reviews add column title text;
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_name = 'product_reviews' and column_name = 'hidden') then
    alter table product_reviews add column hidden boolean not null default false;
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_name = 'product_reviews' and column_name = 'created_at') then
    alter table product_reviews
      add column created_at timestamptz not null default now();
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_name = 'product_reviews' and column_name = 'updated_at') then
    alter table product_reviews
      add column updated_at timestamptz not null default now();
  end if;
end $$;

-- Ensure the one-review-per-product/email rule survives for older tables
-- that were created without the inline unique constraint. The create-table
-- above only applies to fresh tables; an existing narrower table needs this
-- index added separately. It is idempotent.
create unique index if not exists product_reviews_product_email on product_reviews(product_id, email);
create index if not exists product_reviews_pid on product_reviews(product_id);

-- SECTION: delivery_seeds
-- Seed missing zones only; never overwrite Admin-edited rows. Section 11
-- supplies the current columns without changing legacy data. Some existing
-- tables ALSO require zone_name: populate it with the seed name on INSERT,
-- but do not add it on fresh tables or backfill/rename existing names.
do $$
declare
  has_zone_name boolean;
begin
  -- Inspect the same relation resolved by the INSERT (including search_path).
  select exists (
    select 1 from pg_catalog.pg_attribute
    where attrelid = 'delivery_zones'::regclass
      and attname = 'zone_name' and attnum > 0 and not attisdropped
  ) into has_zone_name;

  -- Dynamic SQL never references the absent legacy column on a fresh table.
  -- Both format arguments are fixed SQL fragments, not user-supplied values.
  -- No conflict target: also skip unique name/zone_name collisions where an
  -- Admin has retained a default name under a different ID.
  execute format($seed$
insert into delivery_zones (id, name, currency, fare_min, fare_max, kind, sort_order%s)
select id, name, currency, fare_min, fare_max, kind, sort_order%s
from (values
  ('lagos-mainland', 'Lagos Mainland', 'NGN', 2000, 5000, 'delivery', 1),
  ('lagos-island',   'Lagos Island',   'NGN', 3500, 6000, 'delivery', 2),
  ('ng-other',       'Other Nigeria',  'NGN',    0,    0, 'quote',    3),
  ('cotonou',        'Cotonou',        'CFA', 1000, 3000, 'delivery', 4),
  ('calavi',         'Calavi',         'CFA', 1500, 3500, 'delivery', 5),
  ('porto-novo',     'Porto-Novo',     'CFA', 1500, 3500, 'delivery', 6),
  ('bj-other',       'Other Benin',    'CFA',    0,    0, 'quote',    7),
  ('lome',           'Lomé',           'CFA', 2500, 3500, 'delivery', 8),
  ('tg-other',       'Other Togo',     'CFA',    0,    0, 'quote',    9),
  ('pickup-cotonou', 'Pickup in Cotonou is free for lighter products',
                     'CFA',    0,    0, 'pickup',   10)
) as seeds(id, name, currency, fare_min, fare_max, kind, sort_order)
on conflict do nothing;
$seed$,
    case when has_zone_name then ', zone_name' else '' end,
    case when has_zone_name then ', name' else '' end
  );
end $$;

-- SECTION: storage
-- Catalogue assets use uploads; payment evidence uses private receipts.
-- Existing uploads bucket visibility is intentionally preserved here. Run
-- `tools/repair_supabase_storage.py --apply` AFTER this section: it migrates
-- every legacy uploads/proofs object and reference, then safely makes uploads
-- public for product/category/email image URLs.
insert into storage.buckets (id, name, public)
values ('uploads', 'uploads', true)
on conflict (id) do nothing;
update storage.buckets set
  file_size_limit = 52428800,
  allowed_mime_types = array['image/jpeg','image/png','image/webp','image/gif','image/avif','image/heic','video/mp4','video/webm','video/quicktime','application/pdf','application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document']
where id = 'uploads';

insert into storage.buckets (id, name, public)
values ('receipts', 'receipts', false)
on conflict (id) do nothing;
update storage.buckets set
  public = false,
  file_size_limit = 52428800,
  allowed_mime_types = array['image/jpeg','image/png','image/webp','image/gif','image/avif','image/heic','application/pdf','application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document']
where id = 'receipts';

-- Explicit anonymous read for catalogue assets only. Legacy proofs are
-- excluded until the repair script moves them into the private bucket.
do $$ begin
  create policy "public read uploads" on storage.objects for select to anon, authenticated using (bucket_id = 'uploads' and name not like 'proofs/%');
exception when duplicate_object then null;
end $$;
alter policy "public read uploads" on storage.objects to anon, authenticated
  using (bucket_id = 'uploads' and name not like 'proofs/%');
do $$ begin
  create policy "service role writes uploads" on storage.objects for all to service_role using (bucket_id = 'uploads') with check (bucket_id = 'uploads');
exception when duplicate_object then null;
end $$;
alter policy "service role writes uploads" on storage.objects to service_role
  using (bucket_id = 'uploads') with check (bucket_id = 'uploads');
do $$ begin
  create policy "service role manages receipts" on storage.objects for all to service_role using (bucket_id = 'receipts') with check (bucket_id = 'receipts');
exception when duplicate_object then null;
end $$;
alter policy "service role manages receipts" on storage.objects to service_role
  using (bucket_id = 'receipts') with check (bucket_id = 'receipts');
-- No anon/authenticated receipt-read policy. New proof uploads use
-- receipts/proofs/ and are accessible only through expiring signed URLs.
-- SECTION: stock
alter table products add column if not exists stock_quantity integer not null default 0;
alter table products add column if not exists stock integer default 0;
alter table products add column if not exists updated_at timestamptz default now();
alter table products add column if not exists online boolean default true;
update products set stock_quantity = greatest(coalesce(stock_quantity,0),0),
 stock = greatest(coalesce(stock_quantity,0),0)
where stock_quantity is null or stock_quantity < 0
  or stock is distinct from greatest(coalesce(stock_quantity,0),0);
alter table products alter column stock_quantity set default 0;
alter table products alter column stock_quantity set not null;
do $$ begin
 if not exists (select 1 from pg_constraint where conrelid='public.products'::regclass
               and conname='products_inventory_nonnegative') then
  alter table public.products add constraint products_inventory_nonnegative
    check (stock_quantity >= 0 and (stock is null or stock >= 0)) not valid;
 end if;
end $$;
alter table products validate constraint products_inventory_nonnegative;

create or replace function reserve_product_stock(p_id text,p_qty integer,p_option text default null)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if p_qty is null or p_qty<=0 then return false; end if;
 update products set stock_quantity=coalesce(stock_quantity,0)-p_qty,
  stock=coalesce(stock_quantity,0)-p_qty,
  "optionStock"=case when p_option is not null and p_option<>'' then
    jsonb_set(coalesce("optionStock",'{}'::jsonb),array[p_option],
      to_jsonb(coalesce(("optionStock"->>p_option)::int,0)-p_qty))
    else "optionStock" end, updated_at=now()
 where id=p_id and online is not false and coalesce(stock_quantity,0)>=p_qty
  and case when p_option is not null and p_option<>'' then
    ("optionStock" ? p_option and coalesce(("optionStock"->>p_option)::int,0)>=p_qty)
  else coalesce("optionStock",'{}'::jsonb)='{}'::jsonb and
    (options is null or options in ('null'::jsonb,'[]'::jsonb,'{}'::jsonb)) end;
 return found;
end $$;

create or replace function release_product_stock(p_id text,p_qty integer,p_option text default null)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if p_qty is null or p_qty<=0 then return false; end if;
 update products set stock_quantity=coalesce(stock_quantity,0)+p_qty,
  stock=coalesce(stock_quantity,0)+p_qty,
  "optionStock"=case when p_option is not null and p_option<>''
    and "optionStock" ? p_option then jsonb_set("optionStock",array[p_option],
      to_jsonb(coalesce(("optionStock"->>p_option)::int,0)+p_qty)) else "optionStock" end,
  updated_at=now()
 where id=p_id;
 return found;
end $$;



revoke all on function public.reserve_product_stock(text,integer,text) from public;
revoke all on function public.release_product_stock(text,integer,text) from public;
revoke all on function public.sync_supplier_stock(text,integer,jsonb,boolean,jsonb) from public;
do $$ begin
 if exists (select 1 from pg_roles where rolname='service_role') then
  execute 'grant execute on function public.reserve_product_stock(text,integer,text) to service_role';
  execute 'grant execute on function public.release_product_stock(text,integer,text) to service_role';
  execute 'grant execute on function public.sync_supplier_stock(text,integer,jsonb,boolean,jsonb) to service_role';
 end if;
end $$;
-- Supplier stock CHANGE history (owner directive 2026-12-11).
-- One row per observed supplier transition: went out of stock, stock reduced,
-- or back in stock. The watchdog writes these from GitHub Actions / the
-- authenticated /api/admin/watchdog/run endpoint, and the Admin Supplier
-- Stock Alerts screen reads them. Additive and idempotent like every other
-- section; the app also mirrors events into growth_settings while a project
-- has not yet run this section, so alerts are never lost.
create table if not exists supplier_stock_alerts (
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
  on supplier_stock_alerts(status, change_type, created_at);
create index if not exists idx_supplier_stock_alerts_product
  on supplier_stock_alerts(product_id, created_at);

-- ------------------------------------------------------------ supplier_watch_readings
-- Last supplier quantity seen per product+variant. The change detector compares
-- each fresh reading against this baseline; it lives in growth_settings too,
-- so a fresh Actions process still knows the previous quantity.
create table if not exists supplier_watch_readings (
  key           text primary key,
  product_id    text not null,
  variant_key   text,
  qty           integer not null,
  checked_at    timestamptz,
  product_name  text,
  supplier_url  text
);
create index if not exists idx_supplier_watch_readings_product
  on supplier_watch_readings(product_id);

-- SECTION: analytics
-- ------------------------------------------------------------ analytics
-- Durable store insights. Page views and engagement events used to live
-- only in the SQLite file on the Render disk, so every redeploy wiped the
-- dashboard. Each row is mirrored here (see supabase_store.
-- mirror_analytics_events) and create_app() copies the retention window
-- back into the local tables on boot (see analytics.restore_from_supabase).
-- Presence heartbeats stay local-only: they describe this dyno minute.
-- kind is 'page_view' for page_views rows, otherwise the events type
-- ('view', 'cart', 'checkout_start', 'purchase').
create table if not exists analytics_events (
  id           bigserial primary key,
  kind         text not null,
  vid          text,
  sid          text,
  path         text,
  page         text,
  ref          text,
  product_id   text,
  product_name text,
  value        numeric,
  currency     text,
  city         text,
  region       text,
  country      text,
  day          text not null,
  at           timestamptz not null default now()
);
create index if not exists idx_analytics_events_day on analytics_events(day);
create index if not exists idx_analytics_events_at on analytics_events(at desc);
create index if not exists idx_analytics_events_kind_day on analytics_events(kind, day);

-- What customers typed into the shop search box, mirrored from SQLite so
-- the demand signal survives a redeploy like every other insight.
create table if not exists search_queries (
  id       bigserial primary key,
  vid      text,
  sid      text,
  q        text not null,
  q_norm   text not null,
  results  integer not null default 0,
  category text,
  city     text,
  country  text,
  day      text not null,
  at       timestamptz not null default now()
);
create index if not exists idx_search_queries_day on search_queries(day);
create index if not exists idx_search_queries_norm on search_queries(q_norm);

-- Lifetime counters (page views, searches, ...) that must never reset to
-- zero on a deploy. One row per counter; the app keeps the maximum of the
-- local and remote value, so neither side can roll the odometer back.
create table if not exists analytics_counters (
  name       text primary key,
  value      bigint not null default 0,
  updated_at timestamptz not null default now()
);

-- Background-job crash reports: scheduler ticks and notification sends that
-- raised, with the traceback, the memory the worker was using and the
-- payload id that failed. Written by observability.record_failure().
create table if not exists job_failures (
  id         bigserial primary key,
  job        text not null,
  worker     text,
  payload_id text,
  error_type text,
  message    text,
  traceback  text,
  rss_mb     numeric,
  attempt    integer not null default 1,
  host       text,
  at         timestamptz not null default now()
);
create index if not exists idx_job_failures_at on job_failures(at desc);
create index if not exists idx_job_failures_job on job_failures(job);

-- Row Level Security. The server reaches Supabase with
-- SUPABASE_SERVICE_ROLE_KEY, which BYPASSES RLS, so the app reads and writes
-- these tables normally with no policy attached. Enabling RLS with zero
-- policies is therefore a deny-all for anon and authenticated clients and a
-- no-op for us -- which is what we want, because these tables hold visitor
-- paths, search terms and stack traces that no browser key should reach.
--
-- Deliberately different from site_settings (section 07), which keeps RLS off
-- because it predates this and is documented there. Do NOT copy that reasoning
-- to new tables.
--
-- These statements are idempotent: re-enabling is not an error. Verify with
--   select relname, relrowsecurity from pg_class
--   where relname in ('analytics_events', 'search_queries',
--                     'analytics_counters', 'job_failures');
-- All four must be true.
alter table analytics_events   enable row level security;
alter table search_queries     enable row level security;
alter table analytics_counters enable row level security;
alter table job_failures       enable row level security;
-- SECTION: brand_assets
-- -------------------------------------------------------- brand assets
-- The brand logo and the favicon ladder (32, 48, 180, 192) published to the
-- Supabase Storage bucket `public-assets` by tools/upload_brand_assets.py.
--
-- The HTML <head> carries the same public URLs as literals, because an icon
-- has to resolve before any JavaScript runs and Google's site-icon crawler
-- does not execute scripts. These columns are the DATABASE RECORD of what is
-- live: what the Admin portal reads, what a later re-upload compares against,
-- and what js/store.js prefers for the Organization / og:logo mark.
--
-- Add-only and idempotent, like every other repair in this file: an existing
-- row keeps every value it already has.
alter table site_settings add column if not exists brand_logo_url       text not null default '';
alter table site_settings add column if not exists favicon_32_url       text not null default '';
alter table site_settings add column if not exists favicon_48_url       text not null default '';
alter table site_settings add column if not exists apple_touch_icon_url text not null default '';
alter table site_settings add column if not exists icon_192_url         text not null default '';

-- The `public-assets` bucket itself is NOT created here. This file owns
-- exactly one Storage bucket - `uploads`, for user content (section 15) - and
-- that is an invariant the tests enforce, because a second content bucket is
-- what the retired `receipts` bucket was and how a payment proof once ended
-- up unreachable. The brand bucket holds no user content and is created,
-- public and idempotently, by tools/upload_brand_assets.py on its first run:
--
--   export SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=...
--   python3 tools/upload_brand_assets.py
--
-- Public read is the point (browsers and Googlebot fetch a favicon
-- anonymously); writes need the service-role key, which only the server and
-- that tool hold.
-- SECTION: site_settings_welcome
-- Owner-editable storefront welcome pop-up. Empty values retain built-in defaults.
-- The boolean is the canonical ON/OFF switch. welcome_enabled is retained for
-- a safe rollout to storefront bundles that predate popup_banner_active.
alter table site_settings add column if not exists popup_banner_active boolean not null default true;
alter table site_settings add column if not exists welcome_enabled      text not null default '';
alter table site_settings add column if not exists welcome_title        text not null default '';
alter table site_settings add column if not exists welcome_title_fr     text not null default '';
alter table site_settings add column if not exists welcome_body         text not null default '';
alter table site_settings add column if not exists welcome_body_fr      text not null default '';
alter table site_settings add column if not exists welcome_image_url    text not null default '';
alter table site_settings add column if not exists welcome_cta_label    text not null default '';
alter table site_settings add column if not exists welcome_cta_label_fr text not null default '';
alter table site_settings add column if not exists welcome_cta_href     text not null default '';
-- SECTION: site_settings_social
-- Owner-editable social media links (Admin -> Settings -> "Social media
-- links"). Add-only and idempotent, like every other section here.
-- An empty value means "keep the storefront's built-in default for that
-- platform"; the logo beside each link is detected from the address itself,
-- so Facebook is rendered exactly like Instagram, TikTok and WhatsApp.
alter table site_settings add column if not exists social_whatsapp_url  text not null default '';
alter table site_settings add column if not exists social_instagram_url text not null default '';
alter table site_settings add column if not exists social_tiktok_url    text not null default '';
alter table site_settings add column if not exists social_facebook_url  text not null default '';
-- SECTION: hard_delete_categories
-- Permanent category deletion and anti-resurrection guard.
-- Run this migration before deploying the matching application changes.
-- Idempotent; existing category rows and details are not modified.
create table if not exists public.deleted_categories (
  category_id text primary key,
  deleted_at timestamptz not null default now()
);
alter table public.deleted_categories enable row level security;
revoke all on table public.deleted_categories from public;
do $$ declare r text; begin
  foreach r in array array['anon', 'authenticated', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on table public.deleted_categories from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant select, insert on table public.deleted_categories to service_role';
  end if;
end $$;

create or replace function public.reject_deleted_category_id()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- Serialize against a concurrent category upsert, exactly as the delete
  -- RPC locks the same id before writing its tombstone.
  perform pg_advisory_xact_lock(hashtextextended(new.id::text, 0));
  if exists (select 1 from public.deleted_categories d
             where d.category_id = new.id::text) then
    raise exception 'category id % was permanently deleted', new.id
      using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.reject_deleted_category_id() from public;
do $$ begin
  if not exists (
    select 1 from pg_trigger
     where tgrelid = 'public.categories'::regclass
       and tgname = 'categories_reject_deleted_id'
       and not tgisinternal
  ) then
    execute 'create trigger categories_reject_deleted_id '
         || 'before insert or update of id on public.categories '
         || 'for each row execute function public.reject_deleted_category_id()';
  end if;
end $$;

create or replace function public.hard_delete_categories(category_ids text[])
returns text[]
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  requested text[];
  cid text;
begin
  select coalesce(array_agg(distinct btrim(u.category_id) order by btrim(u.category_id)), '{}'::text[])
    into requested
    from unnest(coalesce(category_ids, '{}'::text[])) as u(category_id)
   where btrim(u.category_id) <> '';
  if cardinality(requested) = 0 then
    return requested;
  end if;
  foreach cid in array requested loop
    perform pg_advisory_xact_lock(hashtextextended(cid, 0));
  end loop;

  -- Tombstone and physical row removal share one transaction. The trigger
  -- makes every later REST upsert/import/seed of these ids fail permanently.
  insert into public.deleted_categories(category_id)
  select unnest(requested)
  on conflict (category_id) do nothing;
  -- Products keep their free-text category slug, but the
  -- products_category_id_fkey foreign key would refuse the category delete
  -- while any product row still points at it (live error 23503, 2026-10-30).
  -- Detach first, in the same transaction. Guarded: some deployments and
  -- test schemas have no products.category_id column.
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'products'
                and column_name = 'category_id') then
    update public.products set category_id = null
     where category_id::text = any(requested);
  end if;
  delete from public.categories where id::text = any(requested);
  return requested;
end;
$$;
revoke all on function public.hard_delete_categories(text[]) from public;
do $$ declare r text; begin
  foreach r in array array['anon', 'authenticated', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function public.hard_delete_categories(text[]) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.hard_delete_categories(text[]) to service_role';
  end if;
end $$;
