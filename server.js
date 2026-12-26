'use strict';
/*
 * plugArkham sync server — SEPARATE from the static frontend.
 * The frontend (GitHub Pages + custom domain) is just HTML/CSS/JS.
 * This server holds everything live: accounts, avatar customization,
 * the DJ wait list, the shared play clock, votes and chat.
 *
 * Run:  node server.js
 * Env:  PORT (default 8080)
 *       PLUG_HOST_USER / PLUG_HOST_PASS — seeds the separate HOST account
 *       on first boot (default host / change-me). The host is NOT created
 *       through public registration and the name can never be registered.
 *
 * Storage: flat JSON in ./data (users.json). Fine for a friends-size room.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const FRONTEND_DIR = fs.existsSync(path.join(__dirname, 'index.html')) ? __dirname : path.join(__dirname, '..'); // works flat (GitHub copy) or in server/ (working copy)

fs.mkdirSync(DATA_DIR, { recursive: true });
function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch { return {}; }
}
function saveUsers() { fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2)); }
const users = loadUsers();           // username(lower) -> { name, passHash, salt, avatar, role, created }
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const sessions = new Map();          // token -> username(lower) — persisted so logins survive server restarts
try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')))) sessions.set(k, v); } catch {}
function saveSessions() { try { fs.writeFileSync(SESSIONS_FILE, JSON.stringify(Object.fromEntries(sessions))); } catch {} }

// ---------- host account (separate, seeded, never publicly registrable) ----------
const HOST_USER = (process.env.PLUG_HOST_USER || 'host').toLowerCase();
function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 32).toString('hex'); }
function makeUser(name, pass, role, avatar) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { name, passHash: hashPass(pass, salt), salt, role, avatar: avatar || defaultAvatar(), created: Date.now() };
}
function defaultAvatar() { return { skin: '#ffd9b3', hair: 'flat', hairC: '#2b2b2b', shirt: '#ac76ff', pants: '#37474f' }; }
if (!users[HOST_USER]) {
  users[HOST_USER] = makeUser(process.env.PLUG_HOST_USER || 'Host', process.env.PLUG_HOST_PASS || 'change-me', 'host',
    { skin: '#ffd9b3', hair: 'hood', hairC: '#f2f2f2', shirt: '#8a3ffc', pants: '#263238' });
  saveUsers();
  console.log('[plugarkham] seeded separate HOST account:', users[HOST_USER].name);
}

// ---------- HTTP: auth API + static frontend (local dev) ----------
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' }); res.end(JSON.stringify(obj)); }
function readBody(req) { return new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); }); }
function authUser(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, '');
  const u = sessions.get(t); return u ? users[u] : null;
}
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.md': 'text/plain' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' }); return res.end(); }
  if (url.pathname === '/api/register' && req.method === 'POST') {
    const { username, password } = await readBody(req);
    const name = String(username || '').trim();
    const key = name.toLowerCase();
    if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) return json(res, 400, { error: 'Username: 3-20 letters, numbers or _' });
    if (String(password || '').length < 6) return json(res, 400, { error: 'Password needs at least 6 characters' });
    if (key === HOST_USER) return json(res, 403, { error: 'That name is reserved for the room host' });
    if (users[key]) return json(res, 409, { error: 'That username is taken' });
    users[key] = makeUser(name, String(password), 'user');
    saveUsers();
    const token = crypto.randomBytes(24).toString('hex'); sessions.set(token, key); saveSessions();
    return json(res, 200, { token, user: publicUser(users[key]) });
  }
  if (url.pathname === '/api/login' && req.method === 'POST') {
    const { username, password } = await readBody(req);
    const key = String(username || '').trim().toLowerCase();
    const u = users[key];
    if (!u || hashPass(String(password || ''), u.salt) !== u.passHash) return json(res, 401, { error: 'Wrong username or password' });
    const token = crypto.randomBytes(24).toString('hex'); sessions.set(token, key); saveSessions();
    return json(res, 200, { token, user: publicUser(u) });
  }
  if (url.pathname === '/api/avatar' && req.method === 'POST') {
    const u = authUser(req); if (!u) return json(res, 401, { error: 'Not logged in' });
    const a = await readBody(req);
    const ok = v => typeof v === 'string' && v.length <= 40;
    for (const k of ['skin', 'hair', 'hairC', 'shirt', 'pants']) if (a[k] !== undefined && ok(a[k])) u.avatar[k] = a[k];
    saveUsers(); broadcastState();
    return json(res, 200, { user: publicUser(u) });
  }
  if (url.pathname === '/api/me') { const u = authUser(req); return u ? json(res, 200, { user: publicUser(u) }) : json(res, 401, { error: 'Not logged in' }); }
  if (url.pathname === '/api/changepassword' && req.method === 'POST') {
    const u = authUser(req); if (!u) return json(res, 401, { error: 'Not logged in' });
    const { current, next } = await readBody(req);
    if (hashPass(String(current || ''), u.salt) !== u.passHash) return json(res, 401, { error: 'Current password is wrong' });
    if (String(next || '').length < 6) return json(res, 400, { error: 'New password needs at least 6 characters' });
    u.salt = crypto.randomBytes(16).toString('hex'); u.passHash = hashPass(String(next), u.salt); saveUsers();
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/search') {
    const u = authUser(req); if (!u) return json(res, 401, { error: 'Not logged in' });
    const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
    if (!q) return json(res, 400, { error: 'Empty search' });
    try { return json(res, 200, { results: await searchYouTube(q) }); }
    catch (e) { return json(res, 502, { error: 'Search failed — try again' }); }
  }
  // static frontend (local dev only — production frontend lives on GitHub Pages)
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.join(FRONTEND_DIR, p);
  if (file.startsWith(FRONTEND_DIR) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    return fs.createReadStream(file).pipe(res);
  }
  json(res, 404, { error: 'not found' });
});
function publicUser(u) { return { name: u.name, role: u.role, avatar: u.avatar }; }

// ---------- song search by words (YouTube results, no API key) ----------
// Server-side fetch of the public results page + ytInitialData parse.
// Returns [{ videoId, title, author, duration(seconds) }], cached 5 min.
const searchCache = new Map();
function durToSec(t) { if (!t) return 240; const p = String(t).split(':').map(Number); return p.reduce((a, n) => a * 60 + (n || 0), 0) || 240; }
async function searchYouTube(q) {
  const hit = searchCache.get(q.toLowerCase());
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.results;
  const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 9000);
  const r = await fetch('https://www.youtube.com/results?search_query=' + encodeURIComponent(q), {
    signal: ctrl.signal,
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' },
  });
  clearTimeout(to);
  const html = await r.text();
  const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
  if (!m) throw new Error('no ytInitialData');
  const data = JSON.parse(m[1]);
  const out = []; const seen = new Set();
  (function walk(node) {
    if (!node || typeof node !== 'object' || out.length >= 12) return;
    if (node.videoRenderer) {
      const v = node.videoRenderer;
      const title = v.title && ((v.title.runs || []).map(x => x.text).join('') || v.title.simpleText);
      if (v.videoId && title && !seen.has(v.videoId)) {
        seen.add(v.videoId);
        const author = v.longBylineText && (v.longBylineText.runs || [])[0] && v.longBylineText.runs[0].text;
        out.push({ videoId: v.videoId, title, author: author || '', duration: durToSec(v.lengthText && v.lengthText.simpleText) });
      }
    }
    for (const k of Object.keys(node)) walk(node[k]);
  })(data);
  searchCache.set(q.toLowerCase(), { at: Date.now(), results: out });
  return out;
}

// ---------- room state ----------
const room = {
  present: new Map(),   // username(lower) -> { user, ws }
  waitlist: [],         // username(lower) in order
  current: null,        // { dj, videoId, title, startedAt, duration }
  votes: { woot: new Set(), grab: new Set(), meh: new Set() },
  nextSong: new Map(),  // username(lower) -> { videoId, title, duration }
  history: [],
};
let songTimer = null;

function stateSnapshot() {
  return {
    type: 'state',
    users: [...room.present.values()].map(p => ({ name: p.user.name, role: p.user.role, avatar: p.user.avatar })),
    waitlist: room.waitlist.map(k => users[k] ? users[k].name : k),
    current: room.current ? { ...room.current, elapsed: (Date.now() - room.current.startedAt) / 1000 } : null,
    votes: { woot: room.votes.woot.size, grab: room.votes.grab.size, meh: room.votes.meh.size },
    serverNow: Date.now(),
  };
}
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(obj) { for (const p of room.present.values()) send(p.ws, obj); }
function broadcastState() { broadcast(stateSnapshot()); }
function sysChat(text) { broadcast({ type: 'chat', user: '*room*', role: 'system', text, ts: Date.now() }); }

function advance() {
  clearTimeout(songTimer);
  room.current = null; room.votes = { woot: new Set(), grab: new Set(), meh: new Set() };
  // next DJ = front of the wait list who is present and has a song set
  while (room.waitlist.length) {
    const key = room.waitlist.shift();
    if (!room.present.has(key)) continue;
    const song = room.nextSong.get(key);
    if (!song) { sysChat(users[key].name + ' had no song set — skipped. Set your next song before your turn!'); continue; }
    room.current = { dj: users[key].name, djKey: key, ...song, startedAt: Date.now() };
    room.history.push({ ...room.current }); if (room.history.length > 50) room.history.shift();
    sysChat('Now playing: ' + song.title + ' — DJ ' + users[key].name);
    songTimer = setTimeout(advance, (song.duration + 2) * 1000);
    broadcastState(); return;
  }
  broadcastState();
}

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server });
wss.on('connection', ws => {
  let me = null; // username(lower)
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'auth') {
      const key = sessions.get(m.token); if (!key) return send(ws, { type: 'error', error: 'Bad session — log in again' });
      me = key;
      if (room.present.has(me)) room.present.get(me).ws.close();
      room.present.set(me, { user: users[me], ws });
      send(ws, { type: 'welcome', you: publicUser(users[me]) });
      sysChat(users[me].name + ' joined the room');
      broadcastState(); return;
    }
    if (!me) return;
    const u = users[me];
    if (m.type === 'chat') {
      const text = String(m.text || '').slice(0, 300); if (!text.trim()) return;
      broadcast({ type: 'chat', user: u.name, role: u.role, avatar: u.avatar, text, ts: Date.now() });
    }
    if (m.type === 'setSong') {
      const vid = String(m.videoId || '');
      if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) return send(ws, { type: 'error', error: 'That does not look like a YouTube link' });
      room.nextSong.set(me, { videoId: vid, title: String(m.title || 'Untitled').slice(0, 120), duration: Math.min(Math.max(+m.duration || 240, 30), 900) });
      send(ws, { type: 'songSet', title: room.nextSong.get(me).title });
      if (!room.current) advance(); // room was idle — a queued DJ with a song starts now
    }
    if (m.type === 'joinQueue') { if (!room.waitlist.includes(me) && (!room.current || room.current.djKey !== me)) { room.waitlist.push(me); broadcastState(); if (!room.current) advance(); } }
    if (m.type === 'leaveQueue') { room.waitlist = room.waitlist.filter(k => k !== me); broadcastState(); }
    if (m.type === 'vote' && room.current && ['woot', 'grab', 'meh'].includes(m.vote)) {
      for (const k of ['woot', 'grab', 'meh']) if (k !== m.vote) room.votes[k].delete(me);
      room.votes[m.vote].has(me) ? room.votes[m.vote].delete(me) : room.votes[m.vote].add(me);
      broadcastState();
      // plug rule: enough mehs skip the song
      if (room.votes.meh.size >= Math.max(3, Math.ceil(room.present.size / 2))) { sysChat('Too many mehs — song skipped.'); advance(); }
    }
    if (m.type === 'skip' && (u.role === 'host' || (room.current && room.current.djKey === me))) { sysChat('Song skipped.'); advance(); }
  });
  ws.on('close', () => {
    if (me && room.present.get(me) && room.present.get(me).ws === ws) {
      room.present.delete(me);
      room.waitlist = room.waitlist.filter(k => k !== me);
      if (room.current && room.current.djKey === me) advance();
      broadcastState();
    }
  });
});

server.listen(PORT, () => console.log('[plugarkham] server on :' + PORT + ' — frontend separate (GitHub Pages in production)'));
