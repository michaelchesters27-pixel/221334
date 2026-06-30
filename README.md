# XAUUSD WebSocket Smart Money Machine

Brand new build:

```text
Twelve Data WebSocket -> Railway hub -> New Supabase -> New Netlify scanner
```

This does not touch the old XAUUSD scanner.

## What is inside

```text
/supabase/schema.sql      Run this in the NEW Supabase project SQL editor.
/railway                 Deploy this as the Railway WebSocket hub/backend.
/netlify                 Deploy this as the Netlify scanner frontend.
```

## Important security rule

The Supabase service role key goes in Railway only.

Never put the service role key in Netlify.

## Step 1 - Create new Supabase project

1. Go to Supabase.
2. Create a brand new project.
3. Open SQL Editor.
4. Copy all SQL from:

```text
supabase/schema.sql
```

5. Run it.

This creates:

```text
xau_live_price
xau_candles
xau_scanner_snapshots
xau_scanner_snapshot_history
xau_zones
xau_structure_events
xau_hub_heartbeat
```

## Step 2 - Deploy Railway hub

Create a new Railway service from the `/railway` folder.

Set these Railway environment variables:

```text
PORT=8080
TWELVE_DATA_API_KEY=your_twelve_data_key
TD_SYMBOL=XAU/USD
SYMBOL=XAUUSD
SUPABASE_URL=https://your-new-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your_service_role_key
PIVOT_STRENGTH=2
MAX_CANDLES=600
SNAPSHOT_HISTORY_EVERY_SECONDS=60
```

Deploy.

Open the Railway public URL in the browser. You should see JSON with:

```text
ok: true
twelveDataConnected: true or false
m5Candles: number
```

The WebSocket URL for Netlify will be your Railway public URL changed from `https://` to `wss://`.

Example:

```text
https://goldwebsocket-production.up.railway.app
```

becomes:

```text
wss://goldwebsocket-production.up.railway.app
```

## Step 3 - Deploy Netlify frontend

Create a new Netlify site from the `/netlify` folder.

Set these Netlify environment variables:

```text
VITE_RAILWAY_WS_URL=wss://your-railway-service.up.railway.app
VITE_SUPABASE_URL=https://your-new-project.supabase.co
VITE_SUPABASE_ANON_KEY=your_supabase_anon_key
```

Build command:

```text
npm run build
```

Publish directory:

```text
dist
```

## What the scanner does

The Railway hub:

- Connects once to Twelve Data WebSocket.
- Subscribes to XAU/USD.
- Builds M1, M5, M15, M30, H1 and H4 candles from ticks.
- Uses M5 candles for structure.
- Confirms BOS/CHoCH only from full M5 candle closes.
- Finds demand from the last bearish candle/small base before bullish displacement.
- Finds supply from the last bullish candle/small base before bearish displacement.
- Invalidates demand after two consecutive M5 closes below demand bottom.
- Invalidates supply after two consecutive M5 closes above supply top.
- Writes live scanner state to Supabase.
- Broadcasts scanner snapshots to Netlify.

The Netlify frontend:

- Does not connect to Twelve Data.
- Shows live price.
- Shows WebSocket/Railway/Twelve Data connection status.
- Shows bias.
- Shows confidence.
- Shows closest active supply and demand.
- Shows BOS and CHoCH.
- Shows trader verdict.

## First live checks

After deployment:

1. Open Railway logs.
2. Confirm you see:

```text
Twelve Data WebSocket connected. Subscribing...
```

3. Open Supabase table `xau_live_price` and confirm price updates.
4. Wait at least one full M5 candle.
5. Open Supabase table `xau_candles` and confirm M5 candles save.
6. Open Netlify site and confirm scanner status turns connected.

## If no price arrives

Try changing Railway variable:

```text
TD_SYMBOL=XAUUSD
```

or back to:

```text
TD_SYMBOL=XAU/USD
```

Different Twelve Data accounts/symbol permissions can behave differently. The display symbol remains `XAUUSD` either way.
