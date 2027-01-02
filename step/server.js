'use strict';
/* Discover Dance BLR — community platform for dancers in Bengaluru.
   Zero npm packages. Run with:  node server.js
   Settings come from the .env file next to this script. */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const D = require('./db');

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */
loadEnvFile(path.join(__dirname, '.env'));

const PORT             = Number(process.env.PORT || 3000);
const HOST             = process.env.HOST || '127.0.0.1';
const BASE_URL         = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_SECRET    = process.env.GOOGLE_CLIENT_SECRET || '';
const ADMIN_EMAILS     = (process.env.ADMIN_EMAIL || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const ALLOW_TEST_LOGIN = process.env.ALLOW_TEST_LOGIN === '1';
const MAX_CLIP_MB      = Number(process.env.MAX_CLIP_MB || 5);
/* How big a raw phone recording we accept before shrinking it. A 30-second
   4K clip off a modern phone is commonly 60-120 MB, so this must be generous
   even though what we store and serve stays under MAX_CLIP_MB. */
const MAX_UPLOAD_MB    = Number(process.env.MAX_UPLOAD_MB || 150);
const MAX_CLIP_SECONDS = Number(process.env.MAX_CLIP_SECONDS || 30);
const MAX_CLIPS        = 3;
const MAX_IG_POSTS     = 3;
/* Clips being uploaded or waiting to encode. Past this we turn people away
   with a clear message instead of making them wait behind a long queue. */
const MAX_CLIP_JOBS    = Number(process.env.MAX_CLIP_JOBS || 6);
const REQ_LIMIT_PER_DAY= Number(process.env.REQUESTS_PER_DAY || 15);
const SESSION_DAYS     = 30;

const SESSION_SECRET = process.env.SESSION_SECRET || readOrCreateSecret();
const GOOGLE_READY = !!(GOOGLE_CLIENT_ID && GOOGLE_SECRET);

/** Read KEY=value lines from .env into process.env (without overwriting real env vars). */
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 1) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[k] === undefined) process.env[k] = v;
  }
}
/** Keep one signing key on disk so sign-ins survive a restart. */
function readOrCreateSecret() {
  const f = path.join(D.DATA_DIR, 'session.key');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(f, s, { mode: 0o600 });
  return s;
}

/* ------------------------------------------------------------------ */
/* sessions — a signed cookie, no session table needed                  */
/* ------------------------------------------------------------------ */
function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}
function makeSessionCookie(userId) {
  const expires = Date.now() + SESSION_DAYS * 86400000;
  const payload = `${userId}.${expires}`;
  const secure = BASE_URL.startsWith('https://') ? ' Secure;' : '';
  return `step_session=${payload}.${sign(payload)}; Path=/; HttpOnly;${secure} SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}
function clearSessionCookie() {
  return 'step_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
}
function readSession(req) {
  const raw = parseCookies(req).step_session;
  if (!raw) return null;
  const i = raw.lastIndexOf('.');
  if (i < 0) return null;
  const payload = raw.slice(0, i), mac = raw.slice(i + 1);
  const expected = sign(payload);
  if (mac.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  const [userId, expires] = payload.split('.');
  if (!userId || Number(expires) < Date.now()) return null;
  const u = D.getUser(userId);
  if (!u || u.suspended) return null;
  return u;
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* small helpers                                                        */
/* ------------------------------------------------------------------ */
function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function json(res, status, obj, headers = {}) {
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
}
function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0;
    req.on('data', c => {
      total += c.length;
      if (total > limitBytes) { reject(new Error('too_large')); req.destroy(); return }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
/** Write an upload straight to disk so a 100 MB phone video never sits in memory. */
function streamBodyToFile(req, file, limitBytes) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    let total = 0, failed = false;
    req.on('data', c => {
      total += c.length;
      if (total > limitBytes && !failed) {
        failed = true;
        out.destroy(); req.destroy();
        reject(new Error('too_large'));
      }
    });
    req.on('error', e => { if (!failed) { failed = true; out.destroy(); reject(e) } });
    out.on('error', e => { if (!failed) { failed = true; reject(e) } });
    out.on('close', () => { if (!failed) resolve(total) });
    req.pipe(out);
  });
}
async function readJson(req, limitBytes = 256 * 1024) {
  const buf = await readBody(req, limitBytes);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}
const clean = (s, max) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
const asArray = (v, allowed, max) =>
  (Array.isArray(v) ? v : []).map(String).filter(x => allowed.includes(x)).slice(0, max);

/* Reference lists — the browser reads these so both sides always agree. */
const STYLES = ['Hip Hop','Contemporary','Classical','Bollywood','Breaking','Popping','Krump','House','Salsa','Heels','Afro','Waacking','Open style'];
const LEVELS = ['Beginner','Intermediate','Advanced'];
const COLLABS = ['Reels & content','Music videos','Competitions & battles','Workshops','Practice partner','Flash mobs'];
const AREAS = ['Indiranagar','Koramangala','HSR Layout','Jayanagar','JP Nagar','Whitefield','Malleshwaram','Rajajinagar','Hebbal','Electronic City','Vasanth Nagar','KR Puram','Yelahanka'];
const OPP_KINDS = ['Gig','Workshop','Event'];
const REPORT_REASONS = ['Harassment or abusive messages','Fake profile or impersonation','Clip is sexual or inappropriate','Clip is not this person dancing','Asking for money','Spam or scam opportunity','Something else'];

/* ------------------------------------------------------------------ */
/* clip processing — re-encode small and strip all metadata             */
/* ------------------------------------------------------------------ */
function run(cmd, args) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('error', () => resolve({ code: -1, out, err }));
    p.on('close', code => resolve({ code, out, err }));
  });
}
async function probeDuration(file) {
  const r = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1', file]);
  const d = parseFloat(String(r.out).trim());
  return Number.isFinite(d) ? d : null;
}
/** Re-encode to a small 720p-tall MP4 with every scrap of metadata removed.
 *  -map_metadata -1 is what strips the GPS coordinates phones embed. */
async function transcode(inFile, outFile, crf, maxWidth) {
  return run('ffmpeg', [
    '-y', '-i', inFile,
    '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', `scale='min(${maxWidth},iw)':-2`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf),
    '-profile:v', 'main', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
    '-movflags', '+faststart',
    '-t', String(MAX_CLIP_SECONDS),
    outFile
  ]);
}
/* ------------------------------------------------------------------ */
/* encode queue — one ffmpeg at a time                                  */
/* ------------------------------------------------------------------ */
/* ffmpeg saturates this machine, so two clips encoding at once makes
   the whole site slow for everyone, not just the people uploading.
   Each encode waits for the one before it. Uploads still arrive in
   parallel — only the CPU-heavy part is queued. */
let encodeChain = Promise.resolve();
let clipJobs = 0;

function queueEncode(job) {
  /* .then(job, job) so one failed encode does not stall the queue. */
  const running = encodeChain.then(job, job);
  encodeChain = running.then(() => {}, () => {});
  return running;
}

/* ------------------------------------------------------------------ */
/* Google sign-in                                                       */
/* ------------------------------------------------------------------ */
function googleAuthUrl(state) {
  const p = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: `${BASE_URL}/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account'
  });
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + p.toString();
}
function postForm(url, params) {
  return new Promise((resolve, reject) => {
    const data = new URLSearchParams(params).toString();
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname, path: u.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(data) }
    }, r => {
      let body = '';
      r.on('data', d => body += d);
      r.on('end', () => {
        try { resolve({ status: r.statusCode, body: JSON.parse(body) }) }
        catch { resolve({ status: r.statusCode, body: {} }) }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}
/* The id_token comes straight from Google's token endpoint over TLS, so the
   payload can be trusted without re-verifying the signature. This is the
   standard authorization-code flow. */
function decodeIdToken(idToken) {
  const part = String(idToken).split('.')[1];
  if (!part) return null;
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) } catch { return null }
}

/* ------------------------------------------------------------------ */
/* static files                                                         */
/* ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp'
};
function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.join(__dirname, 'public', rel);
  if (!file.startsWith(path.join(__dirname, 'public'))) return send(res, 403, 'Forbidden');
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'Not found');
  send(res, 200, fs.readFileSync(file), { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
}
/** Serve a clip with HTTP range support so video scrubbing works. */
function serveClip(req, res, clipId) {
  const clip = D.getClip(clipId);
  if (!clip || clip.status !== 'live') return send(res, 404, 'Not found');
  const file = path.join(D.CLIP_DIR, clip.filename);
  if (!fs.existsSync(file)) return send(res, 404, 'Not found');
  const size = fs.statSync(file).size;
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size) return send(res, 416, '', { 'Content-Range': `bytes */${size}` });
    res.writeHead(206, {
      'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1,
      'Cache-Control': 'private, max-age=86400'
    });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, {
    'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': size,
    'Cache-Control': 'private, max-age=86400'
  });
  fs.createReadStream(file).pipe(res);
}

/* ------------------------------------------------------------------ */
/* request handling                                                     */
/* ------------------------------------------------------------------ */
const server = http.createServer(async (req, res) => {
  try { await handle(req, res) }
  catch (e) {
    if (e && e.message === 'too_large') return json(res, 413, { error: 'File is too large.' });
    console.error('[error]', req.method, req.url, e);
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong on our side.' });
  }
});

async function handle(req, res) {
  const url = new URL(req.url, BASE_URL);
  const p = url.pathname;
  const method = req.method;

  /* --- auth ------------------------------------------------------- */
  if (p === '/auth/google' && method === 'GET') {
    if (!GOOGLE_READY) return send(res, 503, 'Google sign-in is not configured yet. See README.md step 3.');
    const state = crypto.randomBytes(16).toString('base64url');
    return send(res, 302, '', {
      Location: googleAuthUrl(state),
      'Set-Cookie': `step_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`
    });
  }

  if (p === '/auth/google/callback' && method === 'GET') {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const expected = parseCookies(req).step_state;
    if (!code || !state || !expected || state !== expected) {
      return send(res, 400, 'Sign-in could not be verified. Please try again.');
    }
    const t = await postForm('https://oauth2.googleapis.com/token', {
      code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_SECRET,
      redirect_uri: `${BASE_URL}/auth/google/callback`, grant_type: 'authorization_code'
    });
    const claims = t.status === 200 ? decodeIdToken(t.body.id_token) : null;
    if (!claims || !claims.email) return send(res, 400, 'Google did not return an email address.');
    const user = D.upsertGoogleUser({
      sub: claims.sub, email: String(claims.email).toLowerCase(),
      name: claims.name, picture: claims.picture
    }, ADMIN_EMAILS);
    return send(res, 302, '', {
      Location: '/',
      'Set-Cookie': [makeSessionCookie(user.id), 'step_state=; Path=/; Max-Age=0']
    });
  }

  /* Local testing door. Only works when ALLOW_TEST_LOGIN=1 in .env. */
  if (p === '/auth/test' && ALLOW_TEST_LOGIN) {
    const email = clean(url.searchParams.get('email'), 160).toLowerCase();
    const name = clean(url.searchParams.get('name'), 60) || email.split('@')[0];
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return send(res, 400, 'Add ?email=you@example.com');
    const user = D.upsertGoogleUser({ sub: 'test:' + email, email, name, picture: null }, ADMIN_EMAILS);
    return send(res, 302, '', { Location: '/', 'Set-Cookie': makeSessionCookie(user.id) });
  }

  if (p === '/auth/logout') {
    return send(res, 302, '', { Location: '/', 'Set-Cookie': clearSessionCookie() });
  }

  /* --- clips are served before the auth gate so <video> works ------ */
  if (p.startsWith('/clips/')) {
    if (!readSession(req)) return send(res, 403, 'Forbidden');
    return serveClip(req, res, p.slice('/clips/'.length));
  }

  /* --- public config ----------------------------------------------- */
  if (p === '/api/config' && method === 'GET') {
    const me = readSession(req);
    return json(res, 200, {
      googleReady: GOOGLE_READY, testLogin: ALLOW_TEST_LOGIN,
      styles: STYLES, levels: LEVELS, collabs: COLLABS, areas: AREAS,
      oppKinds: OPP_KINDS, reportReasons: REPORT_REASONS,
      maxClips: MAX_CLIPS, maxClipMb: MAX_CLIP_MB, maxClipSeconds: MAX_CLIP_SECONDS,
      maxIgPosts: MAX_IG_POSTS, requestsPerDay: REQ_LIMIT_PER_DAY,
      me: me ? { ...me, clips: D.clipsFor(me.id, true) } : null
    });
  }

  /* --- everything past here needs a signed-in user ------------------ */
  if (p.startsWith('/api/') || p === '/admin') {
    const me = readSession(req);
    if (!me) return p === '/admin' ? send(res, 302, '', { Location: '/' }) : json(res, 401, { error: 'Please sign in.' });
    return handleAuthed(req, res, url, me);
  }

  /* --- the app itself ---------------------------------------------- */
  if (method === 'GET') return serveStatic(res, p);
  return send(res, 405, 'Method not allowed');
}

async function handleAuthed(req, res, url, me) {
  const p = url.pathname, method = req.method;

  /* ---- my account ---- */
  if (p === '/api/me' && method === 'GET') {
    return json(res, 200, {
      me: { ...me, clips: D.clipsFor(me.id, true) },
      counts: {
        requests: D.incomingRequests(me.id).length,
        unreadMessages: D.unreadMessageTotal(me.id),
        unreadNotifications: D.unreadNotificationTotal(me.id)
      },
      blocked: D.blocksBy(me.id)
    });
  }

  if (p === '/api/profile' && method === 'PUT') {
    const b = await readJson(req);
    const name = clean(b.name, 60);
    if (name.length < 2) return json(res, 400, { error: 'Add a display name.' });

    const igPosts = (Array.isArray(b.igPosts) ? b.igPosts : [])
      .map(s => String(s).split('?')[0].trim())
      .filter(s => /^https:\/\/(www\.)?instagram\.com\/(p|reel|tv)\/[A-Za-z0-9_-]+\/?$/.test(s))
      .slice(0, MAX_IG_POSTS);

    const dflt = { instagram: true, area: false, level: true, bio: true, collabs: true };
    const privacy = {};
    for (const k of Object.keys(dflt)) privacy[k] = b.privacy && k in b.privacy ? !!b.privacy[k] : dflt[k];

    const updated = D.updateProfile(me.id, {
      name,
      instagram: clean(b.instagram, 40).replace(/^@/, '').replace(/[^A-Za-z0-9._]/g, ''),
      level: LEVELS.includes(b.level) ? b.level : '',
      area: AREAS.includes(b.area) ? b.area : '',
      bio: clean(b.bio, 280),
      styles: asArray(b.styles, STYLES, 8),
      collabs: asArray(b.collabs, COLLABS, 6),
      igPosts, privacy
    });
    return json(res, 200, { me: { ...updated, clips: D.clipsFor(me.id, true) } });
  }

  /* ---- clips ---- */
  if (p === '/api/clips' && method === 'POST') {
    if (D.clipCountAll(me.id) >= MAX_CLIPS) {
      return json(res, 400, { error: `You already have ${MAX_CLIPS} clips. Remove one first.` });
    }
    const limit = MAX_CLIP_MB * 1024 * 1024;
    const uploadLimit = MAX_UPLOAD_MB * 1024 * 1024;
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > uploadLimit) {
      return json(res, 413, {
        error: `That recording is ${Math.round(declared / 1048576)} MB, over the ${MAX_UPLOAD_MB} MB upload limit. Record a shorter clip or lower your camera quality.`
      });
    }

    /* Cap how many clips can be in the pipe at once, so a rush does not
       leave the last person waiting ten minutes with no feedback. */
    if (clipJobs >= MAX_CLIP_JOBS) {
      return json(res, 503, {
        error: 'Too many clips are being processed right now. Give it a minute and try again.'
      });
    }

    const stamp = D.newId();
    const tmp = path.join(D.CLIP_DIR, `tmp-${stamp}`);
    const out = path.join(D.CLIP_DIR, `${stamp}.mp4`);

    clipJobs++;
    try {
      /* Straight to disk — we shrink it afterwards, so the upload may be large. */
      const received = await streamBodyToFile(req, tmp, uploadLimit);
      if (!received) return json(res, 400, { error: 'No video received.' });

      /* Probing and shrinking both cost CPU, so they go through the queue. */
      const result = await queueEncode(async () => {
        const duration = await probeDuration(tmp);
        if (duration === null) {
          return { status: 400, error: 'That file could not be read as a video.' };
        }
        if (duration > MAX_CLIP_SECONDS + 1) {
          return {
            status: 400,
            error: `That clip is ${Math.round(duration)} seconds. Clips must be ${MAX_CLIP_SECONDS} seconds or shorter.`
          };
        }

        /* Shrink and strip metadata. Each pass tries harder: lower quality,
           then a smaller frame, until the result fits under the limit. */
        let ok = false;
        for (const [crf, width] of [[28, 720], [32, 720], [36, 540], [40, 480]]) {
          const r = await transcode(tmp, out, crf, width);
          if (r.code !== 0 || !fs.existsSync(out)) break;
          if (fs.statSync(out).size <= limit) { ok = true; break }
        }
        if (!ok) {
          if (fs.existsSync(out)) fs.unlinkSync(out);
          return {
            status: 400,
            error: `We could not get that clip under ${MAX_CLIP_MB} MB. Try a shorter clip or a lower recording quality.`
          };
        }
        return { duration };
      });

      if (result.error) return json(res, result.status, { error: result.error });

      const bytes = fs.statSync(out).size;
      const clip = D.addClip(me.id, path.basename(out), result.duration, bytes);
      return json(res, 200, { clip, clips: D.clipsFor(me.id, true) });
    } finally {
      clipJobs--;
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
  }

  if (p.startsWith('/api/clips/') && method === 'DELETE') {
    const row = D.deleteClip(p.slice('/api/clips/'.length), me.id);
    if (!row) return json(res, 404, { error: 'Clip not found.' });
    const f = path.join(D.CLIP_DIR, row.filename);
    if (fs.existsSync(f)) fs.unlinkSync(f);
    return json(res, 200, { clips: D.clipsFor(me.id, true) });
  }

  /* ---- discover ---- */
  if (p === '/api/dancers' && method === 'GET') {
    const list = D.discoverDancers(me.id, {
      q: url.searchParams.get('q') || '',
      styles: url.searchParams.getAll('style'),
      levels: url.searchParams.getAll('level'),
      collabs: url.searchParams.getAll('collab'),
      areas: url.searchParams.getAll('area')
    });
    return json(res, 200, {
      total: list.length,
      dancers: list.slice(0, 60).map(u => {
        const pub = D.publicProfile(u);
        const c = D.connBetween(me.id, u.id);
        return {
          id: pub.id, name: pub.name, photo: pub.photo, styles: pub.styles,
          level: pub.level, area: pub.area, clipCount: u.clipCount,
          instagram: pub.instagram,
          /* First live clip, so the card can show a frame from it. */
          clipId: (D.clipsFor(u.id, false)[0] || {}).id || null,
          connection: c ? c.status : null,
          /* Who asked: a request they sent me must not read as one I sent. */
          connMine: c ? c.from_id === me.id : false
        };
      })
    });
  }

  if (p.startsWith('/api/dancers/') && method === 'GET') {
    const id = p.slice('/api/dancers/'.length);
    const u = D.getUser(id);
    if (!u || u.suspended || D.isBlocked(me.id, id)) return json(res, 404, { error: 'Profile not available.' });
    const c = D.connBetween(me.id, id);
    return json(res, 200, {
      dancer: { ...D.publicProfile(u), clips: D.clipsFor(id, false) },
      connection: c ? { id: c.id, status: c.status, mine: c.from_id === me.id } : null
    });
  }

  /* ---- connections ---- */
  if (p === '/api/connections' && method === 'GET') {
    return json(res, 200, {
      incoming: D.incomingRequests(me.id).map(r => ({
        connId: r.connId,
        user: { id: r.user.id, name: r.user.name, photo: r.user.photo, styles: r.user.styles }
      })),
      sent: D.sentRequests(me.id).map(r => ({
        connId: r.connId,
        user: { id: r.user.id, name: r.user.name, photo: r.user.photo, styles: r.user.styles }
      })),
      accepted: D.acceptedConnections(me.id)
    });
  }

  if (p === '/api/connections' && method === 'POST') {
    const { to } = await readJson(req);
    const other = D.getUser(to);
    if (!other || other.id === me.id || other.suspended) return json(res, 400, { error: 'That dancer is not available.' });
    if (D.isBlocked(me.id, other.id)) return json(res, 400, { error: 'That dancer is not available.' });
    if (D.connBetween(me.id, other.id)) return json(res, 400, { error: 'There is already a request between you.' });
    if (D.sentToday(me.id) >= REQ_LIMIT_PER_DAY) {
      return json(res, 429, { error: `You can send ${REQ_LIMIT_PER_DAY} connection requests a day. Try again tomorrow.` });
    }
    D.createConnection(me.id, other.id);
    D.addNotification(other.id, `${me.name} sent you a connection request.`, 'request');
    return json(res, 200, { ok: true });
  }

  if (/^\/api\/connections\/[^/]+\/(accept|decline|cancel)$/.test(p) && method === 'POST') {
    const [, , , connId, action] = p.split('/');
    const c = D.db.prepare('SELECT * FROM connections WHERE id=?').get(connId);
    if (!c) return json(res, 404, { error: 'Request not found.' });

    if (action === 'cancel') {
      if (c.from_id !== me.id) return json(res, 403, { error: 'Not your request.' });
      D.deleteConnection(c.id);
      return json(res, 200, { ok: true });
    }
    if (c.to_id !== me.id) return json(res, 403, { error: 'Not your request.' });
    if (action === 'accept') {
      D.acceptConnection(c.id);
      D.addNotification(c.from_id, `${me.name} accepted your connection request.`, 'accepted');
    } else {
      D.deleteConnection(c.id);
    }
    return json(res, 200, { ok: true });
  }

  /* ---- messages ---- */
  if (p.startsWith('/api/messages/')) {
    const otherId = p.slice('/api/messages/'.length);
    if (!D.isConnected(me.id, otherId)) {
      return json(res, 403, { error: 'You can only message dancers you are connected with.' });
    }
    const other = D.getUser(otherId);
    if (method === 'GET') {
      D.markThreadRead(me.id, otherId);
      return json(res, 200, {
        other: { id: other.id, name: other.name, photo: other.photo, styles: other.styles },
        messages: D.thread(me.id, otherId)
      });
    }
    if (method === 'POST') {
      const { body } = await readJson(req);
      const text = clean(body, 1000);
      if (!text) return json(res, 400, { error: 'Write something first.' });
      D.addMessage(me.id, otherId, text);
      D.addNotification(otherId, `${me.name} sent you a message.`, 'message');
      return json(res, 200, { messages: D.thread(me.id, otherId) });
    }
  }

  /* ---- notifications ---- */
  if (p === '/api/notifications' && method === 'GET') {
    const list = D.notificationsFor(me.id);
    D.markNotificationsRead(me.id);
    return json(res, 200, { notifications: list });
  }

  /* ---- safety ---- */
  if (p === '/api/report' && method === 'POST') {
    const b = await readJson(req);
    if (!REPORT_REASONS.includes(b.reason)) return json(res, 400, { error: 'Pick a reason.' });
    const target = D.getUser(b.target);
    if (!target || target.id === me.id) return json(res, 400, { error: 'That dancer is not available.' });
    D.addReport(me.id, target.id, b.reason, clean(b.note, 600));
    return json(res, 200, { ok: true });
  }

  if (p === '/api/block' && method === 'POST') {
    const { target } = await readJson(req);
    const t = D.getUser(target);
    if (!t || t.id === me.id) return json(res, 400, { error: 'That dancer is not available.' });
    D.addBlock(me.id, t.id);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/unblock' && method === 'POST') {
    const { target } = await readJson(req);
    D.removeBlock(me.id, String(target || ''));
    return json(res, 200, { blocked: D.blocksBy(me.id) });
  }

  /* ---- opportunities ---- */
  if (p === '/api/opportunities' && method === 'GET') {
    return json(res, 200, { opportunities: D.liveOpportunities() });
  }
  if (p === '/api/opportunities' && method === 'POST') {
    const b = await readJson(req);
    if (!OPP_KINDS.includes(b.kind)) return json(res, 400, { error: 'Pick a type.' });
    const title = clean(b.title, 120);
    if (title.length < 6) return json(res, 400, { error: 'Give it a clearer title.' });
    D.addOpportunity(me.id, {
      kind: b.kind, title, body: clean(b.body, 600), when: clean(b.when, 60),
      paid: !!b.paid, tags: asArray(b.tags, STYLES, 4)
    });
    return json(res, 200, { ok: true, pending: true });
  }

  /* ---- admin ---- */
  if (p === '/admin') {
    if (!me.isAdmin) return send(res, 302, '', { Location: '/' });
    return serveStatic(res, '/admin.html');
  }
  if (p.startsWith('/api/admin/')) {
    if (!me.isAdmin) return json(res, 403, { error: 'Admins only.' });
    const action = p.slice('/api/admin/'.length);

    if (action === 'queue' && method === 'GET') {
      return json(res, 200, {
        reports: D.openReports().map(r => ({ ...r, clips: D.clipsFor(r.target.id, true) })),
        opportunities: D.pendingOpportunities()
      });
    }
    if (method === 'POST') {
      const b = await readJson(req);
      if (action === 'hide-clip')       { D.hideClip(String(b.id || '')); return json(res, 200, { ok: true }) }
      if (action === 'close-report')    { D.closeReport(String(b.id || '')); return json(res, 200, { ok: true }) }
      if (action === 'suspend')         { D.setSuspended(String(b.id || ''), !!b.value); return json(res, 200, { ok: true }) }
      if (action === 'opportunity')     {
        const st = b.status === 'live' ? 'live' : 'rejected';
        D.setOpportunityStatus(String(b.id || ''), st);
        return json(res, 200, { ok: true });
      }
    }
  }

  return json(res, 404, { error: 'Not found.' });
}

server.listen(PORT, HOST, () => {
  console.log(`\n  Discover Dance BLR is running at ${BASE_URL}`);
  console.log(`  Listening on ${HOST}:${PORT}`);
  console.log(`  Google sign-in: ${GOOGLE_READY ? 'configured' : 'NOT configured (see README step 3)'}`);
  if (ALLOW_TEST_LOGIN) console.log(`  Test login ON: ${BASE_URL}/auth/test?email=you@example.com&name=You`);
  if (ADMIN_EMAILS.length) console.log(`  Admin: ${ADMIN_EMAILS.join(', ')} -> ${BASE_URL}/admin`);
  console.log('');
});
