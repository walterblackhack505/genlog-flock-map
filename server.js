'use strict';
/**
 * TruckSentry — ALPR camera map for trucking companies.
 * Zero-dependency Node.js server (Node 22.5+): built-in http, crypto and node:sqlite.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// ---------- config ----------
loadDotEnv(path.join(__dirname, '.env'));
const PORT = Number(process.env.PORT || 3000);
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'trucksentry.db');
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true';
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 14);
const OVERPASS_URLS = (process.env.OVERPASS_URLS ||
  'https://overpass-api.de/api/interpreter,https://overpass.kumi.systems/api/interpreter,https://overpass.private.coffee/api/interpreter,https://maps.mail.ru/osm/tools/overpass/api/interpreter')
  .split(',').map(s => s.trim()).filter(Boolean);
const MAX_BBOX_SPAN = Number(process.env.MAX_BBOX_SPAN || 1.5);     // degrees
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MIN || 30) * 60 * 1000;
const PUBLIC_DIR = path.join(__dirname, 'public');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

// ---------- database ----------
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    company TEXT,
    usdot TEXT,
    fleet_size TEXT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    phone TEXT,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_login_at TEXT,
    login_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
`);

const q = {
  userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  insertUser: db.prepare(`INSERT INTO users (full_name, company, usdot, fleet_size, email, phone, password_hash, role)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  touchLogin: db.prepare(`UPDATE users SET last_login_at = datetime('now'), login_count = login_count + 1 WHERE id = ?`),
  insertSession: db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at, ip, user_agent)
                             VALUES (?, ?, datetime('now', ?), ?, ?)`),
  sessionUser: db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
                           WHERE s.token_hash = ? AND s.expires_at > datetime('now')`),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  deleteUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  purgeSessions: db.prepare(`DELETE FROM sessions WHERE expires_at <= datetime('now')`),
  listUsers: db.prepare(`SELECT id, full_name, company, usdot, fleet_size, email, phone, role, status,
                                created_at, last_login_at, login_count
                         FROM users ORDER BY id DESC`),
  setStatus: db.prepare('UPDATE users SET status = ? WHERE id = ?'),
  setRole: db.prepare('UPDATE users SET role = ? WHERE id = ?'),
  setPassword: db.prepare('UPDATE users SET password_hash = ? WHERE id = ?'),
  deleteUser: db.prepare('DELETE FROM users WHERE id = ?'),
  countAdmins: db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'`),
  stats: db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN date(created_at) = date('now') THEN 1 ELSE 0 END) AS today,
      SUM(CASE WHEN created_at >= datetime('now','-7 days') THEN 1 ELSE 0 END) AS week,
      SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked
    FROM users WHERE role = 'user'`),
  activeSessions: db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM sessions WHERE expires_at > datetime('now')`),
  updateProfile: db.prepare('UPDATE users SET full_name = ?, company = ?, usdot = ?, fleet_size = ?, phone = ? WHERE id = ?'),
};

// ---------- passwords ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

// ---------- seed admin ----------
(function seedAdmin() {
  const email = (process.env.ADMIN_EMAIL || 'admin').trim().toLowerCase();
  const existing = q.userByEmail.get(email);
  if (existing) {
    // Keep the admin account in sync with ADMIN_PASSWORD on every start
    if (process.env.ADMIN_PASSWORD) {
      db.prepare(`UPDATE users SET password_hash = ?, role = 'admin', status = 'active' WHERE id = ?`)
        .run(hashPassword(process.env.ADMIN_PASSWORD.trim()), existing.id);
      console.log(`Admin account "${email}" synced with ADMIN_PASSWORD`);
    }
    return;
  }
  const generated = !process.env.ADMIN_PASSWORD;
  const pw = (process.env.ADMIN_PASSWORD || '').trim() || crypto.randomBytes(9).toString('base64url');
  q.insertUser.run('Administrator', 'TruckSentry', null, null, email, null, hashPassword(pw), 'admin');
  console.log('\n=== Admin account created ===');
  console.log('  email:    ' + email);
  if (generated) console.log('  password: ' + pw + '   (save it now; set ADMIN_PASSWORD in .env to choose your own)');
  console.log('=============================\n');
})();

// ---------- helpers ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.txt': 'text/plain; charset=utf-8',
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}
function json(res, status, obj, headers = {}) {
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
}
function redirect(res, to) { send(res, 302, '', { Location: to }); }

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sessionCookie(token, maxAgeSec) {
  return `ts_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${COOKIE_SECURE ? '; Secure' : ''}`;
}
function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
}

async function readJson(req, limit = 64 * 1024) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw httpError(413, 'Request too large'); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw httpError(400, 'Invalid JSON'); }
}
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

function currentUser(req) {
  const token = parseCookies(req).ts_session;
  if (!token || token.length > 200) return null;
  const u = q.sessionUser.get(sha256(token));
  if (!u || u.status !== 'active') return null;
  return u;
}
function publicUser(u) {
  return { id: u.id, full_name: u.full_name, company: u.company, usdot: u.usdot, fleet_size: u.fleet_size,
           email: u.email, phone: u.phone, role: u.role, created_at: u.created_at };
}
function startSession(req, res, user) {
  const token = crypto.randomBytes(32).toString('base64url');
  q.insertSession.run(sha256(token), user.id, `+${SESSION_DAYS} days`, clientIp(req), String(req.headers['user-agent'] || '').slice(0, 300));
  q.touchLogin.run(user.id);
  return sessionCookie(token, SESSION_DAYS * 86400);
}
// Same-origin check for state-changing requests (CSRF defence in addition to SameSite cookies)
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

// ---------- simple rate limiter ----------
const buckets = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.n++;
  return b.n > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k);
  q.purgeSessions.run();
}, 10 * 60 * 1000).unref();

// ---------- validation ----------
const clean = (v, max = 120) => String(v ?? '').trim().slice(0, max);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ---------- cameras (Overpass) ----------
const cache = new Map(); // key -> { at, data }
function classify(tags) {
  const hay = [tags.manufacturer, tags.brand, tags.operator, tags['manufacturer:wikidata'], tags.name]
    .filter(Boolean).join(' ').toLowerCase();
  if (/genlog/.test(hay)) return 'genlogs';
  if (/flock/.test(hay) || tags['manufacturer:wikidata'] === 'Q108485435') return 'flock';
  return 'other';
}
async function fetchCameras(s, w, n, e) {
  // snap bbox outward to a 0.25° grid so neighbouring requests share cache entries
  const g = 0.1;
  const S = Math.floor(s / g) * g, W = Math.floor(w / g) * g, N = Math.ceil(n / g) * g, E = Math.ceil(e / g) * g;
  const key = [S, W, N, E].map(x => x.toFixed(2)).join(',');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return { ...hit.data, cached: true };

  const bbox = `${S},${W},${N},${E}`;
  const query = `[out:json][timeout:60];
(
  nwr["surveillance:type"="ALPR"](${bbox});
  nwr["man_made"="surveillance"]["manufacturer"~"genlog",i](${bbox});
  nwr["man_made"="surveillance"]["operator"~"genlog",i](${bbox});
);
out center tags;`;

  const errors = [];
  for (const url of OVERPASS_URLS) {
    const host = (() => { try { return new URL(url).host; } catch { return url; } })();
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'Accept': 'application/json',
          'User-Agent': 'TruckSentry/1.0 (+https://github.com/walterblackhack505/genlog-flock-map)',
        },
        body: new URLSearchParams({ data: query }).toString(),
        signal: AbortSignal.timeout(55000),
      });
      const text = await r.text();
      let raw = null;
      if (text.trim().startsWith('{')) { try { raw = JSON.parse(text); } catch {} }
      if (!r.ok || !raw) throw new Error(`HTTP ${r.status}: ${overpassErrorText(text)}`);
      if (raw.remark && /error|timed out|rate/i.test(raw.remark) && !(raw.elements || []).length) throw new Error(raw.remark.slice(0, 160));
      const cameras = normalizeElements(raw.elements || []);
      const data = { bbox: [S, W, N, E], count: cameras.length, cameras, source: host, fetched_at: new Date().toISOString() };
      cache.set(key, { at: Date.now(), data });
      if (cache.size > 300) cache.delete(cache.keys().next().value);
      return data;
    } catch (err) {
      errors.push(`${host}: ${err.message}`);
      console.warn('[overpass]', host, err.message);
    }
  }
  const e2 = httpError(502, 'Server could not reach the camera database');
  e2.details = errors;
  throw e2;
}

function overpassErrorText(text) {
  // Overpass returns XML/HTML error pages; pull out the readable part
  const m = text.match(/<remark>([\s\S]*?)<\/remark>/i) || text.match(/<p><strong[^>]*>Error<\/strong>:([\s\S]*?)<\/p>/i);
  const t = (m ? m[1] : text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return t.slice(0, 160) || 'empty response';
}

function normalizeElements(elements) {
  const seen = new Set();
  const cameras = [];
  for (const el of elements) {
    const id = `${el.type}/${el.id}`;
    if (seen.has(id)) continue; seen.add(id);
    const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    const t = el.tags || {};
    cameras.push({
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
  return cameras;
}

// ---------- routes ----------
const PAGE_ROUTES = {
  '/': 'index.html',
  '/login': 'login.html',
  '/register': 'register.html',
  '/app': 'app.html',
  '/admin': 'admin.html',
};

async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  if (m !== 'GET' && !sameOrigin(req)) throw httpError(403, 'Bad origin');

  if (p === '/api/register' && m === 'POST') {
    if (rateLimited('reg:' + clientIp(req), 10, 60 * 60 * 1000)) throw httpError(429, 'Too many sign-ups from this address, try later');
    const b = await readJson(req);
    const full_name = clean(b.full_name, 80), company = clean(b.company, 120), email = clean(b.email, 160).toLowerCase();
    const phone = clean(b.phone, 30), usdot = clean(b.usdot, 12), fleet_size = clean(b.fleet_size, 20);
    const password = String(b.password || '');
    if (full_name.length < 2) throw httpError(400, 'Please enter your full name');
    if (company.length < 2) throw httpError(400, 'Please enter your company name');
    if (!EMAIL_RE.test(email)) throw httpError(400, 'Please enter a valid email');
    if (usdot && !/^\d{1,8}$/.test(usdot)) throw httpError(400, 'USDOT number must be digits only');
    if (password.length < 8) throw httpError(400, 'Password must be at least 8 characters');
    if (!b.agree) throw httpError(400, 'Please accept the Terms of Use');
    if (q.userByEmail.get(email)) throw httpError(409, 'An account with this email already exists');
    const r = q.insertUser.run(full_name, company, usdot || null, fleet_size || null, email, phone || null, hashPassword(password), 'user');
    const user = q.userById.get(Number(r.lastInsertRowid));
    return json(res, 201, { user: publicUser(user) }, { 'Set-Cookie': startSession(req, res, user) });
  }

  if (p === '/api/login' && m === 'POST') {
    const b = await readJson(req);
    const email = clean(b.email, 160).toLowerCase();
    if (rateLimited('login:' + clientIp(req), 20, 15 * 60 * 1000) || rateLimited('login:' + email, 8, 15 * 60 * 1000))
      throw httpError(429, 'Too many attempts, wait 15 minutes');
    const user = q.userByEmail.get(email);
    if (!user || !verifyPassword(String(b.password || ''), user.password_hash)) throw httpError(401, 'Wrong login or password');
    if (user.status !== 'active') throw httpError(403, 'This account is blocked. Contact support.');
    return json(res, 200, { user: publicUser(user) }, { 'Set-Cookie': startSession(req, res, user) });
  }

  if (p === '/api/logout' && m === 'POST') {
    const token = parseCookies(req).ts_session;
    if (token) q.deleteSession.run(sha256(token));
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }

  // ---- everything below requires login ----
  const user = currentUser(req);
  if (!user) throw httpError(401, 'Please log in');

  if (p === '/api/me' && m === 'GET') return json(res, 200, { user: publicUser(user) });

  if (p === '/api/config' && m === 'GET') return json(res, 200, { cartoKey: (process.env.CARTO_API_KEY || '').trim() || null });

  if (p === '/api/me' && m === 'PUT') {
    const b = await readJson(req);
    const full_name = clean(b.full_name, 80) || user.full_name;
    const usdot = clean(b.usdot, 12);
    if (usdot && !/^\d{1,8}$/.test(usdot)) throw httpError(400, 'USDOT number must be digits only');
    q.updateProfile.run(full_name, clean(b.company, 120) || null, usdot || null, clean(b.fleet_size, 20) || null, clean(b.phone, 30) || null, user.id);
    return json(res, 200, { user: publicUser(q.userById.get(user.id)) });
  }

  if (p === '/api/me/password' && m === 'POST') {
    const b = await readJson(req);
    if (!verifyPassword(String(b.current || ''), user.password_hash)) throw httpError(400, 'Current password is wrong');
    if (String(b.next || '').length < 8) throw httpError(400, 'New password must be at least 8 characters');
    q.setPassword.run(hashPassword(String(b.next)), user.id);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/cameras' && m === 'GET') {
    if (rateLimited('cam:' + user.id, 60, 60 * 1000)) throw httpError(429, 'Slow down a little');
    const [s, w, n, e] = String(url.searchParams.get('bbox') || '').split(',').map(Number);
    if ([s, w, n, e].some(v => !Number.isFinite(v)) || s >= n || w >= e || s < -90 || n > 90 || w < -180 || e > 180)
      throw httpError(400, 'Bad bbox');
    if (n - s > MAX_BBOX_SPAN || e - w > MAX_BBOX_SPAN) throw httpError(422, 'Zoom in to load cameras');
    return json(res, 200, await fetchCameras(s, w, n, e));
  }

  // ---- admin ----
  if (p.startsWith('/api/admin/')) {
    if (user.role !== 'admin') throw httpError(403, 'Admins only');

    if (p === '/api/admin/stats' && m === 'GET') {
      const s = q.stats.get();
      return json(res, 200, { total: s.total || 0, today: s.today || 0, week: s.week || 0, blocked: s.blocked || 0,
                              online: q.activeSessions.get().n || 0 });
    }
    if (p === '/api/admin/users' && m === 'GET') return json(res, 200, { users: q.listUsers.all() });

    if (p === '/api/admin/users.csv' && m === 'GET') {
      const rows = q.listUsers.all();
      const cols = ['id', 'full_name', 'company', 'usdot', 'fleet_size', 'email', 'phone', 'role', 'status', 'created_at', 'last_login_at', 'login_count'];
      const esc = v => { const s = v == null ? '' : String(v); return /[",\n]|^[=+\-@]/.test(s) ? '"' + s.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""') + '"' : s; };
      const csv = [cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n');
      return send(res, 200, csv, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="trucksentry-users.csv"' });
    }

    const um = p.match(/^\/api\/admin\/users\/(\d+)$/);
    if (um) {
      const target = q.userById.get(Number(um[1]));
      if (!target) throw httpError(404, 'User not found');
      if (m === 'PATCH') {
        const b = await readJson(req);
        if (target.id === user.id) throw httpError(400, 'You cannot change your own account here');
        if (b.status) {
          if (!['active', 'blocked'].includes(b.status)) throw httpError(400, 'Bad status');
          q.setStatus.run(b.status, target.id);
          if (b.status === 'blocked') q.deleteUserSessions.run(target.id);
        }
        if (b.role) {
          if (!['user', 'admin'].includes(b.role)) throw httpError(400, 'Bad role');
          q.setRole.run(b.role, target.id);
        }
        return json(res, 200, { ok: true });
      }
      if (m === 'DELETE') {
        if (target.id === user.id) throw httpError(400, 'You cannot delete yourself');
        q.deleteUser.run(target.id);
        return json(res, 200, { ok: true });
      }
    }
  }
  throw httpError(404, 'Not found');
}

function serveStatic(req, res, url) {
  let rel = PAGE_ROUTES[url.pathname];
  const user = rel ? currentUser(req) : null;
  if (url.pathname === '/app' && !user) return redirect(res, '/login');
  if (url.pathname === '/admin') {
    if (!user) return redirect(res, '/login');
    if (user.role !== 'admin') return redirect(res, '/app');
  }
  if ((url.pathname === '/login' || url.pathname === '/register') && user) return redirect(res, user.role === 'admin' ? '/admin' : '/app');
  if (!rel) rel = url.pathname.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, notFoundPage(), { 'Content-Type': 'text/html; charset=utf-8' });
    const ext = path.extname(file).toLowerCase();
    const isHtml = ext === '.html';
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': isHtml ? 'no-store' : 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  });
}
function notFoundPage() {
  return '<!doctype html><meta charset="utf-8"><title>Not found</title><body style="font-family:system-ui;padding:40px;background:#0b1220;color:#e2e8f0"><h1>404</h1><p>Page not found. <a style="color:#60a5fa" href="/">Go home</a></p>';
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(req, res, url);
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) json(res, status, { error: status === 500 ? 'Server error' : err.message, ...(err.details ? { details: err.details } : {}) });
  }
});
server.listen(PORT, () => console.log(`TruckSentry running on http://localhost:${PORT}`));
