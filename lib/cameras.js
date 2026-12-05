'use strict';
const zlib = require('node:zlib');
// Own camera database: synced from OpenStreetMap state by state, plus a live Overpass fallback.
const overpass = require('./overpass');

const US_REGIONS = ['AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY']
  .map(s => 'US-' + s);

function createCameraStore(db, opts = {}) {
  const REGIONS = (process.env.SYNC_REGIONS || '').split(',').map(s => s.trim()).filter(Boolean);
  const regions = REGIONS.length ? REGIONS : US_REGIONS;
  const SYNC_HOURS = Number(process.env.SYNC_INTERVAL_HOURS || 24);
  const PAUSE_MS = Number(process.env.SYNC_PAUSE_MS ?? 4000);
  const LIVE_SPAN = Number(process.env.MAX_BBOX_SPAN || 1.5);
  const DB_SPAN = Number(process.env.MAX_DB_SPAN || 4);
  const MAX_ROWS = Number(process.env.MAX_CAMERAS_PER_REQUEST || 15000);
  const SYNC_ENABLED = process.env.SYNC_ENABLED !== 'false';

  db.exec(`
    CREATE TABLE IF NOT EXISTS cameras (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'osm',
      region TEXT,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      kind TEXT NOT NULL,
      manufacturer TEXT, operator TEXT, direction TEXT, mount TEXT, zone TEXT, model TEXT,
      seen_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_cameras_latlon ON cameras(lat, lon);
    CREATE INDEX IF NOT EXISTS idx_cameras_src_region ON cameras(source, region);
    CREATE TABLE IF NOT EXISTS sync_regions (
      region TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'pending',
      count INTEGER NOT NULL DEFAULT 0,
      last_ok_at TEXT,
      last_try_at TEXT,
      error TEXT
    );
  `);
  const ins = db.prepare('INSERT OR IGNORE INTO sync_regions (region) VALUES (?)');
  for (const r of regions) ins.run(r);

  const st = {
    upsert: db.prepare(`INSERT INTO cameras (id, source, region, lat, lon, kind, manufacturer, operator, direction, mount, zone, model, seen_at)
      VALUES (?, 'osm', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET region=excluded.region, lat=excluded.lat, lon=excluded.lon, kind=excluded.kind,
        manufacturer=excluded.manufacturer, operator=excluded.operator, direction=excluded.direction, mount=excluded.mount,
        zone=excluded.zone, model=excluded.model, seen_at=excluded.seen_at
      WHERE cameras.source = 'osm'`),
    deleteStale: db.prepare(`DELETE FROM cameras WHERE source = 'osm' AND region = ? AND seen_at < ?`),
    regionCount: db.prepare(`SELECT COUNT(*) AS n FROM cameras WHERE source = 'osm' AND region = ?`),
    regionOk: db.prepare(`UPDATE sync_regions SET status='ok', count=?, last_ok_at=?, last_try_at=?, error=NULL WHERE region=?`),
    regionFail: db.prepare(`UPDATE sync_regions SET status='error', last_try_at=?, error=? WHERE region=?`),
    regionRunning: db.prepare(`UPDATE sync_regions SET status='running', last_try_at=? WHERE region=?`),
    regionsAll: db.prepare(`SELECT * FROM sync_regions ORDER BY region`),
    due: db.prepare(`SELECT region FROM sync_regions WHERE last_ok_at IS NULL OR last_ok_at < ? ORDER BY last_ok_at IS NOT NULL, last_ok_at, region`),
    notSynced: db.prepare(`SELECT COUNT(*) AS n FROM sync_regions WHERE last_ok_at IS NULL`),
    inBox: db.prepare(`SELECT id, lat, lon, kind, manufacturer, operator, direction, mount, zone, model, source
      FROM cameras WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? LIMIT ?`),
    countBox: db.prepare(`SELECT COUNT(*) AS n FROM cameras WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?`),
    byKind: db.prepare(`SELECT kind, COUNT(*) AS n FROM cameras GROUP BY kind`),
    bySource: db.prepare(`SELECT source, COUNT(*) AS n FROM cameras GROUP BY source`),
  };
  // A server restart can leave regions marked "running"
  db.exec(`UPDATE sync_regions SET status = CASE WHEN last_ok_at IS NULL THEN 'pending' ELSE 'ok' END WHERE status = 'running'`);

  let version = 1;
  let running = false, current = null, stopRequested = false, lastRunStarted = null, lastRunFinished = null;
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  async function syncRegion(region) {
    const startedAt = new Date().toISOString();
    st.regionRunning.run(startedAt, region);
    const ql = `[out:json][timeout:240];\narea["ISO3166-2"="${region}"]->.a;\n${overpass.cameraFilter('(area.a)')}`;
    try {
      const { raw } = await overpass.query(ql, { timeoutMs: 270000 });
      const cams = overpass.normalizeElements(raw.elements);
      const before = st.regionCount.get(region).n;
      // Guard: an empty answer for a region that had many cameras is almost certainly a server hiccup
      if (cams.length === 0 && before > 25) throw new Error(`Got 0 cameras (had ${before}); keeping old data`);
      db.exec('BEGIN');
      try {
        for (const c of cams) st.upsert.run(c.id, region, c.lat, c.lon, c.kind, c.manufacturer, c.operator, c.direction, c.mount, c.zone, c.model, startedAt);
        st.deleteStale.run(region, startedAt);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      st.regionOk.run(cams.length, new Date().toISOString(), startedAt, region);
      version++;
      console.log(`[sync] ${region}: ${cams.length} cameras`);
      return true;
    } catch (err) {
      const msg = (err.details ? err.details.join(' | ') : err.message).slice(0, 500);
      st.regionFail.run(startedAt, msg, region);
      console.warn(`[sync] ${region} failed: ${msg}`);
      return false;
    }
  }

  // force=true re-syncs every region; otherwise only regions older than SYNC_HOURS
  async function syncAll(force = false) {
    if (running) return false;
    running = true; stopRequested = false; lastRunStarted = new Date().toISOString();
    try {
      const cutoff = force ? new Date(Date.now() + 1000).toISOString() : new Date(Date.now() - SYNC_HOURS * 3600e3).toISOString();
      const list = st.due.all(cutoff).map(r => r.region).filter(r => regions.includes(r));
      const failed = [];
      for (const r of list) {
        if (stopRequested) break;
        current = r;
        if (!(await syncRegion(r))) failed.push(r);
        await sleep(PAUSE_MS);
      }
      // one retry round for failures, with a longer pause
      for (const r of failed) {
        if (stopRequested) break;
        await sleep(PAUSE_MS * 5);
        current = r;
        await syncRegion(r);
      }
    } finally {
      running = false; current = null; lastRunFinished = new Date().toISOString();
    }
    return true;
  }

  function startScheduler() {
    if (!SYNC_ENABLED) { console.log('[sync] disabled (SYNC_ENABLED=false)'); return; }
    setTimeout(() => syncAll(false).catch(e => console.error('[sync]', e)), Number(process.env.SYNC_START_DELAY_MS ?? 5000)).unref();
    setInterval(() => syncAll(false).catch(e => console.error('[sync]', e)), 60 * 60 * 1000).unref();
  }

  // ready = every region has synced at least once; until then the map uses live Overpass
  const isReady = () => st.notSynced.get().n === 0;

  const liveCache = new Map();
  async function fetchLive(s, w, n, e) {
    const g = 0.1;
    const S = Math.floor(s / g) * g, W = Math.floor(w / g) * g, N = Math.ceil(n / g) * g, E = Math.ceil(e / g) * g;
    const key = [S, W, N, E].map(x => x.toFixed(2)).join(',');
    const hit = liveCache.get(key);
    if (hit && Date.now() - hit.at < 30 * 60e3) return hit.data;
    const { raw, host } = await overpass.query(`[out:json][timeout:60];\n${overpass.cameraFilter(`(${S},${W},${N},${E})`)}`);
    const cameras = overpass.normalizeElements(raw.elements);
    const data = { mode: 'live', source: host, count: cameras.length, cameras };
    liveCache.set(key, { at: Date.now(), data });
    if (liveCache.size > 300) liveCache.delete(liveCache.keys().next().value);
    return data;
  }

  function fromDb(s, w, n, e) {
    const total = st.countBox.get(s, n, w, e).n;
    const cameras = st.inBox.all(s, n, w, e, MAX_ROWS);
    return { mode: 'db', count: cameras.length, total, truncated: total > cameras.length, cameras };
  }

  // Main entry for the map
  async function camerasInBox(s, w, n, e) {
    const span = Math.max(n - s, e - w);
    if (isReady()) {
      if (span > DB_SPAN) throw Object.assign(new Error('Zoom in to load cameras'), { status: 422 });
      return fromDb(s, w, n, e);
    }
    if (span > LIVE_SPAN) throw Object.assign(new Error('Zoom in to load cameras (camera database is still loading)'), { status: 422 });
    try { return await fetchLive(s, w, n, e); }
    catch (err) {
      // live failed: serve whatever the partial database has
      const d = fromDb(s, w, n, e);
      if (d.count) return { ...d, partial: true };
      throw Object.assign(new Error('Server could not reach the camera database'), { status: 502, details: err.details || [err.message] });
    }
  }

  // Whole database as one compact, gzipped JSON snapshot (rebuilt only when data changes)
  const allRows = db.prepare('SELECT id, lat, lon, kind, manufacturer, operator, direction, mount, zone, model FROM cameras');
  let snap = null;
  function allSnapshot() {
    if (snap && snap.version === version) return snap;
    const KINDS = ['flock', 'genlogs', 'other'];
    const strings = [''], idx = new Map([['', 0]]);
    const S = (v) => { if (v == null || v === '') return 0; let i = idx.get(v); if (i === undefined) { i = strings.length; strings.push(v); idx.set(v, i); } return i; };
    const rows = [];
    for (const r of allRows.iterate()) {
      const [t, n] = r.id.split('/');
      rows.push([t[0] + n, Math.round(r.lat * 1e5) / 1e5, Math.round(r.lon * 1e5) / 1e5, Math.max(0, KINDS.indexOf(r.kind)),
                 S(r.direction), S(r.manufacturer), S(r.operator), S(r.mount), S(r.zone), S(r.model)]);
    }
    const body = JSON.stringify({ v: version, kinds: KINDS, fields: ['id', 'lat', 'lon', 'kind', 'direction', 'manufacturer', 'operator', 'mount', 'zone', 'model'], strings, rows });
    snap = { version, count: rows.length, etag: `"cams-${version}-${rows.length}"`, gzip: zlib.gzipSync(body, { level: 6 }), raw: Buffer.from(body) };
    console.log(`[cameras] snapshot v${version}: ${rows.length} cameras, ${(snap.gzip.length / 1048576).toFixed(1)} MB gzipped`);
    return snap;
  }

  function status() {
    const kinds = Object.fromEntries(st.byKind.all().map(r => [r.kind, r.n]));
    const sources = Object.fromEntries(st.bySource.all().map(r => [r.source, r.n]));
    const regs = st.regionsAll.all().filter(r => regions.includes(r.region));
    return {
      total: Object.values(kinds).reduce((a, b) => a + b, 0),
      kinds, sources, ready: isReady(), running, current, lastRunStarted, lastRunFinished,
      regionsOk: regs.filter(r => r.status === 'ok').length, regionsTotal: regs.length,
      regions: regs, syncHours: SYNC_HOURS, enabled: SYNC_ENABLED,
    };
  }

  return { syncAll, startScheduler, camerasInBox, status, isReady, allSnapshot, maxSpan: () => (isReady() ? DB_SPAN : LIVE_SPAN), stop: () => { stopRequested = true; } };
}

module.exports = { createCameraStore, US_REGIONS };
