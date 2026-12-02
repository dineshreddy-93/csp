#!/usr/bin/env node
/* ==========================================================================
   DrainWatch — Municipal Drainage Control Center  (BACKEND)

   Run:        cd backend && node server.js   ->  http://localhost:3000
   Requires:   Node.js 18+ (no npm install, no dependencies)

   What this file contains
     1. Backend  : HTTP server, JSON API, login (scrypt + signed tokens),
                   live updates (Server-Sent Events), alert engine, CSV export,
                   IoT ingest endpoint, JSON-file persistence, demo simulator.
     2. Static hosting of the ../frontend folder (index.html, style.css, script.js).

   First use: open the app and REGISTER an account, then log in with it.
   (The first account created becomes the administrator.)
   Environment variables
     PORT, HOST            listen address                  (3000, 0.0.0.0)
     ALLOW_REGISTRATION=off  close public sign-up once your team has registered
     ADMIN_EMAIL / ADMIN_PASSWORD  optional: pre-create (or reset) an admin account
     INGEST_KEY            API key real sensors must send  (random, stored)
     DATA_FILE             where data is persisted         (backend/data.json)
     FRONTEND_DIR          folder with the UI files        (../frontend)
     AUTO_SIM=off          disable the automatic demo drift of readings
     SIM_INTERVAL_MS       demo drift interval             (6000)

   Real sensor (ESP32 / Arduino / Raspberry Pi) -> POST every few seconds:
     curl -X POST http://SERVER:3000/api/ingest \
       -H "x-api-key: <INGEST_KEY printed at startup>" \
       -H "Content-Type: application/json" \
       -d '{"sensor":"SENSOR-001","distance":0.85,"battery":91,"signal":80}'
     ("distance" = metres from the ultrasonic sensor down to the water; or send
      "level" 0-100 directly. Optional: "flow" in L/s, "battery", "signal".)
   ========================================================================== */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ---------------------------------------------------------------------------
   1. CONFIG
--------------------------------------------------------------------------- */
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const FRONTEND_DIR = process.env.FRONTEND_DIR || path.join(__dirname, '..', 'frontend');
const AUTO_SIM = (process.env.AUTO_SIM || 'on').toLowerCase() !== 'off';
const SIM_INTERVAL_MS = Number(process.env.SIM_INTERVAL_MS) || 6000;

// Registration stays open until you set ALLOW_REGISTRATION=off (the very first account can always register).
const ALLOW_REGISTRATION = (process.env.ALLOW_REGISTRATION || 'on').toLowerCase() !== 'off';
const MIN_PASSWORD_LENGTH = 8;

const SESSION_HOURS = 12;
const REMEMBER_DAYS = 7;
const HISTORY_MAX = 300;      // readings kept per location
const STATE_HISTORY = 60;     // readings sent to the browser per location
const ALERTS_MAX = 200;
const MAX_BODY_BYTES = 100 * 1024;

/* ---------------------------------------------------------------------------
   2. SMALL HELPERS
--------------------------------------------------------------------------- */
const rand = (min, max) => Math.round(min + Math.random() * (max - min));
const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));
const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;
const getStatus = (level) => (level <= 50 ? 'safe' : level <= 75 ? 'moderate' : 'danger');

function httpErr(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/* ---------------------------------------------------------------------------
   3. DATABASE  (in memory, persisted to one JSON file)
--------------------------------------------------------------------------- */
let db = null;
const clients = new Set();   // open SSE connections

const RAW_LOCATIONS = [
  { name: 'Main Road Drain',         ward: 'Ward 01', sensor: 'SENSOR-001', level: 32, flow: 12.4, distance: 1.8, battery: 92, signal: 88, online: true,  x: 90,  y: 80  },
  { name: 'Railway Underpass',       ward: 'Ward 02', sensor: 'SENSOR-002', level: 68, flow: 24.1, distance: 0.9, battery: 74, signal: 65, online: true,  x: 230, y: 150 },
  { name: 'Market Road Drain',       ward: 'Ward 03', sensor: 'SENSOR-003', level: 91, flow: 38.7, distance: 0.4, battery: 58, signal: 72, online: true,  x: 380, y: 90  },
  { name: 'School Road Drain',       ward: 'Ward 04', sensor: 'SENSOR-004', level: 41, flow: 14.9, distance: 1.6, battery: 96, signal: 91, online: true,  x: 520, y: 170 },
  { name: 'Bus Stand Drain',         ward: 'Ward 05', sensor: 'SENSOR-005', level: 72, flow: 27.3, distance: 0.7, battery: 63, signal: 55, online: true,  x: 650, y: 110 },
  { name: 'Riverside Outfall',       ward: 'Ward 01', sensor: 'SENSOR-006', level: 18, flow: 9.2,  distance: 2.3, battery: 88, signal: 80, online: true,  x: 130, y: 260 },
  { name: 'Industrial Estate Drain', ward: 'Ward 06', sensor: 'SENSOR-007', level: 55, flow: 21.0, distance: 1.1, battery: 44, signal: 40, online: false, x: 300, y: 320 },
  { name: 'Old Town Culvert',        ward: 'Ward 02', sensor: 'SENSOR-008', level: 79, flow: 33.5, distance: 0.5, battery: 69, signal: 60, online: true,  x: 460, y: 300 },
  { name: 'Stadium Approach Drain',  ward: 'Ward 04', sensor: 'SENSOR-009', level: 26, flow: 11.1, distance: 1.9, battery: 90, signal: 85, online: true,  x: 600, y: 260 },
  { name: 'Highway Junction Drain',  ward: 'Ward 06', sensor: 'SENSOR-010', level: 47, flow: 18.6, distance: 1.4, battery: 81, signal: 77, online: true,  x: 700, y: 380 }
];

function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(password, user) {
  const candidate = crypto.scryptSync(password, user.salt, 64);
  const stored = Buffer.from(user.hash, 'hex');
  return stored.length === candidate.length && crypto.timingSafeEqual(candidate, stored);
}
const DUMMY_USER = { salt: 'dummy', ...{ hash: crypto.scryptSync('x', 'dummy', 64).toString('hex') } };

function newUserId() {
  return 'u-' + crypto.randomBytes(6).toString('hex');
}

function buildHistory(level, now) {
  const pts = [];
  let v = level;
  for (let i = 8; i >= 0; i--) {
    v = clamp(v + rand(-8, 8));
    pts.push({ t: new Date(now - i * 6 * 60000).toISOString(), level: v });
  }
  pts[pts.length - 1].level = level;
  return pts;
}

function seedDb() {
  const now = Date.now();
  db = {
    secret: crypto.randomBytes(32).toString('hex'),
    ingestKey: crypto.randomBytes(18).toString('hex'),
    users: [],   // created through Register
    settings: {
      municipality: 'Vijayawada Municipal Corporation',
      dangerAlerts: true,
      moderateAlerts: true,
      demoMode: true
    },
    locations: RAW_LOCATIONS.map((l, i) => ({
      id: 'loc-' + i,
      name: l.name, ward: l.ward, sensor: l.sensor,
      level: l.level, status: getStatus(l.level),
      flow: l.flow, distance: l.distance,
      battery: l.battery, signal: l.signal, online: l.online,
      x: l.x, y: l.y,
      depthM: 2.6,   // drain depth: converts ultrasonic distance <-> level %
      lastUpdated: new Date(now - rand(1, 40) * 60000).toISOString(),
      history: buildHistory(l.level, now)
    })),
    alerts: [],
    alertSeq: 1
  };
  db.locations.forEach((loc) => {
    if (loc.status === 'danger') pushAlert(loc, 'danger', 'Overflow risk detected. Immediate inspection recommended.');
    else if (loc.status === 'moderate') pushAlert(loc, 'moderate', 'Water level rising. Continue monitoring closely.');
  });
}

function loadDb() {
  try {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {
    db = null;
  }
  if (!db || !Array.isArray(db.locations)) seedDb();

  // Optional: ADMIN_EMAIL + ADMIN_PASSWORD create (or reset) an administrator account.
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const email = process.env.ADMIN_EMAIL.trim().toLowerCase();
    let admin = db.users.find((u) => u.email === email);
    if (!admin) {
      admin = { id: newUserId(), email, name: 'Administrator', title: 'Administrator', role: 'admin', darkMode: false };
      db.users.push(admin);
    }
    Object.assign(admin, hashPassword(process.env.ADMIN_PASSWORD));
  }
  if (process.env.INGEST_KEY) db.ingestKey = process.env.INGEST_KEY;
  saveNow();
}

let saveTimer = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 500);
}
function saveNow() {
  if (!db) return;
  const tmp = DATA_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('[db] save failed:', e.message);
  }
}

/* ---------------------------------------------------------------------------
   4. LIVE PUSH (Server-Sent Events)
--------------------------------------------------------------------------- */
function broadcast(type, data) {
  if (!clients.size) return;
  const msg = 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const res of clients) {
    try { res.write(msg); } catch (e) { clients.delete(res); }
  }
}
setInterval(() => {
  for (const res of clients) {
    try { res.write(': ping\n\n'); } catch (e) { clients.delete(res); }
  }
}, 25000).unref();

/* ---------------------------------------------------------------------------
   5. READINGS + ALERT ENGINE
--------------------------------------------------------------------------- */
function publicLoc(loc, historyCount = STATE_HISTORY) {
  const { depthM, ...rest } = loc;
  return { ...rest, history: loc.history.slice(-historyCount) };
}

function pushAlert(loc, severity, message) {
  db.alerts.unshift({
    id: 'alert-' + db.alertSeq++,
    locId: loc.id,
    locName: loc.name,
    ward: loc.ward,
    severity,
    level: loc.level,
    message,
    time: new Date().toISOString(),
    acknowledged: false
  });
  if (db.alerts.length > ALERTS_MAX) db.alerts.length = ALERTS_MAX;
  broadcast('alerts', db.alerts);
}

function hasOpenAlert(locId, severity) {
  return db.alerts.some((a) => a.locId === locId && a.severity === severity && !a.acknowledged);
}

function evaluateAlerts(loc, prevStatus) {
  const s = db.settings;
  if (loc.status === 'danger' && s.dangerAlerts && !hasOpenAlert(loc.id, 'danger')) {
    pushAlert(loc, 'danger', 'Overflow risk detected. Immediate inspection recommended.');
  } else if (loc.status === 'moderate' && prevStatus === 'safe' && s.moderateAlerts && !hasOpenAlert(loc.id, 'moderate')) {
    pushAlert(loc, 'moderate', 'Water level rising. Continue monitoring closely.');
  }
}

function applyReading(loc, r, source) {
  const prevStatus = loc.status;
  loc.level = clamp(Math.round(r.level));
  loc.status = getStatus(loc.level);
  loc.distance = r.distance != null ? round2(r.distance) : round2(((100 - loc.level) / 100) * loc.depthM);
  if (r.flow != null) loc.flow = round1(Math.max(0, r.flow));
  else if (source !== 'ingest') loc.flow = round1(Math.max(0, loc.level * 0.42 + rand(-2, 2)));
  if (r.battery != null) loc.battery = clamp(Math.round(r.battery));
  if (r.signal != null) loc.signal = clamp(Math.round(r.signal));
  if (source === 'ingest') loc.online = true;   // a real sensor just spoke
  loc.lastUpdated = new Date().toISOString();
  loc.history.push({ t: loc.lastUpdated, level: loc.level });
  if (loc.history.length > HISTORY_MAX) loc.history.splice(0, loc.history.length - HISTORY_MAX);

  evaluateAlerts(loc, prevStatus);
  broadcast('reading', publicLoc(loc));
  saveSoon();
}

// Demo mode: gently drift a couple of online sensors while someone is watching.
setInterval(() => {
  if (!AUTO_SIM || !db || !db.settings.demoMode || !clients.size) return;
  const pool = db.locations.filter((l) => l.online);
  if (!pool.length) return;
  for (let i = 0; i < 2; i++) {
    const loc = pool[rand(0, pool.length - 1)];
    const pull = (45 - loc.level) * 0.06;            // drift back toward the middle
    applyReading(loc, { level: loc.level + rand(-5, 5) + pull }, 'sim');
  }
}, SIM_INTERVAL_MS).unref();

/* ---------------------------------------------------------------------------
   6. AUTH  (scrypt password hashes + HMAC-signed bearer tokens)
--------------------------------------------------------------------------- */
function sign(body) {
  return crypto.createHmac('sha256', db.secret).update(body).digest('base64url');
}
function issueToken(user, ttlMs) {
  const body = Buffer.from(JSON.stringify({ sub: user.id, exp: Date.now() + ttlMs })).toString('base64url');
  return body + '.' + sign(body);
}
function readToken(token) {
  if (typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = sign(body);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return payload.exp > Date.now() ? payload : null;
  } catch (e) {
    return null;
  }
}
function authUser(req, url, allowQueryToken) {
  const header = req.headers.authorization || '';
  let token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token && allowQueryToken) token = url.searchParams.get('token');   // EventSource can't set headers
  const payload = readToken(token);
  return payload ? db.users.find((u) => u.id === payload.sub) || null : null;
}
function publicUser(u) {
  return { id: u.id, email: u.email, name: u.name, title: u.title, role: u.role || 'officer' };
}
function settingsFor(user) {
  return { ...db.settings, darkMode: !!user.darkMode };
}

const loginFailures = new Map();   // ip -> { count, resetAt }
function assertLoginAllowed(ip) {
  const f = loginFailures.get(ip);
  if (f && f.count >= 10 && Date.now() < f.resetAt) throw httpErr(429, 'Too many failed attempts. Try again in a few minutes.');
}
function recordLoginFailure(ip) {
  const f = loginFailures.get(ip);
  if (!f || Date.now() > f.resetAt) loginFailures.set(ip, { count: 1, resetAt: Date.now() + 15 * 60000 });
  else f.count++;
}

const registerHits = new Map();   // ip -> [timestamps]
function assertRegisterAllowed(ip) {
  const recent = (registerHits.get(ip) || []).filter((t) => Date.now() - t < 3600000);
  registerHits.set(ip, recent);
  if (recent.length >= 10) throw httpErr(429, 'Too many registrations from this address. Try again later.');
}
function registrationOpen() {
  return ALLOW_REGISTRATION || db.users.length === 0;
}

/* ---------------------------------------------------------------------------
   7. HTTP LAYER
--------------------------------------------------------------------------- */
function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(httpErr(413, 'Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (e) {
        reject(httpErr(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const STATIC_ROUTES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/script.js': ['script.js', 'application/javascript; charset=utf-8']
};

function csvCell(v) {
  const s = String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// Lets the UI work when index.html is opened from file:// or a dev server on another port
// (Live Server, python -m http.server ...). Auth uses bearer tokens, not cookies, so this is safe.
// Set CORS_ORIGIN=https://your-site.example to allow one specific origin instead of localhost.
function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return;
  const allowed = process.env.CORS_ORIGIN
    ? origin === process.env.CORS_ORIGIN
    : origin === 'null' || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
  if (!allowed) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const p = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  const method = req.method;

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");

  /* ---------- frontend files ---------- */
  if ((method === 'GET' || method === 'HEAD') && STATIC_ROUTES[p]) {
    const [file, type] = STATIC_ROUTES[p];
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    return res.end(method === 'HEAD' ? undefined : fs.readFileSync(path.join(FRONTEND_DIR, file)));
  }
  if (!p.startsWith('/api/')) throw httpErr(404, 'Not found');

  /* ---------- public API ---------- */
  if (method === 'GET' && p === '/api/health') {
    return json(res, 200, {
      ok: true,
      time: new Date().toISOString(),
      hasUsers: db.users.length > 0,
      registrationOpen: registrationOpen()
    });
  }

  if (method === 'POST' && p === '/api/register') {
    if (!registrationOpen()) throw httpErr(403, 'Registration is closed. Ask your administrator to create an account.');
    const ip = req.socket.remoteAddress || '?';
    assertRegisterAllowed(ip);
    const b = await readBody(req);
    const name = String(b.name || '').trim().replace(/\s+/g, ' ');
    const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || '');
    if (name.length < 2 || name.length > 60) throw httpErr(400, 'Enter your full name (2-60 characters).');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) throw httpErr(400, 'Enter a valid email address.');
    if (password.length < MIN_PASSWORD_LENGTH) throw httpErr(400, 'Password must be at least ' + MIN_PASSWORD_LENGTH + ' characters.');
    if (password.length > 200) throw httpErr(400, 'Password is too long.');
    if (db.users.some((u) => u.email === email)) throw httpErr(409, 'An account with this email already exists. Please log in.');
    const isFirst = db.users.length === 0;
    const user = {
      id: newUserId(),
      email,
      name,
      title: isFirst ? 'Administrator' : 'Drainage Division',
      role: isFirst ? 'admin' : 'officer',
      darkMode: false,
      ...hashPassword(password)
    };
    db.users.push(user);
    registerHits.set(ip, (registerHits.get(ip) || []).concat(Date.now()));
    saveNow();
    // Registering does not sign you in — the person logs in next.
    return json(res, 201, { ok: true, user: publicUser(user) });
  }

  if (method === 'POST' && p === '/api/login') {
    const ip = req.socket.remoteAddress || '?';
    assertLoginAllowed(ip);
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || '');
    const user = db.users.find((u) => u.email === email);
    let ok = false;
    if (user) ok = verifyPassword(password, user);
    else verifyPassword(password, DUMMY_USER);   // keep timing similar
    if (!ok) { recordLoginFailure(ip); throw httpErr(401, 'Invalid email or password'); }
    loginFailures.delete(ip);
    const ttl = b.remember ? REMEMBER_DAYS * 86400000 : SESSION_HOURS * 3600000;
    return json(res, 200, { token: issueToken(user, ttl), user: publicUser(user) });
  }

  // Real IoT devices authenticate with an API key instead of a user login.
  if (method === 'POST' && p === '/api/ingest') {
    if (!safeEqual(req.headers['x-api-key'] || '', db.ingestKey)) throw httpErr(401, 'Invalid API key');
    const b = await readBody(req);
    const loc = db.locations.find((l) => l.sensor.toLowerCase() === String(b.sensor || '').toLowerCase());
    if (!loc) throw httpErr(404, 'Unknown sensor ID');
    let level = num(b.level);
    const distance = num(b.distance);
    if (level === null && distance === null) throw httpErr(400, 'Send "level" (0-100) or "distance" (metres)');
    if (distance !== null && distance < 0) throw httpErr(400, '"distance" must be >= 0');
    if (level === null) level = 100 * (1 - distance / loc.depthM);
    applyReading(loc, { level, distance, flow: num(b.flow), battery: num(b.battery), signal: num(b.signal) }, 'ingest');
    return json(res, 200, { ok: true, level: loc.level, status: loc.status });
  }

  /* ---------- authenticated API ---------- */
  const user = authUser(req, url, p === '/api/events');
  if (!user) throw httpErr(401, 'Authentication required');

  if (method === 'GET' && p === '/api/me') return json(res, 200, { user: publicUser(user) });

  if (method === 'GET' && p === '/api/state') {
    return json(res, 200, {
      user: publicUser(user),
      settings: settingsFor(user),
      locations: db.locations.map((l) => publicLoc(l)),
      alerts: db.alerts
    });
  }

  if (method === 'GET' && p === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 3000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  let m = p.match(/^\/api\/locations\/([\w-]+)\/(simulate|report\.csv)$/);
  if (m) {
    const loc = db.locations.find((l) => l.id === m[1]);
    if (!loc) throw httpErr(404, 'Location not found');

    if (m[2] === 'simulate' && method === 'POST') {
      if (!db.settings.demoMode) throw httpErr(403, 'Demo mode is turned off in Settings');
      const b = await readBody(req);
      const levels = { safe: 30, moderate: 65, danger: 90 };
      let level;
      if (b.mode === 'random') level = rand(0, 100);
      else if (levels[b.mode] !== undefined) level = levels[b.mode];
      else throw httpErr(400, 'mode must be safe, moderate, danger or random');
      applyReading(loc, { level }, 'sim');
      return json(res, 200, { location: publicLoc(loc) });
    }

    if (m[2] === 'report.csv' && method === 'GET') {
      let csv = 'Timestamp,Water Level (%),Status\n';
      loc.history.forEach((pt) => {
        csv += [csvCell(pt.t), pt.level, getStatus(pt.level).toUpperCase()].join(',') + '\n';
      });
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="' + loc.sensor + '_report.csv"',
        'Cache-Control': 'no-store'
      });
      return res.end(csv);
    }
  }

  m = p.match(/^\/api\/alerts\/([\w-]+)(\/ack)?$/);
  if (m) {
    const idx = db.alerts.findIndex((a) => a.id === m[1]);
    if (idx === -1) throw httpErr(404, 'Alert not found');
    if (m[2] && method === 'POST') db.alerts[idx].acknowledged = true;
    else if (!m[2] && method === 'DELETE') db.alerts.splice(idx, 1);
    else throw httpErr(405, 'Method not allowed');
    saveSoon();
    broadcast('alerts', db.alerts);
    return json(res, 200, { alerts: db.alerts });
  }

  if (method === 'PUT' && p === '/api/settings') {
    const b = await readBody(req);
    if (typeof b.municipality === 'string') {
      db.settings.municipality = b.municipality.trim().slice(0, 100) || 'Municipal Corporation';
    }
    ['dangerAlerts', 'moderateAlerts', 'demoMode'].forEach((k) => {
      if (typeof b[k] === 'boolean') db.settings[k] = b[k];
    });
    if (typeof b.darkMode === 'boolean') user.darkMode = b.darkMode;   // per-user
    saveSoon();
    broadcast('settings', db.settings);
    return json(res, 200, { settings: settingsFor(user) });
  }

  throw httpErr(404, 'Unknown API route');
}

const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error('[error]', e);
    if (res.headersSent) return res.end();
    json(res, status, { error: status === 500 ? 'Internal server error' : e.message });
  }
});


/* ---------------------------------------------------------------------------
   9. START
--------------------------------------------------------------------------- */
loadDb();
server.listen(PORT, HOST, () => {
  console.log('\n  DrainWatch Control Center is running');
  console.log('  -> http://localhost:' + PORT);
  console.log('  Data file : ' + DATA_FILE);
  console.log('  Ingest key: ' + db.ingestKey + '   (send as header  x-api-key  to POST /api/ingest)');
  if (!db.users.length) console.log('  First run : no accounts yet — open the app and register the first (admin) account.');
  else console.log('  Accounts  : ' + db.users.length + ' registered' + (registrationOpen() ? ' (registration open)' : ' (registration closed)'));
  console.log('  Demo drift: ' + (AUTO_SIM ? 'on (every ' + SIM_INTERVAL_MS + ' ms while a browser is connected)' : 'off') + '\n');
});

function shutdown() {
  saveNow();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
