import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import http from 'http';
import WebSocket, { WebSocketServer } from 'ws';
import { createClient } from '@supabase/supabase-js';

const PORT = Number(process.env.PORT || 8080);
const DISPLAY_SYMBOL = process.env.SYMBOL || 'XAUUSD';
const TD_SYMBOL = process.env.TD_SYMBOL || process.env.SYMBOL || 'XAU/USD';
const API_KEY = process.env.TWELVE_DATA_API_KEY;
const MAX_CANDLES = Number(process.env.MAX_CANDLES || 600);
const PIVOT_STRENGTH = Number(process.env.PIVOT_STRENGTH || 2);
const SNAPSHOT_HISTORY_EVERY_SECONDS = Number(process.env.SNAPSHOT_HISTORY_EVERY_SECONDS || 60);

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    })
  : null;

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const server = http.createServer(app);
const clientWss = new WebSocketServer({ server });

const state = {
  tdWs: null,
  tdConnected: false,
  lastTick: null,
  candles: { M1: [], M5: [], M15: [], M30: [], H1: [], H4: [] },
  openCandles: new Map(),
  zones: [],
  structureEvents: [],
  trend: 'neutral',
  lastBos: null,
  lastChoch: null,
  latestSnapshot: null,
  lastHistorySaveAt: 0,
  reconnectTimer: null,
  heartbeatTimer: null,
};

const TF_SECONDS = { M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400 };

function nowIso() {
  return new Date().toISOString();
}

function roundPrice(value) {
  if (value == null || Number.isNaN(Number(value))) return null;
  return Number(Number(value).toFixed(3));
}

function floorTime(timestampMs, seconds) {
  return Math.floor(timestampMs / (seconds * 1000)) * seconds * 1000;
}

function candleKey(tf) {
  return `${DISPLAY_SYMBOL}:${tf}`;
}

function normalizeTick(raw) {
  if (!raw || typeof raw !== 'object') return null;

  // Twelve Data normally sends event='price' with fields symbol, timestamp, price.
  // This parser is intentionally tolerant because payloads can vary by asset/feed.
  const priceCandidate = raw.price ?? raw.p ?? raw.close ?? raw.value;
  const price = Number(priceCandidate);
  if (!Number.isFinite(price) || price <= 0) return null;

  const timestampCandidate = raw.timestamp ?? raw.t ?? raw.time;
  let timestampMs = Date.now();
  if (timestampCandidate) {
    const n = Number(timestampCandidate);
    if (Number.isFinite(n)) timestampMs = n > 10_000_000_000 ? n : n * 1000;
    else {
      const parsed = Date.parse(timestampCandidate);
      if (Number.isFinite(parsed)) timestampMs = parsed;
    }
  }

  return {
    symbol: DISPLAY_SYMBOL,
    tdSymbol: raw.symbol || TD_SYMBOL,
    price: roundPrice(price),
    timestampMs,
    tickTime: new Date(timestampMs).toISOString(),
    raw,
  };
}

function buildCandle(tf, tick) {
  const seconds = TF_SECONDS[tf];
  const startMs = floorTime(tick.timestampMs, seconds);
  const key = candleKey(tf);
  let open = state.openCandles.get(key);
  const closed = [];

  if (!open || open.startMs !== startMs) {
    if (open) {
      open.is_closed = true;
      closed.push(open);
      pushClosedCandle(tf, open);
    }
    open = {
      symbol: DISPLAY_SYMBOL,
      timeframe: tf,
      startMs,
      candle_time: new Date(startMs).toISOString(),
      open: tick.price,
      high: tick.price,
      low: tick.price,
      close: tick.price,
      tick_count: 1,
      is_closed: false,
    };
    state.openCandles.set(key, open);
  } else {
    open.high = Math.max(open.high, tick.price);
    open.low = Math.min(open.low, tick.price);
    open.close = tick.price;
    open.tick_count += 1;
  }

  return closed;
}

function pushClosedCandle(tf, candle) {
  const arr = state.candles[tf];
  arr.push({ ...candle, is_closed: true });
  while (arr.length > MAX_CANDLES) arr.shift();
}

function avg(values) {
  if (!values.length) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function body(c) {
  return Math.abs(Number(c.close) - Number(c.open));
}

function range(c) {
  return Math.max(0.001, Number(c.high) - Number(c.low));
}

function isBullish(c) {
  return Number(c.close) > Number(c.open);
}

function isBearish(c) {
  return Number(c.close) < Number(c.open);
}

function findSwings(candles, strength = PIVOT_STRENGTH) {
  const highs = [];
  const lows = [];
  if (candles.length < strength * 2 + 3) return { highs, lows };

  for (let i = strength; i < candles.length - strength; i++) {
    const c = candles[i];
    let highOk = true;
    let lowOk = true;

    for (let j = i - strength; j <= i + strength; j++) {
      if (j === i) continue;
      if (candles[j].high >= c.high) highOk = false;
      if (candles[j].low <= c.low) lowOk = false;
    }

    if (highOk) highs.push({ type: 'high', level: roundPrice(c.high), candle_time: c.candle_time, index: i });
    if (lowOk) lows.push({ type: 'low', level: roundPrice(c.low), candle_time: c.candle_time, index: i });
  }
  return { highs, lows };
}

function latestConfirmedSwing(swings, beforeIndex = Infinity) {
  const filtered = swings.filter(s => s.index < beforeIndex);
  return filtered.length ? filtered[filtered.length - 1] : null;
}

function classifyTrend(swings) {
  const highs = swings.highs.slice(-3);
  const lows = swings.lows.slice(-3);
  if (highs.length < 2 || lows.length < 2) return state.trend || 'neutral';

  const hh = highs.at(-1).level > highs.at(-2).level;
  const hl = lows.at(-1).level > lows.at(-2).level;
  const lh = highs.at(-1).level < highs.at(-2).level;
  const ll = lows.at(-1).level < lows.at(-2).level;

  if (hh && hl) return 'bullish';
  if (lh && ll) return 'bearish';
  return 'neutral';
}

function makeEvent(type, direction, level, candle, meta = {}) {
  return {
    symbol: DISPLAY_SYMBOL,
    event_type: type,
    direction,
    level: roundPrice(level),
    candle_time: candle.candle_time,
    candle_close: roundPrice(candle.close),
    meta,
  };
}

function detectStructure(candles) {
  if (candles.length < 20) return;
  const last = candles.at(-1);
  const lastIndex = candles.length - 1;
  const swings = findSwings(candles);
  const lastHigh = latestConfirmedSwing(swings.highs, lastIndex);
  const lastLow = latestConfirmedSwing(swings.lows, lastIndex);
  const structuralTrend = classifyTrend(swings);

  let event = null;
  if (lastHigh && Number(last.close) > Number(lastHigh.level)) {
    const isChoch = state.trend === 'bearish';
    event = makeEvent(isChoch ? 'CHoCH' : 'BOS', 'bullish', lastHigh.level, last, { brokenSwing: lastHigh });
    state.trend = 'bullish';
  } else if (lastLow && Number(last.close) < Number(lastLow.level)) {
    const isChoch = state.trend === 'bullish';
    event = makeEvent(isChoch ? 'CHoCH' : 'BOS', 'bearish', lastLow.level, last, { brokenSwing: lastLow });
    state.trend = 'bearish';
  } else if (state.trend === 'neutral' && structuralTrend !== 'neutral') {
    state.trend = structuralTrend;
  }

  if (event && !alreadyHaveEvent(event)) {
    state.structureEvents.push(event);
    while (state.structureEvents.length > 100) state.structureEvents.shift();
    if (event.event_type === 'BOS') state.lastBos = event;
    if (event.event_type === 'CHoCH') state.lastChoch = event;
    saveStructureEvent(event).catch(console.error);
  }
}

function alreadyHaveEvent(event) {
  return state.structureEvents.some(e =>
    e.event_type === event.event_type &&
    e.direction === event.direction &&
    Number(e.level) === Number(event.level) &&
    e.candle_time === event.candle_time
  );
}

function findBaseBeforeDisplacement(candles, displacementIndex, direction) {
  const start = Math.max(0, displacementIndex - 6);
  const previous = candles.slice(Math.max(0, displacementIndex - 20), displacementIndex);
  const avgBody = avg(previous.map(body)) || body(candles[displacementIndex]);
  const base = [];

  for (let i = displacementIndex - 1; i >= start; i--) {
    const c = candles[i];
    const smallBody = body(c) <= avgBody * 1.15;
    const opposite = direction === 'bullish' ? isBearish(c) : isBullish(c);
    const dojiBase = body(c) <= range(c) * 0.45;

    if (opposite || smallBody || dojiBase) {
      base.unshift({ ...c, index: i });
      if (base.length >= 3) break;
    } else {
      if (base.length) break;
    }
  }

  if (!base.length && candles[displacementIndex - 1]) {
    base.push({ ...candles[displacementIndex - 1], index: displacementIndex - 1 });
  }

  return base;
}

function hasBullishFvg(candles, i) {
  if (i < 2) return false;
  return Number(candles[i].low) > Number(candles[i - 2].high);
}

function hasBearishFvg(candles, i) {
  if (i < 2) return false;
  return Number(candles[i].high) < Number(candles[i - 2].low);
}

function causedRecentStructureEvent(candle) {
  const ev = state.structureEvents.at(-1);
  if (!ev) return null;
  return ev.candle_time === candle.candle_time ? `${ev.direction}_${ev.event_type}` : null;
}

function makeZone(type, base, displacement, displacementIndex, candles) {
  const top = roundPrice(Math.max(...base.map(c => Number(c.high))));
  const bottom = roundPrice(Math.min(...base.map(c => Number(c.low))));
  const causedEvent = causedRecentStructureEvent(displacement);

  const previous = candles.slice(Math.max(0, displacementIndex - 20), displacementIndex);
  const avgRange = avg(previous.map(range)) || range(displacement);
  const displacementStrength = Math.min(40, Math.round((range(displacement) / Math.max(0.001, avgRange)) * 12));
  const fvg = type === 'demand' ? hasBullishFvg(candles, displacementIndex) : hasBearishFvg(candles, displacementIndex);
  const baseTightness = Math.max(0, 20 - Math.round(((top - bottom) / Math.max(0.001, avgRange)) * 8));

  let score = 25 + displacementStrength + baseTightness;
  if (fvg) score += 12;
  if (causedEvent) score += causedEvent.includes('BOS') ? 14 : 10;
  score = Math.max(0, Math.min(100, score));

  const id = `${DISPLAY_SYMBOL}-${type}-${base[0].candle_time}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  return {
    id,
    symbol: DISPLAY_SYMBOL,
    zone_type: type,
    top,
    bottom,
    proximal: type === 'demand' ? top : bottom,
    distal: type === 'demand' ? bottom : top,
    status: 'fresh',
    score,
    taps: 0,
    formed_at: base[0].candle_time,
    invalidated_at: null,
    caused_event: causedEvent,
    meta: {
      baseCandles: base.map(c => c.candle_time),
      displacementCandle: displacement.candle_time,
      displacementRange: roundPrice(range(displacement)),
      fvg,
      rule: type === 'demand'
        ? 'last bearish candle/small base before bullish displacement'
        : 'last bullish candle/small base before bearish displacement'
    }
  };
}

function detectZones(candles) {
  if (candles.length < 25) return;
  const i = candles.length - 1;
  const c = candles[i];
  const previous = candles.slice(Math.max(0, i - 20), i);
  const avgBodySize = avg(previous.map(body)) || body(c);
  const avgRangeSize = avg(previous.map(range)) || range(c);

  const strong = body(c) > avgBodySize * 1.45 || range(c) > avgRangeSize * 1.35;
  const bullishDisplacement = strong && isBullish(c) && ((c.close - c.low) / range(c)) > 0.65;
  const bearishDisplacement = strong && isBearish(c) && ((c.high - c.close) / range(c)) > 0.65;

  if (bullishDisplacement) {
    const base = findBaseBeforeDisplacement(candles, i, 'bullish');
    upsertZone(makeZone('demand', base, c, i, candles));
  }

  if (bearishDisplacement) {
    const base = findBaseBeforeDisplacement(candles, i, 'bearish');
    upsertZone(makeZone('supply', base, c, i, candles));
  }
}

function upsertZone(zone) {
  const existing = state.zones.find(z => z.id === zone.id);
  if (!existing) {
    state.zones.push(zone);
    while (state.zones.length > 80) state.zones.shift();
    saveZone(zone).catch(console.error);
  } else if (zone.score > existing.score) {
    Object.assign(existing, zone, { taps: existing.taps, status: existing.status });
    saveZone(existing).catch(console.error);
  }
}

function updateZoneStatuses(candles) {
  if (!candles.length || !state.zones.length) return;
  const last = candles.at(-1);
  const prior = candles.at(-2);

  for (const z of state.zones) {
    if (z.status === 'failed') continue;

    const formedAt = Date.parse(z.formed_at);
    if (Date.parse(last.candle_time) <= formedAt) continue;

    const touched = Number(last.high) >= Number(z.bottom) && Number(last.low) <= Number(z.top);
    if (touched) {
      z.taps += 1;
      z.status = z.taps === 1 ? 'tapped' : 'active';
      z.score = Math.max(0, z.score - 6);
    }

    if (prior) {
      const demandFailed = z.zone_type === 'demand' && Number(prior.close) < Number(z.bottom) && Number(last.close) < Number(z.bottom);
      const supplyFailed = z.zone_type === 'supply' && Number(prior.close) > Number(z.top) && Number(last.close) > Number(z.top);
      if (demandFailed || supplyFailed) {
        z.status = 'failed';
        z.invalidated_at = last.candle_time;
        z.score = 0;
      }
    }

    saveZone(z).catch(console.error);
  }
}

function pickZones(price) {
  const active = state.zones.filter(z => z.status !== 'failed');
  const supplies = active.filter(z => z.zone_type === 'supply');
  const demands = active.filter(z => z.zone_type === 'demand');

  const supplyAbove = supplies
    .filter(z => Number(z.bottom) >= price)
    .sort((a, b) => (Number(a.bottom) - price) - (Number(b.bottom) - price) || b.score - a.score);

  const demandBelow = demands
    .filter(z => Number(z.top) <= price)
    .sort((a, b) => (price - Number(a.top)) - (price - Number(b.top)) || b.score - a.score);

  const bestSupply = supplyAbove[0] || supplies.sort((a, b) => b.score - a.score)[0] || null;
  const bestDemand = demandBelow[0] || demands.sort((a, b) => b.score - a.score)[0] || null;

  return { supply: cleanZone(bestSupply), demand: cleanZone(bestDemand) };
}

function cleanZone(z) {
  if (!z) return null;
  return {
    id: z.id,
    top: z.top,
    bottom: z.bottom,
    proximal: z.proximal,
    distal: z.distal,
    status: z.status,
    score: z.score,
    taps: z.taps,
    formedAt: z.formed_at,
    causedEvent: z.caused_event,
  };
}

function calculateBias(price, zones) {
  const bos = state.lastBos;
  const choch = state.lastChoch;
  let bias = 'neutral';

  if (bos?.direction === 'bullish' && state.trend === 'bullish') bias = 'bullish';
  if (bos?.direction === 'bearish' && state.trend === 'bearish') bias = 'bearish';

  if (bos && choch && bos.direction !== choch.direction) {
    const lowLevel = Math.min(Number(bos.level), Number(choch.level));
    const highLevel = Math.max(Number(bos.level), Number(choch.level));
    if (price > lowLevel && price < highLevel) bias = 'neutral';
  }

  let confidence = 35;
  if (bias !== 'neutral') confidence += 20;
  if (bos) confidence += 10;
  if (choch && choch.direction === bias) confidence += 8;
  if (zones.supply?.score && bias === 'bearish') confidence += Math.round(zones.supply.score * 0.18);
  if (zones.demand?.score && bias === 'bullish') confidence += Math.round(zones.demand.score * 0.18);
  if (bias === 'neutral') confidence = Math.min(confidence, 55);
  confidence = Math.max(0, Math.min(100, confidence));

  return { bias, confidence };
}

function makeVerdict(snapshot) {
  const price = snapshot.price;
  const supply = snapshot.supply;
  const demand = snapshot.demand;
  const bias = snapshot.bias;

  if (bias === 'bearish') {
    if (demand && price <= demand.top && price >= demand.bottom) {
      return 'BEARISH BIAS. Price is inside demand. This is not an automatic buy. Watch for rejection/retrace, then look for bias-aligned sell conditions.';
    }
    if (supply && price <= supply.top && price >= supply.bottom) {
      return 'BEARISH BIAS. Price is inside supply. Watch for rejection from the zone. Full M5 closes above supply would threaten the setup.';
    }
    return 'BEARISH BIAS. Look for sells only. Wait for price to reach supply/premium area or for clean break-and-retest conditions.';
  }

  if (bias === 'bullish') {
    if (supply && price <= supply.top && price >= supply.bottom) {
      return 'BULLISH BIAS. Price is inside supply. This is not an automatic sell. Watch for retrace/rejection, then look for bias-aligned buy conditions.';
    }
    if (demand && price <= demand.top && price >= demand.bottom) {
      return 'BULLISH BIAS. Price is inside demand. Watch for bullish rejection. Two full M5 closes below demand would invalidate the zone.';
    }
    return 'BULLISH BIAS. Look for buys only. Wait for price to reach demand/discount area or for clean break-and-retest conditions.';
  }

  return 'NO CLEAR BIAS. Price is between structure levels or structure is unclear. Wait for a confirmed M5 BOS or CHoCH.';
}

function buildSnapshot() {
  const tick = state.lastTick;
  const price = tick?.price ?? null;
  const zones = price ? pickZones(price) : { supply: null, demand: null };
  const biasInfo = price ? calculateBias(price, zones) : { bias: 'neutral', confidence: 0 };

  const snapshot = {
    symbol: DISPLAY_SYMBOL,
    tdSymbol: TD_SYMBOL,
    price,
    timestamp: tick?.tickTime || nowIso(),
    hub: {
      online: true,
      twelveDataConnected: state.tdConnected,
      frontendClients: clientWss.clients.size,
      m5Candles: state.candles.M5.length,
    },
    bias: biasInfo.bias,
    confidence: biasInfo.confidence,
    supply: zones.supply,
    demand: zones.demand,
    bos: state.lastBos ? {
      level: state.lastBos.level,
      direction: state.lastBos.direction,
      confirmedAt: state.lastBos.candle_time,
      close: state.lastBos.candle_close,
    } : null,
    choch: state.lastChoch ? {
      level: state.lastChoch.level,
      direction: state.lastChoch.direction,
      confirmedAt: state.lastChoch.candle_time,
      close: state.lastChoch.candle_close,
    } : null,
    lastClosedM5: state.candles.M5.at(-1) || null,
    verdict: '',
    updatedAt: nowIso(),
  };
  snapshot.verdict = makeVerdict(snapshot);
  state.latestSnapshot = snapshot;
  return snapshot;
}

function broadcast(message) {
  const payload = JSON.stringify(message);
  for (const client of clientWss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(payload);
  }
}

async function handleTick(tick) {
  state.lastTick = tick;

  const closed = [];
  for (const tf of Object.keys(TF_SECONDS)) {
    closed.push(...buildCandle(tf, tick).map(c => ({ tf, candle: c })));
  }

  saveLivePrice(tick).catch(console.error);

  for (const item of closed) {
    saveCandle(item.candle).catch(console.error);
  }

  const closedM5 = closed.some(c => c.tf === 'M5');
  if (closedM5) {
    const m5 = state.candles.M5;
    detectStructure(m5);
    detectZones(m5);
    updateZoneStatuses(m5);
  }

  const snapshot = buildSnapshot();
  broadcast({ type: 'scanner_snapshot', data: snapshot });
  saveSnapshot(snapshot).catch(console.error);
}

async function saveLivePrice(tick) {
  if (!supabase) return;
  await supabase.from('xau_live_price').upsert({
    symbol: DISPLAY_SYMBOL,
    price: tick.price,
    tick_time: tick.tickTime,
    raw: tick.raw,
    updated_at: nowIso(),
  }, { onConflict: 'symbol' });
}

async function saveCandle(c) {
  if (!supabase) return;
  await supabase.from('xau_candles').upsert({
    symbol: DISPLAY_SYMBOL,
    timeframe: c.timeframe,
    candle_time: c.candle_time,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    tick_count: c.tick_count,
    is_closed: true,
  }, { onConflict: 'symbol,timeframe,candle_time' });
}

async function saveSnapshot(snapshot) {
  if (!supabase) return;
  const now = Date.now();
  await supabase.from('xau_scanner_snapshots').upsert({
    id: 'latest',
    symbol: DISPLAY_SYMBOL,
    price: snapshot.price,
    tick_time: snapshot.timestamp,
    bias: snapshot.bias,
    confidence: snapshot.confidence,
    supply: snapshot.supply,
    demand: snapshot.demand,
    bos: snapshot.bos,
    choch: snapshot.choch,
    verdict: snapshot.verdict,
    snapshot,
    updated_at: nowIso(),
  }, { onConflict: 'id' });

  if (now - state.lastHistorySaveAt > SNAPSHOT_HISTORY_EVERY_SECONDS * 1000) {
    state.lastHistorySaveAt = now;
    await supabase.from('xau_scanner_snapshot_history').insert({
      symbol: DISPLAY_SYMBOL,
      price: snapshot.price,
      bias: snapshot.bias,
      confidence: snapshot.confidence,
      snapshot,
    });
  }
}

async function saveZone(zone) {
  if (!supabase) return;
  await supabase.from('xau_zones').upsert({
    id: zone.id,
    symbol: DISPLAY_SYMBOL,
    zone_type: zone.zone_type,
    top: zone.top,
    bottom: zone.bottom,
    proximal: zone.proximal,
    distal: zone.distal,
    status: zone.status,
    score: zone.score,
    taps: zone.taps,
    formed_at: zone.formed_at,
    invalidated_at: zone.invalidated_at,
    caused_event: zone.caused_event,
    meta: zone.meta,
    updated_at: nowIso(),
  }, { onConflict: 'id' });
}

async function saveStructureEvent(event) {
  if (!supabase) return;
  await supabase.from('xau_structure_events').upsert(event, {
    onConflict: 'symbol,event_type,direction,level,candle_time'
  });
}

async function heartbeat(message = 'alive') {
  if (!supabase) return;
  await supabase.from('xau_hub_heartbeat').upsert({
    id: 'railway',
    status: state.tdConnected ? 'online' : 'waiting_for_twelve_data',
    last_seen: nowIso(),
    message,
    meta: {
      symbol: DISPLAY_SYMBOL,
      tdSymbol: TD_SYMBOL,
      clients: clientWss.clients.size,
      m5Candles: state.candles.M5.length,
    }
  }, { onConflict: 'id' });
}

function connectTwelveData() {
  if (!API_KEY) {
    console.error('Missing TWELVE_DATA_API_KEY. Railway cannot connect to Twelve Data.');
    return;
  }

  clearTimeout(state.reconnectTimer);
  const url = `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(API_KEY)}`;
  console.log(`Connecting to Twelve Data WS for ${TD_SYMBOL}...`);
  const ws = new WebSocket(url);
  state.tdWs = ws;

  ws.on('open', () => {
    state.tdConnected = true;
    console.log('Twelve Data WebSocket connected. Subscribing...');
    ws.send(JSON.stringify({ action: 'subscribe', params: { symbols: TD_SYMBOL } }));
    heartbeat('connected_to_twelve_data').catch(console.error);
    broadcast({ type: 'hub_status', data: { twelveDataConnected: true, symbol: DISPLAY_SYMBOL, tdSymbol: TD_SYMBOL } });
  });

  ws.on('message', (buffer) => {
    let raw;
    try {
      raw = JSON.parse(buffer.toString());
    } catch {
      console.log('Non-JSON Twelve Data message:', buffer.toString());
      return;
    }

    if (raw.event && raw.event !== 'price') {
      console.log('Twelve Data event:', raw);
    }

    const tick = normalizeTick(raw);
    if (tick) handleTick(tick).catch(console.error);
  });

  ws.on('close', (code, reason) => {
    state.tdConnected = false;
    console.error(`Twelve Data WebSocket closed: ${code} ${reason?.toString?.() || ''}`);
    broadcast({ type: 'hub_status', data: { twelveDataConnected: false } });
    state.reconnectTimer = setTimeout(connectTwelveData, 5000);
  });

  ws.on('error', (err) => {
    state.tdConnected = false;
    console.error('Twelve Data WebSocket error:', err.message);
  });
}

clientWss.on('connection', (client, req) => {
  console.log('Frontend client connected:', req.socket.remoteAddress);
  client.send(JSON.stringify({
    type: 'hub_status',
    data: {
      online: true,
      twelveDataConnected: state.tdConnected,
      symbol: DISPLAY_SYMBOL,
      tdSymbol: TD_SYMBOL,
      message: 'Connected to Railway WebSocket hub'
    }
  }));

  if (state.latestSnapshot) {
    client.send(JSON.stringify({ type: 'scanner_snapshot', data: state.latestSnapshot }));
  }

  client.on('message', (buffer) => {
    let msg;
    try { msg = JSON.parse(buffer.toString()); } catch { return; }
    if (msg?.type === 'ping') client.send(JSON.stringify({ type: 'pong', data: { at: nowIso() } }));
  });
});

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    name: 'XAUUSD Railway WebSocket Hub',
    symbol: DISPLAY_SYMBOL,
    tdSymbol: TD_SYMBOL,
    twelveDataConnected: state.tdConnected,
    frontendClients: clientWss.clients.size,
    m5Candles: state.candles.M5.length,
    latestSnapshot: state.latestSnapshot,
  });
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, at: nowIso(), tdConnected: state.tdConnected, clients: clientWss.clients.size });
});

app.get('/snapshot', (_req, res) => {
  res.json(state.latestSnapshot || buildSnapshot());
});

app.get('/candles/:tf', (req, res) => {
  const tf = String(req.params.tf || '').toUpperCase();
  if (!state.candles[tf]) return res.status(400).json({ error: 'Bad timeframe' });
  res.json(state.candles[tf].slice(-200));
});

server.listen(PORT, () => {
  console.log(`XAUUSD Railway hub listening on port ${PORT}`);
  connectTwelveData();
  state.heartbeatTimer = setInterval(() => heartbeat().catch(console.error), 30_000);
});

process.on('SIGTERM', () => {
  console.log('SIGTERM received, closing...');
  try { state.tdWs?.close(); } catch {}
  server.close(() => process.exit(0));
});
