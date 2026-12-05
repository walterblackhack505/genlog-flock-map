'use strict';
// Truck routing + "which cameras are on this route".
// Providers (first that works): OpenRouteService driving-hgv (if ORS_API_KEY), Valhalla truck (FOSSGIS, keyless, max 1 req/s), OSRM car (FOSSGIS).
const UA = 'TruckSentry/1.0 (+https://github.com/walterblackhack505/genlog-flock-map)';
const VALHALLA_URL = process.env.VALHALLA_URL || 'https://valhalla1.openstreetmap.de/route';
const OSRM_URL = process.env.OSRM_URL || 'https://routing.openstreetmap.de/routed-car/route/v1/driving';
const ORS_URL = process.env.ORS_URL || 'https://api.openrouteservice.org/v2/directions/driving-hgv/geojson';

// FOSSGIS routing servers allow max one request per second: serialize calls
let chain = Promise.resolve(), last = 0;
function throttled(fn) {
  const run = chain.then(async () => {
    const wait = Math.max(0, last + 1100 - Date.now());
    if (wait) await new Promise(r => setTimeout(r, wait));
    last = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

function decodePolyline6(str) {
  const out = []; let i = 0, lat = 0, lon = 0;
  while (i < str.length) {
    for (const which of [0, 1]) {
      let shift = 0, result = 0, b;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = (result & 1) ? ~(result >> 1) : (result >> 1);
      if (which === 0) lat += d; else lon += d;
    }
    out.push([lat / 1e6, lon / 1e6]);
  }
  return out;
}

async function viaOrs(a, b) {
  const key = (process.env.ORS_API_KEY || '').trim();
  if (!key) throw new Error('no ORS key');
  const r = await fetch(ORS_URL, {
    method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { Authorization: key, 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ coordinates: [[a.lon, a.lat], [b.lon, b.lat]] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('ORS ' + r.status + ' ' + JSON.stringify(j.error || j).slice(0, 120));
  const f = j.features && j.features[0];
  if (!f) throw new Error('ORS: no route');
  return { provider: 'OpenRouteService (truck)', truck: true, distance_m: f.properties.summary.distance, duration_s: f.properties.summary.duration,
           line: f.geometry.coordinates.map(([lon, lat]) => [lat, lon]) };
}

async function viaValhalla(a, b) {
  return throttled(async () => {
    const r = await fetch(VALHALLA_URL, {
      method: 'POST', signal: AbortSignal.timeout(45000),
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ locations: [{ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon }], costing: 'truck', units: 'kilometers', directions_type: 'none' }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.trip) throw new Error('Valhalla ' + r.status + ' ' + (j.error || j.status_message || '').toString().slice(0, 120));
    const line = [];
    for (const leg of j.trip.legs) for (const p of decodePolyline6(leg.shape)) line.push(p);
    return { provider: 'Valhalla (truck)', truck: true, distance_m: j.trip.summary.length * 1000, duration_s: j.trip.summary.time, line };
  });
}

async function viaOsrm(a, b) {
  return throttled(async () => {
    const r = await fetch(`${OSRM_URL}/${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson`, {
      signal: AbortSignal.timeout(30000), headers: { 'User-Agent': UA },
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.routes || !j.routes[0]) throw new Error('OSRM ' + r.status + ' ' + (j.message || '').slice(0, 120));
    const rt = j.routes[0];
    return { provider: 'OSRM (car profile)', truck: false, distance_m: rt.distance, duration_s: rt.duration, line: rt.geometry.coordinates.map(([lon, lat]) => [lat, lon]) };
  });
}

async function getRoute(a, b) {
  const errors = [];
  for (const fn of [viaOrs, viaValhalla, viaOsrm]) {
    try { return await fn(a, b); }
    catch (e) { if (e.message !== 'no ORS key') errors.push(e.message); }
  }
  const err = new Error('Could not build a route right now');
  err.status = 502; err.details = errors;
  throw err;
}

// ---- cameras near a polyline ----
const CELL = 0.05; // degrees
function buildIndex(cameras) {
  const grid = new Map();
  for (const c of cameras) {
    const k = Math.floor(c.lat / CELL) + ':' + Math.floor(c.lon / CELL);
    let arr = grid.get(k); if (!arr) grid.set(k, arr = []);
    arr.push(c);
  }
  return grid;
}

function camerasAlong(line, grid, bufferM) {
  const R = 6371008.8, rad = Math.PI / 180;
  const best = new Map(); // camera -> { off, along }
  let cum = 0;
  const padDeg = bufferM / 111000 + 0.001;
  for (let i = 0; i < line.length - 1; i++) {
    const [la1, lo1] = line[i], [la2, lo2] = line[i + 1];
    const kx = Math.cos(((la1 + la2) / 2) * rad) * R * rad, ky = R * rad; // meters per degree
    const sx = (lo2 - lo1) * kx, sy = (la2 - la1) * ky, segLen2 = sx * sx + sy * sy, segLen = Math.sqrt(segLen2);
    const padLon = padDeg / Math.max(0.2, Math.cos(la1 * rad));
    const minLa = Math.min(la1, la2) - padDeg, maxLa = Math.max(la1, la2) + padDeg;
    const minLo = Math.min(lo1, lo2) - padLon, maxLo = Math.max(lo1, lo2) + padLon;
    for (let gy = Math.floor(minLa / CELL); gy <= Math.floor(maxLa / CELL); gy++) {
      for (let gx = Math.floor(minLo / CELL); gx <= Math.floor(maxLo / CELL); gx++) {
        const arr = grid.get(gy + ':' + gx); if (!arr) continue;
        for (const c of arr) {
          const px = (c.lon - lo1) * kx, py = (c.lat - la1) * ky;
          let t = segLen2 ? (px * sx + py * sy) / segLen2 : 0; t = Math.max(0, Math.min(1, t));
          const dx = px - t * sx, dy = py - t * sy, d = Math.sqrt(dx * dx + dy * dy);
          if (d > bufferM) continue;
          const prev = best.get(c);
          if (!prev || d < prev.off) best.set(c, { off: d, along: cum + t * segLen });
        }
      }
    }
    cum += segLen;
  }
  return [...best.entries()].map(([c, v]) => ({ ...c, offset_m: Math.round(v.off), along_m: Math.round(v.along) }))
    .sort((x, y) => x.along_m - y.along_m);
}

// Reduce very long lines for the browser (keeps shape, drops near-duplicate points)
function simplifyForClient(line, maxPts = 6000) {
  if (line.length <= maxPts) return line;
  const step = line.length / maxPts, out = [];
  for (let i = 0; i < line.length; i += step) out.push(line[Math.floor(i)]);
  out.push(line[line.length - 1]);
  return out;
}

module.exports = { getRoute, buildIndex, camerasAlong, simplifyForClient, decodePolyline6 };
