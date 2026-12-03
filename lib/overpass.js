'use strict';
// Overpass API helpers: query with mirror fallback, turn OSM elements into camera records.

const DEFAULT_URLS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const URLS = (process.env.OVERPASS_URLS || DEFAULT_URLS.join(',')).split(',').map(s => s.trim()).filter(Boolean);
const USER_AGENT = 'TruckSentry/1.0 (+https://github.com/walterblackhack505/genlog-flock-map)';

function classify(t) {
  const hay = [t.manufacturer, t.brand, t.operator, t['manufacturer:wikidata'], t.name].filter(Boolean).join(' ').toLowerCase();
  if (/genlog/.test(hay)) return 'genlogs';
  if (/flock/.test(hay) || t['manufacturer:wikidata'] === 'Q108485435') return 'flock';
  return 'other';
}

function normalizeElements(elements) {
  const seen = new Set();
  const out = [];
  for (const el of elements || []) {
    const id = `${el.type}/${el.id}`;
    if (seen.has(id)) continue; seen.add(id);
    const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    const t = el.tags || {};
    out.push({
      id, lat, lon,
      kind: classify(t),
      manufacturer: t.manufacturer || t.brand || null,
      operator: t.operator || null,
      direction: t['camera:direction'] || t.direction || null,
      mount: t['camera:mount'] || null,
      zone: t['surveillance:zone'] || null,
      model: t.model || t['manufacturer:model'] || null,
    });
  }
  return out;
}

function errorText(text) {
  const m = text.match(/<remark>([\s\S]*?)<\/remark>/i) || text.match(/<p><strong[^>]*>Error<\/strong>:([\s\S]*?)<\/p>/i);
  const t = (m ? m[1] : text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return t.slice(0, 200) || 'empty response';
}

// The camera filter, shared by bbox and area queries. `scope` is e.g. "(51.1,-0.2,51.6,0.1)" or "(area.a)".
function cameraFilter(scope) {
  return `(
  nwr["surveillance:type"="ALPR"]${scope};
  nwr["man_made"="surveillance"]["manufacturer"~"genlog",i]${scope};
  nwr["man_made"="surveillance"]["operator"~"genlog",i]${scope};
);
out center tags;`;
}

async function query(ql, { timeoutMs = 60000 } = {}) {
  const errors = [];
  for (const url of URLS) {
    const host = (() => { try { return new URL(url).host; } catch { return url; } })();
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Accept': 'application/json', 'User-Agent': USER_AGENT },
        body: new URLSearchParams({ data: ql }).toString(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await r.text();
      let raw = null;
      if (text.trim().startsWith('{')) { try { raw = JSON.parse(text); } catch {} }
      if (!r.ok || !raw) throw new Error(`HTTP ${r.status}: ${errorText(text)}`);
      if (raw.remark && /error|timed out|out of memory|rate/i.test(raw.remark)) throw new Error(String(raw.remark).slice(0, 200));
      return { raw, host };
    } catch (err) {
      errors.push(`${host}: ${err.message}`);
      console.warn('[overpass]', host, err.message);
    }
  }
  const e = new Error('All Overpass servers failed');
  e.details = errors;
  throw e;
}

module.exports = { classify, normalizeElements, cameraFilter, query, URLS };
