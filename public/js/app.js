(() => {
  'use strict';
  function showError(where, err) {
    console.error('[TruckSentry]', where, err);
    const el = document.getElementById('status');
    if (el) { el.textContent = '⚠️ ' + where + ': ' + (err && (err.stack || err.message) || err).toString().split('\n').slice(0, 2).join(' | '); el.classList.add('warn'); }
  }
  window.addEventListener('error', (e) => showError('Script error', e.error || (e.message + ' @ ' + e.filename + ':' + e.lineno)));
  window.addEventListener('unhandledrejection', (e) => showError('Promise error', e.reason));
  const safe = (where, fn) => function (...a) { try { return fn.apply(this, a); } catch (err) { showError(where, err); } };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtN = (n) => Number(n || 0).toLocaleString('en-US');
  const KINDS = { flock: 'Flock Safety', genlogs: 'GenLogs', other: 'Other ALPR' };
  const KIND_LIST = ['flock', 'other', 'genlogs']; // draw order: rarest on top
  const COLORS = { flock: '#6d8dff', genlogs: '#fbbf24', other: '#d48cff' };
  let MAX_SPAN = 1.5;
  let allMode = false; // true once every camera is loaded from our database
  let routeSet = null, routeCams = []; // cameras on the current route

  async function api(url, opts = {}) {
    const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
    if (r.status === 401) { location.href = '/login'; throw new Error('Logged out'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(data.error || 'Request failed'); e.status = r.status; e.details = data.details; throw e; }
    return data;
  }

  // ---------- user ----------
  api('/api/me').then(({ user }) => {
    $('meName').textContent = user.full_name;
    $('meCompany').textContent = user.company || user.email;
    if (user.role === 'admin') $('adminLink').style.display = '';
    const f = $('profileForm');
    for (const k of ['full_name', 'company', 'usdot', 'fleet_size', 'email', 'phone']) if (f[k]) f[k].value = user[k] || '';
  }).catch(() => {});
  $('logout').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.href = '/'; };

  // ---------- menu / sidebar ----------
  const side = $('side'), shell = document.querySelector('.shell');
  document.querySelectorAll('.menu-item[data-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.menu-item[data-view]').forEach(b => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === btn.dataset.view));
      side.classList.remove('open');
      if (btn.dataset.view === 'mapView') setTimeout(() => map.invalidateSize(), 50);
      if (btn.dataset.view === 'listView') renderList();
    });
  });
  $('burger').onclick = () => side.classList.toggle('open');
  try { if (localStorage.getItem('ts_side') === 'min') shell.classList.add('mini'); } catch {}
  $('collapse').onclick = () => {
    shell.classList.toggle('mini');
    try { localStorage.setItem('ts_side', shell.classList.contains('mini') ? 'min' : ''); } catch {}
    setTimeout(() => map.invalidateSize(), 220);
  };

  // ---------- map ----------
  let start = { lat: 38.5, lng: -96.5, z: 5 };
  try { const s = JSON.parse(localStorage.getItem('ts_view') || 'null'); if (s && Number.isFinite(s.lat)) start = s; } catch {}
  const map = L.map('map', { zoomControl: false, worldCopyJump: true, minZoom: 3, maxZoom: 20 }).setView([start.lat, start.lng], start.z);
  map.createPane('routePane'); map.getPane('routePane').style.zIndex = 390; // under the camera dots
  const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  map.attributionControl.setPrefix('<a href="https://leafletjs.com">Leaflet</a>');
  map.attributionControl.addAttribution('Cameras: ' + OSM_ATTR + ' (ODbL) via <a href="https://www.findingflock.com/data" target="_blank" rel="noopener">Finding Flock</a>');
  const CARTO_ATTR = OSM_ATTR + ' &copy; <a href="https://carto.com/attributions">CARTO</a>';
  const ESRI_ATTR = 'Tiles &copy; <a href="https://www.esri.com">Esri</a>';
  const esri = (svc, attr) => L.tileLayer(`https://server.arcgisonline.com/ArcGIS/rest/services/${svc}/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 19, attribution: attr });
  let baseLayer = null; const baseMaps = {};
  function setupBaseMaps(cartoKey) {
    if (cartoKey) {
      const k = encodeURIComponent(cartoKey);
      const carto = (style) => L.tileLayer(`https://basemaps.cartocdn.com/rastertiles/${style}/{z}/{x}/{y}{r}.png?key=${k}`, { maxZoom: 20, attribution: CARTO_ATTR });
      baseMaps.Dark = carto('dark_all'); baseMaps.Streets = carto('voyager'); baseMaps.Light = carto('light_all');
    } else {
      baseMaps.Dark = esri('Canvas/World_Dark_Gray_Base', ESRI_ATTR + ', HERE, Garmin');
      baseMaps.Streets = esri('World_Street_Map', ESRI_ATTR + ', HERE, Garmin, ' + OSM_ATTR);
      baseMaps.Light = esri('Canvas/World_Light_Gray_Base', ESRI_ATTR + ', HERE, Garmin');
    }
    baseMaps.Satellite = esri('World_Imagery', ESRI_ATTR + ', Maxar, Earthstar Geographics');
    let name = 'Dark';
    try { const b = localStorage.getItem('ts_base2'); if (b && baseMaps[b]) name = b; } catch {}
    setBase(name);
    $('baseSwitch').innerHTML = Object.keys(baseMaps).map(n => `<button type="button" data-base="${n}">${n}</button>`).join('');
    $('baseSwitch').querySelectorAll('button').forEach(b => b.onclick = () => setBase(b.dataset.base));
    markBase(name);
  }
  function markBase(name) { $('baseSwitch').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.base === name)); }
  function setBase(name) {
    if (baseLayer) map.removeLayer(baseLayer);
    baseLayer = baseMaps[name].addTo(map);
    document.body.classList.toggle('light-map', name !== 'Dark' && name !== 'Satellite');
    try { localStorage.setItem('ts_base2', name); } catch {}
    markBase(name);
  }

  // ---------- camera dots: one fast canvas layer for every camera ----------
  const cams = new Map(); // id -> camera
  let pts = [];           // array of cameras, for drawing
  const enabled = { flock: true, genlogs: true, other: true };
  const CARDINAL = { N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5, S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5 };
  function directions(raw) {
    if (!raw) return [];
    return String(raw).split(/[;,]/).map(s => s.trim().toUpperCase()).map(s => {
      if (s in CARDINAL) return CARDINAL[s];
      const n = parseFloat(s); return Number.isFinite(n) ? ((n % 360) + 360) % 360 : null;
    }).filter(v => v !== null).slice(0, 4);
  }

  const DotLayer = L.Layer.extend({
    onAdd(m) {
      this._canvas = L.DomUtil.create('canvas', 'dot-layer leaflet-zoom-hide');
      m.getPanes().overlayPane.appendChild(this._canvas);
      this._ctx = this._canvas.getContext('2d');
      m.on('moveend zoomend resize viewreset', this.redraw, this);
      this.redraw();
    },
    onRemove(m) { L.DomUtil.remove(this._canvas); m.off('moveend zoomend resize viewreset', this.redraw, this); },
    redraw() {
      const m = this._map; if (!m) return;
      const size = m.getSize(), dpr = window.devicePixelRatio || 1;
      const c = this._canvas;
      c.width = size.x * dpr; c.height = size.y * dpr; c.style.width = size.x + 'px'; c.style.height = size.y + 'px';
      L.DomUtil.setPosition(c, m.containerPointToLayerPoint([0, 0]));
      const ctx = this._ctx; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, size.x, size.y);
      const z = m.getZoom();
      const r = z <= 4 ? 1.3 : z <= 6 ? 1.7 : z <= 8 ? 2.3 : z <= 10 ? 3 : z <= 12 ? 4 : z <= 14 ? 5.5 : 7;
      const b = m.getBounds().pad(0.05);
      const S = b.getSouth(), N = b.getNorth(), W = b.getWest(), E = b.getEast();
      const counts = { flock: 0, genlogs: 0, other: 0 };
      const vb = m.getBounds();
      // screen positions kept for click hit-testing
      const hx = [], hy = [], hc = [];
      for (const kind of KIND_LIST) {
        ctx.fillStyle = COLORS[kind];
        ctx.globalAlpha = routeSet ? 0.16 : (z <= 6 ? 0.75 : 0.95);
        ctx.beginPath();
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          if (p.kind !== kind) continue;
          if (p.lat < S || p.lat > N || p.lon < W || p.lon > E) continue;
          if (p.lat >= vb.getSouth() && p.lat <= vb.getNorth() && p.lon >= vb.getWest() && p.lon <= vb.getEast()) counts[kind]++;
          if (!enabled[kind]) continue;
          const sp = m.latLngToContainerPoint([p.lat, p.lon]);
          if (z >= 15) {
            for (const d of directions(p.direction)) { // field-of-view wedge
              const a = (d - 90) * Math.PI / 180;
              ctx.moveTo(sp.x, sp.y); ctx.arc(sp.x, sp.y, 26, a - 0.45, a + 0.45); ctx.lineTo(sp.x, sp.y);
            }
          }
          ctx.moveTo(sp.x + r, sp.y); ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
          hx.push(sp.x); hy.push(sp.y); hc.push(p);
        }
        ctx.fill();
        if (z >= 11) { ctx.globalAlpha = 0.9; ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.lineWidth = 1.2; ctx.stroke(); }
      }
      ctx.globalAlpha = 1;
      if (routeSet) { // cameras on the planned route: bigger, ringed, on top
        const rr = Math.max(r + 1.5, 4);
        for (const p of routeCams) {
          if (!enabled[p.kind] || p.lat < S || p.lat > N || p.lon < W || p.lon > E) continue;
          const sp = m.latLngToContainerPoint([p.lat, p.lon]);
          ctx.beginPath(); ctx.arc(sp.x, sp.y, rr, 0, Math.PI * 2);
          ctx.fillStyle = COLORS[p.kind]; ctx.fill();
          ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
          hx.push(sp.x); hy.push(sp.y); hc.push(p);
        }
      }
      this._hit = { hx, hy, hc, r: routeSet ? Math.max(r, 4) : r };
      onDrawn(counts);
    },
    nearest(pt) {
      const h = this._hit; if (!h) return null;
      let best = null, bd = (h.r + 6) * (h.r + 6);
      for (let i = 0; i < h.hx.length; i++) {
        const dx = h.hx[i] - pt.x, dy = h.hy[i] - pt.y, d = dx * dx + dy * dy;
        if (d < bd) { bd = d; best = h.hc[i]; }
      }
      return best;
    },
  });
  const dots = new DotLayer().addTo(map);

  function popupHtml(c) {
    const osmRef = (c.id.match(/(node|way|relation)\/\d+$/) || [])[0];
    const rows = [
      ['Vendor', c.manufacturer ? esc(c.manufacturer) : '<span class="muted">unknown</span>', true],
      ['Operator', c.operator], ['Model', c.model], ['Facing', c.direction ? esc(c.direction) + (/^\d/.test(c.direction) ? '°' : '') : null, true],
      ['Mount', c.mount], ['Zone', c.zone], ['Location', `${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}`],
    ].filter(r => r[1]).map(r => `<tr><td>${r[0]}</td><td>${r[2] ? r[1] : esc(r[1])}</td></tr>`).join('');
    return `<div class="pop-kind"><i style="background:${COLORS[c.kind]}"></i>${KINDS[c.kind]}</div><table>${rows}</table>
      <div class="pop-links">
        <a href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${c.lat},${c.lon}" target="_blank" rel="noopener">Street View ↗</a>
        ${osmRef ? `<a href="https://www.openstreetmap.org/${osmRef}" target="_blank" rel="noopener">OpenStreetMap ↗</a>` : ''}
      </div>`;
  }
  function openCamera(c) { L.popup({ maxWidth: 300, offset: [0, -4] }).setLatLng([c.lat, c.lon]).setContent(popupHtml(c)).openOn(map); }
  map.on('click', (e) => {
    $('searchResults').style.display = 'none';
    const c = dots.nearest(e.containerPoint);
    if (c) openCamera(c);
  });
  let hoverRaf = 0;
  map.on('mousemove', (e) => {
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => { hoverRaf = 0; map.getContainer().style.cursor = dots.nearest(e.containerPoint) ? 'pointer' : ''; });
  });

  function addCameras(list) {
    for (const c of list) if (!cams.has(c.id)) cams.set(c.id, c);
    pts = Array.from(cams.values());
    $('totalCount').textContent = fmtN(pts.length);
    dots.redraw();
  }
  function inView() {
    const b = map.getBounds();
    return pts.filter(c => enabled[c.kind] && b.contains([c.lat, c.lon]));
  }

  // layer toggles
  document.querySelectorAll('.kind-row[data-kind]').forEach(row => {
    row.addEventListener('click', () => {
      const k = row.dataset.kind;
      enabled[k] = !enabled[k];
      row.classList.toggle('off', !enabled[k]);
      dots.redraw();
    });
  });

  const status = $('status');
  function setStatus(html, warn) { status.innerHTML = html; status.classList.toggle('warn', !!warn); }
  function onDrawn(counts) {
    for (const k in counts) $('c-' + k).textContent = fmtN(counts[k]);
    const inv = KIND_LIST.reduce((a, k) => a + (enabled[k] ? counts[k] : 0), 0);
    $('inView').textContent = fmtN(inv);
  }

  // ---------- data loading ----------
  const BROWSER_OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
  function classify(t) {
    const hay = [t.manufacturer, t.brand, t.operator, t['manufacturer:wikidata'], t.name].filter(Boolean).join(' ').toLowerCase();
    if (/genlog/.test(hay)) return 'genlogs';
    if (/flock/.test(hay) || t['manufacturer:wikidata'] === 'Q108485435') return 'flock';
    return 'other';
  }
  async function browserOverpass(s, w, n, e, serverErrors) {
    const bbox = [s, w, n, e].map(v => v.toFixed(4)).join(',');
    const query = `[out:json][timeout:60];(nwr["surveillance:type"="ALPR"](${bbox});nwr["man_made"="surveillance"]["manufacturer"~"genlog",i](${bbox});nwr["man_made"="surveillance"]["operator"~"genlog",i](${bbox}););out center tags;`;
    const errs = [...(serverErrors || []).map(x => 'server→' + x)];
    for (const url of BROWSER_OVERPASS) {
      try {
        const r = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }) });
        const text = await r.text();
        if (!r.ok || !text.trim().startsWith('{')) {
          const m = text.match(/<strong[^>]*>Error<\/strong>:([\s\S]*?)<\/p>/i) || text.match(/<remark>([\s\S]*?)<\/remark>/i);
          throw new Error('HTTP ' + r.status + ' ' + (m ? m[1] : text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160));
        }
        const raw = JSON.parse(text);
        const seen = new Set(), cameras = [];
        for (const el of raw.elements || []) {
          const id = el.type + '/' + el.id; if (seen.has(id)) continue; seen.add(id);
          const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon; if (lat == null) continue;
          const t = el.tags || {};
          cameras.push({ id, lat, lon, kind: classify(t), manufacturer: t.manufacturer || t.brand || null, operator: t.operator || null,
            direction: t['camera:direction'] || t.direction || null, mount: t['camera:mount'] || null, zone: t['surveillance:zone'] || null,
            model: t.model || t['manufacturer:model'] || null });
        }
        return { cameras };
      } catch (err) { errs.push('browser→' + new URL(url).host + ': ' + err.message); }
    }
    throw new Error('Camera database unreachable. ' + errs.join(' | '));
  }

  async function loadAll() {
    allMode = true;
    setStatus('<span class="spin"></span>Loading every camera…');
    try {
      const r = await fetch('/api/cameras/all');
      if (r.status === 401) { location.href = '/login'; return; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      const S = d.strings, K = d.kinds;
      addCameras(d.rows.map(x => ({
        id: x[0].startsWith('ff:') ? x[0] : (x[0][0] === 'n' ? 'node/' : x[0][0] === 'w' ? 'way/' : 'relation/') + x[0].slice(1),
        lat: x[1], lon: x[2], kind: K[x[3]] || 'other',
        direction: S[x[4]] || null, manufacturer: S[x[5]] || null, operator: S[x[6]] || null,
        mount: S[x[7]] || null, zone: S[x[8]] || null, model: S[x[9]] || null,
      })));
      const upd = d.updated ? new Date(d.updated).toLocaleDateString('en-US', { month: 'long', day: 'numeric' }) : null;
      setStatus(`Documented by OpenStreetMap contributors${upd ? `. Data updated ${upd}` : ''}. Click any dot for details.`);
    } catch (err) {
      allMode = false;
      setStatus('⚠️ Could not load all cameras (' + esc(err.message) + '), loading by area', true);
      load();
    }
  }

  let timer = null, reqId = 0;
  async function load() {
    if (allMode) return;
    const b = map.getBounds();
    const s = Math.max(-90, b.getSouth()), n = Math.min(90, b.getNorth());
    let w = b.getWest(), e = b.getEast();
    if (e - w >= 360) { w = -180; e = 180; }
    else { w = ((w + 180) % 360 + 360) % 360 - 180; e = w + (b.getEast() - b.getWest()); }
    if (n - s > MAX_SPAN || e - w > MAX_SPAN) { setStatus('🔎 The camera database is still loading. Zoom in to a city to load cameras there.', true); return; }
    if (e > 180) e = 180;
    const my = ++reqId;
    setStatus('<span class="spin"></span>Loading cameras in this area…');
    try {
      let data;
      try { data = await api(`/api/cameras?bbox=${[s, w, n, e].map(v => v.toFixed(4)).join(',')}`); }
      catch (err) {
        if (err.status !== 502) throw err;
        if (my !== reqId) return;
        setStatus('<span class="spin"></span>Loading cameras (direct)…');
        data = await browserOverpass(s, w, n, e, err.details);
      }
      if (my !== reqId) return;
      addCameras(data.cameras);
      setStatus(data.truncated ? `Showing ${fmtN(data.count)} of ${fmtN(data.total)} here · zoom in for all` : 'Cameras for this area loaded. Full map appears once the database finishes loading.', !!data.truncated);
    } catch (err) {
      if (my !== reqId) return;
      setStatus((err.status === 422 ? '🔎 ' : '⚠️ ') + esc(err.message), true);
    }
  }
  map.on('moveend', safe('moveend', () => {
    try { const c = map.getCenter(); localStorage.setItem('ts_view', JSON.stringify({ lat: c.lat, lng: c.lng, z: map.getZoom() })); } catch {}
    if (!allMode) { clearTimeout(timer); timer = setTimeout(safe('load', load), 450); }
  }));

  api('/api/config').then(c => {
    setupBaseMaps(c.cartoKey);
    if (c.maxSpan) MAX_SPAN = c.maxSpan;
    if (c.ready) loadAll(); else load();
  }, () => { setupBaseMaps(null); load(); }).catch(err => showError('startup', err));

  // ---------- map controls ----------
  $('zoomIn').onclick = () => map.zoomIn();
  $('zoomOut').onclick = () => map.zoomOut();
  $('homeBtn').onclick = () => map.setView([38.5, -96.5], 5);
  let meMarker = null;
  $('locateBtn').onclick = () => {
    if (!navigator.geolocation) return setStatus('Location is not available in this browser', true);
    navigator.geolocation.getCurrentPosition((pos) => {
      const ll = [pos.coords.latitude, pos.coords.longitude];
      if (meMarker) meMarker.remove();
      meMarker = L.circleMarker(ll, { radius: 8, color: '#fff', weight: 3, fillColor: '#2f7cf6', fillOpacity: 1 }).addTo(map).bindPopup('You are here');
      map.setView(ll, 13);
    }, () => setStatus('Could not get your location (permission denied?)', true), { enableHighAccuracy: true, timeout: 10000 });
  };

  // ---------- search (Nominatim) ----------
  const results = $('searchResults');
  $('searchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const qv = $('searchInput').value.trim();
    if (!qv) return;
    results.style.display = 'block';
    results.innerHTML = '<div><span class="spin"></span>Searching…</div>';
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&countrycodes=us&q=${encodeURIComponent(qv)}`, { headers: { 'Accept-Language': 'en' } });
      const list = await r.json();
      if (!list.length) { results.innerHTML = '<div class="muted">Nothing found</div>'; return; }
      results.innerHTML = '';
      for (const p of list) {
        const d = document.createElement('div');
        d.textContent = p.display_name;
        d.onclick = () => {
          results.style.display = 'none';
          const bb = p.boundingbox && p.boundingbox.map(Number);
          if (bb && bb[1] - bb[0] < 3) map.fitBounds([[bb[0], bb[2]], [bb[1], bb[3]]], { maxZoom: 14 });
          else map.setView([+p.lat, +p.lon], 10);
        };
        results.appendChild(d);
      }
    } catch { results.innerHTML = '<div class="muted">Search is unavailable right now</div>'; }
  });

  // ---------- list view ----------
  function currentRows() {
    const f = $('listFilter').value.trim().toLowerCase();
    return inView().filter(c => !f || [c.manufacturer, c.operator, KINDS[c.kind]].join(' ').toLowerCase().includes(f));
  }
  function renderList() {
    const rows = currentRows();
    const body = $('listBody');
    if (!rows.length) { body.innerHTML = '<tr><td colspan="6" class="empty">No cameras in the current map area.</td></tr>'; return; }
    const shown = rows.slice(0, 1000);
    body.innerHTML = shown.map((c, i) => {
      const osmRef = (c.id.match(/(node|way|relation)\/\d+$/) || [])[0];
      return `<tr data-i="${i}" style="cursor:pointer">
        <td><i class="sw" style="background:${COLORS[c.kind]}"></i>${KINDS[c.kind]}</td>
        <td>${esc(c.manufacturer || '—')}</td><td>${esc(c.operator || '—')}</td><td>${esc(c.direction || '—')}</td>
        <td class="muted">${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}</td>
        <td>${osmRef ? `<a href="https://www.openstreetmap.org/${osmRef}" target="_blank" rel="noopener" onclick="event.stopPropagation()">view</a>` : '—'}</td></tr>`;
    }).join('') + (rows.length > 1000 ? `<tr><td colspan="6" class="muted">Showing 1,000 of ${fmtN(rows.length)}. Zoom in or filter to narrow down.</td></tr>` : '');
    body.querySelectorAll('tr[data-i]').forEach(tr => tr.onclick = () => {
      const c = shown[+tr.dataset.i];
      document.querySelector('.menu-item[data-view="mapView"]').click();
      setTimeout(() => { map.setView([c.lat, c.lon], 17); setTimeout(() => openCamera(c), 300); }, 80);
    });
  }
  $('listFilter').addEventListener('input', renderList);
  $('csvBtn').onclick = () => {
    const rows = currentRows();
    const q = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const csv = ['type,vendor,operator,direction,lat,lon,osm_url',
      ...rows.map(c => { const ref = (c.id.match(/(node|way|relation)\/\d+$/) || [])[0];
        return [KINDS[c.kind], c.manufacturer, c.operator, c.direction, c.lat, c.lon, ref ? 'https://www.openstreetmap.org/' + ref : ''].map(q).join(','); })].join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = 'trucksentry-cameras.csv'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  // ---------- panel tabs ----------
  document.querySelectorAll('.ptabs button').forEach(b => b.onclick = () => {
    document.querySelectorAll('.ptabs button').forEach(x => x.classList.toggle('on', x === b));
    $('tab-overview').hidden = b.dataset.tab !== 'overview';
    $('tab-route').hidden = b.dataset.tab !== 'route';
  });

  // ---------- route check ----------
  const routeLayers = [];
  let myPos = null;
  const rMsg = (html, warn) => { $('routeMsg').innerHTML = html; $('routeMsg').classList.toggle('warn', !!warn); };
  async function geocode(text) {
    const t = text.trim();
    if (!t) throw new Error('Enter both From and To');
    if (/^my location$/i.test(t) && myPos) return { lat: myPos[0], lon: myPos[1], name: 'My location' };
    const m = t.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (m) return { lat: +m[1], lon: +m[2], name: t };
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=us&q=${encodeURIComponent(t)}`, { headers: { 'Accept-Language': 'en' } });
    const list = await r.json().catch(() => []);
    if (!list.length) throw new Error(`Could not find "${esc(t)}"`);
    return { lat: +list[0].lat, lon: +list[0].lon, name: list[0].display_name };
  }
  $('rMe').onclick = () => {
    if (!navigator.geolocation) return rMsg('Location is not available in this browser', true);
    rMsg('<span class="spin"></span>Finding your location…');
    navigator.geolocation.getCurrentPosition(p => { myPos = [p.coords.latitude, p.coords.longitude]; $('rFrom').value = 'My location'; rMsg(''); },
      () => rMsg('Could not get your location', true), { enableHighAccuracy: true, timeout: 10000 });
  };
  $('rSwap').onclick = () => { const a = $('rFrom').value; $('rFrom').value = $('rTo').value; $('rTo').value = a; };
  function clearRoute() {
    routeLayers.splice(0).forEach(l => map.removeLayer(l));
    routeSet = null; routeCams = []; lastRoute = null;
    $('routeResult').hidden = true; rMsg('');
    dots.redraw();
  }
  $('rClear').onclick = clearRoute;
  const mi = (m) => m / 1609.344;
  const dur = (s) => { const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h}h ${m}m` : `${m}m`; };
  let lastRoute = null;
  $('routeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('rGo').disabled = true;
    try {
      rMsg('<span class="spin"></span>Finding places…');
      const [a, b] = await Promise.all([geocode($('rFrom').value), geocode($('rTo').value)]);
      rMsg('<span class="spin"></span>Building truck route and checking cameras…');
      const d = await api(`/api/route?from=${a.lat},${a.lon}&to=${b.lat},${b.lon}&buffer=${$('rBuffer').value}`);
      routeLayers.splice(0).forEach(l => map.removeLayer(l));
      const line = L.polyline(d.line, { pane: 'routePane', color: '#38bdf8', weight: 5, opacity: 0.85 }).addTo(map);
      const casing = L.polyline(d.line, { pane: 'routePane', color: '#0b1020', weight: 9, opacity: 0.6 });
      casing.addTo(map); line.bringToFront && line.bringToFront();
      const A = L.circleMarker(d.line[0], { pane: 'routePane', radius: 8, color: '#fff', weight: 3, fillColor: '#34d399', fillOpacity: 1 }).addTo(map).bindPopup('From: ' + esc(a.name));
      const B = L.circleMarker(d.line[d.line.length - 1], { pane: 'routePane', radius: 8, color: '#fff', weight: 3, fillColor: '#f87171', fillOpacity: 1 }).addTo(map).bindPopup('To: ' + esc(b.name));
      routeLayers.push(casing, line, A, B);
      addCameras(d.cameras);
      routeCams = d.cameras.map(c => cams.get(c.id) ? Object.assign(cams.get(c.id), { along_m: c.along_m, offset_m: c.offset_m }) : c);
      routeSet = new Set(routeCams.map(c => c.id));
      lastRoute = { a, b, d };
      map.fitBounds(line.getBounds(), { paddingTopLeft: [Math.min(400, window.innerWidth * 0.4), 30], paddingBottomRight: [70, 30] });
      dots.redraw();
      // summary
      $('rDist').textContent = mi(d.distance_m).toFixed(mi(d.distance_m) < 100 ? 1 : 0);
      $('rTime').textContent = dur(d.duration_s);
      $('rCams').textContent = fmtN(d.cameras.length);
      $('rKinds').innerHTML = KIND_LIST.filter(k => d.counts[k]).map(k => `<span><i style="background:${COLORS[k]}"></i>${KINDS[k]}: <b>${fmtN(d.counts[k])}</b></span>`).join('');
      $('rList').innerHTML = d.cameras.length ? routeCams.map((c, i) => `
        <div class="ritem" data-i="${i}"><div class="mi">mi ${mi(c.along_m).toFixed(1)}</div><i style="background:${COLORS[c.kind]}"></i>
          <div class="d"><b>${esc(c.operator || c.manufacturer || KINDS[c.kind])}</b><span>${KINDS[c.kind]} · ${c.offset_m} m from road</span></div></div>`).join('')
        : `<div class="rempty">No mapped cameras within ${d.buffer} m of this route.</div>`;
      $('rList').querySelectorAll('.ritem').forEach(el => el.onclick = () => { const c = routeCams[+el.dataset.i]; map.setView([c.lat, c.lon], 16); setTimeout(() => openCamera(c), 250); });
      $('rProvider').textContent = `Route by ${d.provider}${d.truck ? '' : ' — truck restrictions not applied'}.` + (d.databaseReady ? '' : ' Camera database is still loading; results may be incomplete.');
      $('routeResult').hidden = false;
      rMsg('');
    } catch (err) {
      rMsg('⚠️ ' + esc(err.message) + (err.details ? '<br><span style="font-size:11px">' + esc(err.details.join(' | ')) + '</span>' : ''), true);
    } finally { $('rGo').disabled = false; }
  });
  $('rCsv').onclick = () => {
    if (!lastRoute) return;
    const q = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const csv = ['mile,type,vendor,operator,direction,meters_from_road,lat,lon',
      ...routeCams.map(c => [mi(c.along_m).toFixed(2), KINDS[c.kind], c.manufacturer, c.operator, c.direction, c.offset_m, c.lat, c.lon].map(q).join(','))].join('\n');
    const el = document.createElement('a');
    el.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    el.download = 'route-cameras.csv'; el.click();
    setTimeout(() => URL.revokeObjectURL(el.href), 1000);
  };

  // ---------- account ----------
  function flash(el, text, ok) { el.textContent = text; el.className = 'alert ' + (ok ? 'ok' : 'err'); }
  $('profileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const { user } = await api('/api/me', { method: 'PUT', body: JSON.stringify({
        full_name: f.full_name.value, company: f.company.value, usdot: f.usdot.value, fleet_size: f.fleet_size.value, phone: f.phone.value }) });
      $('meName').textContent = user.full_name; $('meCompany').textContent = user.company || user.email;
      flash($('profileMsg'), 'Saved', true);
    } catch (err) { flash($('profileMsg'), err.message); }
  });
  $('pwForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api('/api/me/password', { method: 'POST', body: JSON.stringify({ current: f.current.value, next: f.next.value }) });
      f.reset(); flash($('pwMsg'), 'Password updated', true);
    } catch (err) { flash($('pwMsg'), err.message); }
  });
})();
