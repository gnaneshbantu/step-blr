'use strict';
/* Database layer. Uses Node's built-in SQLite — no packages to install.
   The whole database is one file: data/step.db  */

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const DATA_DIR = path.join(__dirname, 'data');
const CLIP_DIR = path.join(DATA_DIR, 'clips');
fs.mkdirSync(CLIP_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'step.db'));
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  google_sub  TEXT UNIQUE,
  email       TEXT UNIQUE NOT NULL,
  name        TEXT NOT NULL,
  photo_url   TEXT,
  instagram   TEXT DEFAULT '',
  level       TEXT DEFAULT '',
  area        TEXT DEFAULT '',
  bio         TEXT DEFAULT '',
  styles      TEXT DEFAULT '[]',
  collabs     TEXT DEFAULT '[]',
  ig_posts    TEXT DEFAULT '[]',
  privacy     TEXT DEFAULT '{"instagram":true,"area":false,"level":true,"bio":true,"collabs":true}',
  is_admin    INTEGER DEFAULT 0,
  suspended   INTEGER DEFAULT 0,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS clips (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  duration    REAL,
  bytes       INTEGER,
  status      TEXT DEFAULT 'live',          -- live | hidden
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clips_user ON clips(user_id);

CREATE TABLE IF NOT EXISTS connections (
  id          TEXT PRIMARY KEY,
  from_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status      TEXT NOT NULL,                -- pending | accepted
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conn_from ON connections(from_id);
CREATE INDEX IF NOT EXISTS idx_conn_to   ON connections(to_id);

CREATE TABLE IF NOT EXISTS messages (
  id          TEXT PRIMARY KEY,
  pair        TEXT NOT NULL,
  from_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body        TEXT NOT NULL,
  read        INTEGER DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_msg_pair ON messages(pair, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_to   ON messages(to_id, read);

CREATE TABLE IF NOT EXISTS notifications (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body        TEXT NOT NULL,
  kind        TEXT DEFAULT 'info',
  read        INTEGER DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at);

CREATE TABLE IF NOT EXISTS blocks (
  by_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (by_id, target_id)
);

CREATE TABLE IF NOT EXISTS reports (
  id          TEXT PRIMARY KEY,
  by_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL,
  note        TEXT DEFAULT '',
  status      TEXT DEFAULT 'open',          -- open | closed
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS opportunities (
  id          TEXT PRIMARY KEY,
  posted_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT DEFAULT '',
  when_text   TEXT DEFAULT '',
  paid        INTEGER DEFAULT 0,
  tags        TEXT DEFAULT '[]',
  status      TEXT DEFAULT 'pending',       -- pending | live | rejected
  created_at  INTEGER NOT NULL
);
`);

const newId = () => crypto.randomBytes(9).toString('base64url');
const now = () => Date.now();
const pairKey = (a, b) => [a, b].sort().join('|');

const J = (s, fallback) => { try { return JSON.parse(s) } catch { return fallback } };

/* Turn a database row into the shape the browser expects. */
function shapeUser(r) {
  if (!r) return null;
  return {
    id: r.id, email: r.email, name: r.name, photo: r.photo_url || null,
    instagram: r.instagram || '', level: r.level || '', area: r.area || '', bio: r.bio || '',
    styles: J(r.styles, []), collabs: J(r.collabs, []), igPosts: J(r.ig_posts, []),
    privacy: J(r.privacy, {}), isAdmin: !!r.is_admin, suspended: !!r.suspended,
    joined: r.created_at
  };
}

/* ---------- users ---------- */
const qUserById      = db.prepare('SELECT * FROM users WHERE id = ?');
const qUserBySub     = db.prepare('SELECT * FROM users WHERE google_sub = ?');
const qUserByEmail   = db.prepare('SELECT * FROM users WHERE email = ?');
const qInsertUser    = db.prepare(`INSERT INTO users (id, google_sub, email, name, photo_url, is_admin, created_at)
                                   VALUES (?, ?, ?, ?, ?, ?, ?)`);
const qUpdateProfile = db.prepare(`UPDATE users SET name=?, instagram=?, level=?, area=?, bio=?,
                                   styles=?, collabs=?, ig_posts=?, privacy=? WHERE id=?`);
const qSetPhoto      = db.prepare('UPDATE users SET photo_url=? WHERE id=?');
const qSetSuspended  = db.prepare('UPDATE users SET suspended=? WHERE id=?');

function getUser(id)        { return shapeUser(qUserById.get(id)) }
function getUserRaw(id)     { return qUserById.get(id) }
function getUserByEmail(e)  { return shapeUser(qUserByEmail.get(e)) }

/** Find the account for a Google profile, or create it on first sign-in. */
function upsertGoogleUser({ sub, email, name, picture }, adminEmails) {
  let row = qUserBySub.get(sub) || qUserByEmail.get(email);
  if (row) {
    if (!row.google_sub) db.prepare('UPDATE users SET google_sub=? WHERE id=?').run(sub, row.id);
    return shapeUser(qUserById.get(row.id));
  }
  const id = newId();
  const isAdmin = adminEmails.includes(String(email).toLowerCase()) ? 1 : 0;
  qInsertUser.run(id, sub, email, name || email.split('@')[0], picture || null, isAdmin, now());
  addNotification(id, 'Welcome to Discover Dance BLR. Add a dance clip and your styles — your profile stays hidden until you do.');
  return getUser(id);
}

function updateProfile(id, p) {
  qUpdateProfile.run(
    p.name, p.instagram, p.level, p.area, p.bio,
    JSON.stringify(p.styles), JSON.stringify(p.collabs),
    JSON.stringify(p.igPosts), JSON.stringify(p.privacy), id
  );
  return getUser(id);
}
function setPhoto(id, url) { qSetPhoto.run(url, id); }
function setSuspended(id, v) { qSetSuspended.run(v ? 1 : 0, id); }

/* ---------- clips ---------- */
const qClipsFor   = db.prepare(`SELECT id, filename, duration, status FROM clips
                                WHERE user_id=? AND status='live' ORDER BY created_at ASC`);
const qClipsAllFor= db.prepare(`SELECT id, filename, duration, status FROM clips
                                WHERE user_id=? ORDER BY created_at ASC`);
const qClipCount  = db.prepare(`SELECT COUNT(*) AS n FROM clips WHERE user_id=? AND status='live'`);
const qClipCountAll = db.prepare(`SELECT COUNT(*) AS n FROM clips WHERE user_id=?`);
const qInsertClip = db.prepare(`INSERT INTO clips (id, user_id, filename, duration, bytes, created_at)
                                VALUES (?,?,?,?,?,?)`);
const qClipById   = db.prepare('SELECT * FROM clips WHERE id=?');
const qDeleteClip = db.prepare('DELETE FROM clips WHERE id=? AND user_id=?');
const qHideClip   = db.prepare(`UPDATE clips SET status='hidden' WHERE id=?`);

function clipsFor(userId, includeHidden) {
  return (includeHidden ? qClipsAllFor : qClipsFor).all(userId);
}
function clipCount(userId) { return qClipCount.get(userId).n }
/* Hidden clips still occupy a slot — the dancer deletes one to free it. */
function clipCountAll(userId) { return qClipCountAll.get(userId).n }
function addClip(userId, filename, duration, bytes) {
  const id = newId();
  qInsertClip.run(id, userId, filename, duration, bytes, now());
  return { id, filename, duration, status: 'live' };
}
function getClip(id) { return qClipById.get(id) }
function deleteClip(id, userId) {
  const row = qClipById.get(id);
  if (!row || row.user_id !== userId) return null;
  qDeleteClip.run(id, userId);
  return row;
}
function hideClip(id) { qHideClip.run(id) }

/* ---------- discovery ---------- */
/** Dancers visible to `viewerId`: not blocked either way, not suspended,
    and only those who have a style and at least one live clip. */
function discoverDancers(viewerId, f = {}) {
  const rows = db.prepare(`
    SELECT u.* FROM users u
    WHERE u.id != ?
      AND u.suspended = 0
      AND EXISTS (SELECT 1 FROM clips c WHERE c.user_id = u.id AND c.status='live')
      AND u.styles != '[]'
      AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.by_id=? AND b.target_id=u.id)
                                                OR (b.by_id=u.id AND b.target_id=?))
      AND NOT EXISTS (SELECT 1 FROM connections c WHERE c.status='accepted'
                        AND ((c.from_id=? AND c.to_id=u.id) OR (c.from_id=u.id AND c.to_id=?)))
    ORDER BY u.created_at DESC
  `).all(viewerId, viewerId, viewerId, viewerId, viewerId);

  const q = (f.q || '').trim().toLowerCase();
  const styles = f.styles || [], levels = f.levels || [], collabs = f.collabs || [], areas = f.areas || [];

  return rows.map(shapeUser).filter(u => {
    if (styles.length && !u.styles.some(s => styles.includes(s))) return false;
    if (levels.length && !levels.includes(u.level)) return false;
    if (collabs.length && !u.collabs.some(c => collabs.includes(c))) return false;
    /* Area is only filterable if the dancer has chosen to show it — can't
       filter by something they've hidden. */
    if (areas.length && !(u.privacy.area && areas.includes(u.area))) return false;
    if (q) {
      const hay = [u.name, ...u.styles, ...u.collabs, u.privacy.area ? u.area : '']
        .join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }).map(u => ({ ...u, clipCount: clipCount(u.id) }));
}

/** Strip fields the viewer is not allowed to see, per the owner's privacy switches. */
function publicProfile(u) {
  const p = u.privacy || {};
  return {
    id: u.id, name: u.name, photo: u.photo, styles: u.styles, joined: u.joined,
    instagram: p.instagram ? u.instagram : '',
    igPosts:   p.instagram ? u.igPosts : [],
    level:     p.level ? u.level : '',
    area:      p.area ? u.area : '',
    bio:       p.bio ? u.bio : '',
    collabs:   p.collabs ? u.collabs : [],
    hidden: {
      instagram: !p.instagram, area: !p.area, level: !p.level,
      bio: !p.bio, collabs: !p.collabs
    }
  };
}

/* ---------- connections ---------- */
const qConnBetween = db.prepare(`SELECT * FROM connections
  WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?)`);
const qInsertConn  = db.prepare(`INSERT INTO connections (id, from_id, to_id, status, created_at)
                                 VALUES (?,?,?,'pending',?)`);
const qAcceptConn  = db.prepare(`UPDATE connections SET status='accepted' WHERE id=?`);
const qDeleteConn  = db.prepare('DELETE FROM connections WHERE id=?');
const qSentToday   = db.prepare(`SELECT COUNT(*) AS n FROM connections WHERE from_id=? AND created_at > ?`);

function connBetween(a, b) { return qConnBetween.get(a, b, b, a) || null }
function sentToday(id) { return qSentToday.get(id, now() - 86400000).n }
function createConnection(fromId, toId) {
  const id = newId();
  qInsertConn.run(id, fromId, toId, now());
  return id;
}
function acceptConnection(id) { qAcceptConn.run(id) }
function deleteConnection(id) { qDeleteConn.run(id) }

function incomingRequests(userId) {
  return db.prepare(`
    SELECT c.id AS conn_id, u.* FROM connections c JOIN users u ON u.id = c.from_id
    WHERE c.to_id=? AND c.status='pending' AND u.suspended=0
      AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.by_id=? AND b.target_id=u.id)
                                                OR (b.by_id=u.id AND b.target_id=?))
    ORDER BY c.created_at DESC`).all(userId, userId, userId)
    .map(r => ({ connId: r.conn_id, user: shapeUser(r) }));
}
function sentRequests(userId) {
  return db.prepare(`
    SELECT c.id AS conn_id, u.* FROM connections c JOIN users u ON u.id = c.to_id
    WHERE c.from_id=? AND c.status='pending' ORDER BY c.created_at DESC`).all(userId)
    .map(r => ({ connId: r.conn_id, user: shapeUser(r) }));
}
function acceptedConnections(userId) {
  const rows = db.prepare(`
    SELECT u.* FROM connections c
    JOIN users u ON u.id = CASE WHEN c.from_id=? THEN c.to_id ELSE c.from_id END
    WHERE (c.from_id=? OR c.to_id=?) AND c.status='accepted' AND u.suspended=0
      AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.by_id=? AND b.target_id=u.id)
                                                OR (b.by_id=u.id AND b.target_id=?))
  `).all(userId, userId, userId, userId, userId);

  return rows.map(shapeUser).map(u => {
    const last = db.prepare('SELECT * FROM messages WHERE pair=? ORDER BY created_at DESC LIMIT 1')
      .get(pairKey(userId, u.id));
    const unread = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE pair=? AND to_id=? AND read=0')
      .get(pairKey(userId, u.id), userId).n;
    return {
      id: u.id, name: u.name, photo: u.photo, styles: u.styles,
      lastMessage: last ? { body: last.body, mine: last.from_id === userId, at: last.created_at } : null,
      unread
    };
  }).sort((a, b) => (b.lastMessage?.at || 0) - (a.lastMessage?.at || 0));
}

/* ---------- messages ---------- */
function isConnected(a, b) { const c = connBetween(a, b); return !!(c && c.status === 'accepted') }
function thread(userId, otherId) {
  return db.prepare('SELECT * FROM messages WHERE pair=? ORDER BY created_at ASC LIMIT 500')
    .all(pairKey(userId, otherId))
    .map(m => ({ id: m.id, body: m.body, mine: m.from_id === userId, at: m.created_at }));
}
function markThreadRead(userId, otherId) {
  db.prepare('UPDATE messages SET read=1 WHERE pair=? AND to_id=? AND read=0')
    .run(pairKey(userId, otherId), userId);
}
function addMessage(fromId, toId, body) {
  const id = newId();
  db.prepare(`INSERT INTO messages (id, pair, from_id, to_id, body, created_at) VALUES (?,?,?,?,?,?)`)
    .run(id, pairKey(fromId, toId), fromId, toId, body, now());
  return id;
}
function unreadMessageTotal(userId) {
  return db.prepare('SELECT COUNT(*) AS n FROM messages WHERE to_id=? AND read=0').get(userId).n;
}
function deleteThread(a, b) {
  db.prepare('DELETE FROM messages WHERE pair=?').run(pairKey(a, b));
}

/* ---------- notifications ---------- */
function addNotification(userId, body, kind) {
  db.prepare(`INSERT INTO notifications (id, user_id, body, kind, created_at) VALUES (?,?,?,?,?)`)
    .run(newId(), userId, body, kind || 'info', now());
}
function notificationsFor(userId) {
  return db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 60')
    .all(userId).map(n => ({ id: n.id, body: n.body, kind: n.kind, read: !!n.read, at: n.created_at }));
}
function markNotificationsRead(userId) {
  db.prepare('UPDATE notifications SET read=1 WHERE user_id=? AND read=0').run(userId);
}
function unreadNotificationTotal(userId) {
  return db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read=0').get(userId).n;
}

/* ---------- blocks and reports ---------- */
function addBlock(byId, targetId) {
  db.prepare('INSERT OR IGNORE INTO blocks (by_id, target_id, created_at) VALUES (?,?,?)')
    .run(byId, targetId, now());
  const c = connBetween(byId, targetId);
  if (c) deleteConnection(c.id);
  deleteThread(byId, targetId);
}
function removeBlock(byId, targetId) {
  db.prepare('DELETE FROM blocks WHERE by_id=? AND target_id=?').run(byId, targetId);
}
function blocksBy(userId) {
  return db.prepare(`SELECT u.id, u.name, u.photo_url FROM blocks b JOIN users u ON u.id=b.target_id
                     WHERE b.by_id=?`).all(userId)
    .map(r => ({ id: r.id, name: r.name, photo: r.photo_url || null }));
}
function isBlocked(a, b) {
  return !!db.prepare(`SELECT 1 FROM blocks WHERE (by_id=? AND target_id=?) OR (by_id=? AND target_id=?)`)
    .get(a, b, b, a);
}
function addReport(byId, targetId, reason, note) {
  db.prepare(`INSERT INTO reports (id, by_id, target_id, reason, note, created_at) VALUES (?,?,?,?,?,?)`)
    .run(newId(), byId, targetId, reason, note || '', now());
}
function openReports() {
  return db.prepare(`
    SELECT r.*, t.name AS target_name, t.email AS target_email, t.suspended AS target_suspended,
           b.name AS by_name
    FROM reports r JOIN users t ON t.id=r.target_id JOIN users b ON b.id=r.by_id
    WHERE r.status='open' ORDER BY r.created_at DESC`).all()
    .map(r => ({
      id: r.id, reason: r.reason, note: r.note, at: r.created_at,
      target: { id: r.target_id, name: r.target_name, email: r.target_email, suspended: !!r.target_suspended },
      by: { name: r.by_name }
    }));
}
function closeReport(id) { db.prepare(`UPDATE reports SET status='closed' WHERE id=?`).run(id) }

/* ---------- opportunities ---------- */
function liveOpportunities() {
  return db.prepare(`SELECT * FROM opportunities WHERE status='live' ORDER BY created_at DESC LIMIT 100`)
    .all().map(o => ({
      id: o.id, kind: o.kind, title: o.title, body: o.body, when: o.when_text,
      paid: !!o.paid, tags: J(o.tags, []), at: o.created_at,
      by: o.posted_by ? (getUser(o.posted_by)?.name || 'A dancer') : 'Discover Dance BLR'
    }));
}
function pendingOpportunities() {
  return db.prepare(`SELECT * FROM opportunities WHERE status='pending' ORDER BY created_at ASC`)
    .all().map(o => ({
      id: o.id, kind: o.kind, title: o.title, body: o.body, when: o.when_text,
      paid: !!o.paid, tags: J(o.tags, []), at: o.created_at,
      by: o.posted_by ? (getUser(o.posted_by)?.name || 'A dancer') : 'Discover Dance BLR'
    }));
}
function addOpportunity(userId, o) {
  const id = newId();
  db.prepare(`INSERT INTO opportunities (id, posted_by, kind, title, body, when_text, paid, tags, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,'pending',?)`)
    .run(id, userId, o.kind, o.title, o.body || '', o.when || '', o.paid ? 1 : 0,
         JSON.stringify(o.tags || []), now());
  return id;
}
function setOpportunityStatus(id, status) {
  db.prepare('UPDATE opportunities SET status=? WHERE id=?').run(status, id);
}

module.exports = {
  db, newId, now, pairKey, CLIP_DIR, DATA_DIR,
  getUser, getUserRaw, getUserByEmail, upsertGoogleUser, updateProfile, setPhoto, setSuspended,
  clipsFor, clipCount, clipCountAll, addClip, getClip, deleteClip, hideClip,
  discoverDancers, publicProfile,
  connBetween, sentToday, createConnection, acceptConnection, deleteConnection,
  incomingRequests, sentRequests, acceptedConnections,
  isConnected, thread, markThreadRead, addMessage, unreadMessageTotal, deleteThread,
  addNotification, notificationsFor, markNotificationsRead, unreadNotificationTotal,
  addBlock, removeBlock, blocksBy, isBlocked, addReport, openReports, closeReport,
  liveOpportunities, pendingOpportunities, addOpportunity, setOpportunityStatus
};
