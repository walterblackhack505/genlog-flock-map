'use strict';
// Reset (or create) the admin account directly in the database.
// Usage: npm run reset-admin -- NEWPASSWORD [LOGIN]
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..');
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const pw = (process.argv[2] || '').trim();
const login = (process.argv[3] || process.env.ADMIN_EMAIL || 'admin').trim().toLowerCase();
if (pw.length < 6) { console.error('Usage: npm run reset-admin -- NEWPASSWORD [LOGIN]   (password: at least 6 characters)'); process.exit(1); }

const dbFile = process.env.DB_FILE || path.join(root, 'data', 'trucksentry.db');
if (!fs.existsSync(dbFile)) { console.error('Database not found: ' + dbFile + '\nStart the server once with "npm start", then run this again.'); process.exit(1); }
const db = new DatabaseSync(dbFile);
const salt = crypto.randomBytes(16);
const hash = `scrypt$${salt.toString('hex')}$${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
const u = db.prepare('SELECT id FROM users WHERE email = ?').get(login);
if (u) db.prepare(`UPDATE users SET password_hash = ?, role = 'admin', status = 'active' WHERE id = ?`).run(hash, u.id);
else db.prepare(`INSERT INTO users (full_name, company, email, password_hash, role) VALUES ('Administrator', 'TruckSentry', ?, ?, 'admin')`).run(login, hash);
db.prepare('DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)').run(login);
console.log(`Done. Log in with:  ${login}  /  ${pw}`);
console.log('(If the server is running you do not need to restart it.)');
