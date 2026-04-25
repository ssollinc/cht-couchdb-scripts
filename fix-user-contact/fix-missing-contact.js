#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

const HELP = `
fix-missing-contact.js — repair YHA Area / user-settings / user docs whose
contact_id was set to the YHA creator's person uuid instead of the YHA's _id.

USAGE
  node fix-missing-contact.js [options]

MODES
  (default)              dry-run: detect, write planned changes to cache dir
  --apply                read cache and write *.after.json docs back to CouchDB
  --status               print per-record status table from the cache and exit

CONNECTION
  --couch-url <url>      CouchDB base URL (e.g. http://user:pass@localhost:5984)
                         falls back to env COUCH_URL
  --medic-db <name>      medic database name           (default: medic)
  --users-db <name>      users database name           (default: _users)

SCOPE
  --yha <id>             process only this single YHA _id (skips Mango scan)
  --page-size <n>        Mango page size                (default: 200)

CACHE
  --cache-dir <path>     override cache directory
                         (default: <script-dir>/missing-contact-cache)
  --refresh-cache        overwrite existing cache entries instead of refusing
  --trust-status         skip live idempotency check for docs already marked
                         "applied" in status.json (faster bulk re-runs)

  -h, --help             print this help

EXIT CODES
  0  success (nothing to do, or all planned work completed)
  1  one or more errors (see summary)
  2  bad CLI usage
`;

function parseArgs(argv) {
  const args = {
    apply: false,
    status: false,
    refreshCache: false,
    trustStatus: false,
    couchUrl: process.env.COUCH_URL || null,
    medicDb: 'medic',
    usersDb: '_users',
    yha: null,
    pageSize: 200,
    cacheDir: null,
  };
  const it = argv[Symbol.iterator]();
  for (const tok of it) {
    switch (tok) {
      case '-h':
      case '--help':
        process.stdout.write(HELP);
        process.exit(0);
        break;
      case '--apply': args.apply = true; break;
      case '--status': args.status = true; break;
      case '--refresh-cache': args.refreshCache = true; break;
      case '--trust-status': args.trustStatus = true; break;
      case '--couch-url': args.couchUrl = it.next().value; break;
      case '--medic-db': args.medicDb = it.next().value; break;
      case '--users-db': args.usersDb = it.next().value; break;
      case '--yha':
      case '--yha-id': args.yha = it.next().value; break;
      case '--page-size': args.pageSize = parseInt(it.next().value, 10); break;
      case '--cache-dir': args.cacheDir = it.next().value; break;
      default:
        process.stderr.write(`unknown arg: ${tok}\n${HELP}`);
        process.exit(2);
    }
  }
  if (args.apply && args.status) {
    process.stderr.write('--apply and --status are mutually exclusive\n');
    process.exit(2);
  }
  if (!args.cacheDir) {
    args.cacheDir = path.join(__dirname, 'missing-contact-cache');
  }
  return args;
}

// ---------------------------------------------------------------------------
// CouchDB client (uses global fetch — Node 18+)
// ---------------------------------------------------------------------------

class Couch {
  constructor(baseUrl) {
    if (!baseUrl) throw new Error('--couch-url (or env COUCH_URL) is required');
    this.base = baseUrl.replace(/\/+$/, '');
  }

  async _req(method, urlPath, body) {
    const url = `${this.base}${urlPath}`;
    const opts = { method, headers: { 'Accept': 'application/json' } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : null; } catch (_) { json = text; }
    if (!res.ok) {
      const err = new Error(`${method} ${urlPath} -> ${res.status}: ${typeof json === 'string' ? json : JSON.stringify(json)}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  get(db, id) {
    return this._req('GET', `/${encodeURIComponent(db)}/${encodeURIComponent(id)}`);
  }

  tryGet(db, id) {
    return this.get(db, id).catch(err => {
      if (err.status === 404) return null;
      throw err;
    });
  }

  put(db, doc) {
    if (!doc._id) throw new Error('put requires _id');
    return this._req('PUT', `/${encodeURIComponent(db)}/${encodeURIComponent(doc._id)}`, doc);
  }

  find(db, body) {
    return this._req('POST', `/${encodeURIComponent(db)}/_find`, body);
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function deepEqualIgnoringRev(a, b) {
  return JSON.stringify(stripRev(a)) === JSON.stringify(stripRev(b));
}
function stripRev(o) {
  if (Array.isArray(o)) return o.map(stripRev);
  if (o && typeof o === 'object') {
    const out = {};
    for (const k of Object.keys(o).sort()) {
      if (k === '_rev') continue;
      out[k] = stripRev(o[k]);
    }
    return out;
  }
  return o;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function nowIso() { return new Date().toISOString(); }

// ---------------------------------------------------------------------------
// dry-run detection
// ---------------------------------------------------------------------------

function detectDiscrepancy(yha, area) {
  const c = area.contact || {};
  const cp = c.parent || {};
  const cpp = cp.parent || {};
  const yp = yha.parent || {};
  const ypp = yp.parent || {};
  const issues = [];
  if (c._id !== yha._id) issues.push('contact._id');
  if (cp._id !== yp._id) issues.push('contact.parent._id');
  if (cpp._id !== ypp._id) issues.push('contact.parent.parent._id');
  return issues;
}

function buildAreaAfter(yha, area) {
  const after = JSON.parse(JSON.stringify(area));
  after.contact = {
    _id: yha._id,
    parent: JSON.parse(JSON.stringify(yha.parent || null)),
  };
  return after;
}

async function findUserSettings(couch, medicDb, areaId) {
  const res = await couch.find(medicDb, {
    selector: {
      type: 'user-settings',
      facility_id: { $elemMatch: { $eq: areaId } },
    },
    limit: 10,
  });
  return res.docs || [];
}

async function* iterateAllYhas(couch, medicDb, pageSize) {
  let bookmark = null;
  while (true) {
    const body = {
      selector: { contact_type: 'yha' },
      limit: pageSize,
    };
    if (bookmark) body.bookmark = bookmark;
    const res = await couch.find(medicDb, body);
    const docs = res.docs || [];
    for (const d of docs) yield d;
    if (docs.length < pageSize) return;
    if (!res.bookmark || res.bookmark === bookmark) return;
    bookmark = res.bookmark;
  }
}

// ---------------------------------------------------------------------------
// cache layout
// ---------------------------------------------------------------------------

const CACHE_FILES = {
  yha: 'yha.json',
  areaBefore: 'yha_area.before.json',
  areaAfter: 'yha_area.after.json',
  usBefore: 'user-settings.before.json',
  usAfter: 'user-settings.after.json',
  userBefore: 'user.before.json',
  userAfter: 'user.after.json',
  summary: 'summary.json',
  status: 'status.json',
};

function recordDir(cacheDir, areaId) {
  return path.join(cacheDir, areaId);
}
function recordExists(cacheDir, areaId) {
  return fs.existsSync(path.join(recordDir(cacheDir, areaId), CACHE_FILES.summary));
}

function writeRecord(cacheDir, areaId, payload) {
  const dir = recordDir(cacheDir, areaId);
  ensureDir(dir);
  writeJson(path.join(dir, CACHE_FILES.yha), payload.yha);
  writeJson(path.join(dir, CACHE_FILES.areaBefore), payload.areaBefore);
  writeJson(path.join(dir, CACHE_FILES.areaAfter), payload.areaAfter);
  if (payload.usBefore) writeJson(path.join(dir, CACHE_FILES.usBefore), payload.usBefore);
  if (payload.usAfter) writeJson(path.join(dir, CACHE_FILES.usAfter), payload.usAfter);
  if (payload.userBefore) writeJson(path.join(dir, CACHE_FILES.userBefore), payload.userBefore);
  if (payload.userAfter) writeJson(path.join(dir, CACHE_FILES.userAfter), payload.userAfter);
  writeJson(path.join(dir, CACHE_FILES.summary), payload.summary);
  writeJson(path.join(dir, CACHE_FILES.status), payload.status);
}

function readRecord(cacheDir, areaId) {
  const dir = recordDir(cacheDir, areaId);
  const optional = (name) => {
    const p = path.join(dir, name);
    return fs.existsSync(p) ? readJson(p) : null;
  };
  return {
    dir,
    yha: optional(CACHE_FILES.yha),
    areaBefore: optional(CACHE_FILES.areaBefore),
    areaAfter: optional(CACHE_FILES.areaAfter),
    usBefore: optional(CACHE_FILES.usBefore),
    usAfter: optional(CACHE_FILES.usAfter),
    userBefore: optional(CACHE_FILES.userBefore),
    userAfter: optional(CACHE_FILES.userAfter),
    summary: optional(CACHE_FILES.summary),
    status: optional(CACHE_FILES.status),
  };
}

function writeStatus(cacheDir, areaId, status) {
  writeJson(path.join(recordDir(cacheDir, areaId), CACHE_FILES.status), status);
}

function newStatusEntry() {
  return { state: 'pending', applied_rev: null, applied_at: null };
}

// ---------------------------------------------------------------------------
// dry-run for a single YHA
// ---------------------------------------------------------------------------

async function planForYha(couch, args, yha, log) {
  if (!yha.parent || !yha.parent._id) {
    log('skipped', { yha_id: yha._id, reason: 'yha has no parent._id' });
    return { outcome: 'skipped' };
  }
  const areaId = yha.parent._id;
  const area = await couch.tryGet(args.medicDb, areaId);
  if (!area) {
    log('skipped', { yha_id: yha._id, area_id: areaId, reason: 'yha_area not found' });
    return { outcome: 'skipped' };
  }
  if (area.type !== 'health_center') {
    log('skipped', { yha_id: yha._id, area_id: areaId, reason: `parent type=${area.type}` });
    return { outcome: 'skipped' };
  }

  const issues = detectDiscrepancy(yha, area);
  if (issues.length === 0) {
    log('already-correct', { yha_id: yha._id, area_id: areaId });
    return { outcome: 'already-correct' };
  }

  const areaAfter = buildAreaAfter(yha, area);
  const fieldsChanged = ['yha_area.contact', ...issues];

  const usDocs = await findUserSettings(couch, args.medicDb, areaId);
  let usBefore = null;
  let usAfter = null;
  let userBefore = null;
  let userAfter = null;
  let userSettingsId = null;

  if (usDocs.length === 0) {
    log('warn', { area_id: areaId, msg: 'no user-settings found for facility_id' });
  } else if (usDocs.length > 1) {
    log('warn', { area_id: areaId, msg: `multiple user-settings (${usDocs.length}) — taking none, manual review required`, ids: usDocs.map(d => d._id) });
  } else {
    usBefore = usDocs[0];
    userSettingsId = usBefore._id;
    if (usBefore.contact_id !== yha._id) {
      usAfter = JSON.parse(JSON.stringify(usBefore));
      usAfter.contact_id = yha._id;
      fieldsChanged.push('user-settings.contact_id');
    }

    const userDoc = await couch.tryGet(args.usersDb, userSettingsId);
    if (!userDoc) {
      log('warn', { area_id: areaId, user_id: userSettingsId, msg: 'user doc missing in _users' });
    } else {
      const fids = Array.isArray(userDoc.facility_id) ? userDoc.facility_id : [];
      if (!fids.includes(areaId)) {
        log('warn', { area_id: areaId, user_id: userSettingsId, msg: 'user.facility_id does not contain areaId' });
      }
      userBefore = userDoc;
      if (userDoc.contact_id !== yha._id) {
        userAfter = JSON.parse(JSON.stringify(userDoc));
        userAfter.contact_id = yha._id;
        fieldsChanged.push('user.contact_id');
      }
    }
  }

  // existing-cache guard
  if (recordExists(args.cacheDir, areaId) && !args.refreshCache) {
    log('cache-exists', { area_id: areaId, msg: 'cache entry exists, refusing to overwrite — pass --refresh-cache' });
    return { outcome: 'cache-exists', area_id: areaId };
  }

  const status = {
    yha_area: newStatusEntry(),
    'user-settings': usAfter ? newStatusEntry() : { state: 'skipped', reason: usBefore ? 'unchanged' : 'no user-settings doc' },
    user: userAfter ? newStatusEntry() : { state: 'skipped', reason: userBefore ? 'unchanged' : 'no user doc' },
  };

  const summary = {
    yha_id: yha._id,
    yha_area_id: areaId,
    user_id: userSettingsId,
    fields_changed: fieldsChanged,
    detected_at: nowIso(),
    issues,
  };

  writeRecord(args.cacheDir, areaId, {
    yha,
    areaBefore: area,
    areaAfter,
    usBefore, usAfter,
    userBefore, userAfter,
    summary, status,
  });

  log('cached', { yha_id: yha._id, area_id: areaId, fields: fieldsChanged });
  return { outcome: 'cached', area_id: areaId };
}

// ---------------------------------------------------------------------------
// apply mode
// ---------------------------------------------------------------------------

async function applyDoc(couch, db, before, after, statusEntry, args) {
  // Already applied (idempotent skip)
  if (args.trustStatus && statusEntry.state === 'applied') {
    return { state: 'applied', skipped: true };
  }
  const live = await couch.tryGet(db, after._id);
  if (live && deepEqualIgnoringRev(live, after)) {
    return { state: 'applied', applied_rev: live._rev, applied_at: nowIso(), idempotent: true };
  }
  if (!live) {
    return { state: 'stale', reason: 'live doc not found' };
  }
  if (live._rev !== before._rev) {
    return { state: 'stale', reason: `live _rev ${live._rev} != cached before _rev ${before._rev}` };
  }
  // Safe to apply
  const toWrite = JSON.parse(JSON.stringify(after));
  toWrite._rev = live._rev;
  const res = await couch.put(db, toWrite);
  return { state: 'applied', applied_rev: res.rev, applied_at: nowIso() };
}

async function applyRecord(couch, args, areaId, log) {
  const rec = readRecord(args.cacheDir, areaId);
  if (!rec.summary || !rec.areaBefore || !rec.areaAfter) {
    log('error', { area_id: areaId, msg: 'incomplete cache entry' });
    return { outcome: 'error' };
  }
  const status = rec.status || {
    yha_area: newStatusEntry(),
    'user-settings': rec.usAfter ? newStatusEntry() : { state: 'skipped' },
    user: rec.userAfter ? newStatusEntry() : { state: 'skipped' },
  };

  // 1) yha_area
  if (status.yha_area.state === 'pending' || status.yha_area.state === 'stale') {
    try {
      const r = await applyDoc(couch, args.medicDb, rec.areaBefore, rec.areaAfter, status.yha_area, args);
      Object.assign(status.yha_area, r);
      writeStatus(args.cacheDir, areaId, status);
      if (r.state === 'stale') {
        log('stale', { area_id: areaId, doc: 'yha_area', reason: r.reason });
        return { outcome: 'stale' };
      }
    } catch (err) {
      log('error', { area_id: areaId, doc: 'yha_area', err: err.message });
      return { outcome: 'error' };
    }
  }

  // 2) user-settings
  if (rec.usAfter && (status['user-settings'].state === 'pending' || status['user-settings'].state === 'stale')) {
    try {
      const r = await applyDoc(couch, args.medicDb, rec.usBefore, rec.usAfter, status['user-settings'], args);
      Object.assign(status['user-settings'], r);
      writeStatus(args.cacheDir, areaId, status);
      if (r.state === 'stale') {
        log('stale', { area_id: areaId, doc: 'user-settings', reason: r.reason });
        return { outcome: 'partial' };
      }
    } catch (err) {
      log('error', { area_id: areaId, doc: 'user-settings', err: err.message });
      return { outcome: 'partial' };
    }
  }

  // 3) user
  if (rec.userAfter && (status.user.state === 'pending' || status.user.state === 'stale')) {
    try {
      const r = await applyDoc(couch, args.usersDb, rec.userBefore, rec.userAfter, status.user, args);
      Object.assign(status.user, r);
      writeStatus(args.cacheDir, areaId, status);
      if (r.state === 'stale') {
        log('stale', { area_id: areaId, doc: 'user', reason: r.reason });
        return { outcome: 'partial' };
      }
    } catch (err) {
      log('error', { area_id: areaId, doc: 'user', err: err.message });
      return { outcome: 'partial' };
    }
  }

  // determine record outcome
  const states = [status.yha_area.state, status['user-settings'].state, status.user.state];
  const allDone = states.every(s => s === 'applied' || s === 'skipped');
  if (allDone) {
    log('fixed', { area_id: areaId });
    return { outcome: 'fixed' };
  }
  log('partial', { area_id: areaId, states });
  return { outcome: 'partial' };
}

// ---------------------------------------------------------------------------
// status command
// ---------------------------------------------------------------------------

function printStatusTable(cacheDir) {
  if (!fs.existsSync(cacheDir)) {
    process.stdout.write(`(no cache directory at ${cacheDir})\n`);
    return;
  }
  const entries = fs.readdirSync(cacheDir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort();
  if (entries.length === 0) {
    process.stdout.write(`(cache directory is empty: ${cacheDir})\n`);
    return;
  }
  const rows = [];
  for (const id of entries) {
    const rec = readRecord(cacheDir, id);
    const s = rec.status || {};
    rows.push({
      yha_area_id: id,
      yha_area: (s.yha_area && s.yha_area.state) || '?',
      user_settings: (s['user-settings'] && s['user-settings'].state) || '?',
      user: (s.user && s.user.state) || '?',
      yha_id: rec.summary && rec.summary.yha_id || '?',
      user_id: rec.summary && rec.summary.user_id || '-',
    });
  }
  const cols = ['yha_area_id', 'yha_area', 'user_settings', 'user', 'user_id', 'yha_id'];
  const widths = {};
  for (const c of cols) {
    widths[c] = Math.max(c.length, ...rows.map(r => String(r[c]).length));
  }
  const fmt = (r) => cols.map(c => String(r[c]).padEnd(widths[c])).join('  ');
  process.stdout.write(fmt(Object.fromEntries(cols.map(c => [c, c]))) + '\n');
  process.stdout.write(cols.map(c => '-'.repeat(widths[c])).join('  ') + '\n');
  for (const r of rows) process.stdout.write(fmt(r) + '\n');

  // tally
  const tally = { applied: 0, pending: 0, stale: 0, skipped: 0, partial: 0, fixed: 0 };
  for (const r of rows) {
    const states = [r.yha_area, r.user_settings, r.user];
    const allDone = states.every(s => s === 'applied' || s === 'skipped');
    const anyApplied = states.some(s => s === 'applied');
    const anyStale = states.some(s => s === 'stale');
    if (allDone) tally.fixed++;
    else if (anyStale) tally.stale++;
    else if (anyApplied) tally.partial++;
    else tally.pending++;
  }
  process.stdout.write(`\nrecords: ${rows.length}  fixed: ${tally.fixed}  partial: ${tally.partial}  stale: ${tally.stale}  pending: ${tally.pending}\n`);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function makeLogger() {
  const counts = {};
  return {
    log(kind, payload) {
      counts[kind] = (counts[kind] || 0) + 1;
      const ts = nowIso();
      process.stdout.write(`[${ts}] ${kind} ${JSON.stringify(payload || {})}\n`);
    },
    counts,
  };
}

async function runDryRun(couch, args, logger) {
  let scanned = 0;
  const summary = { scanned: 0, needs_fix: 0, cached: 0, already_correct: 0, skipped: 0, cache_exists: 0, errors: 0 };

  const handle = async (yha) => {
    scanned++;
    summary.scanned = scanned;
    try {
      const r = await planForYha(couch, args, yha, logger.log);
      if (r.outcome === 'cached') { summary.cached++; summary.needs_fix++; }
      else if (r.outcome === 'already-correct') summary.already_correct++;
      else if (r.outcome === 'skipped') summary.skipped++;
      else if (r.outcome === 'cache-exists') { summary.cache_exists++; summary.needs_fix++; }
    } catch (err) {
      summary.errors++;
      logger.log('error', { yha_id: yha._id, err: err.message });
    }
  };

  if (args.yha) {
    const yha = await couch.tryGet(args.medicDb, args.yha);
    if (!yha) {
      logger.log('error', { yha_id: args.yha, msg: 'YHA doc not found' });
      summary.errors++;
    } else if (yha.contact_type !== 'yha') {
      logger.log('error', { yha_id: args.yha, msg: `expected contact_type=yha, got ${yha.contact_type}` });
      summary.errors++;
    } else {
      await handle(yha);
    }
  } else {
    for await (const yha of iterateAllYhas(couch, args.medicDb, args.pageSize)) {
      await handle(yha);
    }
  }
  return summary;
}

async function runApply(couch, args, logger) {
  const summary = { records: 0, fixed: 0, partial: 0, stale: 0, errors: 0, applied_docs: 0 };
  if (!fs.existsSync(args.cacheDir)) {
    logger.log('error', { msg: `cache directory missing: ${args.cacheDir}` });
    summary.errors++;
    return summary;
  }

  let entries;
  if (args.yha) {
    // resolve YHA -> areaId via the YHA itself, then look in cache
    const yha = await couch.tryGet(args.medicDb, args.yha);
    if (!yha || !yha.parent || !yha.parent._id) {
      logger.log('error', { yha_id: args.yha, msg: 'cannot resolve area for single-yha apply' });
      summary.errors++;
      return summary;
    }
    entries = [yha.parent._id];
  } else {
    entries = fs.readdirSync(args.cacheDir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort();
  }

  for (const areaId of entries) {
    if (!recordExists(args.cacheDir, areaId)) {
      logger.log('skipped', { area_id: areaId, reason: 'no cache entry' });
      continue;
    }
    summary.records++;
    const before = readRecord(args.cacheDir, areaId);
    const beforeStates = before.status ? Object.values(before.status).map(s => s.state) : [];
    const r = await applyRecord(couch, args, areaId, logger.log);
    const after = readRecord(args.cacheDir, areaId);
    if (after.status) {
      const newlyApplied = ['yha_area', 'user-settings', 'user'].filter((k, i) => {
        const post = after.status[k] && after.status[k].state;
        const pre = beforeStates[i];
        return post === 'applied' && pre !== 'applied';
      });
      summary.applied_docs += newlyApplied.length;
    }
    if (r.outcome === 'fixed') summary.fixed++;
    else if (r.outcome === 'partial') summary.partial++;
    else if (r.outcome === 'stale') summary.stale++;
    else if (r.outcome === 'error') summary.errors++;
  }
  return summary;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.status) {
    printStatusTable(args.cacheDir);
    return 0;
  }

  ensureDir(args.cacheDir);
  const logger = makeLogger();
  const couch = new Couch(args.couchUrl);

  let summary;
  if (args.apply) {
    logger.log('start', { mode: 'apply', cache: args.cacheDir, single_yha: args.yha || null });
    summary = await runApply(couch, args, logger);
  } else {
    logger.log('start', { mode: 'dry-run', cache: args.cacheDir, single_yha: args.yha || null });
    summary = await runDryRun(couch, args, logger);
  }
  logger.log('summary', summary);
  return summary.errors ? 1 : 0;
}

main().then(code => process.exit(code)).catch(err => {
  process.stderr.write(`fatal: ${err && err.stack || err}\n`);
  process.exit(1);
});
