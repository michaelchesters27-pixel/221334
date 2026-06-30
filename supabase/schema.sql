-- XAUUSD WebSocket Smart Money Machine - BRAND NEW Supabase schema
-- Run this once in the SQL editor of your NEW Supabase project.

create extension if not exists pgcrypto;

-- Latest live tick/price. One row per symbol.
create table if not exists public.xau_live_price (
  symbol text primary key,
  price numeric not null,
  tick_time timestamptz not null,
  source text default 'railway_websocket_hub',
  raw jsonb,
  updated_at timestamptz not null default now()
);

-- Closed candles built by Railway from Twelve Data WebSocket ticks.
create table if not exists public.xau_candles (
  id uuid primary key default gen_random_uuid(),
  symbol text not null,
  timeframe text not null check (timeframe in ('M1','M5','M15','M30','H1','H4')),
  candle_time timestamptz not null,
  open numeric not null,
  high numeric not null,
  low numeric not null,
  close numeric not null,
  tick_count integer not null default 0,
  is_closed boolean not null default true,
  created_at timestamptz not null default now(),
  unique(symbol, timeframe, candle_time)
);

create index if not exists xau_candles_symbol_tf_time_idx
  on public.xau_candles(symbol, timeframe, candle_time desc);

-- Latest full scanner snapshot. id='latest' is the live row.
create table if not exists public.xau_scanner_snapshots (
  id text primary key default 'latest',
  symbol text not null default 'XAUUSD',
  price numeric,
  tick_time timestamptz,
  bias text not null default 'neutral' check (bias in ('bullish','bearish','neutral')),
  confidence integer not null default 0 check (confidence >= 0 and confidence <= 100),
  supply jsonb,
  demand jsonb,
  bos jsonb,
  choch jsonb,
  verdict text,
  snapshot jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Historical snapshots for debugging/audit. Railway inserts here less frequently if enabled.
create table if not exists public.xau_scanner_snapshot_history (
  id uuid primary key default gen_random_uuid(),
  symbol text not null default 'XAUUSD',
  price numeric,
  bias text,
  confidence integer,
  snapshot jsonb not null,
  created_at timestamptz not null default now()
);

create index if not exists xau_scanner_snapshot_history_created_idx
  on public.xau_scanner_snapshot_history(created_at desc);

-- Supply and demand zones detected by the structure engine.
create table if not exists public.xau_zones (
  id text primary key,
  symbol text not null default 'XAUUSD',
  zone_type text not null check (zone_type in ('supply','demand')),
  top numeric not null,
  bottom numeric not null,
  proximal numeric,
  distal numeric,
  status text not null default 'fresh' check (status in ('fresh','active','tapped','failed')),
  score integer not null default 0 check (score >= 0 and score <= 100),
  taps integer not null default 0,
  formed_at timestamptz not null,
  invalidated_at timestamptz,
  caused_event text,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists xau_zones_symbol_type_status_idx
  on public.xau_zones(symbol, zone_type, status);

-- BOS and CHoCH events confirmed by full M5 candle closes.
create table if not exists public.xau_structure_events (
  id uuid primary key default gen_random_uuid(),
  symbol text not null default 'XAUUSD',
  event_type text not null check (event_type in ('BOS','CHoCH')),
  direction text not null check (direction in ('bullish','bearish')),
  level numeric not null,
  candle_time timestamptz not null,
  candle_close numeric not null,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique(symbol, event_type, direction, level, candle_time)
);

create index if not exists xau_structure_events_time_idx
  on public.xau_structure_events(symbol, candle_time desc);

-- Optional heartbeat so you can see if Railway is alive.
create table if not exists public.xau_hub_heartbeat (
  id text primary key default 'railway',
  status text not null default 'online',
  last_seen timestamptz not null default now(),
  message text,
  meta jsonb not null default '{}'::jsonb
);

-- RLS: public read only, Railway writes using service role key.
alter table public.xau_live_price enable row level security;
alter table public.xau_candles enable row level security;
alter table public.xau_scanner_snapshots enable row level security;
alter table public.xau_scanner_snapshot_history enable row level security;
alter table public.xau_zones enable row level security;
alter table public.xau_structure_events enable row level security;
alter table public.xau_hub_heartbeat enable row level security;

-- Drop then recreate read policies so the SQL can be re-run safely.
drop policy if exists "public_read_xau_live_price" on public.xau_live_price;
drop policy if exists "public_read_xau_candles" on public.xau_candles;
drop policy if exists "public_read_xau_scanner_snapshots" on public.xau_scanner_snapshots;
drop policy if exists "public_read_xau_scanner_snapshot_history" on public.xau_scanner_snapshot_history;
drop policy if exists "public_read_xau_zones" on public.xau_zones;
drop policy if exists "public_read_xau_structure_events" on public.xau_structure_events;
drop policy if exists "public_read_xau_hub_heartbeat" on public.xau_hub_heartbeat;

create policy "public_read_xau_live_price" on public.xau_live_price
  for select using (true);

create policy "public_read_xau_candles" on public.xau_candles
  for select using (true);

create policy "public_read_xau_scanner_snapshots" on public.xau_scanner_snapshots
  for select using (true);

create policy "public_read_xau_scanner_snapshot_history" on public.xau_scanner_snapshot_history
  for select using (true);

create policy "public_read_xau_zones" on public.xau_zones
  for select using (true);

create policy "public_read_xau_structure_events" on public.xau_structure_events
  for select using (true);

create policy "public_read_xau_hub_heartbeat" on public.xau_hub_heartbeat
  for select using (true);

-- Seed the latest snapshot row so the frontend has something to read before the first tick.
insert into public.xau_scanner_snapshots (id, symbol, bias, confidence, verdict, snapshot)
values ('latest', 'XAUUSD', 'neutral', 0, 'Waiting for Railway WebSocket hub data.', '{}'::jsonb)
on conflict (id) do nothing;
