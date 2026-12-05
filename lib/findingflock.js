'use strict';
// Import camera points from Finding Flock's public data snapshot (OpenStreetMap data, ODbL).
// https://www.findingflock.com/data  — the PMTiles link changes with every build, so we read it from that page.
const { readAllPoints } = require('./pmtiles');
const { classify } = require('./overpass');

const DATA_PAGE = process.env.FINDINGFLOCK_DATA_PAGE || 'https://www.findingflock.com/data';
const UA = 'TruckSentry/1.0 (+https://github.com/walterblackhack505/genlog-flock-map)';

async function findPmtilesUrl() {
  if (process.env.FINDINGFLOCK_PMTILES_URL) return process.env.FINDINGFLOCK_PMTILES_URL;
  const r = await fetch(DATA_PAGE, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`Data page HTTP ${r.status}`);
  const html = await r.text();
  const m = html.match(/https?:\/\/[^"'\s<>]+?\.pmtiles/i);
  if (!m) throw new Error('No .pmtiles link found on ' + DATA_PAGE);
  return m[0].replace(/&amp;/g, '&');
}

const pick = (p, names) => { for (const n of names) if (p[n] != null && p[n] !== '') return p[n]; return null; };

// Turn a decoded point into our camera record
function toCamera(pt) {
  const p = pt.props || {};
  // Only trust an OSM reference when it is explicit; ids are kept in their own "ff:" namespace
  let ref = null;
  const raw = pick(p, ['osm_id', 'osmid', '@id', 'osm']);
  const t = String(pick(p, ['osm_type', '@type']) || 'node');
  if (typeof raw === 'string' && /^(node|way|relation)\/\d+$/.test(raw)) ref = raw;
  else if (typeof raw === 'string' && /^[nwr]\d+$/.test(raw)) ref = { n: 'node', w: 'way', r: 'relation' }[raw[0]] + '/' + raw.slice(1);
  else if (raw != null && /^\d+$/.test(String(raw)) && ['node', 'way', 'relation'].includes(t)) ref = `${t}/${raw}`;
  else if (typeof p.id === 'string' && /^(node|way|relation)\/\d+$/.test(p.id)) ref = p.id;
  const manufacturer = pick(p, ['manufacturer', 'vendor', 'brand', 'make']);
  const operator = pick(p, ['operator', 'agency', 'owner']);
  const tags = { manufacturer: manufacturer && String(manufacturer), operator: operator && String(operator), name: pick(p, ['name']) };
  let kind = classify(tags);
  // Finding Flock's own vendor classification, if present
  const vendor = String(pick(p, ['vendor', 'vendor_class', 'category', 'kind']) || '').toLowerCase();
  if (/flock/.test(vendor)) kind = 'flock'; else if (/genlog/.test(vendor)) kind = 'genlogs';
  const dir = pick(p, ['direction', 'camera:direction', 'camera_direction']);
  return {
    id: ref ? `ff:${ref}` : `ff:${pt.lat.toFixed(5)},${pt.lon.toFixed(5)}`,
    lat: Math.round(pt.lat * 1e6) / 1e6, lon: Math.round(pt.lon * 1e6) / 1e6,
    kind, manufacturer: tags.manufacturer || null, operator: tags.operator || null,
    direction: dir != null ? String(dir) : null,
  };
}

async function download() {
  const url = await findPmtilesUrl();
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(180000) });
  if (!r.ok) throw new Error(`PMTiles HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const { header, tilesRead, points } = readAllPoints(buf);
  const seen = new Set();
  const cameras = [];
  for (const pt of points) {
    const c = toCamera(pt);
    const key = c.id;
    if (seen.has(key)) continue; seen.add(key);
    cameras.push(c);
  }
  const sampleProps = points.length ? Object.keys(points[0].props || {}).slice(0, 15) : [];
  return { url, bytes: buf.length, maxZoom: header.maxZoom, tilesRead, cameras, sampleProps };
}

module.exports = { download, toCamera };
