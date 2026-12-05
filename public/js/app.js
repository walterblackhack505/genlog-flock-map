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
  const KINDS = { flock: 'Flock Safety', genlogs: 'GenLogs', other: 'Other ALPR' };
  let MAX_SPAN = 1.5;
  let allMode = false; // true once every camera is loaded from our database

  async function api(url, opts = {}) {
    const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
    if (r.status === 401) { location.href = '/login'; throw new Error('Logged out'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(data.error || 'Request failed'); e.status = r.status; e.details = data.details; throw e; }
    return data;
  }

  // ---------- user ----------
  let me = null;
  api('/api/me').then(({ user }) => {
    me = user;
    $('meName').textContent = user.full_name;
    $('meCompany').textContent = user.company || user.email;
    if (user.role === 'admin') $('adminLink').style.display = '';
    const f = $('profileForm');
    for (const k of ['full_name', 'company', 'usdot', 'fleet_size', 'email', 'phone']) if (f[k]) f[k].value = user[k] || '';
  }).catch(() => {});

  $('logout').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.href = '/'; };

  // ---------- menu ----------
  const side = $('side');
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

  // ---------- map ----------
  let start = { lat: 39.5, lng: -98.35, z: 5 };
  try { const s = JSON.parse(localStorage.getItem('ts_view') || 'null'); if (s && Number.isFinite(s.lat)) start = s; } catch {}
  const map = L.map('map', { zoomControl: true, worldCopyJump: true, minZoom: 3, maxZoom: 20 }).setView([start.lat, start.lng], start.z);
  map.zoomControl.setPosition('bottomright');
  // Base maps. OSM data everywhere; CARTO serves the tiles (tile.openstreetmap.org blocks most third-party apps).
  const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  map.attributionControl.addAttribution('Cameras: <a href="https://www.openstreetmap.org/copyright">OSM</a> (ODbL), <a href="https://www.findingflock.com/data" target="_blank" rel="noopener">Finding Flock</a>');
  // CARTO needs an API key (CARTO_API_KEY on the server); without one we fall back to keyless Esri tiles.
  const CARTO_ATTR = OSM_ATTR + ' &copy; <a href="https://carto.com/attributions">CARTO</a>';
  const ESRI_ATTR = 'Tiles &copy; <a href="https://www.esri.com">Esri</a>';
  const esri = (svc, attr) => L.tileLayer(`https://server.arcgisonline.com/ArcGIS/rest/services/${svc}/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 19, attribution: attr });
  function setupBaseMaps(cartoKey) {
    const baseMaps = {};
    if (cartoKey) {
      const k = encodeURIComponent(cartoKey);
      const carto = (style) => L.tileLayer(`https://basemaps.cartocdn.com/rastertiles/${style}/{z}/{x}/{y}{r}.png?key=${k}`, { maxZoom: 20, attribution: CARTO_ATTR });
      baseMaps['Streets'] = carto('voyager');
      baseMaps['Dark'] = carto('dark_all');
      baseMaps['Light'] = carto('light_all');
    } else {
      baseMaps['Streets'] = esri('World_Street_Map', ESRI_ATTR + ', HERE, Garmin, ' + OSM_ATTR);
      baseMaps['Dark'] = esri('Canvas/World_Dark_Gray_Base', ESRI_ATTR + ', HERE, Garmin');
      baseMaps['Light'] = esri('Canvas/World_Light_Gray_Base', ESRI_ATTR + ', HERE, Garmin');
    }
    baseMaps['Satellite'] = esri('World_Imagery', ESRI_ATTR + ', Maxar, Earthstar Geographics');
    let baseName = 'Streets';
    try { const b = localStorage.getItem('ts_base'); if (b && baseMaps[b]) baseName = b; } catch {}
    baseMaps[baseName].addTo(map);
    L.control.layers(baseMaps, null, { position: 'bottomleft' }).addTo(map);
    map.on('baselayerchange', (e) => { try { localStorage.setItem('ts_base', e.name); } catch {} });
  }
  api('/api/config').then(c => { setupBaseMaps(c.cartoKey); if (c.maxSpan) MAX_SPAN = c.maxSpan; if (c.ready) loadAll(); else load(); }, () => { setupBaseMaps(null); load(); }).catch(err => showError('basemap', err));

  const groups = {};
  for (const k of Object.keys(KINDS)) {
    groups[k] = typeof L.markerClusterGroup === 'function'
      ? L.markerClusterGroup({ chunkedLoading: true, chunkInterval: 150, chunkDelay: 30, maxClusterRadius: 50, disableClusteringAtZoom: 15, showCoverageOnHover: false, chunkProgress: (done, total) => { if (allMode && done === total) load(); } })
      : L.featureGroup(); // clustering plugin failed to load: plain layer still works
    groups[k].addTo(map);
  }
  const cams = new Map(); // id -> camera (with .marker)
  const enabled = { flock: true, genlogs: true, other: true };

  document.querySelectorAll('.ov.layers input[data-kind]').forEach(cb => {
    cb.addEventListener('change', () => {
      enabled[cb.dataset.kind] = cb.checked;
      cb.checked ? map.addLayer(groups[cb.dataset.kind]) : map.removeLayer(groups[cb.dataset.kind]);
      updateCounts();
    });
  });

  const CARDINAL = { N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5, S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5 };
  function directions(raw) {
    if (!raw) return [];
    return String(raw).split(/[;,]/).map(s => s.trim().toUpperCase()).map(s => {
      if (s in CARDINAL) return CARDINAL[s];
      const n = parseFloat(s); return Number.isFinite(n) ? ((n % 360) + 360) % 360 : null;
    }).filter(v => v !== null).slice(0, 4);
  }
  function icon(c) {
    const cones = directions(c.direction).map(d => `<span class="cone" style="transform:rotate(${d}deg)"></span>`).join('');
    return L.divIcon({ className: '', html: `<div class="cam k-${c.kind}">${cones}<span class="d"></span></div>`, iconSize: [22, 22], iconAnchor: [11, 11], popupAnchor: [0, -8] });
  }
  function popup(c) {
    const osmRef = (c.id.match(/(node|way|relation)\/\d+$/) || [])[0];
    const rows = [
      ['Vendor', c.manufacturer ? esc(c.manufacturer) : '<span class="muted">unknown</span>', true],
      ['Operator', c.operator], ['Model', c.model], ['Facing', c.direction ? esc(c.direction) + (/^\d/.test(c.direction) ? '°' : '') : null, true],
      ['Mount', c.mount], ['Zone', c.zone], ['Location', `${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}`],
      ['Source', c.id.startsWith('ff:') ? 'OpenStreetMap via Finding Flock' : 'OpenStreetMap'],
    ].filter(r => r[1]).map(r => `<tr><td>${r[0]}</td><td>${r[2] ? r[1] : esc(r[1])}</td></tr>`).join('');
    return `<h4 style="color:var(--${c.kind})">${KINDS[c.kind]} camera</h4><table>${rows}</table>
      <div style="margin-top:8px;display:flex;gap:12px">
        ${osmRef ? `<a href="https://www.openstreetmap.org/${osmRef}" target="_blank" rel="noopener">Open in OSM</a>` : ''}
        <a href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${c.lat},${c.lon}" target="_blank" rel="noopener">Street View</a>
      </div>`;
  }
  function addCameras(list) {
    const fresh = { flock: [], genlogs: [], other: [] };
    for (const c of list) {
      if (cams.has(c.id)) continue;
      c.marker = L.marker([c.lat, c.lon], { icon: icon(c) }).bindPopup(() => popup(c), { maxWidth: 300 });
      cams.set(c.id, c);
      fresh[c.kind].push(c.marker);
    }
    for (const k of Object.keys(fresh)) if (fresh[k].length) { if (groups[k].addLayers) groups[k].addLayers(fresh[k]); else fresh[k].forEach(m => groups[k].addLayer(m)); }
  }
  function inView() {
    const b = map.getBounds();
    const out = [];
    for (const c of cams.values()) if (enabled[c.kind] && b.contains([c.lat, c.lon])) out.push(c);
    return out;
  }
  function updateCounts() {
    const b = map.getBounds(); const n = { flock: 0, genlogs: 0, other: 0 };
    for (const c of cams.values()) if (b.contains([c.lat, c.lon])) n[c.kind]++;
    for (const k in n) $('c-' + k).textContent = n[k].toLocaleString();
    return n;
  }

  const status = $('status');
  function setStatus(html, warn) { status.innerHTML = html; status.classList.toggle('warn', !!warn); }

  // Fallback: ask Overpass straight from the user's browser (different IP than the server)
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
    console.error('[TruckSentry] all camera sources failed', errs);
    const e2 = new Error('Camera database unreachable. ' + errs.join(' | '));
    throw e2;
  }

  // Whole US at once from our own database
  async function loadAll() {
    allMode = true;
    setStatus('<span class="spin"></span>Loading all cameras…');
    try {
      const r = await fetch('/api/cameras/all');
      if (r.status === 401) { location.href = '/login'; return; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      const S = d.strings, K = d.kinds;
      const list = d.rows.map(x => ({
        id: x[0].startsWith('ff:') ? x[0] : (x[0][0] === 'n' ? 'node/' : x[0][0] === 'w' ? 'way/' : 'relation/') + x[0].slice(1),
        lat: x[1], lon: x[2], kind: K[x[3]] || 'other',
        direction: S[x[4]] || null, manufacturer: S[x[5]] || null, operator: S[x[6]] || null,
        mount: S[x[7]] || null, zone: S[x[8]] || null, model: S[x[9]] || null,
      }));
      setStatus(`<span class="spin"></span>Drawing ${list.length.toLocaleString()} cameras…`);
      addCameras(list);
      setTimeout(() => load(), 300);
    } catch (err) {
      allMode = false;
      setStatus('⚠️ Could not load all cameras (' + esc(err.message) + '), loading by area', true);
      load();
    }
  }

  let timer = null, reqId = 0;
  async function load() {
    if (allMode) { const c = updateCounts(); setStatus(`${(c.flock + c.genlogs + c.other).toLocaleString()} cameras in view · ${cams.size.toLocaleString()} total`); return; }
    const b = map.getBounds();
    const s = Math.max(-90, b.getSouth()), n = Math.min(90, b.getNorth());
    let w = b.getWest(), e = b.getEast();
    if (e - w >= 360) { w = -180; e = 180; }
    else { w = ((w + 180) % 360 + 360) % 360 - 180; e = w + (b.getEast() - b.getWest()); }
    if (n - s > MAX_SPAN || e - w > MAX_SPAN) {
      const c = updateCounts(); const total = c.flock + c.genlogs + c.other;
      setStatus(`🔎 Zoom in to load cameras${total ? ` · ${total.toLocaleString()} already loaded here` : ''}`, true);
      return;
    }
    if (e > 180) e = 180; // keep it simple at the antimeridian
    const my = ++reqId;
    setStatus('<span class="spin"></span>Loading cameras…');
    try {
      let data;
      try {
        data = await api(`/api/cameras?bbox=${[s, w, n, e].map(v => v.toFixed(4)).join(',')}`);
      } catch (err) {
        if (err.status !== 502) throw err;
        console.warn('[TruckSentry] server could not load cameras, trying from the browser', err.details);
        if (my !== reqId) return;
        setStatus('<span class="spin"></span>Loading cameras (direct)…');
        data = await browserOverpass(s, w, n, e, err.details);
      }
      if (my !== reqId) return;
      addCameras(data.cameras);
      const c = updateCounts(); const total = c.flock + c.genlogs + c.other;
      if (data.truncated) setStatus(`Showing ${data.count.toLocaleString()} of ${data.total.toLocaleString()} cameras · zoom in for all`, true);
      else setStatus(total ? `${total.toLocaleString()} cameras in view` : 'No mapped cameras in this area');
    } catch (err) {
      if (my !== reqId) return;
      if (err.status === 422) { setStatus('🔎 ' + esc(err.message), true); return; }
      setStatus('⚠️ ' + esc(err.message), true);
    }
  }
  map.on('moveend', safe('moveend', () => {
    try { const c = map.getCenter(); localStorage.setItem('ts_view', JSON.stringify({ lat: c.lat, lng: c.lng, z: map.getZoom() })); } catch {}
    updateCounts();
    clearTimeout(timer); timer = setTimeout(safe('load', load), 450);
  }));

  // ---------- search (Nominatim) ----------
  const results = $('searchResults');
  $('searchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const qv = $('searchInput').value.trim();
    if (!qv) return;
    results.style.display = 'block';
    results.innerHTML = '<div><span class="spin"></span>Searching…</div>';
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(qv)}`, { headers: { 'Accept-Language': 'en' } });
      const list = await r.json();
      if (!list.length) { results.innerHTML = '<div class="muted">Nothing found</div>'; return; }
      results.innerHTML = '';
      for (const p of list) {
        const d = document.createElement('div');
        d.textContent = p.display_name;
        d.onclick = () => {
          results.style.display = 'none';
          const bb = p.boundingbox && p.boundingbox.map(Number);
          if (bb && bb[1] - bb[0] < 2) map.fitBounds([[bb[0], bb[2]], [bb[1], bb[3]]], { maxZoom: 14 });
          else map.setView([+p.lat, +p.lon], 11);
        };
        results.appendChild(d);
      }
    } catch { results.innerHTML = '<div class="muted">Search is unavailable right now</div>'; }
  });
  map.on('click', () => { results.style.display = 'none'; });

  // ---------- my location ----------
  let meMarker = null;
  $('locateBtn').onclick = () => {
    if (!navigator.geolocation) return setStatus('Location is not available in this browser', true);
    setStatus('<span class="spin"></span>Finding your location…');
    navigator.geolocation.getCurrentPosition((pos) => {
      const ll = [pos.coords.latitude, pos.coords.longitude];
      if (meMarker) meMarker.remove();
      meMarker = L.circleMarker(ll, { radius: 8, color: '#fff', weight: 3, fillColor: '#2f7cf6', fillOpacity: 1 }).addTo(map).bindPopup('You are here');
      map.setView(ll, 13);
    }, () => setStatus('Could not get your location (permission denied?)', true), { enableHighAccuracy: true, timeout: 10000 });
  };

  // ---------- list view ----------
  function currentRows() {
    const f = $('listFilter').value.trim().toLowerCase();
    return inView().filter(c => !f || [c.manufacturer, c.operator, KINDS[c.kind]].join(' ').toLowerCase().includes(f));
  }
  function renderList() {
    const rows = currentRows();
    const body = $('listBody');
    if (!rows.length) { body.innerHTML = '<tr><td colspan="6" class="empty">No cameras in the current map area. Go to the map, zoom in and wait for cameras to load.</td></tr>'; return; }
    const shown = rows.slice(0, 1000);
    body.innerHTML = shown.map((c, i) => {
      const osmRef = (c.id.match(/(node|way|relation)\/\d+$/) || [])[0];
      return `<tr data-i="${i}" style="cursor:pointer">
        <td><i class="sw" style="background:var(--${c.kind})"></i>${KINDS[c.kind]}</td>
        <td>${esc(c.manufacturer || '—')}</td><td>${esc(c.operator || '—')}</td><td>${esc(c.direction || '—')}</td>
        <td class="muted">${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}</td>
        <td>${osmRef ? `<a href="https://www.openstreetmap.org/${osmRef}" target="_blank" rel="noopener" onclick="event.stopPropagation()">view</a>` : '—'}</td></tr>`;
    }).join('') + (rows.length > 1000 ? `<tr><td colspan="6" class="muted">Showing 1,000 of ${rows.length.toLocaleString()} — zoom in or filter to narrow down.</td></tr>` : '');
    body.querySelectorAll('tr[data-i]').forEach(tr => tr.onclick = () => {
      const c = shown[+tr.dataset.i];
      document.querySelector('.menu-item[data-view="mapView"]').click();
      setTimeout(() => { if (groups[c.kind].zoomToShowLayer) groups[c.kind].zoomToShowLayer(c.marker, () => c.marker.openPopup()); else { map.setView([c.lat, c.lon], 17); c.marker.openPopup(); } }, 80);
    });
  }
  $('listFilter').addEventListener('input', renderList);
  $('csvBtn').onclick = () => {
    const rows = currentRows();
    const q = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const csv = ['type,vendor,operator,direction,lat,lon,osm_url',
      ...rows.map(c => [KINDS[c.kind], c.manufacturer, c.operator, c.direction, c.lat, c.lon, (c.id.match(/(node|way|relation)\/\d+$/) ? 'https://www.openstreetmap.org/' + c.id.match(/(node|way|relation)\/\d+$/)[0] : '')].map(q).join(','))].join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = 'trucksentry-cameras.csv'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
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
