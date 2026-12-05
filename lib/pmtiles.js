'use strict';
// Minimal, dependency-free reader for PMTiles v3 archives containing Mapbox Vector Tiles with point features.
// Reads every tile at the archive's max zoom and returns all point features with their properties.
const zlib = require('node:zlib');

function decompress(buf, kind) {
  switch (kind) {
    case 0: case 1: return buf;                       // unknown / none
    case 2: return zlib.gunzipSync(buf);              // gzip
    case 3: return zlib.brotliDecompressSync(buf);    // brotli
    case 4:
      if (typeof zlib.zstdDecompressSync === 'function') return zlib.zstdDecompressSync(buf);
      throw new Error('zstd-compressed PMTiles needs a newer Node.js');
    default: throw new Error('Unknown compression ' + kind);
  }
}

// ---- varint reader that handles values above 2^32 (tile ids) ----
class Reader {
  constructor(buf, pos = 0, end = buf.length) { this.buf = buf; this.pos = pos; this.end = end; }
  varint() {
    let result = 0, mul = 1, b;
    do {
      if (this.pos >= this.end) throw new Error('varint past end');
      b = this.buf[this.pos++];
      result += (b & 0x7f) * mul;
      mul *= 128;
    } while (b & 0x80);
    return result;
  }
}

function readHeader(buf) {
  if (buf.toString('latin1', 0, 7) !== 'PMTiles') throw new Error('Not a PMTiles file');
  if (buf[7] !== 3) throw new Error('Unsupported PMTiles version ' + buf[7]);
  const u64 = (o) => Number(buf.readBigUInt64LE(o));
  return {
    rootDirOffset: u64(8), rootDirLength: u64(16),
    leafDirsOffset: u64(40), leafDirsLength: u64(48),
    tileDataOffset: u64(56), tileDataLength: u64(64),
    internalCompression: buf[97], tileCompression: buf[98], tileType: buf[99],
    minZoom: buf[100], maxZoom: buf[101],
  };
}

function readDirectory(raw) {
  const r = new Reader(raw);
  const n = r.varint();
  const entries = new Array(n);
  let lastId = 0;
  for (let i = 0; i < n; i++) { lastId += r.varint(); entries[i] = { tileId: lastId, runLength: 0, length: 0, offset: 0 }; }
  for (let i = 0; i < n; i++) entries[i].runLength = r.varint();
  for (let i = 0; i < n; i++) entries[i].length = r.varint();
  for (let i = 0; i < n; i++) {
    const v = r.varint();
    entries[i].offset = (v === 0 && i > 0) ? entries[i - 1].offset + entries[i - 1].length : v - 1;
  }
  return entries;
}

// Hilbert tile id -> z/x/y (same algorithm as the PMTiles spec)
function zxy(tileId) {
  let acc = 0;
  for (let z = 0; z < 32; z++) {
    const num = Math.pow(4, z);
    if (acc + num > tileId) {
      let pos = tileId - acc;
      const n = Math.pow(2, z);
      let x = 0, y = 0;
      for (let s = 1; s < n; s *= 2) {
        const rx = Math.floor(pos / 2) & 1;
        const ry = (pos ^ rx) & 1;
        // rotate
        if (ry === 0) {
          if (rx === 1) { x = s - 1 - x; y = s - 1 - y; }
          const t = x; x = y; y = t;
        }
        x += s * rx; y += s * ry;
        pos = Math.floor(pos / 4);
      }
      return { z, x, y };
    }
    acc += num;
  }
  throw new Error('tile id too large');
}

// ---- Mapbox Vector Tile (protobuf) point decoder ----
function decodeMvt(buf, z, x, y, onPoint) {
  const r = new Reader(buf);
  while (r.pos < r.end) {
    const key = r.varint(); const field = key >> 3, wt = key & 7;
    if (field === 3 && wt === 2) { const len = r.varint(); decodeLayer(buf, r.pos, r.pos + len, z, x, y, onPoint); r.pos += len; }
    else skip(r, wt);
  }
}
function skip(r, wt) {
  if (wt === 0) r.varint();
  else if (wt === 1) r.pos += 8;
  else if (wt === 2) { const l = r.varint(); r.pos += l; }
  else if (wt === 5) r.pos += 4;
  else throw new Error('bad wire type ' + wt);
}
function readString(buf, r) { const l = r.varint(); const s = buf.toString('utf8', r.pos, r.pos + l); r.pos += l; return s; }
function readValue(buf, start, end) {
  const r = new Reader(buf, start, end); let v = null;
  while (r.pos < r.end) {
    const key = r.varint(); const f = key >> 3, wt = key & 7;
    if (f === 1) v = readString(buf, r);
    else if (f === 2) { v = buf.readFloatLE(r.pos); r.pos += 4; }
    else if (f === 3) { v = buf.readDoubleLE(r.pos); r.pos += 8; }
    else if (f === 4 || f === 5) v = r.varint();
    else if (f === 6) { const n = r.varint(); v = (n % 2 === 0) ? n / 2 : -(n + 1) / 2; }
    else if (f === 7) v = r.varint() !== 0;
    else skip(r, wt);
  }
  return v;
}
function decodeLayer(buf, start, end, z, x, y, onPoint) {
  const r = new Reader(buf, start, end);
  let name = '', extent = 4096; const keys = [], values = [], feats = [];
  while (r.pos < r.end) {
    const key = r.varint(); const f = key >> 3, wt = key & 7;
    if (f === 1) name = readString(buf, r);
    else if (f === 2) { const l = r.varint(); feats.push([r.pos, r.pos + l]); r.pos += l; }
    else if (f === 3) keys.push(readString(buf, r));
    else if (f === 4) { const l = r.varint(); values.push(readValue(buf, r.pos, r.pos + l)); r.pos += l; }
    else if (f === 5) extent = r.varint();
    else skip(r, wt);
  }
  const n = Math.pow(2, z);
  for (const [fs, fe] of feats) {
    const fr = new Reader(buf, fs, fe);
    let id = null, type = 0, tags = [], geom = [];
    while (fr.pos < fr.end) {
      const key = fr.varint(); const f = key >> 3, wt = key & 7;
      if (f === 1) id = fr.varint();
      else if (f === 2) { const l = fr.varint(); const e2 = fr.pos + l; while (fr.pos < e2) tags.push(fr.varint()); }
      else if (f === 3) type = fr.varint();
      else if (f === 4) { const l = fr.varint(); const e2 = fr.pos + l; while (fr.pos < e2) geom.push(fr.varint()); }
      else skip(fr, wt);
    }
    if (type !== 1) continue; // points only
    const props = {};
    for (let i = 0; i + 1 < tags.length; i += 2) props[keys[tags[i]]] = values[tags[i + 1]];
    let cx = 0, cy = 0, i = 0;
    while (i < geom.length) {
      const cmd = geom[i++]; const c = cmd & 7, count = cmd >> 3;
      if (c !== 1) { i += (c === 2 ? count * 2 : 0); continue; }
      for (let k = 0; k < count; k++) {
        const dx = geom[i++], dy = geom[i++];
        cx += (dx >> 1) ^ -(dx & 1); cy += (dy >> 1) ^ -(dy & 1);
        if (cx < 0 || cy < 0 || cx > extent || cy > extent) continue; // tile buffer: owned by the neighbour tile
        const wx = (x + cx / extent) / n, wy = (y + cy / extent) / n;
        const lon = wx * 360 - 180;
        const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * wy))) * 180 / Math.PI;
        onPoint({ id, lat, lon, layer: name, props });
      }
    }
  }
}

// Read every point at max zoom from a PMTiles archive held in memory
function readAllPoints(buf) {
  const h = readHeader(buf);
  if (h.tileType !== 1) throw new Error('PMTiles does not contain vector tiles (type ' + h.tileType + ')');
  const points = [];
  const tiles = [];
  const walk = (offset, length) => {
    const dir = readDirectory(decompress(buf.subarray(offset, offset + length), h.internalCompression));
    for (const e of dir) {
      if (e.runLength === 0) walk(h.leafDirsOffset + e.offset, e.length);
      else for (let k = 0; k < e.runLength; k++) tiles.push({ tileId: e.tileId + k, offset: e.offset, length: e.length });
    }
  };
  walk(h.rootDirOffset, h.rootDirLength);
  let count = 0;
  for (const t of tiles) {
    const c = zxy(t.tileId);
    if (c.z !== h.maxZoom) continue;
    const data = decompress(buf.subarray(h.tileDataOffset + t.offset, h.tileDataOffset + t.offset + t.length), h.tileCompression);
    decodeMvt(data, c.z, c.x, c.y, (p) => points.push(p));
    count++;
  }
  return { header: h, tilesRead: count, points };
}

module.exports = { readAllPoints, readHeader, zxy };
