/**
 * FamDash API — Google Apps Script web app.
 *
 * Deploy as: Execute as "Me", Who has access "Anyone".
 * Run setup() once from the editor first; it creates the token, ntfy topic,
 * photo folder and default state, and logs what you need.
 *
 * GET  ?action=state|events|calendars|photos|photo|lunch|gratitude|today&token=...
 * POST {token, action: adjust|setKid|setSettings|setCalendars|upload|deletePhoto|addGratitude|deleteGratitude, ...}
 *      (sent as text/plain so the browser skips the CORS preflight)
 */

const PROPS = PropertiesService.getScriptProperties();

function setup() {
  if (!PROPS.getProperty('TOKEN')) {
    PROPS.setProperty('TOKEN', Utilities.getUuid().replace(/-/g, ''));
  }
  if (!PROPS.getProperty('NTFY_TOPIC')) {
    PROPS.setProperty('NTFY_TOPIC', 'famdash-' + Utilities.getUuid().replace(/-/g, '').slice(0, 20));
  }
  folder_('photos');
  folder_('quotes');
  if (!PROPS.getProperty('STATE')) {
    PROPS.setProperty('STATE', JSON.stringify(defaultState_()));
  }
  // Touch the services so the authorization prompt covers everything.
  CalendarApp.getDefaultCalendar();
  Logger.log('TOKEN: ' + PROPS.getProperty('TOKEN'));
  Logger.log('NTFY_TOPIC: ' + PROPS.getProperty('NTFY_TOPIC'));
  Logger.log('Photo folder: https://drive.google.com/drive/folders/' + PROPS.getProperty('PHOTO_FOLDER_ID'));
  Logger.log('Quote folder: https://drive.google.com/drive/folders/' + PROPS.getProperty('QUOTE_FOLDER_ID'));
}

const ALL_VIEWS = ['calendar', 'jars', 'photo', 'lunch', 'weather', 'sports', 'fantasy', 'quotes', 'gratitude', 'today'];

const KID_COLORS = ['#2f7fe0', '#ef6c2f', '#3fbf68', '#c05ec7'];

function defaultState_() {
  return {
    kids: [
      { id: 'k1', name: 'Kid 1', count: 0, goal: 50, color: KID_COLORS[0] },
      { id: 'k2', name: 'Kid 2', count: 0, goal: 50, color: KID_COLORS[1] }
    ],
    calendars: [CalendarApp.getDefaultCalendar().getId()],
    settings: defaultSettings_()
  };
}

function defaultSettings_() {
  return {
      views: ALL_VIEWS.slice(),
      viewSeconds: 20,
      holdSeconds: 30,
      daysAhead: 30,
      maxEvents: 14,
      // Everything family-specific starts empty and is set from the controller.
      location: null,            // { zip, name, lat, lon, radar, tz } from the controller's ZIP lookup
      units: 'F',
      lunchUrl: '',
      lunchFilesBase: '',
      lunchImageUrl: '',
      jarMode: 'separate',
      jarGoal: 100,
      jarTitle: 'Family jar',
      sportsTeams: [],
      scoreLeagues: ['football/college-football', 'football/nfl', 'basketball/nba', 'baseball/mlb'],
      fantasyLeagueId: ''
  };
}

/* ---------- plumbing ---------- */

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function checkToken_(token) {
  if (!token || token !== PROPS.getProperty('TOKEN')) throw new Error('unauthorized');
}

function getState_() {
  const raw = PROPS.getProperty('STATE');
  const s = raw ? JSON.parse(raw) : defaultState_();
  const d = defaultSettings_();
  s.settings = Object.assign({}, d, s.settings || {});
  // Views added in later versions join the rotation once; unticking them afterwards sticks.
  const seen = s.settings.seenViews || ['calendar', 'jars', 'photo'];
  d.views.forEach(function (v) {
    if (seen.indexOf(v) < 0) { seen.push(v); if (s.settings.views.indexOf(v) < 0) s.settings.views.push(v); }
  });
  s.settings.seenViews = seen;
  return s;
}

function saveState_(s) {
  PROPS.setProperty('STATE', JSON.stringify(s));
}

function publicState_(s) {
  return {
    kids: s.kids,
    calendars: s.calendars,
    settings: s.settings,
    ntfyTopic: PROPS.getProperty('NTFY_TOPIC')
  };
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ---------- GET ---------- */

function doGet(e) {
  try {
    const p = e.parameter || {};
    checkToken_(p.token);
    switch (p.action) {
      case 'state': return json_({ ok: true, state: publicState_(getState_()) });
      case 'events': return json_({ ok: true, events: events_() });
      case 'calendars': return json_({ ok: true, calendars: calendars_() });
      case 'photos': return json_({ ok: true, photos: photos_(p.kind) });
      case 'gratitude': return json_({ ok: true, notes: gratitude_() });
      case 'today': return json_(Object.assign({ ok: true }, today_()));
      case 'lunch': return json_(Object.assign({ ok: true }, lunch_(p.fresh === '1')));
      case 'photo': return json_(Object.assign({ ok: true }, photo_(p.id)));
      default: return json_({ ok: false, error: 'unknown action' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) });
  }
}

function events_() {
  const s = getState_();
  const now = new Date();
  const end = new Date(now.getTime() + s.settings.daysAhead * 86400000);
  const out = [];
  s.calendars.forEach(function (id) {
    const cal = CalendarApp.getCalendarById(id);
    if (!cal) return;
    const color = cal.getColor();
    const calName = cal.getName();
    cal.getEvents(now, end).forEach(function (ev) {
      out.push({
        title: ev.getTitle(),
        start: ev.getStartTime().toISOString(),
        end: ev.getEndTime().toISOString(),
        allDay: ev.isAllDayEvent(),
        location: ev.getLocation() || '',
        color: color,
        calendar: calName
      });
    });
  });
  out.sort(function (a, b) { return a.start < b.start ? -1 : a.start > b.start ? 1 : 0; });
  return out.slice(0, s.settings.maxEvents);
}

function calendars_() {
  const selected = getState_().calendars;
  return CalendarApp.getAllCalendars().map(function (c) {
    return { id: c.getId(), name: c.getName(), color: c.getColor(), selected: selected.indexOf(c.getId()) >= 0 };
  }).sort(function (a, b) { return a.name.localeCompare(b.name); });
}

const FOLDERS = {
  photos: { prop: 'PHOTO_FOLDER_ID', name: 'FamDash Photos' },
  quotes: { prop: 'QUOTE_FOLDER_ID', name: 'FamDash Quotes' }
};

// Folder for a kind of image; created on first use so new kinds need no setup() rerun.
function folder_(kind) {
  const f = FOLDERS[kind || 'photos'];
  if (!f) throw new Error('unknown folder');
  const id = PROPS.getProperty(f.prop);
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* deleted: recreate */ } }
  const folder = DriveApp.createFolder(f.name);
  PROPS.setProperty(f.prop, folder.getId());
  return folder;
}

function inFamDashFolder_(file) {
  const ids = Object.keys(FOLDERS).map(function (k) { return PROPS.getProperty(FOLDERS[k].prop); });
  const parents = file.getParents();
  while (parents.hasNext()) if (ids.indexOf(parents.next().getId()) >= 0) return true;
  return false;
}

function photos_(kind) {
  const it = folder_(kind).getFiles();
  const out = [];
  while (it.hasNext()) {
    const f = it.next();
    if (f.isTrashed() || f.getMimeType().indexOf('image/') !== 0) continue;
    out.push({ id: f.getId(), name: f.getName(), created: f.getDateCreated().toISOString() });
  }
  out.sort(function (a, b) { return a.created < b.created ? -1 : a.created > b.created ? 1 : 0; });
  return out;
}

function photo_(id) {
  const f = DriveApp.getFileById(id);
  if (!inFamDashFolder_(f)) throw new Error('not a FamDash image');
  const blob = f.getBlob();
  return { mime: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}

/* ---------- POST ---------- */

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    checkToken_(body.token);
    switch (body.action) {
      case 'adjust': return json_({ ok: true, state: withLock_(function () { return adjust_(body.kidId, Number(body.delta) || 0); }) });
      case 'setKid': return json_({ ok: true, state: withLock_(function () { return setKid_(body); }) });
      case 'addKid': return json_({ ok: true, state: withLock_(function () { return addKid_(body); }) });
      case 'removeKid': return json_({ ok: true, state: withLock_(function () { return removeKid_(body.kidId); }) });
      case 'setSettings': return json_({ ok: true, state: withLock_(function () { return setSettings_(body.settings || {}); }) });
      case 'setCalendars': return json_({ ok: true, state: withLock_(function () { return setCalendars_(body.ids || []); }) });
      case 'upload': return json_(Object.assign({ ok: true }, upload_(body)));
      case 'deletePhoto': return json_(Object.assign({ ok: true }, deletePhoto_(body.id)));
      case 'addGratitude': return json_({ ok: true, notes: addGratitude_(body) });
      case 'deleteGratitude': return json_({ ok: true, notes: deleteGratitude_(body.id) });
      default: return json_({ ok: false, error: 'unknown action' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) });
  }
}

function findKid_(s, id) {
  const k = s.kids.filter(function (x) { return x.id === id; })[0];
  if (!k) throw new Error('no such kid');
  return k;
}

function adjust_(kidId, delta) {
  const s = getState_();
  const k = findKid_(s, kidId);
  k.count = Math.max(0, Math.min(999, k.count + delta));
  saveState_(s);
  return publicState_(s);
}

function setKid_(b) {
  const s = getState_();
  const k = findKid_(s, b.kidId);
  if (typeof b.name === 'string' && b.name.trim()) k.name = b.name.trim().slice(0, 24);
  if (b.goal != null) k.goal = Math.max(5, Math.min(200, Math.round(Number(b.goal)) || k.goal));
  if (b.count != null) k.count = Math.max(0, Math.min(999, Math.round(Number(b.count)) || 0));
  if (typeof b.color === 'string' && /^#[0-9a-f]{6}$/i.test(b.color)) k.color = b.color;
  saveState_(s);
  return publicState_(s);
}

function addKid_(b) {
  const s = getState_();
  if (s.kids.length >= 4) throw new Error('4 kids max');
  let n = 1;
  while (s.kids.some(function (k) { return k.id === 'k' + n; })) n++;
  const used = s.kids.map(function (k) { return k.color; });
  const color = KID_COLORS.filter(function (c) { return used.indexOf(c) < 0; })[0] || KID_COLORS[0];
  const name = String(b.name || '').trim().slice(0, 24) || ('Kid ' + n);
  s.kids.push({ id: 'k' + n, name: name, count: 0, goal: 50, color: color });
  saveState_(s);
  return publicState_(s);
}

function removeKid_(id) {
  const s = getState_();
  if (s.kids.length <= 1) throw new Error('keep at least one');
  findKid_(s, id);
  s.kids = s.kids.filter(function (k) { return k.id !== id; });
  saveState_(s);
  return publicState_(s);
}

function setSettings_(n) {
  const s = getState_();
  const st = s.settings;
  if (Array.isArray(n.views)) {
    const v = n.views.filter(function (x) { return ALL_VIEWS.indexOf(x) >= 0; });
    if (v.length) st.views = v;
  }
  if (n.viewSeconds != null) st.viewSeconds = Math.max(5, Math.min(600, Number(n.viewSeconds) || st.viewSeconds));
  if (n.holdSeconds != null) st.holdSeconds = Math.max(5, Math.min(3600, Number(n.holdSeconds) || st.holdSeconds));
  if (n.daysAhead != null) st.daysAhead = Math.max(1, Math.min(120, Number(n.daysAhead) || st.daysAhead));
  if (n.maxEvents != null) st.maxEvents = Math.max(3, Math.min(40, Number(n.maxEvents) || st.maxEvents));
  if (typeof n.lunchUrl === 'string' && (n.lunchUrl.trim() === '' || /^https:\/\//.test(n.lunchUrl.trim()))) {
    st.lunchUrl = n.lunchUrl.trim();
    CacheService.getScriptCache().remove('lunch');
  }
  if (Array.isArray(n.sportsTeams)) {
    st.sportsTeams = n.sportsTeams.filter(function (t) {
      return t && LEAGUES[t.league] && /^\d+$/.test(String(t.id));
    }).slice(0, 10).map(function (t) {
      return { league: t.league, id: String(t.id), name: String(t.name || '').slice(0, 60) };
    });
  }
  if (Array.isArray(n.scoreLeagues)) st.scoreLeagues = n.scoreLeagues.filter(function (l) { return !!LEAGUES[l]; });
  if (typeof n.fantasyLeagueId === 'string' && /^\d*$/.test(n.fantasyLeagueId.trim())) {
    st.fantasyLeagueId = n.fantasyLeagueId.trim();
  }
  if (n.location === null) st.location = null;
  else if (n.location && typeof n.location === 'object') {
    const L = n.location, lat = Number(L.lat), lon = Number(L.lon);
    if (isFinite(lat) && isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      st.location = {
        zip: String(L.zip || '').slice(0, 10), name: String(L.name || '').slice(0, 60),
        lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4,
        radar: /^[A-Z0-9]{3,4}$/.test(String(L.radar || '')) ? String(L.radar) : '',
        tz: String(L.tz || '').slice(0, 40)
      };
    }
  }
  if (n.units === 'F' || n.units === 'C') st.units = n.units;
  if (typeof n.lunchFilesBase === 'string' && (n.lunchFilesBase === '' || /^https:\/\//.test(n.lunchFilesBase.trim()))) {
    st.lunchFilesBase = n.lunchFilesBase.trim();
    CacheService.getScriptCache().remove('lunch');
  }
  if (n.jarMode === 'separate' || n.jarMode === 'combined') st.jarMode = n.jarMode;
  if (n.jarGoal != null) st.jarGoal = Math.max(5, Math.min(400, Math.round(Number(n.jarGoal)) || st.jarGoal));
  if (typeof n.jarTitle === 'string' && n.jarTitle.trim()) st.jarTitle = n.jarTitle.trim().slice(0, 24);
  if (typeof n.lunchImageUrl === 'string') {
    const u = n.lunchImageUrl.trim();
    if (u === '' || /^https:\/\//.test(u)) {
      if (u !== st.lunchImageUrl) PROPS.deleteProperty('LUNCH_LAST');
      st.lunchImageUrl = u;
      CacheService.getScriptCache().remove('lunch');
    }
  }
  saveState_(s);
  return publicState_(s);
}

function setCalendars_(ids) {
  const s = getState_();
  s.calendars = ids.filter(function (id) { return !!CalendarApp.getCalendarById(id); });
  saveState_(s);
  return publicState_(s);
}

function upload_(b) {
  if (!b.data || !/^image\//.test(b.mime || '')) throw new Error('bad upload');
  const bytes = Utilities.base64Decode(b.data);
  const name = (b.name || ('photo-' + Date.now() + '.jpg')).replace(/[^\w.\- ]/g, '_');
  const f = folder_(b.kind === 'quotes' ? 'quotes' : 'photos').createFile(Utilities.newBlob(bytes, b.mime, name));
  return { id: f.getId() };
}

function deletePhoto_(id) {
  const f = DriveApp.getFileById(id);
  if (!inFamDashFolder_(f)) throw new Error('not a FamDash image');
  f.setTrashed(true); // goes to Drive trash, recoverable for 30 days
  return { deleted: id };
}

/* ---------- school lunch calendar ---------- */

/**
 * Finds the lunch-calendar image on the school's lunch page. The image's folder
 * and file name change every month, so pick by content rather than by path:
 * eCatholic "pictures" images (not staff thumbnails), preferring names with
 * lunch/menu, newest by the ?t= upload timestamp. Cached 3h.
 */
function lunch_(fresh) {
  const cache = CacheService.getScriptCache();
  if (!fresh) {
    const hit = cache.get('lunch3');
    if (hit) return JSON.parse(hit);
  }
  const st = getState_().settings;
  if (!st.lunchUrl && !st.lunchImageUrl && !st.lunchFilesBase) return { url: null };   // not set up: view is skipped
  const notes = [];
  const target = lunchTarget_();
  let last = null;
  try { last = JSON.parse(PROPS.getProperty('LUNCH_LAST') || 'null'); } catch (e) {}
  const lastName = (last && last.name) || '';
  // 1. The page itself. The school site sits behind a Cloudflare bot challenge, so this
  //    usually 403s from Google's servers; kept in case that's ever relaxed.
  let html = null;
  if (st.lunchUrl) try {
    const res = UrlFetchApp.fetch(st.lunchUrl, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() === 200) html = res.getContentText();
    else notes.push('page ' + res.getResponseCode());
  } catch (e) { notes.push('page error'); }
  const base = st.lunchFilesBase || lastLunchBase_();
  // The flyer for one month: from the page if we have it, else 2. guessed from the school's naming.
  function find(when, strict) {
    if (html) {
      const pick = pickLunchImage_(html, when);
      if (pick && (!strict || flyerMonth_(pick.name) === when.getMonth())) return { url: pick.url, name: pick.name, source: 'page' };
    }
    const g = guessLunchImage_(base, when, lastName);
    if (g) return { url: g, name: decodeURIComponent(g.split('/').pop()), source: 'guess' };
    if (strict && last && flyerMonth_(last.name) === when.getMonth()) return { url: last.url, name: last.name, source: 'last good' };
    return null;
  }
  let out = find(target, false);
  if (!out) notes.push(html ? 'no image on page' : 'no guess matched');
  // 3. URL pasted in the controller, then the last image that worked.
  if (!out && st.lunchImageUrl) out = { url: st.lunchImageUrl, name: 'manual', source: 'manual' };
  if (!out && last) out = last;
  if (!out) throw new Error('no lunch image (' + notes.join(', ') + ') — paste the image URL in controller settings');
  out.checked = new Date().toISOString();
  out.notes = notes;
  if (out.source !== 'manual' && out.source !== 'last good') PROPS.setProperty('LUNCH_LAST', JSON.stringify({ url: out.url, name: out.name, source: 'last good' }));
  // A week that crosses into another month (Mon Nov 30 – Fri Dec 4) needs that month's flyer too,
  // so the display can fill in every day of the week.
  const mon = new Date(target); mon.setDate(mon.getDate() - (mon.getDay() - 1));
  const fri = new Date(mon); fri.setDate(fri.getDate() + 4);
  const other = mon.getMonth() !== target.getMonth() ? mon : fri.getMonth() !== target.getMonth() ? fri : null;
  if (other) {
    const o = find(other, true);
    if (o && o.url !== out.url) out.also = [{ url: o.url, name: o.name }];
  }
  // Still on an old month's flyer, or missing half of a split week: look again every 30 minutes.
  const fm = flyerMonth_(out.name);
  out.stale = (fm >= 0 && fm !== target.getMonth()) || (!!other && !out.also);
  cache.put('lunch3', JSON.stringify(out), out.stale ? 1800 : 3 * 3600);
  return out;
}

// Folder base of the last flyer that worked (".../pictures/2026/10/x.png" -> ".../pictures/"),
// so guessing keeps working when no files base has been entered.
function lastLunchBase_() {
  try {
    const last = JSON.parse(PROPS.getProperty('LUNCH_LAST') || 'null');
    const m = last && /^(https:\/\/.+\/)\d{4}\/\d{1,2}\/[^\/?]+(\?.*)?$/.exec(last.url);
    return m ? m[1] : '';
  } catch (e) { return ''; }
}

const LUNCH_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// The school day the dashboard is showing: today, or Monday on weekends. Late in a month the
// school posts next month's flyer alongside the current one, so "which month" follows this date.
function lunchTarget_() {
  const d = new Date();
  const wd = d.getDay();
  if (wd === 6) d.setDate(d.getDate() + 2); else if (wd === 0) d.setDate(d.getDate() + 1);
  return d;
}
// Month a flyer is for, from its file name ("november menu.png" -> 10); -1 when it doesn't say.
function flyerMonth_(name) {
  const low = String(name || '').toLowerCase();
  for (let i = 0; i < 12; i++) {
    const full = LUNCH_MONTHS[i].toLowerCase();
    if (low.indexOf(full) >= 0 || new RegExp('(^|[^a-z])' + full.slice(0, 3) + '([^a-z]|$)').test(low)) return i;
  }
  return -1;
}

function guessLunchImage_(base, target, lastName) {
  if (!base) return null;
  const name = LUNCH_MONTHS[target.getMonth()];
  // Flyers go up the month before (October's lived in .../2026/9/), so check that folder too.
  const folders = [0, -1, -2].map(function (off) {
    const d = new Date(target.getFullYear(), target.getMonth() + off, 1);
    return d.getFullYear() + '/' + (d.getMonth() + 1) + '/';
  });
  const stems = [];
  function add(x) { if (stems.indexOf(x) < 0) stems.push(x); }
  // First, last month's file name with the month swapped ("October lunch" -> "November lunch").
  const lm = flyerMonth_(lastName);
  if (lm >= 0) {
    const stem = String(lastName).replace(/\.[a-z]+$/i, '');
    const re = new RegExp(LUNCH_MONTHS[lm], 'i');
    add(stem.replace(re, function (m) { return m === m.toLowerCase() ? name.toLowerCase() : m === m.toUpperCase() ? name.toUpperCase() : name; }));
  }
  [name, name.toLowerCase()].forEach(function (n) {
    [' lunch', ' Lunch', ' menu', ' Menu', ' lunch menu', ' Lunch Menu', ' Lunch menu'].forEach(function (t) { add(n + t); });
  });
  const exts = ['.png', '.jpg', '.jpeg'];
  const urls = [];
  folders.forEach(function (f) {
    stems.forEach(function (s) { exts.forEach(function (x) { urls.push(base + f + encodeURIComponent(s) + x); }); });
  });
  const res = UrlFetchApp.fetchAll(urls.map(function (u) { return { url: u, muteHttpExceptions: true }; }));
  for (let i = 0; i < res.length; i++) {
    const type = String(res[i].getHeaders()['Content-Type'] || '');
    if (res[i].getResponseCode() === 200 && type.indexOf('image/') === 0) return urls[i];
  }
  return null;
}

function pickLunchImage_(html, target) {
  const re = /https?:\/\/files\.ecatholic\.com\/\d+\/pictures\/(\d{4})\/(\d{1,2})\/([^"'\s<>?]+?\.(?:png|jpe?g|gif|webp))(?:\?t=(\d+))?/gi;
  const seen = {};
  const list = [];
  let m;
  html = html.replace(/&amp;/g, '&');
  while ((m = re.exec(html))) {
    const url = m[0];
    if (seen[url]) continue;
    seen[url] = true;
    let name;
    try { name = decodeURIComponent(m[3]); } catch (e) { name = m[3]; }
    const lower = name.toLowerCase();
    list.push({
      url: url,
      name: name,
      lunchy: /lunch|menu/.test(lower),
      logo: /logo/.test(lower),
      when: m[4] ? Number(m[4]) : Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)
    });
  }
  const pool = list.filter(function (x) { return x.lunchy; });
  const candidates = pool.length ? pool : list.filter(function (x) { return !x.logo; });
  candidates.sort(function (a, b) { return b.when - a.when; });
  // When both months' flyers are up, take the one named for the target month.
  const tm = target ? target.getMonth() : -1;
  const named = candidates.filter(function (x) { return flyerMonth_(x.name) === tm; });
  return named[0] || candidates[0] || null;
}

/* ---------- gratitude notes (one script property per note: no size ceiling on the list) ---------- */

function gratitude_() {
  const all = PROPS.getProperties();
  const out = [];
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('G_') !== 0) return;
    try { out.push(JSON.parse(all[k])); } catch (e) {}
  });
  out.sort(function (a, b) { return a.created < b.created ? 1 : -1; }); // newest first
  return out;
}

function addGratitude_(b) {
  const text = String(b.text || '').trim().slice(0, 400);
  if (!text) throw new Error('empty note');
  const note = {
    id: Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
    who: String(b.who || '').trim().slice(0, 24),
    text: text,
    created: new Date().toISOString()
  };
  PROPS.setProperty('G_' + note.id, JSON.stringify(note));
  return gratitude_();
}

function deleteGratitude_(id) {
  if (!/^[a-z0-9]+$/.test(String(id || ''))) throw new Error('bad id');
  PROPS.deleteProperty('G_' + id);
  return gratitude_();
}

/* ---------- sports & fantasy settings ----------
 * ESPN blocks requests from Apps Script (it rejects the "Google-Apps-Script" user agent, which
 * UrlFetchApp always sends), so the display fetches ESPN data directly in the browser (js/espn.js).
 * The backend only stores which teams to follow and the fantasy league ID. */

const LEAGUES = {
  'football/nfl': 'NFL',
  'football/college-football': 'College football',
  'basketball/mens-college-basketball': "Men's college basketball",
  'basketball/womens-college-basketball': "Women's college basketball",
  'basketball/nba': 'NBA',
  'basketball/wnba': 'WNBA',
  'baseball/mlb': 'MLB'
};

/* ---------- "Today is National ___ Day" (Checkiday's public daily RSS; no key, no CORS so it's fetched here) ---------- */

const NOT_FOR_KIDS = /beer|wine|vodka|whiske?y|bourbon|tequila|\brum\b|margarita|cocktail|martini|champagne|mimosa|sangria|liquor|booze|hangover|cannabis|marijuana|weed|cigar|tobacco|\bsex|lingerie|underwear|boxer|\bbra\b|nude|naked|gambl|casino|hooters/i;
const NOT_US = /\((UK|Australia|Canada|Ireland|India|Scotland|Wales|NZ|New Zealand|Philippines|South Africa|Japan|Mexico|Germany|France)\)/i;

function today_() {
  const tz = Session.getScriptTimeZone() || 'America/Indiana/Indianapolis';
  const ymd = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const key = 'days:' + ymd;
  const cache = CacheService.getScriptCache();
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  let days = [], current = false;
  try {
    const r = UrlFetchApp.fetch('https://api.checkiday.com/rss', { muteHttpExceptions: true, followRedirects: true });
    if (r.getResponseCode() === 200) {
      const xml = r.getContentText();
      // Checkiday rolls over at midnight Central; only trust the feed once its date matches ours.
      const built = (xml.match(/<lastBuildDate>([^<]+)<\/lastBuildDate>/) || xml.match(/<pubDate>([^<]+)<\/pubDate>/) || [])[1];
      if (built) {
        const m = built.match(/(\d{1,2}) (\w{3}) (\d{4})/);
        const MON = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
        if (m) current = (m[3] + '-' + ('0' + MON[m[2]]).slice(-2) + '-' + ('0' + m[1]).slice(-2)) === ymd;
      }
      const re = /<item>[\s\S]*?<title>([\s\S]*?)<\/title>/g;
      let it;
      while ((it = re.exec(xml))) {
        const t = it[1].replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&apos;|&#0?39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
        if (t && !NOT_FOR_KIDS.test(t) && !NOT_US.test(t)) days.push(t);
      }
    }
  } catch (e) { /* leave days empty; the display still shows history */ }
  if (!current) days = [];            // yesterday's list is worse than none; the display retries
  const out = { days: days.slice(0, 14), date: current ? ymd : null };   // display only trusts a matching date
  cache.put(key, JSON.stringify(out), days.length ? 21600 : 600);   // 6h when good, retry in 10 min otherwise
  return out;
}
