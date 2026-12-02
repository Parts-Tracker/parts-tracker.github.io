/**
 * Parts Tracker - backend (Google Apps Script, bound to the tracker Google Sheet).
 *
 * The phone app (hosted separately) POSTs JSON to this web app's /exec URL:
 *   { action: one of ACTIONS below, ...fields }
 * and gets back { ok: true, ... } or { ok: false, error, code }.
 *
 * Stock is never typed in: it is the sum of the Movements rows for a site.
 */

// Leave blank when this script is attached to the Sheet (Extensions > Apps Script).
// For a separate Apps Script project, paste the Sheet's ID: the long part of its address
// between /d/ and /edit, e.g. https://docs.google.com/spreadsheets/d/THIS_PART/edit
const SHEET_ID = '';

// Column headings as people see them in the Sheet -> the name the code uses.
// "Part Number" holds the family code (e.g. P053K0667X); sheets made before the rename still say "Family".
const HEADER_KEYS = { 'Part Number': 'Family', 'No kit': 'NoKit', 'Counts as': 'CountsAs', 'Safety critical': 'SafetyCritical' };
// Headings are matched ignoring case and spaces, so "No Kit" or "No kit " still work
const HEADER_KEYS_LOOSE = {};
Object.keys(HEADER_KEYS).forEach(h => { HEADER_KEYS_LOOSE[h.toLowerCase().replace(/\s+/g, '')] = HEADER_KEYS[h]; });
Object.keys(HEADER_KEYS).forEach(h => { HEADER_KEYS_LOOSE[HEADER_KEYS[h].toLowerCase()] = HEADER_KEYS[h]; });
const key_ = h => { const t = String(h).trim(); return HEADER_KEYS_LOOSE[t.toLowerCase().replace(/\s+/g, '')] || t; };
/** Printers "No kit": anything typed (TRUE, yes, x, a tick) except blank, FALSE, no or 0. */
const noKit_ = p => { const v = String(p.NoKit == null ? '' : p.NoKit).trim(); return v !== '' && !/^(false|no|n|0)$/i.test(v); };

const SHEETS = {
  Sites: ['SiteID', 'Name', 'Address', 'Postcode', 'Token', 'Active', 'LastCount'],   // no customer contact details are kept
  Printers: ['SiteID', 'Model', 'Serial', 'No kit'],   // No kit TRUE: a machine with no Up Time Kit (e.g. a training machine)
  // Counts as: another part number this one can stand in for in a kit. Safety critical: an SCC part in the service
  // manual (replace the whole unit, never take it apart)
  Parts: ['Part Number', 'Name', 'Machines', 'ExactCodes', 'Cost', 'Reviewed', 'AddedBy', 'AddedAt', 'Counts as', 'Safety critical'],
  Users: ['UserID', 'Name', 'Role', 'PIN', 'PinHash', 'Active', 'Email', 'Postcode', 'ByBox'],   // last three fill the van order form
  Movements: ['MovementID', 'Timestamp', 'SiteID', 'Part Number', 'ExactCode', 'Qty', 'Type', 'JobNo', 'By', 'Role', 'Device', 'Note', 'BatchID', 'Source'],
  Kits: ['Model', 'Part Number', 'Qty', 'Name'],   // Name is a lookup from the Parts tab, filled in by setup
  VanKit: ['Part Number', 'Min', 'Max', 'Name'],   // one van kit for every engineer
  Settings: ['Setting', 'Value', 'Notes'],
  // Parts transferred (posted) to a site from an engineer's van: not stock there until booked in, used or counted (or OnItsWayDays pass)
  OnItsWay: ['ID', 'Posted', 'SiteID', 'Part Number', 'Qty', 'From', 'FromID', 'JobNo', 'Status', 'Closed', 'Note']
};

// Which movement types each role may record, and the sign of their quantity.
// heldOnly: only stock on record can leave (nothing is taken off for a part that was never booked in).
const MOVEMENT_TYPES = {
  BOOK_IN: { sign: 1, roles: ['customer', 'engineer', 'admin'] },
  CUSTOMER_FITTED: { sign: -1, roles: ['customer', 'engineer', 'admin'] },
  USED: { sign: -1, roles: ['engineer', 'admin'], needsJob: true },
  COUNT: { sign: 0, roles: ['engineer', 'admin'] },
  // Unused parts an engineer takes from a site into their own van; the van's side is recorded as FROM_SITE
  TO_VAN: { sign: -1, roles: ['engineer', 'admin'], heldOnly: true },
  // Unused good parts sent back to Ceva from the engineer's van (dropped at a ByBox)
  RETURNED: { sign: -1, roles: ['engineer', 'admin'], heldOnly: true, vanOnly: true },
  // Parts an engineer leaves at a site from their own van; the van's side is recorded as TO_SITE
  FROM_VAN: { sign: 1, roles: ['engineer', 'admin'], heldOnly: true },
  // Transfer: parts sent from the engineer's van to a site (req.toSite), on the OnItsWay tab until they arrive
  POSTED: { sign: -1, roles: ['engineer', 'admin'], heldOnly: true, vanOnly: true }
};
// Where a part used on a job came from, as SAP wants it when the call is closed (the Movements Source column)
const SOURCES = ['Uptime Kit', 'Van Kit', 'Ordered for job'];
const SAP_DAYS = 30;   // My jobs lists the last month's jobs
// Note on a USED line for a part that failed on fit: still used (a kit site gets it reordered), kept for a warranty claim
const FAILED_ON_FIT = 'Failed on fit (warranty)';

const SESSION_HOURS = 24 * 30; // engineers stay signed in on their phone for 30 days
const USERS_CACHE_SECONDS = 300;
const MAX_PIN_FAILS = 5;          // wrong PINs per site (or the admin page) in 10 minutes
const MAX_PIN_FAILS_TOTAL = 30;   // wrong PINs across everything in 10 minutes, so varying the site cannot get round the limit

// ---------------------------------------------------------------- entry points

function doGet() {
  return json_({ ok: true, service: 'parts-tracker', time: new Date().toISOString() });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, code: 'bad_request', error: 'Request was not valid JSON.' });
  }
  try {
    ALIASES_ = null;   // each request works out the alternative numbers afresh
    CACHE_ = {};       // ...and reads each tab at most once
    TIMES_ = [];
    const start = Date.now();
    const handler = ACTIONS[req.action];
    if (!handler) return json_({ ok: false, code: 'bad_request', error: 'Unknown action.' });
    const out = Object.assign({ ok: true }, handler(req));
    keepRead_();
    if (req.timing) out.timing = { total: Date.now() - start, steps: TIMES_ };
    return json_(out);
  } catch (err) {
    if (err && err.code) return json_({ ok: false, code: err.code, error: err.message });
    console.error(err && err.stack || err);
    return json_({ ok: false, code: 'server', error: 'Something went wrong on the server: ' + (err && err.message) });
  } finally {
    CACHE_ = null;
    TIMES_ = null;
  }
}

// Where a request's time goes, for tuning: send timing: true and the reply lists the slow steps in ms
let TIMES_ = null;
function time_(label, since) {
  if (TIMES_) TIMES_.push([label, Date.now() - since]);
}

const ACTIONS = {
  bootstrap: actionBootstrap,
  login: actionLogin,
  submit: actionSubmit,
  admin: actionAdmin,
  van: actionVan,
  myJobs: actionMyJobs,
  sites: actionSites,
  reviewPart: actionReviewPart,
  rejectPart: actionRejectPart,
  siteSave: actionSiteSave,
  machineAdd: actionMachineAdd,
  machineMove: actionMachineMove,
  machineRemove: actionMachineRemove,
  whereIs: actionWhereIs
};

// ---------------------------------------------------------------- actions

/** Everything the app needs for one site: details, printers, stock, recent activity, and the parts list if it changed. */
function actionBootstrap(req) {
  const site = siteFromToken_(req.site);
  const waiting = settleOnItsWay_(site.SiteID);   // before reading stock: overdue posted parts count as arrived
  const parts = parts_();
  const names = partNames_(parts);
  const moves = movementsAt_(site.SiteID);
  const printers = kept_('Printers').filter(p => String(p.SiteID) === String(site.SiteID));
  const out = {
    site: { id: site.SiteID, name: site.Name, address: site.Address, postcode: site.Postcode, lastCount: iso_(site.LastCount) },
    printers: printers.map(p => p.Model),
    stock: stockLines_(sumStock_(moves), names),
    recent: recentMovements_(moves, names, 10),
    recountDays: recountDays_(),
    onItsWay: waiting.map(w => ({ family: w.Family, name: names[w.Family] || '', qty: w.Qty, by: w.From, at: iso_(w.Posted), jobNo: w.JobNo })),
    partsVersion: partsVersion_(parts)
  };
  if (req.partsVersion !== out.partsVersion) out.parts = partList_(parts);
  if (req.session) {
    const user = sessionUser_(req.session, true);
    if (user) out.user = { name: user.Name, role: user.Role };
    // Engineers are warned before taking a part that would leave the site's Up Time Kit short
    if (user && printers.length) out.kit = kitWanted_(printers)[String(site.SiteID)] || {};
    // ...and told, while counting, which parts are extra and should go back (the same rules as the Surplus list)
    if (user) {
      out.surplusDays = settingDays_('SurplusDays', 60);
      out.lastSeen = lastSeen_(moves);
    }
  }
  return out;
}

/** PIN sign-in for engineers and admins. Returns a signed session token. */
function actionLogin(req) {
  const pin = String(req.pin || '').trim();
  const failKey = 'pinfail:' + String(req.site || 'admin').slice(0, 40);
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get(failKey) || 0);
  const totalFails = Number(cache.get('pinfail:all') || 0);
  if (fails >= MAX_PIN_FAILS || totalFails >= MAX_PIN_FAILS_TOTAL) throw err_('locked', 'Too many wrong PINs. Wait 10 minutes and try again.');
  if (!/^\d{4,8}$/.test(pin)) throw err_('bad_pin', 'PIN must be 4 to 8 digits.');

  // Fast path: the user list from the cache. If the PIN is not found there, re-read the Sheet
  // (and secure any newly typed PINs) before saying it is wrong, so new users work straight away.
  const hash = pinHash_(pin);
  const find = users => users.filter(u => u.Active && u.PinHash === hash);
  let matches = find(cachedUsers_());
  if (matches.length !== 1) {
    hashPendingPins_();
    matches = find(cachedUsers_(true));
  }
  if (matches.length !== 1) {
    cache.put(failKey, String(fails + 1), 600);
    cache.put('pinfail:all', String(totalFails + 1), 600);
    throw err_('bad_pin', matches.length > 1 ? 'That PIN is shared by two people. Ask an admin to change one.' : 'Wrong PIN.');
  }
  cache.remove(failKey);
  const user = matches[0];
  return { session: makeSession_(user), user: { name: user.Name, role: user.Role } };
}

/**
 * Record a batch of scans for a site.
 * req: { site, session?, batchId, type, jobNo?, device?, note?, items: [{ code, qty, name?, failed? }], zero?: [family] }
 * For COUNT, items are the counted quantities and `zero` lists families to set to 0.
 * For USED, an item's `failed` is how many of it failed on fit.
 * TO_VAN moves parts from the site into the signed-in engineer's van, FROM_VAN the other way; from the van,
 * RETURNED sends them back to Ceva and POSTED sends them to req.toSite (a site's QR token), where they are on their way.
 */
function actionSubmit(req) {
  // A batch is for a site (QR token) or for the signed-in engineer's own van (req.van)
  const site = req.van ? null : siteFromToken_(req.site);
  const user = req.session ? sessionUser_(req.session, false) : null;
  if (req.van && !user) throw err_('forbidden', 'Sign in with your PIN to use your van stock.');
  if (req.van && VAN_TYPES.indexOf(String(req.type)) < 0) throw err_('bad_request', 'That action is not available for van stock.');
  const locId = req.van ? vanId_(user) : site.SiteID;
  const role = user ? String(user.Role).toLowerCase() : 'customer';
  const by = user ? user.Name : 'Customer';
  const type = String(req.type || '');
  const spec = MOVEMENT_TYPES[type];
  if (!spec) throw err_('bad_request', 'Unknown movement type.');
  if (spec.vanOnly && !req.van) throw err_('bad_request', 'That action is only for your van stock.');
  if (spec.roles.indexOf(role) < 0) throw err_('forbidden', 'Only engineers can do that. Sign in with your PIN.');
  const vanLoc = type === 'TO_VAN' || type === 'FROM_VAN' ? vanId_(user) : null;   // the van on the other side of a site batch
  const dest = type === 'POSTED' ? siteFromToken_(req.toSite) : null;   // where posted parts are going
  const jobNo = String(req.jobNo || '').trim();
  if (spec.needsJob && !jobNo) throw err_('bad_request', 'A job or ticket number is needed for parts used.');
  const batchId = String(req.batchId || '').slice(0, 64);
  if (!batchId) throw err_('bad_request', 'Missing batch id.');
  const items = Array.isArray(req.items) ? req.items : [];
  if (!items.length && type !== 'COUNT') throw err_('bad_request', 'Nothing to record.');   // an empty count = "nothing here"

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  lockTaken_();
  try {
    // The phone retries batches it could not confirm, so ignore one already recorded
    if (batchSeen_(batchId)) {
      return { duplicate: true, stock: stockLines_(stockBySite_(locId), partNames_(parts_())) };
    }

    // Normalise codes and add any new parts to the catalogue (marked unreviewed). Read from the Sheet: this writes to it.
    const parts = readTable_('Parts');
    const byFamily = {};
    parts.forEach(p => { byFamily[p.Family] = p; });
    const lines = [];
    const newParts = [];
    items.forEach(it => {
      const n = normaliseCode(it.code);
      if (!n.family) return;
      n.family = familyOf_(n.family);   // an alternative part number is booked as its part
      const qty = Math.max(0, Math.floor(Number(it.qty) || 0));
      if (type !== 'COUNT' && qty < 1) return;
      if (!byFamily[n.family]) {
        const named = splitMachines_(String(it.name || '').trim().slice(0, 120) || 'Unnamed part', n.family);
        const part = { Family: n.family, Name: named.name, Machines: named.machines || undefined, ExactCodes: n.exact, Cost: '', Reviewed: false, AddedBy: by, AddedAt: new Date() };
        byFamily[n.family] = part;
        newParts.push(part);
      } else if (n.exact !== n.family) {
        addExactCode_(byFamily[n.family], n.exact);
      }
      const failed = type === 'USED' ? Math.min(qty, Math.max(0, Math.floor(Number(it.failed) || 0))) : 0;
      const source = type === 'USED' && SOURCES.indexOf(String(it.source)) >= 0 ? String(it.source) : '';
      lines.push({ family: n.family, exact: n.exact, qty: qty, odd: !!n.warning, failed: failed, source: source });
    });
    if (newParts.length) appendObjects_('Parts', newParts);

    const now = new Date();
    const device = String(req.device || '').slice(0, 80);
    const note = String(req.note || '').slice(0, 200);
    const withNote = text => text + (note ? ' — ' + note : '');
    const rows = [];
    const row = (family, exact, qty, rowNote, loc, rowType) => rows.push({
      MovementID: Utilities.getUuid(), Timestamp: now, SiteID: loc || locId, Family: family, ExactCode: exact,
      Qty: qty, Type: rowType || type, JobNo: jobNo, By: by, Role: role, Device: device, Note: rowNote || note, BatchID: batchId
    });

    const moves = movementColumns_();
    const stockAt = id => sumStock_(moves.filter(m => m.site === String(id)));
    const before = stockAt(locId);
    const vanBefore = vanLoc ? stockAt(vanLoc) : null;
    const current = Object.assign({}, before), vanCurrent = Object.assign({}, vanBefore || {});
    const warnings = [], notHeld = [], posted = [];
    // Parts posted to this site that haven't arrived yet: matched by book-ins, uses and counts here
    const waiting = site && ['BOOK_IN', 'USED', 'CUSTOMER_FITTED', 'COUNT'].indexOf(type) >= 0 ? onItsWay_(site.SiteID) : [];
    if (type === 'COUNT') {
      // Counted lines set the quantity; families in `zero` are set to 0. Only differences are written.
      const counted = {};
      lines.forEach(l => { counted[l.family] = (counted[l.family] || 0) + l.qty; });
      (req.zero || []).forEach(f => { const fam = familyOf_(f); if (fam && counted[fam] === undefined) counted[fam] = 0; });
      Object.keys(counted).forEach(fam => {
        const was = current[fam] || 0;
        const delta = counted[fam] - was;
        if (delta !== 0) row(fam, fam, delta, 'counted ' + counted[fam] + ', was ' + was + (note ? '. ' + note : ''));
        if (counted[fam] > 0) arrived_(waiting, fam, Infinity, 'Found by a count');   // the count already set the stock
      });
      if (site) setSiteField_(site, 'LastCount', now);
    } else if (spec.heldOnly) {
      // Parts leave one place and (except RETURNED) arrive at another. Only what is on record can leave:
      // a part never booked in has nothing to take off, but everything scanned still arrives.
      const fromVan = type === 'FROM_VAN';
      const giver = fromVan ? vanCurrent : current, giverLoc = fromVan ? vanLoc : locId;
      const outNote = { TO_VAN: 'To ' + by + "'s van", FROM_VAN: 'To ' + (site && site.Name), POSTED: 'Transferred to ' + (dest && dest.Name), RETURNED: '' }[type];
      lines.forEach(l => {
        const held = Math.max(0, giver[l.family] || 0), take = Math.min(held, l.qty), short = l.qty - take;
        if (short) notHeld.push(l.family);
        if (take) {
          giver[l.family] = held - take;
          row(l.family, l.exact, -take, outNote ? withNote(outNote) : '', giverLoc, fromVan ? 'TO_SITE' : type);
        }
        if (type === 'TO_VAN') row(l.family, l.exact, l.qty, withNote('From ' + site.Name + (short ? ' (' + short + ' not on record there)' : '')), vanLoc, 'FROM_SITE');
        if (fromVan) row(l.family, l.exact, l.qty, withNote('From ' + by + "'s van" + (short ? ' (' + short + ' not in its stock)' : '')), locId, 'FROM_VAN');
        if (type === 'POSTED') posted.push({ ID: Utilities.getUuid(), Posted: now, SiteID: dest.SiteID, Family: l.family, Qty: l.qty, From: by, FromID: locId, JobNo: jobNo, Status: ON_ITS_WAY, Note: note });
      });
    } else {
      lines.forEach(l => {
        const qty = spec.sign * l.qty, first = rows.length;
        let rowNote = l.odd ? 'unusual code' : '';
        // A delivery booked in here may be a part someone posted: it has now arrived (no extra stock)
        if (type === 'BOOK_IN') arrived_(waiting, l.family, l.qty, 'Booked in');
        // Used straight from the box before anyone booked it in: it arrives first, so stock doesn't go below zero
        if (spec.sign < 0 && (current[l.family] || 0) < l.qty) {
          arrived_(waiting, l.family, l.qty - Math.max(0, current[l.family] || 0), 'Used on arrival').forEach(a => {
            row(l.family, l.family, a.qty, 'Arrived: sent by ' + a.from, locId, 'BOOK_IN');
            current[l.family] = (current[l.family] || 0) + a.qty;
          });
        }
        if (spec.sign < 0) {
          const after = (current[l.family] || 0) + qty;
          current[l.family] = after;
          if (after < 0) {
            rowNote = (rowNote ? rowNote + '; ' : '') + 'stock went below zero: count may be wrong';
            warnings.push(l.family);
          }
        }
        if (l.failed) {
          // Parts that failed on fit get their own line, so they can be found for the warranty claim
          row(l.family, l.exact, -l.failed, withNote(FAILED_ON_FIT + (rowNote ? '; ' + rowNote : '')));
          if (l.qty > l.failed) row(l.family, l.exact, qty + l.failed, rowNote);
        } else row(l.family, l.exact, qty, rowNote);
        if (l.source) rows.slice(first).forEach(r => { if (r.Type === 'USED') r.Source = l.source; });
      });
    }
    if (rows.length) appendObjects_('Movements', rows);
    if (posted.length) appendObjects_('OnItsWay', posted);
    rememberBatch_(batchId);

    // Stock now: what was there plus the rows just written (no second read of the Movements tab)
    const after = Object.assign({}, before);
    const vanAfter = vanBefore && Object.assign({}, vanBefore);
    rows.forEach(r => { const s = r.SiteID === vanLoc ? vanAfter : after; s[r.Family] = (s[r.Family] || 0) + r.Qty; });
    const names = partNames_(parts.concat(newParts));
    const out = { recorded: rows.length, newParts: newParts.map(p => p.Family), belowZero: warnings, notHeld: notHeld, stock: stockLines_(after, names) };
    if (vanAfter) out.vanStock = stockLines_(vanAfter, names);
    return out;
  } finally {
    lockReleased_();
    lock.releaseLock();
  }
}

/**
 * Every active site, for a signed-in engineer to switch site without scanning the QR code again.
 * Each site's token is the same value printed in its QR code.
 */
function actionSites(req) {
  const user = sessionUser_(req.session, false);
  if (['engineer', 'admin'].indexOf(String(user.Role).toLowerCase()) < 0) throw err_('forbidden', 'Engineers only.');
  return {
    sites: kept_('Sites').filter(s => isTrue_(s.Active) && s.Name && s.Token)
      .map(s => ({ id: s.SiteID, name: s.Name, town: s.Address, postcode: s.Postcode, token: s.Token }))
  };
}

// ---------------------------------------------------------------- vans

const VAN_TYPES = ['BOOK_IN', 'USED', 'COUNT', 'RETURNED', 'POSTED'];

/** Each engineer's van is a stock location named after their UserID. */
function vanId_(user) {
  return 'VAN-' + user.UserID;
}

/** The van kit: one list of parts with minimum and maximum levels, shared by every engineer. */
function vanKit_() {
  let rows;
  try { rows = kept_('VanKit'); } catch (e) { return []; }   // tab not set up yet
  return rows.map(r => ({ family: familyOf_(r.Family), min: Number(r.Min) || 0, max: Number(r.Max) || 0 }))
    .filter(k => k.family && k.max >= k.min);
}

/** Everything the app needs for the signed-in engineer's van. */
function actionVan(req) {
  const user = sessionUser_(req.session, false);
  if (['engineer', 'admin'].indexOf(String(user.Role).toLowerCase()) < 0) throw err_('forbidden', 'Engineers only.');
  const loc = vanId_(user);
  const parts = parts_();
  const names = partNames_(parts);
  const moves = movementsAt_(loc);
  const out = {
    van: { id: loc, name: user.Name },
    orderDetails: { name: user.Name, email: user.Email || '', postcode: user.Postcode || '', byBox: user.ByBox || '' },
    stock: stockLines_(sumStock_(moves), names),
    recent: recentMovements_(moves, names, 10),
    cameFrom: cameFrom_(moves),
    kit: vanKit_(),
    partsVersion: partsVersion_(parts),
    user: { name: user.Name, role: user.Role }
  };
  if (req.partsVersion !== out.partsVersion) out.parts = partList_(parts);
  return out;
}

/**
 * For the Ceva returns form: the site (and call number) each part in the van last came from,
 * from the van's latest FROM_SITE row per part. { family: { site, jobNo } }
 */
function cameFrom_(moves) {
  const out = {};
  moves.forEach(m => {
    if (m.row.Type !== 'FROM_SITE') return;
    const site = String(m.row.Note || '').split(' — ')[0].replace(/^From /, '').replace(/ \(\d+ not on record there\)$/, '');
    out[m.family] = { site, jobNo: String(m.row.JobNo || '') };
  });
  return out;
}

/**
 * The signed-in engineer's parts used on jobs in the last SAP_DAYS days, one entry per job number, newest first,
 * for closing calls in SAP. Lines recorded before the Source column get the app's guess: van stock is Van Kit,
 * a kit part at a site is Uptime Kit, anything else Ordered for job.
 */
function actionMyJobs(req) {
  const user = sessionUser_(req.session, false);
  if (['engineer', 'admin'].indexOf(String(user.Role).toLowerCase()) < 0) throw err_('forbidden', 'Engineers only.');
  const cutoff = Date.now() - SAP_DAYS * 86400000;
  const van = vanId_(user);
  const names = partNames_(parts_());
  const siteNames = {};
  kept_('Sites').forEach(s => { siteNames[String(s.SiteID)] = s.Name; });
  let kits = null;   // read only if an old line needs a guess
  const guess = m => {
    if (m.site === van) return 'Van Kit';
    kits = kits || kitWanted_(kept_('Printers'));
    return (kits[m.site] || {})[m.family] ? 'Uptime Kit' : 'Ordered for job';
  };
  const jobs = {};
  movementColumns_().forEach(m => {
    const r = m.row, at = r.Timestamp;
    if (String(r.Type) !== 'USED' || String(r.By) !== String(user.Name) || !(at instanceof Date) || at.getTime() < cutoff) return;
    const jobNo = String(r.JobNo || '').trim();
    const j = jobs[jobNo] = jobs[jobNo] || { jobNo: jobNo, at: at, places: [], lines: {} };
    if (at > j.at) j.at = at;
    const place = m.site === van ? 'Your van' : siteNames[m.site] || m.site;
    if (j.places.indexOf(place) < 0) j.places.push(place);
    const source = SOURCES.indexOf(String(r.Source)) >= 0 ? String(r.Source) : guess(m);
    const l = j.lines[m.family + '|' + source] = j.lines[m.family + '|' + source] || { family: m.family, name: names[m.family] || '', qty: 0, source: source };
    l.qty -= m.qty;
  });
  return {
    days: SAP_DAYS,
    jobs: Object.keys(jobs).map(k => jobs[k]).sort((a, b) => b.at - a.at).slice(0, 50).map(j => ({
      jobNo: j.jobNo, at: iso_(j.at), places: j.places, lines: Object.keys(j.lines).map(k => j.lines[k]).filter(l => l.qty > 0)
    }))
  };
}

/**
 * Admin dashboard data in one request: every active site (QR token, town, printers, last count,
 * last activity), every non-zero stock line across all sites, and part names for the search.
 * stock rows are [siteIndex, family, qty] to keep the response small.
 */
function actionAdmin(req) {
  const user = sessionUser_(req.session, false);
  if (String(user.Role).toLowerCase() !== 'admin') throw err_('forbidden', 'Admins only.');
  readFresh_();
  // Closed sites are included (active: false) so they can be reopened
  const sites = ensureSiteTokens_().filter(s => s.Name);
  const moves = movementColumns_();
  const lastActivity = {};
  moves.forEach(m => {
    const t = m.row.Timestamp;
    if (t instanceof Date && (!lastActivity[m.site] || t > lastActivity[m.site])) lastActivity[m.site] = t;
  });
  const printers = readTable_('Printers'), kitRows = readTable_('Kits');
  const machines = {};
  printers.forEach(p => {
    (machines[String(p.SiteID)] = machines[String(p.SiteID)] || []).push({ row: p._row, model: String(p.Model), serial: String(p.Serial || ''), noKit: noKit_(p) });
  });
  const index = {};
  sites.forEach((s, i) => { index[String(s.SiteID)] = i; });
  const stockAt = stockAll_(moves);
  const stock = [];
  const totals = {};
  Object.keys(stockAt).forEach(site => {
    if (index[site] === undefined) return;
    Object.keys(stockAt[site]).forEach(family => {
      const qty = stockAt[site][family];
      if (!qty) return;
      stock.push([index[site], family, qty]);
      if (qty > 0) totals[site] = (totals[site] || 0) + qty;
    });
  });
  const parts = readTable_('Parts'), version = partsVersion_(parts);
  const vans = vanHoldings_(stockAt, user);
  const spare = surplus_(sites, moves, stockAt, printers, kitRows, countsAs_(parts));
  return {
    vans: vans.vans,
    vanStock: vans.stock,
    surplus: spare.surplus,
    surplusSoon: spare.soon,
    surplusDays: spare.days,
    recovered: recovered_(moves, parts),
    recountDays: recountDays_(),
    sites: sites.map(s => ({
      id: s.SiteID, name: s.Name, town: s.Address, postcode: s.Postcode, token: s.Token,
      items: totals[s.SiteID] || 0, lastCount: iso_(s.LastCount), lastActivity: iso_(lastActivity[String(s.SiteID)]),
      printers: (machines[String(s.SiteID)] || []).map(m => m.model),
      machines: machines[String(s.SiteID)] || [],
      active: isTrue_(s.Active)
    })),
    models: knownModels_(printers, kitRows),
    kits: kitsByModel_(kitRows),
    stock: stock,
    // The parts list (thousands of rows since the service manuals were imported) only when the phone's copy is out of date
    partsVersion: version,
    parts: req.partsVersion === version ? undefined : partList_(parts),
    unreviewedParts: parts.filter(p => !isTrue_(p.Reviewed)).length,
    newParts: parts.filter(p => !isTrue_(p.Reviewed)).map(p => ({
      family: p.Family, name: p.Name, codes: String(p.ExactCodes || ''), addedBy: p.AddedBy, addedAt: iso_(p.AddedAt)
    }))
  };
}

// ---------------------------------------------------------------- sites and machines (admin)

function requireAdmin_(req) {
  const user = sessionUser_(req.session, false);
  if (String(user.Role).toLowerCase() !== 'admin') throw err_('forbidden', 'Admins only.');
  return user;
}

const cleanText_ = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
/** Model names are matched exactly against the Kits tab, so they are stored one way: capitals, single spaces. */
const cleanModel_ = v => cleanText_(v, 40).toUpperCase();

/**
 * Find a part (engineers and admins): which engineers' vans and which open sites hold each part.
 * Only stock actually held (above zero). Rows are [index, family, qty] to keep the response small.
 */
function actionWhereIs(req) {
  const user = sessionUser_(req.session, false);
  if (['engineer', 'admin'].indexOf(String(user.Role).toLowerCase()) < 0) throw err_('forbidden', 'Engineers only.');
  const stockAt = stockAll_();
  const vans = vanHoldings_(stockAt, user);
  const sites = [], siteStock = [];
  kept_('Sites').filter(s => isTrue_(s.Active) && s.Name).forEach(s => {
    const held = stockAt[String(s.SiteID)] || {};
    const lines = Object.keys(held).filter(f => held[f] > 0);
    if (!lines.length) return;
    lines.forEach(f => siteStock.push([sites.length, f, held[f]]));
    // counted: false = the stock there is assumed (e.g. a kit loaded by fillKitStock) until someone counts it
    sites.push({ name: s.Name, town: s.Address, postcode: s.Postcode, counted: !!s.LastCount });
  });
  return { vans: vans.vans, vanStock: vans.stock, sites: sites, siteStock: siteStock, at: new Date().toISOString() };
}

/** Engineers' vans holding stock: { vans: [{ name, me }], stock: [[vanIndex, family, qty]] }, held stock only. */
function vanHoldings_(stockAt, me) {
  const vans = [], stock = [];
  cachedUsers_().filter(u => u.Active && u.UserID && /^(engineer|admin)$/i.test(u.Role)).forEach(u => {
    const held = stockAt[vanId_(u)] || {};
    const lines = Object.keys(held).filter(f => held[f] > 0);
    if (!lines.length) return;
    lines.forEach(f => stock.push([vans.length, f, held[f]]));
    vans.push({ name: u.Name, me: !!me && String(u.UserID) === String(me.UserID) });
  });
  return { vans: vans, stock: stock };
}

/** A whole number of days from the Settings tab, or the default. */
function settingDays_(name, fallback) {
  const n = Number(settings_()[name]);
  return n > 0 ? Math.floor(n) : fallback;
}
/** Days after its last count that a site should be counted again (Settings tab, RecountDays). */
function recountDays_() { return settingDays_('RecountDays', 90); }

/**
 * Surplus at open sites, worked out from stock already read (vans are left out: they have their own van kit).
 * - A part in the site's Up Time Kit (kit x machines, No kit machines left out): anything above the kit, straight away.
 * - Any other part: all of it, once it has been neither used nor delivered at that site for SurplusDays.
 *   Until then it is listed as becoming surplus, with the days left.
 * Returns { surplus: [[siteIndex, family, qty, 'kit', kitQty] | [siteIndex, family, qty, 'idle', idleDays]],
 *           soon: [[siteIndex, family, qty, daysLeft]], days }.
 */
function surplus_(sites, moves, stockAt, printers, kitRows, alias) {
  const asKit = f => (alias || {})[f] || f;
  const days = settingDays_('SurplusDays', 60);
  const want = kitWanted_(printers, kitRows);
  const last = {};   // "site|family" -> when that part was last delivered, counted in, or used there
  moves.forEach(m => {
    const t = m.row.Timestamp, k = m.site + '|' + m.family;
    if (t instanceof Date && m.qty !== 0 && (!last[k] || t > last[k])) last[k] = t;
  });
  const now = Date.now(), surplus = [], soon = [];
  sites.forEach((s, i) => {
    const id = String(s.SiteID), held = stockAt[id] || {}, w = want[id] || {};
    if (!isTrue_(s.Active)) return;
    // Kit parts (and parts that count as them): the kit is filled from the kit's own code first, the rest is surplus
    const byKit = {};
    Object.keys(held).forEach(f => { const k = asKit(f); if (held[f] > 0 && w[k] > 0) (byKit[k] = byKit[k] || []).push(f); });
    Object.keys(byKit).forEach(k => {
      let left = w[k];
      byKit[k].sort((a, b) => a === k ? -1 : b === k ? 1 : a.localeCompare(b)).forEach(f => {
        const keep = Math.min(held[f], left);
        left -= keep;
        if (held[f] > keep) surplus.push([i, f, held[f] - keep, 'kit', w[k]]);
      });
    });
    Object.keys(held).forEach(f => {
      const qty = held[f];
      if (qty <= 0 || w[asKit(f)] > 0) return;
      const t = last[id + '|' + f];
      const idle = t ? Math.floor((now - t.getTime()) / 86400000) : days;
      if (idle >= days) surplus.push([i, f, qty, 'idle', idle]);
      else soon.push([i, f, qty, days - idle]);
    });
  });
  return { surplus: surplus, soon: soon, days: days };
}

/** When each part last changed at a site (delivered, used, counted in): { family: iso }, from that site's movements. */
function lastSeen_(moves) {
  const last = {};
  moves.forEach(m => {
    const t = m.row.Timestamp;
    if (t instanceof Date && m.qty !== 0 && (!last[m.family] || t > last[m.family])) last[m.family] = t;
  });
  Object.keys(last).forEach(f => { last[f] = iso_(last[f]); });
  return last;
}

/** A part's price from the Parts tab's Cost column ("£12.50", "12.5"), or 0 if there is none. */
const cost_ = v => { const n = Number(String(v == null ? '' : v).replace(/[£,\s]/g, '')); return isFinite(n) && n > 0 ? n : 0; };

/**
 * Parts recovered: taken back from customer sites into a van (Take to my van, extras found by a count) and
 * returned to Ceva, with their value where the Parts tab has a Cost. { fromSites, fromSitesValue, returned,
 * returnedValue, priced, unpriced } - unpriced: how many of those parts have no Cost yet.
 */
function recovered_(moves, parts) {
  const price = {};
  parts.forEach(p => { price[p.Family] = cost_(p.Cost); });
  const out = { fromSites: 0, fromSitesValue: 0, returned: 0, returnedValue: 0, priced: parts.some(p => price[p.Family] > 0), unpriced: 0 };
  moves.forEach(m => {
    const type = String(m.row.Type);
    const qty = type === 'FROM_SITE' ? m.qty : type === 'RETURNED' ? -m.qty : 0;
    if (qty <= 0) return;
    const key = type === 'FROM_SITE' ? 'fromSites' : 'returned';
    out[key] += qty;
    out[key + 'Value'] += qty * (price[m.family] || 0);
    if (!price[m.family]) out.unpriced += qty;
  });
  out.fromSitesValue = Math.round(out.fromSitesValue * 100) / 100;
  out.returnedValue = Math.round(out.returnedValue * 100) / 100;
  return out;
}

/**
 * The Up Time Kit each site should hold: { siteId: { family: qty } }, one kit per machine,
 * machines ticked No kit left out. Pass the Kits rows if they have already been read.
 */
function kitWanted_(printers, kitRows) {
  const kits = kitsByModel_(kitRows);
  const want = {};
  printers.forEach(p => {
    const m = cleanModel_(p.Model), id = String(p.SiteID);
    if (noKit_(p) || !kits[m]) return;
    const w = want[id] = want[id] || {};
    Object.keys(kits[m]).forEach(f => { w[f] = (w[f] || 0) + kits[m][f]; });
  });
  return want;
}

/** Every model in use or with a kit, for the admin's pick list. Pass the tabs if they have already been read. */
function knownModels_(printers, kitRows) {
  const set = {};
  (printers || kept_('Printers')).forEach(p => { const m = cleanModel_(p.Model); if (m) set[m] = true; });
  (kitRows || kept_('Kits')).forEach(k => { const m = cleanModel_(k.Model); if (m) set[m] = true; });
  return Object.keys(set).sort();
}

/** { MODEL: { family: qty } } from the Kits tab (pass its rows if already read). */
function kitsByModel_(kitRows) {
  const out = {};
  (kitRows || kept_('Kits')).forEach(k => {
    const m = cleanModel_(k.Model), f = familyOf_(k.Family);
    if (m && f) (out[m] = out[m] || {})[f] = Number(k.Qty) || 0;
  });
  return out;
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  lockTaken_();
  try { return fn(); } finally { lockReleased_(); lock.releaseLock(); }
}

/** With the lock held: another request may have written while this one waited, so everything is read again, from the Sheet. */
function lockTaken_() {
  forgetAll_();
  if (CACHE_) CACHE_.fresh = true;
}
function lockReleased_() {
  if (CACHE_) CACHE_.fresh = false;
}

function siteById_(id, mustBeOpen) {
  const site = readTable_('Sites').find(s => String(s.SiteID) === String(id || ''));
  if (!site) throw err_('bad_request', 'That site was not found.');
  if (mustBeOpen && !isTrue_(site.Active)) throw err_('bad_request', site.Name + ' is closed. Reopen it first.');
  return site;
}

/**
 * Add a site (no id) or edit one (id). req: { session, id?, name, town, postcode, active? }
 * A new site gets the next SiteID and a QR token. Closing a site (active: false) keeps its history.
 * Returns the refreshed admin data and the site's id.
 */
function actionSiteSave(req) {
  requireAdmin_(req);
  const name = cleanText_(req.name, 120), town = cleanText_(req.town, 80), postcode = cleanText_(req.postcode, 10).toUpperCase();
  if (!name) throw err_('bad_request', 'Type the site name.');
  const id = withLock_(() => {
    const sites = readTable_('Sites');
    const same = s => String(s.Name).trim().toLowerCase() === name.toLowerCase() && String(s.Postcode).replace(/\s/g, '').toUpperCase() === postcode.replace(/\s/g, '');
    if (req.id) {
      const site = siteById_(req.id, false);
      if (sites.some(s => s !== site && String(s.SiteID) !== String(site.SiteID) && isTrue_(s.Active) && same(s))) throw err_('bad_request', 'Another site already has that name and postcode.');
      setSiteField_(site, 'Name', name);
      setSiteField_(site, 'Address', town);
      setSiteField_(site, 'Postcode', postcode);
      if (req.active !== undefined) setSiteField_(site, 'Active', !!req.active);
      return site.SiteID;
    }
    if (sites.some(s => isTrue_(s.Active) && same(s))) throw err_('bad_request', 'That site is already on the list.');
    const next = sites.reduce((n, s) => { const m = String(s.SiteID).match(/^S(\d+)$/); return m ? Math.max(n, Number(m[1])) : n; }, 1000) + 1;
    const newId = 'S' + String(next).padStart(4, '0');
    appendObjects_('Sites', [{ SiteID: newId, Name: name, Address: town, Postcode: postcode, Token: newToken_(), Active: true }]);
    return newId;
  });
  return { id: id, admin: actionAdmin(req) };
}

/** Finds a Printers row and checks it is still the machine the admin was looking at. */
function machineAt_(req) {
  const m = readTable_('Printers').find(p => p._row === Number(req.row));
  if (!m || cleanModel_(m.Model) !== cleanModel_(req.model) || String(m.Serial || '') !== String(req.serial || '')) {
    throw err_('bad_request', 'That machine has changed in the Sheet. Refresh and try again.');
  }
  return m;
}

/** Add a machine to a site. req: { session, siteId, model, serial } */
function actionMachineAdd(req) {
  requireAdmin_(req);
  const model = cleanModel_(req.model), serial = cleanText_(req.serial, 40);
  if (!model) throw err_('bad_request', 'Choose the model.');
  withLock_(() => {
    const site = siteById_(req.siteId, true);
    if (serial) {
      const dup = readTable_('Printers').find(p => String(p.Serial || '').trim().toLowerCase() === serial.toLowerCase());
      if (dup) {
        const at = readTable_('Sites').find(s => String(s.SiteID) === String(dup.SiteID));
        throw err_('bad_request', 'Serial ' + serial + ' is already listed at ' + (at ? at.Name : dup.SiteID) + '. Use Move instead.');
      }
    }
    appendObjects_('Printers', [{ SiteID: site.SiteID, Model: model, Serial: serial }]);
  });
  return { admin: actionAdmin(req) };
}

/**
 * Move a machine to another site. With moveKit, one kit's worth of the model's kit parts held at the old site
 * (up to each part's kit quantity) moves with it, recorded as MOVED_OUT / MOVED_IN.
 * req: { session, row, model, serial, toSiteId, moveKit }
 */
function actionMachineMove(req) {
  const user = requireAdmin_(req);
  let moved = [];
  withLock_(() => {
    const m = machineAt_(req);
    const from = siteById_(m.SiteID, false), to = siteById_(req.toSiteId, true);
    if (String(from.SiteID) === String(to.SiteID)) throw err_('bad_request', 'The machine is already at ' + to.Name + '.');
    setCell_('Printers', m._row, 'SiteID', to.SiteID);
    if (req.moveKit) moved = moveKitStock_(user, m, from, to);
  });
  return { moved: moved, admin: actionAdmin(req) };
}

function moveKitStock_(user, machine, from, to) {
  const model = cleanModel_(machine.Model);
  const kit = noKit_(machine) ? {} : kitsByModel_()[model] || {};
  const held = stockBySite_(from.SiteID);
  const names = partNames_(parts_());
  const lines = Object.keys(kit).map(f => ({ family: f, qty: Math.min(held[f] || 0, kit[f] || held[f] || 0) })).filter(l => l.qty > 0);
  if (!lines.length) return [];
  const now = new Date(), batch = Utilities.getUuid();
  const what = model + (machine.Serial ? ' ' + machine.Serial : '');
  const row = (site, qty, type, note, l) => ({
    MovementID: Utilities.getUuid(), Timestamp: now, SiteID: site, Family: l.family, ExactCode: l.family, Qty: qty, Type: type,
    JobNo: '', By: user.Name, Role: 'admin', Device: 'Admin panel', Note: note, BatchID: batch
  });
  appendObjects_('Movements', lines.map(l => row(from.SiteID, -l.qty, 'MOVED_OUT', 'Kit moved with ' + what + ' to ' + to.Name, l))
    .concat(lines.map(l => row(to.SiteID, l.qty, 'MOVED_IN', 'Kit moved with ' + what + ' from ' + from.Name, l))));
  return lines.map(l => ({ family: l.family, name: names[l.family] || '', qty: l.qty }));
}

/** Take a machine off the list (out of service). req: { session, row, model, serial } */
function actionMachineRemove(req) {
  requireAdmin_(req);
  withLock_(() => deleteRow_('Printers', machineAt_(req)._row));
  return { admin: actionAdmin(req) };
}

/** Admin approves a part added from a scan, optionally correcting its name. req: { session, family, name? } */
function actionReviewPart(req) {
  const user = sessionUser_(req.session, false);
  if (String(user.Role).toLowerCase() !== 'admin') throw err_('forbidden', 'Admins only.');
  const part = readTable_('Parts').find(p => p.Family === String(req.family || ''));
  if (!part) throw err_('bad_request', 'That part is not in the parts list.');
  const typed = String(req.name || '').trim().slice(0, 120);
  const name = typed ? setPartName_(part, typed) : part.Name;
  setCell_('Parts', part._row, 'Reviewed', true);
  return { family: part.Family, name: name };
}

/**
 * Admin rejects a part added from a scan with a wrong code (e.g. a misread barcode). Stock recorded under it at
 * any site or van moves to the real part (req.replaceWith), or is taken off if it was not a real part, with
 * WRONG_CODE lines; parts on their way under it become the real part, or are cancelled. Its Parts row is then
 * deleted, so the wrong code is not offered again. req: { session, family, replaceWith? }
 */
function actionRejectPart(req) {
  const user = requireAdmin_(req);
  const family = String(req.family || '');
  const moved = withLock_(() => {
    const parts = readTable_('Parts');
    const part = parts.find(p => p.Family === family);
    if (!part) throw err_('bad_request', 'That part is not in the parts list.');
    if (isTrue_(part.Reviewed)) throw err_('bad_request', 'Only new parts still to check can be rejected.');
    const to = req.replaceWith ? parts.find(p => p.Family === normaliseCode(req.replaceWith).family) : null;
    if (req.replaceWith && (!to || to.Family === family)) throw err_('bad_request', 'Pick the real part from the parts list.');
    if (['Kits', 'VanKit'].some(t => readTable_(t).some(k => String(k.Family) === family))) {
      throw err_('bad_request', family + ' is on a kit list. Take it off the Kits or VanKit tab first.');
    }
    const now = new Date(), batch = Utilities.getUuid();
    const rows = [];
    const row = (loc, f, qty, note) => rows.push({
      MovementID: Utilities.getUuid(), Timestamp: now, SiteID: loc, Family: f, ExactCode: f, Qty: qty, Type: 'WRONG_CODE',
      JobNo: '', By: user.Name, Role: 'admin', Device: 'Admin panel', Note: note, BatchID: batch
    });
    const stockAt = stockAll_();
    let qtyMoved = 0;
    Object.keys(stockAt).forEach(loc => {
      const qty = stockAt[loc][family] || 0;
      if (!qty) return;
      qtyMoved += qty;
      row(loc, family, -qty, to ? 'Wrong code: really ' + to.Family + ' ' + to.Name : 'Wrong code: not a real part');
      if (to) row(loc, to.Family, qty, 'Booked as ' + family + ' (wrong code)');
    });
    appendObjects_('Movements', rows);
    onItsWay_().filter(w => w.Family === family).forEach(w => {
      if (to) setCell_('OnItsWay', w._row, 'Part Number', to.Family);
      else {
        setCell_('OnItsWay', w._row, 'Status', 'Cancelled: wrong code');
        setCell_('OnItsWay', w._row, 'Closed', now);
      }
    });
    deleteRow_('Parts', part._row);
    return qtyMoved;
  });
  return { family: family, moved: moved, admin: actionAdmin(req) };
}

// ---------------------------------------------------------------- parts on their way to a site

const ON_ITS_WAY = 'On its way';

/** Rows of the OnItsWay tab still on their way (one site's, or all), oldest first. [] if the tab isn't set up yet. */
function onItsWay_(siteId) {
  let rows;
  try { rows = kept_('OnItsWay'); } catch (e) { return []; }   // inside the lock: from the Sheet
  return rows.filter(r => String(r.Status) === ON_ITS_WAY && (siteId === undefined || String(r.SiteID) === String(siteId)))
    .map(r => Object.assign(r, { Family: familyOf_(r.Family), Qty: Math.floor(Number(r.Qty) || 0) }))
    .filter(r => r.Family && r.Qty > 0);
}

/**
 * Up to qty of a part on its way (oldest first) has arrived: those rows are closed with `how`, or reduced if only
 * part of one arrived. Returns [{ qty, from }] for what arrived. Changes the waiting list passed in.
 */
function arrived_(waiting, family, qty, how) {
  const out = [];
  waiting.forEach(w => {
    if (qty <= 0 || w.Family !== family || w.Qty <= 0) return;
    const take = Math.min(w.Qty, qty);
    qty -= take;
    w.Qty -= take;
    out.push({ qty: take, from: w.From });
    if (w.Qty > 0) setCell_('OnItsWay', w._row, 'Qty', w.Qty);
    else {
      setCell_('OnItsWay', w._row, 'Status', how);
      setCell_('OnItsWay', w._row, 'Closed', new Date());
    }
  });
  return out;
}

/**
 * Parts posted OnItsWayDays ago or more that nobody booked in, used or counted are taken to have arrived:
 * each becomes a BOOK_IN at its site. Returns what is still on its way (that site's, or all).
 */
function settleOnItsWay_(siteId) {
  const days = settingDays_('OnItsWayDays', 7), cutoff = Date.now() - days * 86400000;
  const due = w => w.Posted instanceof Date && w.Posted.getTime() <= cutoff;
  let waiting = onItsWay_(siteId);
  if (!waiting.some(due)) return waiting;
  withLock_(() => {
    waiting = onItsWay_(siteId);   // again, inside the lock, so nothing is settled twice
    const now = new Date(), tz = Session.getScriptTimeZone(), rows = [];
    waiting.filter(due).forEach(w => {
      rows.push({ MovementID: Utilities.getUuid(), Timestamp: now, SiteID: w.SiteID, Family: w.Family, ExactCode: w.Family, Qty: w.Qty, Type: 'BOOK_IN',
        JobNo: w.JobNo, By: w.From, Role: 'engineer', Device: 'On its way',
        Note: 'Sent by ' + w.From + ' on ' + Utilities.formatDate(w.Posted, tz, 'd MMM') + '; not booked in after ' + days + ' days, so taken as arrived' });
      arrived_([w], w.Family, w.Qty, 'Taken as arrived');
    });
    if (rows.length) appendObjects_('Movements', rows);
    waiting = waiting.filter(w => w.Qty > 0);
  });
  return waiting;
}

// ---------------------------------------------------------------- part codes

/**
 * Exact code = spaces removed, capitals, FFB/FB prefix replaced by P, P added if missing.
 * Family code = P + 3 digits + letter + first 4 digits + X  (059K58130 -> P059K5813X, FFB053K9189X -> P053K9189X).
 * Keep identical to normalise() in web/codes.js.
 */
function normaliseCode(raw) {
  let s = String(raw || '').toUpperCase().replace(/\s+/g, '');
  if (!s) return { exact: '', family: '', warning: 'Empty code' };
  const prefixed = s.match(/^(?:PFFB|PFB|FFB|FB|P)?(\d{3}[A-Z]\d{4,5}X?)$/);
  if (prefixed) s = 'P' + prefixed[1];
  else if (!s.startsWith('P')) s = 'P' + s;
  const m = s.match(/^P(\d{3}[A-Z]\d{4})\d?X?$/);
  if (m) return { exact: s, family: 'P' + m[1] + 'X', warning: '' };
  const family = /\d$/.test(s) ? s.slice(0, -1) + 'X' : s;
  return { exact: s, family: family, warning: 'Unusual code shape' };
}

/**
 * Alternative part numbers. One part can have several numbers (eDoc's alternative part numbers, a superseded code):
 * the others are listed in its ExactCodes cell. { other family: the part's own family }, for families that have no
 * Parts row of their own. Worked out once per request (doPost clears it).
 */
let ALIASES_ = null;
function aliases_() {
  if (ALIASES_) return ALIASES_;
  let parts = [];
  try { parts = parts_(); } catch (e) { /* not set up yet */ }
  ALIASES_ = parts.aliases || aliasMap_(parts);   // the kept parts list carries them already worked out
  return ALIASES_;
}
function aliasMap_(parts) {
  const t = Date.now();
  const own = {}, out = {};
  parts.forEach(p => { own[String(p.Family)] = true; });
  parts.forEach(p => String(p.ExactCodes || '').split(/[\s,]+/).forEach(c => {
    const f = c && normaliseCode(c).family;
    if (f && f !== p.Family && !own[f] && !out[f]) out[f] = String(p.Family);
  }));
  time_('work out alternative numbers', t);
  return out;
}
/** The family code of any part number, alternative numbers giving their part's own code. */
function familyOf_(raw) {
  const f = normaliseCode(raw).family;
  return (f && aliases_()[f]) || f;
}

// ---------------------------------------------------------------- stock

// Stock is never stored: it is the sum of a site's (or van's) Movements rows. Each request reads the
// Movements tab once and works everything out from that.

/** Every Movements row: { site, family, qty, row (the whole line keyed by heading) }. Read only: kept for the request. */
function movementColumns_() {
  if (CACHE_ && CACHE_.moves) return CACHE_.moves;
  const t = Date.now();
  const sh = sheet_('Movements');
  const last = sh.getLastRow();
  let out = [];
  if (last >= 2) {
    // Columns found by heading, so they can be moved
    const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => key_(String(h)));
    const alias = aliases_();
    out = sh.getRange(2, 1, last - 1, head.length).getValues().map(r => {
      const row = {};
      head.forEach((h, j) => { if (h) row[h] = r[j]; });
      // Rows booked under an alternative part number count as its part
      return { site: String(row.SiteID), family: alias[String(row.Family)] || String(row.Family), qty: Number(row.Qty) || 0, row: row };
    });
  }
  time_('read Movements (' + out.length + ' rows)', t);
  if (CACHE_) CACHE_.moves = out;
  return out;
}

/** One site's or van's movements, oldest first. */
function movementsAt_(siteId) {
  return movementColumns_().filter(m => m.site === String(siteId));
}

/** { family: qty } from a list of movements. */
function sumStock_(moves) {
  const out = {};
  moves.forEach(m => { out[m.family] = (out[m.family] || 0) + m.qty; });
  return out;
}

/** Stock at every site and van: { siteId: { family: qty } }. */
function stockAll_(moves) {
  const out = {};
  (moves || movementColumns_()).forEach(m => {
    const s = out[m.site] = out[m.site] || {};
    s[m.family] = (s[m.family] || 0) + m.qty;
  });
  return out;
}

function stockBySite_(siteId) {
  return sumStock_(movementsAt_(siteId));
}

/** The non-zero lines of a { family: qty } stock, with part names, for the app. */
function stockLines_(stock, names) {
  return Object.keys(stock).filter(f => stock[f] !== 0)
    .map(f => ({ family: f, name: names[f] || '', qty: stock[f] }))
    .sort((a, b) => (a.name || a.family).localeCompare(b.name || b.family));
}

/** The latest of a site's movements, newest first. */
function recentMovements_(moves, names, limit) {
  return moves.slice(-limit).reverse().map(m => {
    const r = { at: iso_(m.row.Timestamp), family: m.family, name: names[m.family] || '', qty: m.qty, type: m.row.Type, by: m.row.By, jobNo: m.row.JobNo };
    const note = String(m.row.Note || '');
    if (['FROM_SITE', 'TO_SITE', 'POSTED'].indexOf(r.type) >= 0) r.place = note.split(' — ')[0];   // "From <site>", "To <site>", "Transferred to <site>"
    if (note.indexOf(FAILED_ON_FIT) === 0) r.failed = true;
    return r;
  });
}

// ---------------------------------------------------------------- machines a part fits

/** Short codes for the machines (and feeders and finishers) parts fit, as the Machines column lists them. */
const MACHINE_TAGS = ['PC2', 'PC', 'EC2', 'SC2', 'EC', 'SC', 'E1136', 'C810', 'OHCF C3', 'HCF B1', 'HCF', 'ASF', 'D6 Fin', 'C4', 'C5 Fin',
  'Flow PC31', 'Flow PC21', 'Flow PC11'];

/**
 * Splits the machines off the end of a part name: "Pinch Roll (SC2/SC)" gives { name: 'Pinch Roll', machines: 'SC2/SC' }.
 * Names used to end with the part's own number too, to keep them unique ("Knob (D6 Fin) 003K2524"): that goes as well,
 * since the number is shown with the name everywhere. Any other bracket, e.g. "Gear (Z15/47)", stays in the name.
 * Same rule as PTCodes.splitMachines in web/codes.js.
 */
function splitMachines_(name, family) {
  const s = String(name || '').trim(), keep = { name: s, machines: '' };
  const m = s.match(/^(.*\S)\s*\(([^()]+)\)(?:\s+(\S+))?$/);
  if (!m) return keep;
  const tags = m[2].split('/').map(t => t.trim());
  if (!tags.every(t => MACHINE_TAGS.indexOf(t) >= 0)) return keep;
  if (m[3] && m[3].toUpperCase() !== String(family || '').slice(1, 9).toUpperCase()) return keep;
  return { name: m[1], machines: tags.join('/') };
}

/** The name as it was before the Machines column: "Pinch Roll (SC2/SC)". Names are unique this way. */
function fullPartName_(p) {
  return String(p.Name || '').trim() + (String(p.Machines || '').trim() ? ' (' + String(p.Machines).trim() + ')' : '');
}

/**
 * Writes a part's name. Machines typed on the end go to the Machines column (the whole name stays in the Name column
 * if the Sheet has no Machines column yet). Returns the name written.
 */
function setPartName_(part, typed) {
  const s = splitMachines_(typed, part.Family);
  if (s.machines) {
    try { col_('Parts', 'Machines'); } catch (e) { setCell_('Parts', part._row, 'Name', typed); return typed; }
    setCell_('Parts', part._row, 'Machines', s.machines);
  }
  setCell_('Parts', part._row, 'Name', s.name);
  return s.name;
}

function partNames_(parts) {
  const names = {};
  parts.forEach(p => { names[p.Family] = p.Name; });
  return names;
}

function partsVersion_(parts) {
  if (parts.version) return parts.version;   // the kept parts list carries it already worked out
  const t = Date.now();
  const text = parts.map(p => p.Family + '|' + p.Name + '|' + (p.Machines || '') + '|' + p.ExactCodes + '|' + (p.CountsAs || '') + (isTrue_(p.SafetyCritical) ? '|SCC' : '')).join('\n');
  const version = hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, text, Utilities.Charset.UTF_8));
  time_('parts version', t);
  return version;
}

/**
 * The parts list for the app: [family, name, exact codes, the kit part it counts as ('' if none), 1 if safety critical,
 * the machines it fits, e.g. 'PC2/PC']. The last two are left off when empty (0 for not safety critical if machines follow).
 */
function partList_(parts) {
  const t = Date.now();
  const as = countsAs_(parts);
  const out = parts.map(p => {
    const r = [p.Family, p.Name, String(p.ExactCodes || ''), as[p.Family] || ''], machines = String(p.Machines || '');
    if (machines) r.push(isTrue_(p.SafetyCritical) ? 1 : 0, machines);
    else if (isTrue_(p.SafetyCritical)) r.push(1);
    return r;
  });
  time_('parts list for the phone', t);
  return out;
}

/**
 * Parts that can stand in for another in a kit (the Parts tab's Counts as column, e.g. two press roll finger
 * assemblies for different media): { family: the kit part it counts as }. Codes that aren't in the parts list,
 * or point at themselves, are ignored; a chain (A counts as B, B as C) goes to the end, stopping at a loop.
 * A part on a kit list (Kits or VanKit tab) never counts as another, so a link typed both ways still works.
 */
function countsAs_(parts, kitCodes) {
  const known = {}, link = {}, out = {};
  if (!kitCodes) {
    kitCodes = {};
    ['Kits', 'VanKit'].forEach(t => { try { kept_(t).forEach(k => { kitCodes[familyOf_(k.Family)] = true; }); } catch (e) { /* tab not set up */ } });
  }
  parts.forEach(p => { known[p.Family] = true; });
  parts.forEach(p => {
    const to = p.CountsAs ? familyOf_(p.CountsAs) : '';
    if (to && to !== p.Family && known[to] && !kitCodes[p.Family]) link[p.Family] = to;
  });
  Object.keys(link).forEach(f => {
    let to = link[f];
    const seen = [f];
    while (link[to] && seen.indexOf(to) < 0) { seen.push(to); to = link[to]; }
    if (to !== f) out[f] = to;
  });
  return out;
}

function addExactCode_(part, exact) {
  const codes = String(part.ExactCodes || '').split(/[\s,]+/).filter(Boolean);
  if (codes.indexOf(exact) >= 0 || part._row === undefined) return;
  codes.push(exact);
  part.ExactCodes = codes.join(', ');
  setCell_('Parts', part._row, 'ExactCodes', part.ExactCodes);   // a code of the part's own family: no new alternative number
}

// ---------------------------------------------------------------- batches (offline retries)

function batchSeen_(batchId) {
  if (CacheService.getScriptCache().get('batch:' + batchId)) return true;
  const sh = sheet_('Movements');
  const last = sh.getLastRow();
  if (last < 2) return false;
  const col = col_('Movements', 'BatchID');
  const start = Math.max(2, last - 4999);
  return sh.getRange(start, col, last - start + 1, 1).getValues().some(r => r[0] === batchId);
}

function rememberBatch_(batchId) {
  CacheService.getScriptCache().put('batch:' + batchId, '1', 21600);
}

// ---------------------------------------------------------------- sites, users, sessions

function siteFromToken_(token) {
  token = String(token || '').trim();
  if (token.length < 16) throw err_('bad_site', 'This QR code is not valid. Ask for a new one.');
  const site = kept_('Sites').find(s => String(s.Token) === token);
  if (!site || !isTrue_(site.Active)) throw err_('bad_site', 'This site is not recognised. The QR code may have been replaced.');
  return site;
}

/** Writes one of a site's fields. Its row is found again in the Sheet: the site may come from the kept copy. */
function setSiteField_(site, field, value) {
  const row = readTable_('Sites').find(s => String(s.SiteID) === String(site.SiteID));
  if (!row) throw err_('bad_request', 'That site was not found.');
  setCell_('Sites', row._row, field, value);
}

/** 1-based column of a heading in a tab. Found by name, so columns can be moved or unused ones deleted. */
function col_(tab, heading) {
  let head = CACHE_ && CACHE_['head:' + tab];
  if (!head) {
    const sh = sheet_(tab);
    head = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0].map(h => key_(String(h).trim()));
    if (CACHE_) CACHE_['head:' + tab] = head;
  }
  const i = head.indexOf(key_(heading));
  if (i < 0) throw err_('setup', 'The "' + tab + '" tab has no "' + heading + '" column. Run setup to add it back.');
  return i + 1;
}

/** Gives every named site an ID, a QR token and Active=true where missing. Returns the Sites rows, filled in. */
function ensureSiteTokens_() {
  const sites = readTable_('Sites');
  const fill = (s, field, value) => { s[field] = value; setCell_('Sites', s._row, field, value); };
  sites.forEach(s => {
    if (!s.Name) return;
    if (!s.SiteID) fill(s, 'SiteID', 'S' + String(s._row - 1).padStart(4, '0'));
    if (!s.Token) fill(s, 'Token', newToken_());
    if (s.Active === '' || s.Active === null) fill(s, 'Active', true);
  });
  return sites;
}

function newToken_() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 32);
}

function secret_() {
  const props = PropertiesService.getScriptProperties();
  let s = props.getProperty('SECRET');
  if (!s) { s = newToken_() + newToken_(); props.setProperty('SECRET', s); }
  return s;
}

function pinHash_(pin) {
  return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, secret_() + ':pin:' + pin, Utilities.Charset.UTF_8));
}

/**
 * Users, from the fast script cache when possible (reading the Sheet takes about a second).
 * Changes made in the Users tab show up within USERS_CACHE_SECONDS, or at once after a failed PIN.
 */
function cachedUsers_(refresh) {
  if (!refresh && CACHE_ && CACHE_.users) return CACHE_.users;
  const cache = CacheService.getScriptCache();
  const hit = refresh ? null : cache.get('users:v1');
  let users = hit ? JSON.parse(hit) : null;
  if (!users) {
    users = readTable_('Users').map(u => ({
      UserID: String(u.UserID), Name: String(u.Name), Role: String(u.Role).toLowerCase(), PinHash: String(u.PinHash || ''), Active: isTrue_(u.Active),
      Email: String(u.Email || ''), Postcode: String(u.Postcode || ''), ByBox: String(u.ByBox || '')
    }));
    cache.put('users:v1', JSON.stringify(users), USERS_CACHE_SECONDS);
  }
  if (CACHE_) CACHE_.users = users;
  return users;
}

/** Any PIN typed into the PIN column is hashed into PinHash and the plain PIN cleared. */
function hashPendingPins_() {
  let changed = 0;
  readTable_('Users').forEach(u => {
    const pin = String(u.PIN || '').trim();
    if (!pin) return;
    if (/^\d{4,8}$/.test(pin)) {
      setCell_('Users', u._row, 'PinHash', pinHash_(pin));
      changed++;
    }
    setCell_('Users', u._row, 'PIN', '');
  });
  if (changed) CacheService.getScriptCache().remove('users:v1');
  return changed;
}

function makeSession_(user) {
  const payload = [user.UserID, Date.now() + SESSION_HOURS * 3600 * 1000].join('|');
  return Utilities.base64EncodeWebSafe(payload) + '.' + sign_(payload);
}

/** Returns the signed-in user, or throws (or returns null when `soft`) if the session is invalid or expired. */
function sessionUser_(token, soft) {
  const fail = msg => { if (soft) return null; throw err_('session', msg); };
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return fail('Please sign in again.');
  let payload;
  try { payload = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString(); } catch (e) { return fail('Please sign in again.'); }
  if (sign_(payload) !== parts[1]) return fail('Please sign in again.');
  const bits = payload.split('|');
  if (Number(bits[1]) < Date.now()) return fail('Your sign-in has expired. Enter your PIN again.');
  const user = cachedUsers_().find(u => u.UserID === bits[0] && u.Active);
  return user || fail('Your account is no longer active.');
}

function sign_(payload) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, secret_()));
}

// ---------------------------------------------------------------- sheet helpers

function spreadsheet_() {
  const ss = SHEET_ID ? SpreadsheetApp.openById(SHEET_ID) : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw err_('setup', 'This script is not attached to a Sheet. Paste the Sheet\'s ID into SHEET_ID at the top of Code.gs.');
  return ss;
}

/*
 * Reading a tab is the slow part of a request (the Parts tab alone is thousands of rows), so while doPost runs
 * CACHE_ keeps each tab read: a request reads a tab at most once. Writes go through setCell_, deleteRow_ and
 * appendObjects_, which keep it right, and taking the lock starts afresh, since another request may have written
 * while this one waited. Editor functions and the daily email (CACHE_ null) always read the Sheet.
 */
let CACHE_ = null;

function forgetAll_() {
  if (CACHE_) CACHE_ = {};
  ALIASES_ = null;
}

/** After rows are added or deleted: the tab is read again next time. */
function forget_(name) {
  if (!CACHE_) return;
  delete CACHE_['rows:' + name];
  if (name === 'Movements') delete CACHE_.moves;
}

function sheet_(name) {
  const hit = CACHE_ && CACHE_['sheet:' + name];
  if (hit) return hit;
  const sh = spreadsheet_().getSheetByName(name);
  if (!sh && name === 'Movements') throw err_('setup', 'The Movements tab is missing, so stock cannot be worked out. Restore it: Undo, or File > Version history in the Sheet.');
  if (!sh) throw err_('setup', 'The "' + name + '" tab is missing. Run Parts Tracker > Set up sheets.');
  if (CACHE_) CACHE_['sheet:' + name] = sh;
  return sh;
}

/**
 * Rows as objects keyed by header, each with its sheet row number in _row. Blank rows are skipped.
 * Each call gets its own copies of the rows, so changing them changes nothing else.
 */
function readTable_(name) {
  let rows = CACHE_ && CACHE_['rows:' + name];
  if (rows) return rows.map(r => Object.assign({}, r));
  const t = Date.now();
  const values = sheet_(name).getDataRange().getValues();
  const head = values[0].map(String);
  rows = [];
  for (let i = 1; i < values.length; i++) {
    if (values[i].every(v => v === '' || v === null)) continue;
    const o = { _row: i + 1 };
    head.forEach((h, j) => { o[key_(h)] = values[i][j]; });
    rows.push(o);
  }
  time_('read ' + name + ' (' + rows.length + ' rows)', t);
  if (!CACHE_) return rows;
  CACHE_['rows:' + name] = rows;
  CACHE_['head:' + name] = head.map(h => key_(h));
  return rows.map(r => Object.assign({}, r));
}

/** Writes one cell, found by row number and heading, and keeps the request's copy of the tab right. */
function setCell_(tab, row, heading, value) {
  sheet_(tab).getRange(row, col_(tab, heading)).setValue(value);
  const rows = CACHE_ && CACHE_['rows:' + tab];
  const r = rows && rows.find(x => x._row === row);
  if (r) r[key_(heading)] = value;
  keptChanged_(tab);
}

/** Deletes a row: the rows below it move up, so the tab is read again next time. */
function deleteRow_(tab, row) {
  sheet_(tab).deleteRow(row);
  forget_(tab);
  keptChanged_(tab);
  if (tab === 'Parts') {   // its numbers may have been another part's alternatives
    ALIASES_ = null;
    forget_('Movements');
  }
}

function appendObjects_(name, objects) {
  if (!objects.length) return;
  const sh = sheet_(name);
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  const start = sh.getLastRow() + 1;
  // Write only the columns given a value, in runs of neighbouring columns, so a lookup column
  // (Kits/VanKit Name, wherever it has been moved to) is left to its formula
  const used = head.map(h => objects.some(o => o[key_(h)] !== undefined));
  for (let c = 0; c < head.length; c++) {
    if (!used[c]) continue;
    let end = c;
    while (end + 1 < head.length && used[end + 1]) end++;
    const cols = head.slice(c, end + 1);
    sh.getRange(start, c + 1, objects.length, cols.length).setValues(objects.map(o => cols.map(h => (o[key_(h)] === undefined ? '' : o[key_(h)]))));
    c = end;
  }
  objects.forEach((o, i) => { o._row = start + i; });
  forget_(name);
  keptChanged_(name);
}

// ---------------------------------------------------------------- tabs kept between requests

/*
 * Every tab read is a round trip to Sheets of a quarter to three-quarters of a second, however small the tab, and the
 * Parts tab is thousands of rows. So the tabs that rarely change (KEPT_TABS) are kept in the script cache between
 * requests too. A kept tab is read from the Sheet again whenever it may have changed:
 * - the app writes to it (setCell_, deleteRow_, appendObjects_), or a setup function does;
 * - someone edits it (onEdit), or inserts or deletes rows or columns anywhere (onSheetChange, installed by setup);
 * - the admin dashboard loads: it always reads the Sheet, and refreshes the kept copies;
 * - and after KEPT_SECONDS at the latest.
 * Kept copies are only for reading, through kept_() and parts_(). Writes never use one: readTable_ always reads the
 * Sheet, and so does kept_() while the lock is held, so nothing is ever written by an out-of-date row number.
 * Movements is not kept: it changes with every booking.
 */
const KEPT_KEY = 'kept:v2:';   // v2: the Parts copy has Machines
const KEPT_TABS = ['Parts', 'Sites', 'Settings', 'Printers', 'OnItsWay', 'Kits', 'VanKit'];
const KEPT_SECONDS = 21600;   // 6 hours, the longest the script cache keeps anything
const KEPT_CHUNK = 30000;     // characters per cache entry (the cache takes up to 100 KB each)
const keptChunks_ = name => (name === 'Parts' ? 60 : 10);   // the most entries one tab may use

/** A kept tab has changed, or is about to: the next read is from the Sheet. */
function keptChanged_(name) {
  if (KEPT_TABS.indexOf(name) < 0) return;
  CacheService.getScriptCache().put(KEPT_KEY + name + ':gen', Utilities.getUuid(), KEPT_SECONDS);
  if (CACHE_) delete CACHE_['kept:' + name];
}

/** Rows or columns inserted or deleted (onSheetChange), or setup changed the tabs: every kept tab is read again. */
function keptChangedAll_() {
  const put = {};
  KEPT_TABS.forEach(n => { put[KEPT_KEY + n + ':gen'] = Utilities.getUuid(); });
  CacheService.getScriptCache().putAll(put, KEPT_SECONDS);
  if (CACHE_) KEPT_TABS.forEach(n => { delete CACHE_['kept:' + n]; });
}

/** { tab: generation }: changes whenever the tab does. Taken before reading, so a copy is only kept if nothing changed meanwhile. */
function keptGens_(names) {
  const cache = CacheService.getScriptCache(), got = cache.getAll(names.map(n => KEPT_KEY + n + ':gen'));
  const out = {}, put = {};
  names.forEach(n => { const k = KEPT_KEY + n + ':gen'; out[n] = got[k] || (put[k] = Utilities.getUuid()); });
  if (Object.keys(put).length) cache.putAll(put, KEPT_SECONDS);
  return out;
}

/** The admin dashboard reads every tab from the Sheet, and what it reads refreshes the kept copies (see keepRead_). */
function readFresh_() {
  if (!CACHE_) return;
  CACHE_.fresh = true;
  KEPT_TABS.forEach(forget_);
  CACHE_.keep = keptGens_(KEPT_TABS);
}

/**
 * A tab for reading only: its kept copy when it has not changed, otherwise the Sheet (and what is read is kept at the
 * end of the request). Anything that writes uses readTable_.
 */
function kept_(name) {
  if (!CACHE_ || CACHE_.fresh || CACHE_['rows:' + name]) return readTable_(name);   // outside a request, with the lock, or already read
  if (!CACHE_['fetched:' + name]) fetchKept_(name === 'Parts' ? ['Parts'] : KEPT_TABS.filter(n => n !== 'Parts'));
  const kept = CACHE_['kept:' + name];
  if (kept) return unpackKept_(name, kept);
  const rows = readTable_(name);
  (CACHE_.keep = CACHE_.keep || {})[name] = CACHE_['gen:' + name];
  return rows;
}

/**
 * The Parts tab for reading only: rows with Family, Name, Machines, ExactCodes, CountsAs and SafetyCritical. From the kept copy,
 * the list also carries .version and .aliases, already worked out.
 */
function parts_() {
  return kept_('Parts');
}

/** Fetches the kept copies of some tabs in one go (the small tabs together, the Parts tab by itself). */
function fetchKept_(names) {
  const t = Date.now();
  const keys = [];
  names.forEach(n => {
    keys.push(KEPT_KEY + n + ':gen', KEPT_KEY + n + ':meta');
    for (let i = 0; i < keptChunks_(n); i++) keys.push(KEPT_KEY + n + ':' + i);
  });
  const cache = CacheService.getScriptCache(), got = cache.getAll(keys), newGens = {};
  names.forEach(n => {
    CACHE_['fetched:' + n] = true;
    const gen = got[KEPT_KEY + n + ':gen'] || (newGens[KEPT_KEY + n + ':gen'] = Utilities.getUuid());
    CACHE_['gen:' + n] = gen;
    const meta = got[KEPT_KEY + n + ':meta'] ? JSON.parse(got[KEPT_KEY + n + ':meta']) : null;
    if (!meta || meta.gen !== gen) return;
    const text = [];
    for (let i = 0; i < meta.n; i++) text.push(got[KEPT_KEY + n + ':' + i]);
    if (text.every(x => typeof x === 'string')) CACHE_['kept:' + n] = JSON.parse(text.join(''));
  });
  if (Object.keys(newGens).length) cache.putAll(newGens, KEPT_SECONDS);
  time_('kept copies from the cache (' + names.filter(n => CACHE_['kept:' + n]).join(', ') + ')', t);
}

/** Keeps the kept tabs this request read from the Sheet, for the next requests, unless one changed meanwhile. */
function keepRead_() {
  const want = CACHE_ && CACHE_.keep;
  if (!want) return;
  const names = Object.keys(want).filter(n => want[n] && CACHE_['rows:' + n]);
  if (!names.length) return;
  const t = Date.now();
  const cache = CacheService.getScriptCache(), gens = cache.getAll(names.map(n => KEPT_KEY + n + ':gen'));
  const put = {}, kept = [];
  names.filter(n => gens[KEPT_KEY + n + ':gen'] === want[n]).forEach(n => {
    const text = JSON.stringify(packKept_(n, CACHE_['rows:' + n]));
    const count = Math.ceil(text.length / KEPT_CHUNK);
    if (count > keptChunks_(n)) return;
    put[KEPT_KEY + n + ':meta'] = JSON.stringify({ gen: want[n], n: count });
    for (let i = 0; i < count; i++) put[KEPT_KEY + n + ':' + i] = text.slice(i * KEPT_CHUNK, (i + 1) * KEPT_CHUNK);
    kept.push(n);
  });
  if (kept.length) try { cache.putAll(put, KEPT_SECONDS); } catch (e) { /* the cache is full or busy: the Sheet is read next time */ }
  time_('keep for next time (' + kept.join(', ') + ')', t);
}

/** What is kept of a tab: the Parts tab as the parts list with its version and alternative numbers; other tabs whole. */
function packKept_(name, rows) {
  if (name === 'Parts') return {
    rows: rows.map(p => [String(p.Family), String(p.Name), String(p.ExactCodes || ''), String(p.CountsAs || ''), isTrue_(p.SafetyCritical) ? 1 : 0, String(p.Machines || '')]),
    version: partsVersion_(rows), aliases: aliasMap_(rows)
  };
  const head = Object.keys(rows[0] || {});
  return { head: head, rows: rows.map(r => head.map(k => (r[k] instanceof Date ? { d: r[k].getTime() } : r[k]))) };
}

/** Fresh row objects from a kept copy, dates as dates again. */
function unpackKept_(name, kept) {
  if (name === 'Parts') {
    const list = kept.rows.map(r => ({ Family: r[0], Name: r[1], ExactCodes: r[2], CountsAs: r[3], SafetyCritical: r[4] === 1, Machines: r[5] || '' }));
    list.version = kept.version;
    list.aliases = kept.aliases;
    return list;
  }
  return kept.rows.map(r => {
    const o = {};
    kept.head.forEach((k, j) => { const v = r[j]; o[k] = v && typeof v === 'object' ? new Date(v.d) : v; });
    return o;
  });
}

function isTrue_(v) {
  return v === true || /^(true|yes|y|1)$/i.test(String(v).trim());
}

function iso_(v) {
  if (v instanceof Date) return v.toISOString();
  return v ? String(v) : '';
}

function hex_(bytes) {
  return bytes.map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
}

function err_(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------- daily Up Time Kit report

/** Settings tab rows: [Setting, default Value, Notes]. Setup adds any that are missing. */
const SETTINGS_DEFAULTS = [
  ['ReportEmail', '', 'Where the daily Up Time Kit email goes. Blank: the Email of the first active admin on the Users tab.'],
  ['ReportHour', 18, 'Hour (0-23, UK time) the daily email is sent. After changing it, run installDailyReport again.'],
  ['OrderFormUrl', 'https://app.smartsheet.com/b/form/397ec25e0b1c44e3a4b4dcc952edba69', 'Smartsheet parts order form opened by the email buttons.'],
  ['PartsReason', 'UPTIME KIT', 'Parts Reason on the order form. Must match one of the form\'s choices exactly.'],
  ['Urgency', 'Low - Will Wait - But Not Long', 'Urgency on the order form. Must match one of the form\'s choices exactly.'],
  ['SDCallNo', 'Uptime Kit', 'SD CALL No. on the order form.'],
  ['DaysNeeded', 7, 'Date Required Onsite = the day the order button is pressed + this many days.'],
  ['AppUrl', 'https://parts-tracker.github.io/', 'Parts Tracker web address. The order buttons go through its order.html page, which fills in the date.'],
  ['SurplusDays', 60, 'A part that is not in a site\'s Up Time Kit counts as surplus once it has been neither used nor delivered there for this many days.'],
  ['OnItsWayDays', 7, 'A part transferred to a site from a van shows there as On its way until it is booked in, used or counted. After this many days it counts as arrived anyway.'],
  ['RecountDays', 90, 'Engineers are asked to count a site again this many days after its last stock count. Sites never counted, or with stock below zero, are always asked.'],
  ['ArchiveKeepDays', 365, 'archiveMovements keeps this many days of movements in full (at least 1). Older ones go to the archive spreadsheet, replaced by one carried-forward line per part.'],
  ['ArchiveSheet', '', 'The archive spreadsheet. Filled in by archiveMovements the first time it runs.']
];

// Kit parts taken out of a customer's Up Time Kit: fitted by the customer or used by an engineer at the site,
// unless the engineer said it came from somewhere else (ordered for the job, or from their van)
const KIT_USE_TYPES = ['CUSTOMER_FITTED', 'USED'];
const NOT_FROM_KIT = ['Ordered for job', 'Van Kit'];
const kitTake_ = m => KIT_USE_TYPES.indexOf(String(m.row.Type)) >= 0 && m.qty < 0 && NOT_FROM_KIT.indexOf(String(m.row.Source || '')) < 0;

// The order form's part fields are not named consistently (keep in step with web/app.js)
const FORM_PART_FIELDS = [
  ['1 Part No.', '1 Qty', '1 Description'], ['2 Part No.', '2 Qty', '2 Description'], ['3 Part No.', '3 Qty', '3 Description'],
  ['4 Part No.', '4 Qty', '4 Description'], ['5 Part code', '5 qty', '5 Part Description '], ['6 part number', '6 Qty', '6 part description'],
  ['7 part code', '7 qty', '7 part description'], ['8 part code', '8 qty', '8 part description'], ['9 part code', '9 qty', '9 description']
];

function settings_() {
  const out = {};
  SETTINGS_DEFAULTS.forEach(d => { out[d[0]] = d[1]; });
  let rows = [];
  try { rows = kept_('Settings'); } catch (e) { /* tab not set up yet: defaults */ }
  rows.forEach(r => { const k = String(r.Setting || '').trim(); if (k && r.Value !== '' && r.Value !== null) out[k] = r.Value; });
  return out;
}

/**
 * The ReportHour setting as a whole hour 0-23. Accepts 20, "20", "20:00", or a Sheets time cell: Sheets turns "20:00"
 * into a time-of-day date in 1899, whose old London offset can make it read 19:58:45, so round to the nearest hour.
 */
function reportHour_(v) {
  let h;
  if (v instanceof Date) h = Math.round(v.getHours() + v.getMinutes() / 60 + v.getSeconds() / 3600) % 24;
  else h = parseInt(String(v).trim(), 10);
  return isNaN(h) ? 18 : Math.min(23, Math.max(0, h));
}

/** Where the daily email goes. */
function reportEmail_(cfg) {
  const admin = readTable_('Users').find(u => isTrue_(u.Active) && String(u.Role).toLowerCase() === 'admin' && u.Email) || {};
  return String(cfg.ReportEmail || admin.Email || '').trim();
}

/**
 * Kit parts used at customer sites between two times, and what to reorder, grouped by site. A site's kit is the
 * Kits rows for its machines (one kit per machine, No kit machines left out). A part is only reordered once the
 * site holds fewer than its kit, and only up to the kit: order = what the site is short now, but no more than was
 * used in the period (so a shortfall is not ordered again every evening). An open site counted in the period
 * (counted: true) orders its whole shortfall instead: every kit part it holds less of than its kit, up to the kit,
 * so kit found missing is replaced. parts: lines to order; enough: kit parts used where the site still holds its
 * kit. Van stock, parts outside the kit, and uses marked as ordered for the job or from a van are left out.
 */
function kitUsage_(from, to) {
  const sites = {};
  readTable_('Sites').forEach(s => { sites[String(s.SiteID)] = s; });
  const printers = readTable_('Printers');
  const models = {};
  printers.forEach(p => {
    if (noKit_(p)) return;   // e.g. a training machine
    const list = models[String(p.SiteID)] = models[String(p.SiteID)] || [];
    const m = cleanModel_(p.Model);
    if (m && list.indexOf(m) < 0) list.push(m);   // a site with two SC180s lists SC180 once
  });
  const want = kitWanted_(printers);
  const parts = readTable_('Parts');
  const names = partNames_(parts);
  const alias = countsAs_(parts);
  const inPeriod = t => t instanceof Date && t > from && t <= to;   // after the last report, up to now
  const used = {}, stock = {}, counted = {};
  Object.keys(sites).forEach(id => { if (inPeriod(sites[id].LastCount)) counted[id] = true; });
  movementColumns_().forEach(m => {
    if (!sites[m.site] || !want[m.site]) return;
    const t = m.row.Timestamp;
    if (t instanceof Date && t > to) return;   // stock as it was at the end of the period
    const f = alias[m.family] || m.family;   // e.g. the other press roll finger assembly is the kit's one
    const st = stock[m.site] = stock[m.site] || {};
    st[f] = (st[f] || 0) + m.qty;
    if (!inPeriod(t)) return;
    if (String(m.row.Type) === 'COUNT') counted[m.site] = true;
    if (!want[m.site][f] || !kitTake_(m)) return;
    const u = used[m.site] = used[m.site] || {};
    u[f] = (u[f] || 0) - m.qty;
  });
  const ids = Object.keys(want).filter(id => sites[id] && (used[id] || (counted[id] && isTrue_(sites[id].Active))));
  return ids.map(id => {
    const u = used[id] || {}, st = stock[id] || {}, isCount = !!counted[id] && isTrue_(sites[id].Active);
    const parts = [], enough = [];
    Object.keys(isCount ? want[id] : u).sort().forEach(f => {
      const onSite = st[f] || 0, kit = want[id][f], short = Math.max(0, kit - Math.max(0, onSite));
      const line = { family: f, name: names[f] || '', used: u[f] || 0, onSite: onSite, kit: kit, qty: isCount ? short : Math.min(u[f], short) };
      if (line.qty > 0) parts.push(line);
      else if (line.used) enough.push(line);
    });
    return { site: sites[id], models: models[id] || [], counted: isCount, parts: parts, enough: enough };
  }).filter(x => x.parts.length || x.enough.length)
    .sort((a, b) => String(a.site.Name).localeCompare(String(b.site.Name)));
}

/**
 * Order button link for one site's used kit parts (at most 9 lines, the form's limit). Parts go straight to
 * the customer. The link opens the app's order.html, which adds Date Required Onsite (the day the button is
 * pressed + DaysNeeded) and then opens the Smartsheet form with everything else filled in.
 */
function kitOrderUrl_(cfg, site, models, parts) {
  const p = [];
  const add = (k, v) => { if (v !== '' && v != null) p.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v))); };
  add('f', (String(cfg.OrderFormUrl).match(/[0-9a-f]{32}/) || [''])[0]);
  add('days', cfg.DaysNeeded);
  add('Parts Reason', cfg.PartsReason);
  add('Urgency', cfg.Urgency);
  add('Pre 10:30', 'No');
  add('ByBox/Collection', 'No');
  add('SD CALL No.', cfg.SDCallNo);
  add('Notes', 'Uptime Kit Replenishment - ' + site.Name);
  add('Customer Name', site.Name);
  // The form labels this field "Equipment:"; its column name may differ by the colon or a hidden space
  // ("5 Part Description " has one), so send each spelling: names that match no field are ignored
  ['Equipment:', 'Equipment: ', 'Equipment', 'Equipment '].forEach(k => add(k, models.join(', ')));
  add('Post Code', site.Postcode);
  add('Engineer Name Attending', site.Name);
  add('Part Requested By', site.Name);
  parts.slice(0, FORM_PART_FIELDS.length).forEach((l, i) => {
    add(FORM_PART_FIELDS[i][0], l.family);
    add(FORM_PART_FIELDS[i][1], l.qty);
    add(FORM_PART_FIELDS[i][2], l.name);
  });
  if (parts.length > 4) add('Order Additional Parts', 'true');
  const app = String(cfg.AppUrl || 'https://parts-tracker.github.io/');
  return app.replace(/\/?$/, '/') + 'order.html?' + p.join('&');
}

function esc_(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * The email: one block per site with kit parts to reorder and an order button (more than 9 parts: one button per 9),
 * then the kit parts used where the site still holds its kit, so nothing was needed.
 */
function kitReportHtml_(usage, cfg, title) {
  const cell = 'padding:6px 14px';
  const enoughText = l => esc_(l.name || l.family) + ' (used ' + l.used + ', ' + l.onSite + ' on site, kit ' + l.kit + ')';
  let html = '<div style="font-family:Arial,sans-serif;color:#333;max-width:680px">' +
    '<h2 style="color:#01916D;margin:0 0 4px">Up Time Kit replenishment</h2>' +
    '<p style="margin:0 0 16px;color:#666">' + esc_(title) + '. Parts are reordered only when a site holds less than its kit, up to the kit.</p>';
  const heading = text => '<p style="margin:0 0 8px;font-weight:bold;font-size:15px">' + text + '</p>';
  const used = usage.filter(u => u.parts.length && !u.counted), short = usage.filter(u => u.parts.length && u.counted);
  if (used.length && short.length) html += heading('Kit parts used');
  used.concat(short).forEach((u, i) => {
    if (i === used.length && short.length) html += heading('Found short by a stock count') +
      '<p style="margin:-4px 0 8px;font-size:13px;color:#555">These sites were counted: everything they hold less of than their kit is ordered, including parts the count found missing.</p>';
    const s = u.site;
    html += '<div style="border:2px solid #01916D;border-radius:10px;margin:0 0 16px;overflow:hidden">' +
      '<div style="background:#E6F4F0;padding:10px 14px">' +
      '<div style="font-weight:bold;font-size:16px">' + esc_(s.Name) + '</div>' +
      '<div style="font-size:13px;color:#555">' + esc_([s.Address, s.Postcode].filter(Boolean).join(', ')) +
      (u.models.length ? ' &middot; ' + esc_(u.models.join(', ')) : '') + '</div></div>' +
      '<table style="width:100%;border-collapse:collapse;font-size:14px">' +
      '<tr style="text-align:left;color:#666"><th style="' + cell + '">Part</th><th style="' + cell + '">Part number</th><th style="' + cell + '">Used</th>' +
      '<th style="' + cell + '">On site</th><th style="' + cell + '">Kit</th><th style="' + cell + '">Order</th></tr>';
    u.parts.forEach(l => {
      html += '<tr style="border-top:1px solid #eee"><td style="' + cell + '">' + esc_(l.name || 'Unknown part') + '</td>' +
        '<td style="' + cell + ';font-family:monospace">' + esc_(l.family) + '</td>' +
        '<td style="' + cell + '">' + l.used + '</td><td style="' + cell + '">' + l.onSite + '</td><td style="' + cell + '">' + l.kit + '</td>' +
        '<td style="' + cell + ';font-weight:bold;color:#E0356C">' + l.qty + '</td></tr>';
    });
    html += '</table>' + (u.enough.length ? '<p style="margin:0;padding:0 14px;font-size:13px;color:#666">No order needed: ' + u.enough.map(enoughText).join(', ') + '</p>' : '') +
      '<div style="padding:10px 14px">';
    for (let i = 0; i < u.parts.length; i += FORM_PART_FIELDS.length) {
      const chunk = u.parts.slice(i, i + FORM_PART_FIELDS.length);
      const label = u.parts.length > FORM_PART_FIELDS.length ? 'Order parts ' + (i + 1) + '-' + (i + chunk.length) + ' &rarr;' : 'Order replacements &rarr;';
      html += '<a href="' + esc_(kitOrderUrl_(cfg, s, u.models, chunk)) + '" style="display:inline-block;margin:0 8px 6px 0;background:#01916D;color:#fff;text-decoration:none;padding:9px 14px;border-radius:8px;font-weight:bold">' + label + '</a>';
    }
    html += '</div></div>';
  });
  const enoughOnly = usage.filter(u => !u.parts.length && u.enough.length);
  if (enoughOnly.length) {
    html += '<p style="margin:0 0 6px;font-weight:bold">Kit parts used, no order needed (the site still holds its kit)</p><ul style="margin:0 0 16px;padding-left:18px;font-size:13px;color:#555">' +
      enoughOnly.map(u => '<li>' + esc_(u.site.Name) + ': ' + u.enough.map(enoughText).join(', ') + '</li>').join('') + '</ul>';
  }
  return html + '<p style="font-size:12px;color:#888">Sent by Parts Tracker. Check the form before pressing Submit in Smartsheet.</p></div>';
}

/**
 * Sends the kit report for everything used since the last report (first run: the last 24 hours).
 * Run daily by the trigger that installDailyReport sets up. Sends nothing on a day with nothing to reorder.
 */
function sendDailyKitReport() {
  try { settleOnItsWay_(); } catch (e) { console.error('On its way: ' + (e && e.message)); }   // parts posted a week ago
  const props = PropertiesService.getScriptProperties();
  const now = new Date();
  const tz = Session.getScriptTimeZone();
  const last = Number(props.getProperty('kitReportUpTo')) || 0;
  const from = new Date(last || now.getTime() - 86400000);
  const sent = sendKitReport_(from, now, 'Kit parts used ' + Utilities.formatDate(from, tz, 'EEE d MMM HH:mm') + ' to ' + Utilities.formatDate(now, tz, 'EEE d MMM HH:mm'), false);
  props.setProperty('kitReportUpTo', String(now.getTime()));
  return sent;
}

/** Builds and sends one report. Returns how many sites were in it (0: nothing sent unless always is true). */
function sendKitReport_(from, to, title, always, subjectPrefix) {
  const cfg = settings_();
  const email = reportEmail_(cfg);
  if (!email) throw new Error('No email address for the kit report. Fill in ReportEmail on the Settings tab.');
  const usage = kitUsage_(from, to);
  const toOrder = usage.filter(u => u.parts.length).length;   // sites with something to reorder
  if (!toOrder && !always) return 0;
  const tz = Session.getScriptTimeZone();
  const subject = (subjectPrefix || '') + 'Up Time Kit replenishment - ' + Utilities.formatDate(to, tz, 'EEE d MMM yyyy') +
    (toOrder ? ' (' + toOrder + (toOrder === 1 ? ' site)' : ' sites)') : '');
  const html = usage.length ? kitReportHtml_(usage, cfg, title)
    : '<p style="font-family:Arial,sans-serif">No Up Time Kit parts were used. (' + esc_(title) + ')</p>';
  MailApp.sendEmail({ to: email, subject: subject, htmlBody: html, name: 'Parts Tracker' });
  return toOrder;
}
