'use strict';
/* Discover Dance BLR front end. Talks to the server over /api/*.
   No build step, no frameworks. Styling lives in /styles.css. */

/* ---------------- state ---------------- */
let CFG = null;              // settings + lists from the server
let ME = null;               // my account, or null when signed out
let COUNTS = { requests: 0, unreadMessages: 0, unreadNotifications: 0 };
let BLOCKED = [];
let route = { tab: 'discover', view: null, param: null };
let filters = { q: '', styles: [], levels: [], collabs: [], areas: [] };
let sheet = null;
let draft = null;
let page = { loading: false, data: null };
let oppFilter = 'All';
let searchTimer = null;

const $ = id => document.getElementById(id);

/* Inline SVG so there is no icon font to load. */
const ICON = {
  compass: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><path d="m15.6 8.4-2.2 5.1-5.1 2.2 2.2-5.1z" fill="currentColor" stroke="none"/></svg>',
  connect: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5h13L13 5"/><path d="M20.5 15.5h-13L11 19"/></svg>',
  gigs:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3v18M3 12h18M5.8 5.8l12.4 12.4M18.2 5.8 5.8 18.2"/></svg>',
  bell:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8.5a6 6 0 1 0-12 0c0 6.5-2.5 6.5-2.5 8.5h17c0-2-2.5-2-2.5-8.5"/><path d="M10.2 20.5a2.2 2.2 0 0 0 3.6 0"/></svg>',
  person:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="8" r="3.7"/><path d="M4.8 20c0-4 3.3-6.3 7.2-6.3S19.2 16 19.2 20"/></svg>',
  tune:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M5 8h14M7.5 12.5h9M10.5 17h3"/></svg>',
  play:    '<svg viewBox="0 0 24 24" fill="#fff"><path d="M8 5.2v13.6L19 12z"/></svg>'
};

/* ---------------- helpers ---------------- */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function attr(s) { return JSON.stringify(String(s == null ? '' : s)).replace(/"/g, '&quot;') }
function initials(name) {
  return String(name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0] || '').join('').toUpperCase();
}
function hueOf(str) { let h = 0; for (let i = 0; i < String(str).length; i++) h = (h * 31 + String(str).charCodeAt(i)) % 360; return h }
function faceStyle(u) {
  const h = hueOf((u.id || '') + (u.name || '')), h2 = (h + 40) % 360;
  return `background:linear-gradient(145deg,hsl(${275 + (h % 40)} 55% 28%),hsl(${h2} 45% 42%))`;
}
function faceHTML(u, cls) {
  if (u && u.photo) return `<div class="${cls}"><img src="${esc(u.photo)}" alt="" referrerpolicy="no-referrer"></div>`;
  return `<div class="${cls}" style="${faceStyle(u || {})}"><div class="initials">${esc(initials(u && u.name))}</div></div>`;
}
function ago(ts) {
  const d = Math.floor((Date.now() - ts) / 864e5);
  if (d <= 0) return 'today';
  if (d === 1) return 'yesterday';
  if (d < 7) return d + ' days ago';
  return Math.floor(d / 7) + ' weeks ago';
}
function clockOf(ts) { return new Date(ts).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) }
function igCode(url) { const m = String(url).match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/); return m ? m[1] : 'post' }
function secs(n) { const s = Math.round(n || 0); return `0:${String(Math.min(s, 99)).padStart(2, '0')}` }

let toastTimer = null;
function toast(msg) {
  $('toast').innerHTML = `<div class="toast">${esc(msg)}</div>`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').innerHTML = '' }, 3600);
}

/** Every network call goes through here so errors surface in one place. */
async function api(path, options = {}) {
  const res = await fetch(path, { credentials: 'same-origin', ...options });
  let body = null;
  try { body = await res.json() } catch { body = null }
  if (!res.ok) throw new Error((body && body.error) || `Request failed (${res.status})`);
  return body || {};
}
const apiJson = (path, method, obj) => api(path, {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj || {})
});

/* ---------------- boot ---------------- */
async function boot() {
  try {
    CFG = await api('/api/config');
    ME = CFG.me;
    if (!ME) { render(); return }
    await refreshCounts();
    page = { loading: true, data: null };
    render();
    await loadPage();          // first screen needs its data fetched too
  } catch (e) {
    $('view').innerHTML = `<div class="empty"><div class="big">Cannot reach the server</div>
      <p>${esc(e.message)}</p></div>`;
  }
}
async function refreshCounts() {
  const r = await api('/api/me');
  ME = r.me; COUNTS = r.counts; BLOCKED = r.blocked;
}

/* ---------------- routing ---------------- */
function go(tab, view, param) {
  route = { tab, view: view || null, param: param || null };
  page = { loading: true, data: null };
  window.scrollTo(0, 0);
  render();
  loadPage();
}
function reload() { page = { loading: true, data: null }; render(); loadPage() }

/** Fetch whatever the current screen needs, then re-render. */
async function loadPage() {
  try {
    let data = null;
    if (route.view === 'dancer')        data = await api('/api/dancers/' + encodeURIComponent(route.param));
    else if (route.view === 'chat')     data = await api('/api/messages/' + encodeURIComponent(route.param));
    else if (route.view === 'edit')     data = {};
    else if (route.tab === 'discover')  data = await api('/api/dancers?' + filterQuery());
    else if (route.tab === 'connections') data = await api('/api/connections');
    else if (route.tab === 'opps')      data = await api('/api/opportunities');
    else if (route.tab === 'alerts')    data = await api('/api/notifications');
    else if (route.tab === 'profile')   data = {};
    page = { loading: false, data };
    if (route.tab !== 'discover' || route.view) await refreshCounts();
    render();
    if (route.view === 'chat') {
      window.scrollTo(0, document.body.scrollHeight);
      const box = $('msgbox'); if (box) box.focus();
    }
  } catch (e) {
    page = { loading: false, data: null, error: e.message };
    render();
  }
}
function filterQuery() {
  const p = new URLSearchParams();
  if (filters.q) p.set('q', filters.q);
  filters.styles.forEach(s => p.append('style', s));
  filters.levels.forEach(s => p.append('level', s));
  filters.collabs.forEach(s => p.append('collab', s));
  filters.areas.forEach(s => p.append('area', s));
  return p.toString();
}

/* ---------------- render ---------------- */
function render() {
  if (!ME) { $('shell').innerHTML = '<div id="view"></div>'; renderAuth(); renderLayer(); return }
  let html;
  if (page.loading) html = '<div class="spinner">Loading</div>';
  else if (page.error) html = `<div class="empty"><div class="big">Something went wrong</div>
      <p>${esc(page.error)}</p><div style="margin-top:20px"><button class="btn ghost sm" onclick="reload()">Try again</button></div></div>`;
  else if (route.view === 'dancer')  html = viewDancer();
  else if (route.view === 'chat')    html = viewChat();
  else if (route.view === 'edit')    html = viewEdit();
  else if (route.tab === 'discover') html = viewDiscover();
  else if (route.tab === 'connections') html = viewConnections();
  else if (route.tab === 'opps')     html = viewOpps();
  else if (route.tab === 'alerts')   html = viewAlerts();
  else html = viewProfile();

  $('shell').innerHTML = `<div id="view">${html}</div>` + navHTML();
  renderLayer();
}

function navHTML() {
  const connectBadge = COUNTS.requests + COUNTS.unreadMessages;
  const item = (tab, ic, lb, badge) => `<button onclick="go('${tab}')" class="${route.tab === tab && !route.view ? 'on' : ''}">
    <span class="ic">${ic}</span><span class="lb">${lb}</span>
    ${badge ? `<span class="badge">${badge > 9 ? '9+' : badge}</span>` : ''}</button>`;
  return `<nav class="nav">
    ${item('discover', ICON.compass, 'Discover', 0)}
    ${item('connections', ICON.connect, 'Connect', connectBadge)}
    ${item('opps', ICON.gigs, 'Gigs', 0)}
    ${item('alerts', ICON.bell, 'Alerts', COUNTS.unreadNotifications)}
    ${item('profile', ICON.person, 'You', 0)}
  </nav>`;
}

/* ---------------- signed out ---------------- */
function renderAuth() {
  const googleBtn = CFG && CFG.googleReady
    ? `<a class="btn gbtn" href="/auth/google"><span class="g">G</span> Continue with Google</a>`
    : `<button class="btn gbtn" disabled><span class="g">G</span> Continue with Google</button>
       <div class="err" style="margin-top:14px;margin-bottom:0">Sign-in is unavailable right now. Please try again shortly.</div>`;

  $('view').innerHTML = `
  <div class="auth">
    <div class="mark">Discover<br>Dance<br><em>BLR</em></div>
    <p class="lede">Where dancers in Bengaluru find each other. Partners, crews, collaborators, work.</p>
    <div class="authcard">
      <div class="eyebrow" style="margin-bottom:9px">One tap · no password</div>
      <div style="font-weight:800;font-size:23px;letter-spacing:-.03em;line-height:1.15;margin-bottom:18px;color:var(--txt)">Sign in with your<br>Google account</div>
      ${googleBtn}
      <div class="note">We receive only your name, email and profile photo. No password, no OTP, no phone number.
        <a href="/privacy.html" style="display:inline-block;margin-top:8px">Privacy policy</a></div>
    </div>
  </div>`;
}

/* ---------------- discover ---------------- */
function viewDiscover() {
  const d = page.data || { dancers: [], total: 0 };
  const active = filters.areas.length + filters.styles.length + filters.collabs.length;
  return `
  <div class="hdr">
    <h1 class="display">Discover</h1>
    <button class="iconbtn" onclick="openFilters()" aria-label="Filters">
      ${ICON.tune}${active ? `<span class="fcount">${active}</span>` : ''}</button>
  </div>
  <div class="searchwrap">
    <div class="search"><span style="opacity:.4">⌕</span>
      <input placeholder="Name, style, area…" value="${esc(filters.q)}" oninput="onSearch(this.value)">
    </div>
  </div>
  <div class="filterbar">
    ${active ? `<button class="chip" onclick="clearFilters()">Clear filters</button>` : ''}
    <span class="count">${d.total} dancer${d.total === 1 ? '' : 's'}</span>
  </div>
  <div class="grid">${d.dancers.length ? d.dancers.map(cardHTML).join('')
    : emptyHTML('Nobody here yet', active || filters.q
      ? 'Try removing a filter, or widen the dance styles you are open to.'
      : 'Once other dancers join and add a clip, they show up here. You are early.')}</div>`;
}
function onSearch(v) {
  filters.q = v;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    try { page.data = await api('/api/dancers?' + filterQuery()); render() } catch (e) { toast(e.message) }
  }, 250);
}
function cardHTML(u) {
  const open = `go('${route.tab}','dancer','${u.id}')`;
  const action = u.connection === 'accepted'
    ? `<button class="btn-connect done" onclick="go('connections','chat','${u.id}')">Message</button>`
    : u.connection === 'pending'
      ? (u.connMine
          ? `<span class="btn-connect done">Requested</span>`
          : `<button class="btn-connect" onclick="${open}">Respond</button>`)
      : `<button class="btn-connect" onclick="sendRequest('${u.id}')">Connect</button>`;
  /* #t=1 asks the browser for the frame one second in, which is past the
     blur and exposure wobble at the very start of a phone recording. */
  const preview = u.clipId
    ? `<video src="/clips/${u.clipId}#t=1" muted playsinline preload="metadata"></video>`
    : `<div class="initials">${esc(initials(u.name))}</div>`;
  return `<article class="dcard">
    <div class="dtags">
      ${u.styles.slice(0, 2).map(s => `<span class="tag lime">${esc(s)}</span>`).join('')}
      <span class="tag">${u.area ? esc(u.area) : 'Area hidden'}</span>
    </div>
    <div class="clipbox" onclick="${u.clipId ? `playClip('${u.clipId}',${attr(u.name)},false)` : open}">
      ${preview}<span class="playring">${ICON.play}</span>
    </div>
    <div class="dfoot">
      ${faceHTML(u, 'face')}
      <div class="who" onclick="${open}">
        <div class="nm">${esc(u.name)}</div>
        <div class="sub">${u.instagram ? '@' + esc(u.instagram) + ' · ' : ''}${u.clipCount} clip${u.clipCount === 1 ? '' : 's'}</div>
      </div>
      ${action}
    </div>
  </article>`;
}
function emptyHTML(big, p) { return `<div class="empty"><div class="big">${esc(big)}</div><p>${esc(p)}</p></div>` }
function clearFilters() { filters = { q: filters.q, styles: [], levels: [], collabs: [], areas: [] }; reload() }
function openFilters() { sheet = { kind: 'filters' }; renderLayer() }

/* ---------------- dancer detail ---------------- */
function viewDancer() {
  const d = page.data.dancer, c = page.data.connection;
  let action;
  if (c && c.status === 'accepted')
    action = `<button class="btn lime" onclick="go('connections','chat','${d.id}')">Message</button>`;
  else if (c && c.status === 'pending' && c.mine)
    action = `<button class="btn ghost" onclick="connAction('${c.id}','cancel')">Request sent · cancel</button>`;
  else if (c && c.status === 'pending')
    action = `<button class="btn lime" onclick="connAction('${c.id}','accept')">Accept request</button>`;
  else
    action = `<button class="btn" onclick="sendRequest('${d.id}')">Send connection request</button>`;

  const hiddenBits = Object.entries({
    area: 'area', instagram: 'Instagram', bio: 'bio', collabs: 'collaboration interests'
  }).filter(([k]) => d.hidden[k]).map(([, v]) => v);

  return `
  <div class="hero">
    <button class="back" onclick="go('${route.tab}')">← Back</button>
    ${faceHTML(d, 'heroface')}
    <h2 class="display">${esc(d.name)}</h2>
    ${d.level ? `<div class="eyebrow" style="opacity:.7;margin-top:9px">${esc(d.level)}${d.area ? ' · ' + esc(d.area) : ''}</div>` : ''}
    ${d.instagram ? `<a class="ig" href="https://www.instagram.com/${encodeURIComponent(d.instagram)}/" target="_blank" rel="noopener noreferrer">@${esc(d.instagram)} ↗</a>` : ''}
  </div>
  <div class="actionrow">${action}</div>
  ${hiddenBits.length ? `<div class="privnote">${esc(d.name.split(' ')[0])} keeps their ${hiddenBits.join(', ')} private.</div>` : ''}
  ${d.clips.length ? `<div class="sec" style="padding-top:22px"><h3>Clips</h3>
    <div class="clipgrid">${d.clips.map(c2 => clipTileHTML(c2, d.name, false)).join('')}</div>
    <div class="hint">Tap to play. Clips never autoplay — that keeps mobile data down.</div></div>` : ''}
  ${d.igPosts.length ? `<div class="sec"><h3>Instagram preview</h3>
    <div class="iggrid">${d.igPosts.map(igTileHTML).join('')}</div>
    <div class="hint">Posts ${esc(d.name.split(' ')[0])} chose to show. Tapping opens Instagram.</div></div>` : ''}
  <div class="sec"><h3>Dance styles</h3><div class="taglist">${d.styles.map(s => `<span class="tag">${esc(s)}</span>`).join('')}</div></div>
  ${d.bio ? `<div class="sec"><h3>About</h3><p>${esc(d.bio)}</p></div>` : ''}
  ${d.collabs.length ? `<div class="sec"><h3>Open to</h3><div class="taglist">${d.collabs.map(s => `<span class="tag lime">${esc(s)}</span>`).join('')}</div></div>` : ''}
  <div class="sec"><h3>Safety</h3>
    <div style="display:flex;gap:10px">
      <button class="btn ghost sm" onclick="openReport('${d.id}')">Report</button>
      <button class="btn danger sm" onclick="openBlock('${d.id}',${attr(d.name)})">Block</button>
    </div>
    <p style="font-size:12.5px;opacity:.55;margin-top:12px;line-height:1.5">Blocking hides you from each other, ends any connection and removes the conversation.</p>
  </div>`;
}
async function sendRequest(id) {
  try { await apiJson('/api/connections', 'POST', { to: id }); toast('Request sent.'); reload() }
  catch (e) { toast(e.message) }
}
async function connAction(connId, action) {
  try { await apiJson(`/api/connections/${connId}/${action}`, 'POST'); reload() }
  catch (e) { toast(e.message) }
}

/* ---------------- clips ---------------- */
function clipTileHTML(c, name, editing) {
  const hidden = c.status === 'hidden';
  return `<div class="cliptile ${hidden ? 'hidden-clip' : ''}" onclick="playClip('${c.id}',${attr(name)},${hidden})">
    <video src="/clips/${c.id}#t=1" muted playsinline preload="metadata"></video>
    <div class="play">▶</div><div class="dur">${secs(c.duration)}</div>
    ${hidden ? '<span class="flag">Hidden</span>' : ''}
    ${editing ? `<span class="clipx" onclick="event.stopPropagation();removeClip('${c.id}')">✕</span>` : ''}
  </div>`;
}
function playClip(id, name, hidden) {
  sheet = { kind: 'clip', id, name, hidden };
  renderLayer();
}
async function removeClip(id) {
  try { const r = await api('/api/clips/' + encodeURIComponent(id), { method: 'DELETE' });
    if (draft) draft.clips = r.clips; ME.clips = r.clips; render(); toast('Clip removed.') }
  catch (e) { toast(e.message) }
}
function pickClip() {
  const fp = $('clippick');
  fp.value = '';
  fp.onchange = async e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    /* Check duration in the browser first so an obvious mistake fails instantly. */
    const url = URL.createObjectURL(f);
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.onloadedmetadata = async () => {
      const dur = v.duration;
      URL.revokeObjectURL(url);
      if (dur > CFG.maxClipSeconds + 1) {
        return toast(`That clip is ${Math.round(dur)} seconds. The limit is ${CFG.maxClipSeconds}.`);
      }
      await uploadClip(f);
    };
    v.onerror = () => { URL.revokeObjectURL(url); toast('That file could not be read as a video.') };
    v.src = url;
  };
  fp.click();
}
/* Two phases, because they fail differently and feel different:
   bytes going up (measurable) and the server shrinking the clip (not). */
function showProgress(pct, processing) {
  clearTimeout(toastTimer);           /* or a stale toast timer wipes this */
  $('toast').innerHTML = `<div class="uploading">
    <div class="ulabel">${processing ? 'Processing your clip…' : 'Uploading… ' + pct + '%'}</div>
    <div class="ubar"><i class="${processing ? 'indet' : ''}"${processing ? '' : ` style="width:${pct}%"`}></i></div>
    <div class="uhint">${processing
      ? 'Shrinking it and removing location data. This takes a few seconds.'
      : 'Keep this page open.'}</div>
  </div>`;
}
function hideProgress() { $('toast').innerHTML = '' }

/** fetch() cannot report upload progress, so this one request uses XHR. */
function uploadClip(file) {
  return new Promise(resolve => {
    showProgress(0, false);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/clips');
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', file.type || 'video/mp4');

    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      const pct = Math.round((e.loaded / e.total) * 100);
      /* At 100% the bytes are all sent but the server is still working. */
      showProgress(pct, pct >= 100);
    };
    xhr.upload.onload = () => showProgress(100, true);

    xhr.onload = () => {
      hideProgress();
      let body = null;
      try { body = JSON.parse(xhr.responseText) } catch { body = null }
      if (xhr.status >= 200 && xhr.status < 300 && body && body.clips) {
        if (draft) draft.clips = body.clips;
        ME.clips = body.clips;
        render();
        toast('Clip added.');
      } else {
        toast((body && body.error) || `Upload failed (${xhr.status}). Try again.`);
      }
      resolve();
    };
    xhr.onerror = () => { hideProgress(); toast('Upload failed — check your connection.'); resolve() };
    xhr.ontimeout = () => { hideProgress(); toast('Upload timed out. Try a shorter clip.'); resolve() };
    xhr.onabort = () => { hideProgress(); resolve() };
    xhr.send(file);
  });
}

/* ---------------- instagram ---------------- */
function igTileHTML(url, i) {
  const h = hueOf(url);
  return `<a class="igtile" style="background:linear-gradient(${125 + i * 32}deg,hsl(${(h + 300) % 360} 60% 38%),hsl(${(h + 20) % 360} 65% 52%))"
    href="${esc(url)}" target="_blank" rel="noopener noreferrer"><span>◻</span>
    <div class="code">${esc(igCode(url))}</div></a>`;
}
function addIgPost() { sheet = { kind: 'igadd', url: '' }; renderLayer() }
function saveIgPost() {
  const u = String(sheet.url || '').trim().split('?')[0];
  if (!/^https:\/\/(www\.)?instagram\.com\/(p|reel|tv)\/[A-Za-z0-9_-]+\/?$/.test(u)) {
    sheet.err = 'Paste a link like https://www.instagram.com/p/XXXXXXXX/';
    return renderLayer();
  }
  draft.igPosts.push(u);
  sheet = null;
  render();
}
function removeIg(i) { draft.igPosts.splice(i, 1); render() }

/* ---------------- connections ---------------- */
function viewConnections() {
  const d = page.data;
  const faceRow = (u, sub, acts, onClick) => `<div class="row">
    ${faceHTML(u, 'face')}
    <div class="meta" onclick="${onClick}">
      <div class="nm">${esc(u.name)}</div>${sub}
    </div>
    <div class="acts">${acts}</div></div>`;

  return `
  <div class="hdr"><h1 class="display">Connect</h1></div>
  <div class="stats">
    <div class="stat"><div class="n">${d.accepted.length}</div><div class="l">Connected</div></div>
    <div class="stat"><div class="n">${d.incoming.length}</div><div class="l">Requests</div></div>
    <div class="stat"><div class="n">${COUNTS.unreadMessages}</div><div class="l">Unread</div></div>
  </div>
  ${d.incoming.length ? `<div class="sec" style="padding-bottom:0"><h3>Wants to connect</h3></div>
    ${d.incoming.map(r => faceRow(r.user,
      `<div class="sb">${esc(r.user.styles.slice(0, 3).join(' · '))}</div>`,
      `<button class="icbtn yes" onclick="connAction('${r.connId}','accept')" title="Accept">✓</button>
       <button class="icbtn no" onclick="connAction('${r.connId}','decline')" title="Decline">✕</button>`,
      `go('connections','dancer','${r.user.id}')`)).join('')}` : ''}
  ${d.sent.length ? `<div class="sec" style="padding-bottom:0;padding-top:22px"><h3>Waiting on them</h3></div>
    ${d.sent.map(r => faceRow(r.user,
      `<div class="sb">${esc(r.user.styles.slice(0, 3).join(' · '))}</div>`,
      `<button class="btn ghost sm" onclick="connAction('${r.connId}','cancel')">Cancel</button>`,
      `go('connections','dancer','${r.user.id}')`)).join('')}` : ''}
  <div class="sec" style="padding-bottom:0;padding-top:22px"><h3>Messages</h3></div>
  ${d.accepted.length ? d.accepted.map(u => {
      const sub = u.lastMessage
        ? `<div class="sb ${u.unread ? 'un' : ''}">${u.lastMessage.mine ? 'You: ' : ''}${esc(u.lastMessage.body)}</div>`
        : `<div class="sb">${esc(u.styles.slice(0, 3).join(' · '))}</div>`;
      return faceRow(u, sub,
        `${u.unread ? `<span class="undot">${u.unread}</span>` : ''}
         <button class="btn ghost sm" onclick="go('connections','chat','${u.id}')">Open</button>`,
        `go('connections','chat','${u.id}')`);
    }).join('')
    : emptyHTML('No connections yet', 'Head to Discover and send a request. Once it is accepted you can message each other here.')}`;
}

/* ---------------- chat ---------------- */
function viewChat() {
  const { other, messages } = page.data;
  return `
  <div class="chatbar">
    <button class="back" style="padding-right:2px" onclick="go('connections')">←</button>
    ${faceHTML(other, 'face')}
    <div onclick="go('connections','dancer','${other.id}')">
      <div class="nm">${esc(other.name)}</div>
      <div class="st">${esc(other.styles.slice(0, 2).join(' · '))}</div>
    </div>
  </div>
  <div class="chatwrap">
    ${messages.length ? messages.map(m => `<div class="bub ${m.mine ? 'mine' : 'them'}">${esc(m.body)}
      <div class="t">${clockOf(m.at)}</div></div>`).join('')
      : `<div class="empty" style="padding:40px 10px"><p>You are connected. Say something specific — mention a clip of theirs, or what you are working on.</p></div>`}
  </div>
  <div class="composer">
    <input id="msgbox" placeholder="Message ${esc(other.name.split(' ')[0])}…" maxlength="1000"
      onkeydown="if(event.key==='Enter'){event.preventDefault();sendMessage('${other.id}')}">
    <button onclick="sendMessage('${other.id}')">↑</button>
  </div>`;
}
async function sendMessage(otherId) {
  const box = $('msgbox');
  const text = (box ? box.value : '').trim();
  if (!text) return;
  box.value = '';
  try {
    const r = await apiJson('/api/messages/' + encodeURIComponent(otherId), 'POST', { body: text });
    page.data.messages = r.messages;
    render();
    window.scrollTo(0, document.body.scrollHeight);
    $('msgbox').focus();
  } catch (e) { toast(e.message); if (box) box.value = text }
}

/* ---------------- opportunities ---------------- */
function viewOpps() {
  const all = page.data.opportunities;
  const kinds = ['All'].concat(CFG.oppKinds);
  const list = all.filter(o => oppFilter === 'All' || o.kind === oppFilter);
  return `
  <div class="hdr"><h1 class="display">Gigs</h1></div>
  <div class="chips">${kinds.map(k => `<button class="chip ${oppFilter === k ? 'on' : ''}" onclick="oppFilter='${k}';render()">${esc(k)}</button>`).join('')}</div>
  <div class="banner">Never pay to audition. Report anything that asks for money, private videos or your address.</div>
  ${list.length ? list.map(o => `<div class="opp">
    <div class="kind">${esc(o.kind)}${o.paid ? ' · Paid' : ' · Free'}</div>
    <h4>${esc(o.title)}</h4>
    <div class="by">${esc(o.by)}</div>
    ${o.body ? `<div class="desc">${esc(o.body)}</div>` : ''}
    <div class="ft">${o.when ? `<span class="when">${esc(o.when)}</span>` : ''}
      ${o.tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>
  </div>`).join('')
    : emptyHTML('Nothing posted yet', 'When dancers post auditions, gigs and workshops they appear here after a quick check.')}
  <div class="sec"><button class="btn ghost" onclick="openOppForm()">Post an opportunity</button></div>`;
}
function openOppForm() {
  sheet = { kind: 'oppform', o: { kind: '', title: '', body: '', when: '', paid: false, tags: [] } };
  renderLayer();
}
async function submitOpp() {
  const o = sheet.o;
  if (!CFG.oppKinds.includes(o.kind)) { sheet.err = 'Pick a type.'; return renderLayer() }
  if ((o.title || '').trim().length < 6) { sheet.err = 'Give it a clearer title.'; return renderLayer() }
  try {
    await apiJson('/api/opportunities', 'POST', o);
    sheet = { kind: 'msg', title: 'Sent for review', sub: 'Posts are checked by a person before they appear. Casting-call scams are the main way communities like this get ruined, so this step stays.' };
    renderLayer();
  } catch (e) { sheet.err = e.message; renderLayer() }
}

/* ---------------- alerts ---------------- */
function viewAlerts() {
  const list = page.data.notifications;
  return `
  <div class="hdr"><h1 class="display">Alerts</h1></div>
  ${list.length ? list.map(n => `<div class="notif">
    <span class="dot ${n.read ? 'off' : ''}"></span>
    <div><div class="tx">${esc(n.body)}</div><div class="tm">${ago(n.at)}</div></div>
  </div>`).join('') : emptyHTML('All quiet', 'Connection requests, accepts and new messages show up here.')}`;
}

/* ---------------- profile ---------------- */
function viewProfile() {
  const u = ME;
  const live = (u.clips || []).filter(c => c.status === 'live');
  const missing = [];
  if (!live.length) missing.push('one dance clip');
  if (!u.styles.length) missing.push('at least one dance style');
  return `
  <div class="hero">
    <div class="herorow">
      ${faceHTML(u, 'heroface')}
      <div class="who">
        <h2 class="display">${esc(u.name)}</h2>
        ${missing.length
          ? `<div class="live" style="color:var(--txt-3)"><i style="background:var(--txt-3)"></i> Hidden from Discover</div>`
          : `<div class="live"><i></i> Live in Discover</div>`}
      </div>
    </div>
    ${u.level || u.area ? `<div class="eyebrow" style="margin-top:14px">${esc(u.level || '')}${u.level && u.area ? ' · ' : ''}${esc(u.area || '')}</div>` : ''}
    ${u.instagram ? `<div class="ig">@${esc(u.instagram)}</div>` : ''}
  </div>
  <div class="prow">
    <button class="btn lime" onclick="go('profile','edit')">Edit profile</button>
    <button class="btn ghost flat" onclick="shareApp()">Share</button>
  </div>
  <div class="stats">
    <div class="stat"><div class="n">${live.length}</div><div class="l">Clips</div></div>
    <div class="stat"><div class="n hl">${COUNTS.requests}</div><div class="l">Requests</div></div>
    <div class="stat"><div class="n">${u.styles.length}</div><div class="l">Styles</div></div>
  </div>
  ${missing.length ? `<div class="banner" style="margin-top:18px">Your profile is hidden from Discover. Add <b>${missing.join(' and ')}</b> to appear.</div>` : ''}
  ${u.isAdmin ? `<div class="banner">You are an admin. <a href="/admin">Open the moderation queue</a></div>` : ''}
  ${u.clips && u.clips.length ? `<div class="sec" style="padding-top:22px"><h3>Your clips</h3>
    <div class="clipgrid">${u.clips.map(c => clipTileHTML(c, u.name, false)).join('')}</div></div>` : ''}
  ${u.igPosts.length ? `<div class="sec"><h3>Instagram preview</h3>
    <div class="iggrid">${u.igPosts.map(igTileHTML).join('')}</div></div>` : ''}
  <div class="sec"><h3>Dance styles</h3>
    ${u.styles.length ? `<div class="taglist">${u.styles.map(s => `<span class="tag">${esc(s)}</span>`).join('')}</div>`
      : '<p class="muted" style="font-size:14px">Not set yet.</p>'}</div>
  ${u.bio ? `<div class="sec"><h3>About</h3><p>${esc(u.bio)}</p></div>` : ''}
  ${u.collabs.length ? `<div class="sec"><h3>Open to</h3><div class="taglist">${u.collabs.map(s => `<span class="tag lime">${esc(s)}</span>`).join('')}</div></div>` : ''}
  <div class="sec"><h3>What others can see</h3>
    ${[['instagram', 'Instagram handle and preview'], ['area', 'Area of Bengaluru'], ['level', 'Experience level'],
       ['bio', 'Short bio'], ['collabs', 'Collaboration interests']]
      .map(([k, l]) => `<div class="tg"><div class="lbl">${l}</div>
        <div class="sw ${u.privacy[k] ? 'on' : ''}" onclick="togglePrivacy('${k}')"><i></i></div></div>`).join('')}
    <p style="font-size:12.5px;opacity:.55;margin-top:14px;line-height:1.5">Your display name, clips and dance styles are always visible — they are how people find you. Discover Dance BLR never asks for or shows a phone number or a home address, and all location data is stripped from every clip when it is uploaded.</p>
  </div>
  ${BLOCKED.length ? `<div class="sec"><h3>Blocked (${BLOCKED.length})</h3>
    ${BLOCKED.map(b => `<div class="tg"><div class="lbl">${esc(b.name)}</div>
      <button class="btn ghost sm" onclick="unblock('${b.id}')">Unblock</button></div>`).join('')}</div>` : ''}
  <div class="sec" style="padding-top:8px">
    <a class="btn ghost" href="/auth/logout">Log out</a>
    <p style="font-size:12px;opacity:.45;margin-top:16px;line-height:1.5">Member since ${new Date(u.joined).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}.</p>
  </div>`;
}
async function togglePrivacy(k) {
  ME.privacy[k] = !ME.privacy[k];
  render();
  try { const r = await apiJson('/api/profile', 'PUT', profilePayload(ME)); ME = r.me }
  catch (e) { toast(e.message); ME.privacy[k] = !ME.privacy[k]; render() }
}
/* There are no public profile pages — everything needs a sign-in — so this
   shares the app itself, which is what an invite actually is. */
async function shareApp() {
  const url = location.origin + '/';
  try {
    if (navigator.share) { await navigator.share({ title: 'Discover Dance BLR', url }); return }
    await navigator.clipboard.writeText(url);
    toast('Invite link copied.');
  } catch (e) { toast('Could not share the link. It is ' + url) }
}
async function unblock(id) {
  try { const r = await apiJson('/api/unblock', 'POST', { target: id }); BLOCKED = r.blocked; render() }
  catch (e) { toast(e.message) }
}
const profilePayload = u => ({
  name: u.name, instagram: u.instagram, level: u.level, area: u.area, bio: u.bio,
  styles: u.styles, collabs: u.collabs, igPosts: u.igPosts, privacy: u.privacy
});

/* ---------------- edit profile ---------------- */
function viewEdit() {
  if (!draft) draft = JSON.parse(JSON.stringify(ME));
  const live = (draft.clips || []).filter(c => c.status === 'live');
  /* Hidden clips still take a slot, so the grid stays one row of three. */
  const slots = Math.max(0, CFG.maxClips - (draft.clips || []).length);
  return `
  <div class="hdr stack">
    <button class="back" onclick="draft=null;go('profile')">← Cancel</button>
    <h1 class="display" style="margin-top:6px">Your profile</h1>
  </div>
  <div class="sec">
    <div class="flabel">Dance clips · ${live.length} of ${CFG.maxClips}</div>
    <div class="clipgrid">
      ${(draft.clips || []).map(c => clipTileHTML(c, draft.name, true)).join('')}
      ${Array.from({ length: slots }).map(() => `<div class="cliptile add" onclick="pickClip()">
        <div class="play">+<span class="lb">Add clip</span></div></div>`).join('')}
    </div>
    <div class="hint">Up to ${CFG.maxClipSeconds} seconds each. We shrink every clip under ${CFG.maxClipMb} MB. One clip minimum to appear in Discover.</div>

    <div class="flabel" style="margin-top:26px">Instagram preview · ${draft.igPosts.length} of ${CFG.maxIgPosts}</div>
    <div class="iggrid">
      ${draft.igPosts.map((p, i) => `<div class="igtile" style="background:linear-gradient(${125 + i * 32}deg,hsl(${(hueOf(p) + 300) % 360} 60% 38%),hsl(${(hueOf(p) + 20) % 360} 65% 52%))">
        <span>◻</span><div class="code">${esc(igCode(p))}</div>
        <span class="clipx" onclick="removeIg(${i})">✕</span></div>`).join('')}
      ${draft.igPosts.length < CFG.maxIgPosts ? `<div class="igtile add" onclick="addIgPost()"><span>+</span><div class="lb">Add post</div></div>` : ''}
    </div>
    <div class="hint">Paste links to your own public Instagram posts or reels.</div>

    <div class="photoedit" style="margin-top:26px">
      ${faceHTML(draft, 'face')}
      <div style="font-size:12.5px;opacity:.6;line-height:1.45">Your photo comes from your Google account.</div>
    </div>

    <label class="f"><span>Display name</span>
      <input class="inp" value="${esc(draft.name)}" oninput="draft.name=this.value"></label>
    <label class="f"><span>Instagram username</span>
      <input class="inp" value="${esc(draft.instagram)}" placeholder="without the @" oninput="draft.instagram=this.value.replace(/^@/,'')"></label>
    <label class="f"><span>Experience level</span>
      <select class="inp" onchange="draft.level=this.value">
        <option value="">Select</option>
        ${CFG.levels.map(l => `<option ${draft.level === l ? 'selected' : ''}>${esc(l)}</option>`).join('')}
      </select></label>
    <label class="f"><span>Area of Bengaluru</span>
      <select class="inp" onchange="draft.area=this.value">
        <option value="">Prefer not to say</option>
        ${CFG.areas.map(a => `<option ${draft.area === a ? 'selected' : ''}>${esc(a)}</option>`).join('')}
      </select>
      <div class="hint">Area only — never your street or building. You can hide this too.</div></label>
    <label class="f"><span>Short bio</span>
      <textarea class="inp" maxlength="280" placeholder="What you dance, what you are looking for." oninput="draft.bio=this.value">${esc(draft.bio)}</textarea></label>

    <div class="f"><div class="flabel">Dance styles</div>
      <div class="taglist">${CFG.styles.map(s => `<button class="chip ${draft.styles.includes(s) ? 'on' : ''}" onclick="togDraft('styles',${attr(s)})">${esc(s)}</button>`).join('')}</div></div>

    <div class="f" style="margin-top:18px"><div class="flabel">Open to</div>
      <div class="taglist">${CFG.collabs.map(s => `<button class="chip lime ${draft.collabs.includes(s) ? 'on' : ''}" onclick="togDraft('collabs',${attr(s)})">${esc(s)}</button>`).join('')}</div></div>

    <div style="margin-top:26px"><button class="btn" onclick="saveProfile()">Save profile</button></div>
  </div>`;
}
function togDraft(key, val) {
  const a = draft[key], i = a.indexOf(val);
  if (i >= 0) a.splice(i, 1); else a.push(val);
  render();
}
async function saveProfile() {
  if (!String(draft.name || '').trim()) return toast('Add a display name.');
  try {
    const r = await apiJson('/api/profile', 'PUT', profilePayload(draft));
    ME = r.me; draft = null;
    toast('Profile saved.');
    go('profile');
  } catch (e) { toast(e.message) }
}

/* ---------------- report / block ---------------- */
function openReport(id) { sheet = { kind: 'report', target: id, reason: '', note: '' }; renderLayer() }
function openBlock(id, name) {
  sheet = {
    kind: 'confirm', title: `Block ${name}?`,
    sub: 'You will not see each other here. The connection and your conversation are removed. You can undo this from your profile.',
    yes: 'Block', fn: () => doBlock(id)
  };
  renderLayer();
}
async function doBlock(id) {
  try { await apiJson('/api/block', 'POST', { target: id }); sheet = null; toast('Blocked.'); go('discover') }
  catch (e) { toast(e.message) }
}
async function submitReport() {
  if (!sheet.reason) { sheet.err = 'Pick a reason.'; return renderLayer() }
  try {
    await apiJson('/api/report', 'POST', { target: sheet.target, reason: sheet.reason, note: sheet.note });
    sheet = { kind: 'msg', title: 'Report sent', sub: 'Thanks. A person will read this. If it is about a clip, it can be hidden while it is reviewed.' };
    renderLayer();
  } catch (e) { sheet.err = e.message; renderLayer() }
}

/* ---------------- sheets ---------------- */
function renderLayer() {
  const l = $('layer');
  if (!sheet) { l.innerHTML = ''; return }
  let inner = '';

  if (sheet.kind === 'filters') {
    const grp = (key, label, opts) => `<div class="grp"><div class="flabel">${label}</div>
      <div class="taglist">${opts.map(o =>
        `<button class="chip ${filters[key].includes(o) ? 'on' : ''}" onclick="togFilter('${key}',${attr(o)})">${esc(o)}</button>`).join('')}</div></div>`;
    inner = `<h3>Filters</h3>
      <p class="sub">Pick as many as you like. Area only matches dancers who chose to show theirs.</p>
      ${grp('areas', 'Area', CFG.areas)}
      ${grp('styles', 'Dance style', CFG.styles)}
      ${grp('collabs', 'Open to', CFG.collabs)}
      <button class="btn lime" onclick="closeSheet(true)">Show results</button>
      <button class="btn ghost" onclick="closeSheet();clearFilters()">Clear all</button>`;

  } else if (sheet.kind === 'clip') {
    inner = `<h3>${esc(sheet.name)}</h3><p class="sub">${sheet.hidden ? 'This clip is hidden while it is reviewed.' : 'Dance clip'}</p>
      <div class="player"><video src="/clips/${sheet.id}" controls autoplay playsinline></video></div>
      <button class="btn ghost" style="margin-top:16px" onclick="closeSheet()">Close</button>`;

  } else if (sheet.kind === 'igadd') {
    inner = `<h3>Add an Instagram post</h3><p class="sub">Paste the link to one of your own public posts or reels.</p>
      ${sheet.err ? `<div class="err">${esc(sheet.err)}</div>` : ''}
      <label class="f"><span>Post link</span>
        <input class="inp" placeholder="https://www.instagram.com/p/XXXXXXXX/" value="${esc(sheet.url || '')}" oninput="sheet.url=this.value"></label>
      <button class="btn" onclick="saveIgPost()">Add</button>
      <button class="btn ghost" style="margin-top:10px" onclick="closeSheet()">Cancel</button>`;

  } else if (sheet.kind === 'report') {
    inner = `<h3>Report</h3><p class="sub">Tell us what happened. Reports are read by a person. We do not tell the other dancer who reported them.</p>
      ${sheet.err ? `<div class="err">${esc(sheet.err)}</div>` : ''}
      <div class="pick">${CFG.reportReasons.map(r =>
        `<button class="${sheet.reason === r ? 'on' : ''}" onclick="sheet.reason=${attr(r)};sheet.err='';renderLayer()">${esc(r)}</button>`).join('')}</div>
      <label class="f"><span>Anything else (optional)</span>
        <textarea class="inp" oninput="sheet.note=this.value">${esc(sheet.note || '')}</textarea></label>
      <button class="btn" onclick="submitReport()">Send report</button>
      <button class="btn ghost" style="margin-top:10px" onclick="closeSheet()">Cancel</button>`;

  } else if (sheet.kind === 'oppform') {
    const o = sheet.o;
    inner = `<h3>Post an opportunity</h3><p class="sub">A gig, workshop or event. A person checks it before it appears.</p>
      ${sheet.err ? `<div class="err">${esc(sheet.err)}</div>` : ''}
      <label class="f"><span>Type</span>
        <select class="inp" onchange="sheet.o.kind=this.value">
          <option value="">Select</option>
          ${CFG.oppKinds.map(k => `<option ${o.kind === k ? 'selected' : ''}>${esc(k)}</option>`).join('')}
        </select></label>
      <label class="f"><span>Title</span>
        <input class="inp" value="${esc(o.title)}" maxlength="120" oninput="sheet.o.title=this.value"></label>
      <label class="f"><span>Details</span>
        <textarea class="inp" maxlength="600" oninput="sheet.o.body=this.value">${esc(o.body)}</textarea></label>
      <label class="f"><span>When</span>
        <input class="inp" placeholder="e.g. 17 Jan, or every Sunday" value="${esc(o.when)}" maxlength="60" oninput="sheet.o.when=this.value"></label>
      <div class="tg" style="border:none"><div class="lbl">This is paid</div>
        <div class="sw ${o.paid ? 'on' : ''}" onclick="sheet.o.paid=!sheet.o.paid;renderLayer()"><i></i></div></div>
      <div class="flabel" style="margin-top:12px">Styles (up to 4)</div>
      <div class="taglist" style="margin-bottom:20px">${CFG.styles.map(s =>
        `<button class="chip ${o.tags.includes(s) ? 'on' : ''}" onclick="togOppTag(${attr(s)})">${esc(s)}</button>`).join('')}</div>
      <button class="btn" onclick="submitOpp()">Send for review</button>
      <button class="btn ghost" style="margin-top:10px" onclick="closeSheet()">Cancel</button>`;

  } else if (sheet.kind === 'confirm') {
    inner = `<h3>${esc(sheet.title)}</h3><p class="sub">${esc(sheet.sub)}</p>
      <button class="btn danger" onclick="sheet.fn()">${esc(sheet.yes)}</button>
      <button class="btn ghost" style="margin-top:10px" onclick="closeSheet()">Cancel</button>`;

  } else {
    inner = `<h3>${esc(sheet.title)}</h3><p class="sub">${esc(sheet.sub)}</p>
      <button class="btn" onclick="closeSheet()">Got it</button>`;
  }

  l.innerHTML = `<div class="scrim" onclick="if(event.target===this)closeSheet()"><div class="sheet">${inner}</div></div>`;
}
function togFilter(key, val) {
  const a = filters[key], i = a.indexOf(val);
  if (i >= 0) a.splice(i, 1); else a.push(val);
  renderLayer();
}
function togOppTag(val) {
  const a = sheet.o.tags, i = a.indexOf(val);
  if (i >= 0) a.splice(i, 1);
  else if (a.length < 4) a.push(val);
  renderLayer();
}
function closeSheet(refetch) {
  const wasFilters = sheet && sheet.kind === 'filters';
  sheet = null;
  if (refetch && wasFilters) reload(); else render();
}

boot();
