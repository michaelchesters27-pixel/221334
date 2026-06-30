import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

const RAILWAY_WS_URL = import.meta.env.VITE_RAILWAY_WS_URL || '';
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || '';
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

function fmtPrice(value) {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 3 });
}

function fmtTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString();
}

function biasClass(bias) {
  if (bias === 'bullish') return 'bullish';
  if (bias === 'bearish') return 'bearish';
  return 'neutral';
}

function ZoneCard({ title, zone, type }) {
  return (
    <section className={`card zone ${type}`}>
      <div className="cardHeader">
        <h2>{title}</h2>
        <span className="pill">{zone?.status || 'waiting'}</span>
      </div>
      {zone ? (
        <div className="zoneGrid">
          <div><small>Top</small><strong>{fmtPrice(zone.top)}</strong></div>
          <div><small>Bottom</small><strong>{fmtPrice(zone.bottom)}</strong></div>
          <div><small>Proximal</small><strong>{fmtPrice(zone.proximal)}</strong></div>
          <div><small>Distal</small><strong>{fmtPrice(zone.distal)}</strong></div>
          <div><small>Score</small><strong>{zone.score ?? '—'}</strong></div>
          <div><small>Taps</small><strong>{zone.taps ?? 0}</strong></div>
          <div className="wide"><small>Formed</small><strong>{fmtTime(zone.formedAt)}</strong></div>
          <div className="wide"><small>Caused Event</small><strong>{zone.causedEvent || '—'}</strong></div>
        </div>
      ) : (
        <p className="muted">No active {title.toLowerCase()} zone yet. Waiting for a clean displacement/base pattern.</p>
      )}
    </section>
  );
}

function StructureCard({ title, item }) {
  return (
    <section className="card structure">
      <div className="cardHeader">
        <h2>{title}</h2>
        <span className={`pill ${biasClass(item?.direction)}`}>{item?.direction || 'waiting'}</span>
      </div>
      <div className="structureGrid">
        <div><small>Level</small><strong>{fmtPrice(item?.level)}</strong></div>
        <div><small>Confirmed</small><strong>{fmtTime(item?.confirmedAt)}</strong></div>
        <div><small>Close</small><strong>{fmtPrice(item?.close)}</strong></div>
      </div>
    </section>
  );
}

function fetchLatestFromSupabase() {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return Promise.resolve(null);
  const url = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/xau_scanner_snapshots?id=eq.latest&select=*`;
  return fetch(url, {
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      Accept: 'application/json',
    }
  })
    .then(r => r.ok ? r.json() : null)
    .then(rows => Array.isArray(rows) && rows[0] ? (rows[0].snapshot || rows[0]) : null)
    .catch(() => null);
}

function App() {
  const [snapshot, setSnapshot] = useState(null);
  const [status, setStatus] = useState({ ws: 'connecting', hub: false, twelveData: false });
  const [error, setError] = useState('');
  const wsRef = useRef(null);

  useEffect(() => {
    let stopped = false;
    fetchLatestFromSupabase().then(data => {
      if (!stopped && data) setSnapshot(data);
    });
    return () => { stopped = true; };
  }, []);

  useEffect(() => {
    if (!RAILWAY_WS_URL) {
      setStatus(s => ({ ...s, ws: 'missing_url' }));
      setError('Missing VITE_RAILWAY_WS_URL in Netlify environment variables.');
      return;
    }

    let reconnectTimer;
    let alive = true;

    function connect() {
      if (!alive) return;
      setStatus(s => ({ ...s, ws: 'connecting' }));
      const ws = new WebSocket(RAILWAY_WS_URL);
      wsRef.current = ws;

      ws.onopen = () => {
        setStatus(s => ({ ...s, ws: 'connected', hub: true }));
        setError('');
        ws.send(JSON.stringify({ type: 'ping' }));
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'scanner_snapshot') {
            setSnapshot(msg.data);
            setStatus(s => ({ ...s, hub: true, twelveData: Boolean(msg.data?.hub?.twelveDataConnected) }));
          }
          if (msg.type === 'hub_status') {
            setStatus(s => ({
              ...s,
              hub: Boolean(msg.data?.online ?? true),
              twelveData: Boolean(msg.data?.twelveDataConnected),
            }));
          }
        } catch {
          // ignore non-JSON messages
        }
      };

      ws.onerror = () => {
        setError('WebSocket error. Check the Railway public URL and that the hub is online.');
      };

      ws.onclose = () => {
        if (!alive) return;
        setStatus(s => ({ ...s, ws: 'reconnecting', hub: false }));
        reconnectTimer = setTimeout(connect, 3000);
      };
    }

    connect();
    const pingTimer = setInterval(() => {
      if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify({ type: 'ping' }));
    }, 15000);

    return () => {
      alive = false;
      clearInterval(pingTimer);
      clearTimeout(reconnectTimer);
      try { wsRef.current?.close(); } catch {}
    };
  }, []);

  const bias = snapshot?.bias || 'neutral';
  const confidence = snapshot?.confidence ?? 0;
  const lastUpdateAge = useMemo(() => {
    const t = snapshot?.updatedAt || snapshot?.timestamp;
    if (!t) return '—';
    const seconds = Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 1000));
    return `${seconds}s ago`;
  }, [snapshot]);

  return (
    <main>
      <header className="hero">
        <div>
          <p className="eyebrow">XAUUSD Smart Money Machine</p>
          <h1>WebSocket Scanner</h1>
          <p className="sub">Railway hub → Supabase → Netlify display. No direct Twelve Data connection in the browser.</p>
        </div>
        <div className="statusStack">
          <span className={`status ${status.ws === 'connected' ? 'on' : 'off'}`}>Frontend WS: {status.ws}</span>
          <span className={`status ${status.hub ? 'on' : 'off'}`}>Railway Hub: {status.hub ? 'online' : 'waiting'}</span>
          <span className={`status ${status.twelveData ? 'on' : 'off'}`}>Twelve Data: {status.twelveData ? 'connected' : 'waiting'}</span>
        </div>
      </header>

      {error && <div className="errorBox">{error}</div>}

      <section className="topGrid">
        <div className="priceCard">
          <small>Live XAUUSD</small>
          <strong>{fmtPrice(snapshot?.price)}</strong>
          <span>Last tick: {fmtTime(snapshot?.timestamp)}</span>
        </div>

        <div className={`biasCard ${biasClass(bias)}`}>
          <small>Bias</small>
          <strong>{bias.toUpperCase()}</strong>
          <span>Confidence: {confidence}%</span>
        </div>

        <div className="priceCard">
          <small>Last Update</small>
          <strong>{lastUpdateAge}</strong>
          <span>M5 candles: {snapshot?.hub?.m5Candles ?? '—'}</span>
        </div>
      </section>

      <section className="grid two">
        <ZoneCard title="Closest Active Supply" zone={snapshot?.supply} type="supply" />
        <ZoneCard title="Closest Active Demand" zone={snapshot?.demand} type="demand" />
      </section>

      <section className="grid two">
        <StructureCard title="BOS" item={snapshot?.bos} />
        <StructureCard title="CHoCH" item={snapshot?.choch} />
      </section>

      <section className="card verdict">
        <h2>Trader Verdict</h2>
        <p>{snapshot?.verdict || 'Waiting for live scanner snapshot from Railway.'}</p>
      </section>

      <section className="card raw">
        <details>
          <summary>Raw scanner snapshot</summary>
          <pre>{JSON.stringify(snapshot, null, 2)}</pre>
        </details>
      </section>
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
