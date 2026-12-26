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
const { spawn, execFile } = require('child_process');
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
    try {
      const results = url.searchParams.get('src') === 'yt' ? await searchYouTube(q) : await searchSoundCloud(q);
      return json(res, 200, { results });
    } catch (e) { return json(res, 502, { error: 'Search failed. Try again' }); }
  }
  if (url.pathname.startsWith('/audio/')) {
    // the site's own player: cached track audio, streamed by this server
    const key = url.pathname.slice('/audio/'.length);
    if (!/^[a-z0-9_-]+$/i.test(key)) return json(res, 400, { error: 'bad key' });
    const file = audioFileFor(key);
    if (!file) return json(res, 404, { error: 'not cached yet' });
    return serveAudio(req, res, file);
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

// ---------- song search by words (SoundCloud, via the host's yt-dlp) ----------
// Why SoundCloud: the SITE plays the music itself now (server-side audio,
// like the Discord bot) instead of embedding YouTube players in each browser.
// YouTube downloads from this host are bot-walled (the bot hits the same wall
// and falls back the same way); SoundCloud extraction works. Official
// major-label uploads are often 0:30 previews there — durations are shown in
// the results so a full-length upload can be picked instead.
// Returns [{ trackId, pageUrl, title, author, duration, artwork }], cached 5 min.
const YTDLP = process.env.PLUG_YTDLP || '/home/nathan/wildcard/.venv/bin/yt-dlp';
const FFMPEG = process.env.PLUG_FFMPEG || '/home/nathan/wildcard/bin/ffmpeg';
const searchCache = new Map();
function runYtdlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const to = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('yt-dlp timeout')); }, timeoutMs || 30000);
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('error', e => { clearTimeout(to); reject(e); });
    p.on('close', code => { clearTimeout(to); code === 0 ? resolve(out) : reject(new Error('yt-dlp ' + code + ': ' + err.slice(0, 200))); });
  });
}
async function searchSoundCloud(q) {
  const ck = 'sc:' + q.toLowerCase();
  const hit = searchCache.get(ck);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.results;
  const out = await runYtdlp(['--no-warnings', '--flat-playlist', '-J', 'scsearch12:' + q], 30000);
  const data = JSON.parse(out);
  let results = (data.entries || []).filter(e => e && e.id && e.webpage_url).map(e => ({
    source: 'sc',
    trackId: String(e.id),
    pageUrl: e.webpage_url,
    title: String(e.title || 'Untitled').slice(0, 120),
    author: String(e.uploader || ''),
    duration: Math.round(e.duration || 0) || 240,
    artwork: e.thumbnail || '',
  }));
  /* SoundCloud search is full of variants wearing the right title — re-rank so
     the plain, exact song floats up and remix/cover/slowed uploads sink,
     unless the search itself asked for that variant. */
  const VARIANT = ['remix', 'cover', 'slowed', 'reverb', 'nightcore', 'sped up', 'sped', 'karaoke', 'mashup', 'bootleg', 'tribute', 'parody', 'live at', 'live from', 'instrumental', 'type beat', 'full album', 'playlist'];
  const ql = q.toLowerCase();
  const qtoks = ql.split(/[^a-z0-9]+/).filter(t => t.length > 1);
  const score = r => {
    const t = r.title.toLowerCase(), a = (r.author || '').toLowerCase();
    let s = 0;
    for (const tok of qtoks) { if (t.includes(tok)) s += 2; if (a.includes(tok)) s += 1; }
    for (const v of VARIANT) if (t.includes(v) && !ql.includes(v)) s -= 4;
    if (/\bmix\b/.test(t) && !ql.includes('mix')) s -= 4;        // DJ mixes wearing a song's name
    if (/\bedit\b/.test(t) && !ql.includes('edit')) s -= 2;      // fan edits; radio edits only mildly sunk
    if (r.duration > 540 && !/mix|album|playlist|set/.test(ql)) s -= 3; // compilations, not the song
    return s;
  };
  results = results.map((r, i) => ({ r, i, s: score(r) })).sort((x, y) => y.s - x.s || x.i - y.i).map(x => x.r);
  searchCache.set(ck, { at: Date.now(), results });
  return results;
}

// ---------- youtube search (video-embed songs — the classic plug.dj stage) ----------
// Returns [{ videoId, title, author, duration }]. These songs play through the
// embedded YouTube player in each browser (video on stage); phone autoplay
// rules apply to them, unlike site-played tracks.
function durToSec(t) { if (!t) return 240; const p = String(t).split(':').map(Number); return p.reduce((a, n) => a * 60 + (n || 0), 0) || 240; }
async function searchYouTube(q) {
  const ck = 'yt:' + q.toLowerCase();
  const hit = searchCache.get(ck);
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
        out.push({ source: 'yt', videoId: v.videoId, title, author: author || '', duration: durToSec(v.lengthText && v.lengthText.simpleText) });
      }
    }
    for (const k of Object.keys(node)) walk(node[k]);
  })(data);
  searchCache.set(ck, { at: Date.now(), results: out });
  return out;
}

// ---------- server-side audio cache (the site plays it, like the bot) ----------
const AUDIO_DIR = path.join(DATA_DIR, 'audio');
fs.mkdirSync(AUDIO_DIR, { recursive: true });
const audioJobs = new Map(); // cacheKey -> Promise<file>
function audioFileFor(key) {
  try { const f = fs.readdirSync(AUDIO_DIR).find(n => n.startsWith(key + '.') && !n.endsWith('.part')); return f ? path.join(AUDIO_DIR, f) : null; } catch { return null; }
}
/* The search listing's title is whatever the uploader typed — the file that
   actually downloads can be a different cut wearing that title. Resolve the
   track's REAL metadata from the track itself and let it override the
   listing everywhere the song is shown or queued. */
const resolvedMeta = new Map(); // audioKey -> { title, uploader, duration }
const metaJobs = new Map();
function fetchMeta(song) {
  const key = 'sc' + song.trackId;
  if (resolvedMeta.has(key)) return Promise.resolve(resolvedMeta.get(key));
  if (metaJobs.has(key)) return metaJobs.get(key);
  const job = (async () => {
    const out = await runYtdlp(['--no-warnings', '-J', song.pageUrl], 30000);
    const info = JSON.parse(out);
    const meta = {
      title: String(info.title || '').slice(0, 120),
      uploader: String(info.uploader || ''),
      duration: Math.round(info.duration || 0),
    };
    if (!meta.title) return null;
    resolvedMeta.set(key, meta);
    // if this track is queued as someone's next song, correct its name now —
    // before it plays, not after
    for (const [userKey, s] of room.nextSong) {
      if (s.source === 'sc' && s.trackId === song.trackId) { s.title = meta.title; if (meta.uploader) s.uploader = meta.uploader; if (meta.duration >= 10) s.duration = meta.duration; }
    }
    if (room.current && room.current.source === 'sc' && room.current.trackId === song.trackId) { room.current.title = meta.title; broadcastState(); }
    return meta;
  })();
  metaJobs.set(key, job);
  job.catch(() => null).finally(() => metaJobs.delete(key));
  return job;
}
/* Sync rule (Nathan): the room hears ONE clock — the server-streamed audio.
   YouTube is the CATALOG (search, canonical versions); the droplet then
   fetches the chosen video's OWN audio and re-streams it — the Discord-bot
   model. The fetch route is the bot's, verbatim where it matters: the bot's
   cookies, the bgutil PO-token plugin (installed in the bot's venv), and
   --js-runtimes node (the n-challenge solver needs it; without that flag
   YouTube returns only storyboards — verified 2026-12-25). The video then
   rides along as a muted visual slaved to the same clock. If the fetch
   genuinely fails, the song falls back to the embed (marked unsynced). */
const YT_COOKIES = '/home/nathan/wildcard/cookies.txt';
const FFPROBE = '/home/nathan/wildcard/bin/ffprobe';
function ytFetchArgs(extra) {
  const args = ['--no-warnings', '--js-runtimes', 'node'];
  try { if (fs.existsSync(YT_COOKIES)) args.push('--cookies', YT_COOKIES); } catch {}
  return args.concat(extra);
}
function probeDuration(file) {
  return new Promise(resolve => {
    execFile(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { timeout: 10000 }, (err, out) => resolve(err ? 0 : Math.round(parseFloat(out) || 0)));
  });
}
const ytDurations = new Map();
function ensureYtAudio(song) {
  const key = 'yt' + song.videoId;
  const have = audioFileFor(key);
  if (have) {
    if (!ytDurations.has(key)) ytDurations.set(key, probeDuration(have));
    return ytDurations.get(key).then(d => { if (d) song.audioDuration = d; return have; });
  }
  if (audioJobs.has(key)) return audioJobs.get(key);
  const job = (async () => {
    const url = 'https://www.youtube.com/watch?v=' + song.videoId;
    await runYtdlp(ytFetchArgs(['--ffmpeg-location', FFMPEG,
      '-f', '251/140/bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio',
      '-o', path.join(AUDIO_DIR, key + '.%(ext)s'), url]), 120000);
    const f = audioFileFor(key);
    if (!f) throw new Error('youtube fetch produced no file');
    const d = await probeDuration(f);
    if (d) { song.audioDuration = d; ytDurations.set(key, Promise.resolve(d)); }
    pruneAudio();
    return f;
  })();
  audioJobs.set(key, job);
  job.catch(() => {}).finally(() => audioJobs.delete(key));
  return job;
}
async function resolveAudioForYt(song) {
  if (song.audioKey || song.resolveFailed) return song;
  if (song._resolving) return song._resolving;
  song._resolving = (async () => {
    try {
      await ensureYtAudio(song);
      song.audioKey = 'yt' + song.videoId;
    } catch (e) {
      console.log('ytFetch failed for', song.videoId, JSON.stringify(song.title), '-', String(e.message || e).slice(0, 160));
      song.resolveFailed = true;
    }
    return song;
  })();
  return song._resolving;
}
function ensureSongAudio(song) {
  if (song.audioKey && song.audioKey.startsWith('yt')) return ensureYtAudio(song);
  return ensureAudio({ trackId: song.audioTrackId, pageUrl: song.audioPageUrl }); // legacy twin path
}
function ensureAudio(song) {
  const key = 'sc' + song.trackId;
  fetchMeta(song).catch(() => {});
  const have = audioFileFor(key);
  if (have) return Promise.resolve(have);
  if (audioJobs.has(key)) return audioJobs.get(key);
  const job = (async () => {
    await runYtdlp(['--no-warnings', '--ffmpeg-location', FFMPEG, '-f', 'bestaudio',
      '-o', path.join(AUDIO_DIR, key + '.%(ext)s'), song.pageUrl], 60000);
    const f = audioFileFor(key);
    if (!f) throw new Error('download produced no file');
    pruneAudio();
    return f;
  })();
  audioJobs.set(key, job);
  job.catch(() => {}).finally(() => audioJobs.delete(key));
  return job;
}
function pruneAudio() {
  try {
    const files = fs.readdirSync(AUDIO_DIR).map(n => ({ n, t: fs.statSync(path.join(AUDIO_DIR, n)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const f of files.slice(40)) fs.unlinkSync(path.join(AUDIO_DIR, f.n));
  } catch {}
}
const AUDIO_MIME = { '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.webm': 'audio/webm', '.opus': 'audio/ogg', '.ogg': 'audio/ogg' };
function serveAudio(req, res, file) {
  const size = fs.statSync(file).size;
  const type = AUDIO_MIME[path.extname(file)] || 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? parseInt(m[1]) : 0;
    const end = m && m[2] ? Math.min(parseInt(m[2]), size - 1) : size - 1;
    res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Access-Control-Allow-Origin': '*' });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' });
  return fs.createReadStream(file).pipe(res);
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

/* setting a song IS joining the line — no separate queue step (Nathan's ask) */
function autoQueue(key) {
  if (!room.waitlist.includes(key) && (!room.current || room.current.djKey !== key)) room.waitlist.push(key);
}
let loadSeq = 0; // guards async audio loads against skips/advances
function startCurrent(song, key) {
  if (song.source === 'sc') { // last word on what's actually playing: the file's own metadata
    const meta = resolvedMeta.get('sc' + song.trackId);
    if (meta) { song.title = meta.title; if (meta.uploader) song.uploader = meta.uploader; if (meta.duration >= 10) song.duration = meta.duration; }
    song.audioKey = 'sc' + song.trackId;
  }
  if (song.source === 'yt' && song.audioKey) { // the fetched audio is the room clock
    song.synced = true;
    if (song.audioDuration) song.duration = song.audioDuration;
  }
  room.current = { dj: users[key].name, djKey: key, ...song, startedAt: Date.now(), loading: false };
  room.history.push({ ...room.current }); if (room.history.length > 50) room.history.shift();
  sysChat('Now playing: ' + song.title + ', DJ ' + users[key].name);
  songTimer = setTimeout(advance, (song.duration + 2) * 1000);
  broadcastState();
}
function advance() {
  clearTimeout(songTimer);
  const seq = ++loadSeq;
  room.current = null; room.votes = { woot: new Set(), grab: new Set(), meh: new Set() };
  // next DJ = front of the wait list who is present and has a song set
  while (room.waitlist.length) {
    const key = room.waitlist.shift();
    if (!room.present.has(key)) continue;
    const song = room.nextSong.get(key);
    if (!song) { sysChat(users[key].name + ' had no song set, so they were skipped. Set your next song before your turn!'); continue; }
    if (song.source === 'sc') {
      // site-played track: the clock starts when the audio is actually ready
      room.current = { dj: users[key].name, djKey: key, ...song, startedAt: Date.now(), loading: true };
      broadcastState();
      ensureAudio(song).then(() => {
        if (seq !== loadSeq || !room.current || room.current.djKey !== key) return; // skipped meanwhile
        startCurrent(song, key);
      }).catch(() => {
        if (seq !== loadSeq) return;
        sysChat('Could not load "' + song.title + '". Skipping it. The upload may be preview-only or gone.');
        advance();
      });
      return;
    }
    if (song.audioKey) {
      // youtube pick with its own audio fetched — plays through the site
      // player, synced for everyone; the video is a muted visual on the clock
      room.current = { dj: users[key].name, djKey: key, ...song, startedAt: Date.now(), loading: true };
      broadcastState();
      ensureSongAudio(song).then(() => {
        if (seq !== loadSeq || !room.current || room.current.djKey !== key) return;
        startCurrent(song, key);
      }).catch(() => {
        if (seq !== loadSeq) return;
        sysChat('Could not load the synced audio for "' + song.title + '". Skipping it.');
        advance();
      });
      return;
    }
    if (song.resolveFailed) { startCurrent(song, key); return; } // no twin anywhere — old embed behavior, unsynced
    // twin still resolving (it starts at Set time, so this is rare): hold the
    // stage in "loading" until it lands, then branch synced or fallback
    room.current = { dj: users[key].name, djKey: key, ...song, startedAt: Date.now(), loading: true };
    broadcastState();
    resolveAudioForYt(song).then(() => {
      if (seq !== loadSeq || !room.current || room.current.djKey !== key) return;
      advance(); // re-enter with the same DJ front-of-mind via a fresh pick below
    });
    room.waitlist.unshift(key); // advance() above consumed this DJ — put them back at the front for the re-pick
    return;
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
      const key = sessions.get(m.token); if (!key) return send(ws, { type: 'error', error: 'Bad session. log in again' });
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
      if (m.source === 'sc') {
        const trackId = String(m.trackId || '');
        const pageUrl = String(m.pageUrl || '');
        if (!/^\d+$/.test(trackId) || !pageUrl.startsWith('https://soundcloud.com/')) return send(ws, { type: 'error', error: 'That track does not look right' });
        const song = { source: 'sc', trackId, pageUrl, title: String(m.title || 'Untitled').slice(0, 120), duration: Math.min(Math.max(+m.duration || 240, 10), 1200), artwork: String(m.artwork || '').slice(0, 300) };
        console.log('setSong', users[me].name, 'sc', song.trackId, JSON.stringify(song.title));
        room.nextSong.set(me, song);
        ensureAudio(song).catch(() => {}); // prefetch while they wait — their turn starts instantly
        autoQueue(me);
        send(ws, { type: 'songSet', title: song.title });
        if (!room.current) advance();
        return;
      }
      const vid = String(m.videoId || '');
      if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) return send(ws, { type: 'error', error: 'That does not look like a YouTube link' });
      console.log('setSong', users[me].name, 'yt', vid, JSON.stringify(String(m.title || '')));
      const ytSong = { source: 'yt', videoId: vid, title: String(m.title || 'Untitled').slice(0, 120), author: String(m.author || '').slice(0, 80), duration: Math.min(Math.max(+m.duration || 240, 30), 900) };
      room.nextSong.set(me, ytSong);
      resolveAudioForYt(ytSong).catch(() => {}); // find + download the synced twin while they wait
      autoQueue(me);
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
      if (room.votes.meh.size >= Math.max(3, Math.ceil(room.present.size / 2))) { sysChat('Too many mehs. song skipped.'); advance(); }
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
