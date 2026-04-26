#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

const HELP = `
fix-missing-contact.js — repair Area / user-settings / user docs whose
contact_id was set to the leaf-contact creator's person uuid instead of
the leaf contact's _id.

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

HIERARCHY
  --leaf-contact-type <id>   contact_type of the leaf contact
                             (e.g. yha, chw, nurse). Required for
                             dry-run and --apply.
  --area-contact-type <id>   contact_type of the immediate parent area
                             (e.g. health_center, clinic). Required for
                             dry-run and --apply.
  --username-rule <preset>   how to derive the user-settings name from
                             the leaf doc when other matchers fail.
                             Default: first_two_lower
                             Presets:
                               first_two_lower   first two name tokens, joined with _, lowercased
                               first_last_lower  first and last name tokens, joined with _, lowercased
                               full_lower        whole name, whitespace→_, lowercased
                               name_field        leaf.username if present, else first_two_lower

SCOPE
  --leaf-id <id>         process only this single leaf doc (skips Mango scan)
  --yha <id>             deprecated alias for --leaf-id
  --page-size <n>        Mango page size                (default: 200)

CACHE
  --cache-dir <path>     override cache directory
                         (default: <script-dir>/missing-contact-cache)
  --refresh-cache        overwrite existing cache entries instead of refusing
  --trust-status         skip live idempotency check for docs already marked
                         "applied" in status.json (faster bulk re-runs)

  -h, --help             print this help

CACHE LAYOUT
  Each cache record is a folder named after the leaf's _id, so multiple
  leaves sharing one area each get their own slot. On startup, older
  caches keyed by area._id (or with yha-named files) are auto-migrated
  to the current layout.

MULTI-LEAF AREAS
  Bulk mode handles areas with multiple leaves by mapping each leaf to
  its user-settings via three rules in priority order:
    1. user-settings.contact_id == leaf._id         (already correct)
    2. user-settings.contact_id == leaf.meta.created_by_person_uuid
                                                    (single-leaf areas only)
    3. user-settings.name == deriveUsername(leaf, --username-rule)
  When 0 or >1 user-settings match a given leaf (e.g. the leaf was
  renamed after the user account was created), the leaf is recorded
  in <cache-dir>/manual-followup.json for human triage and skipped
  for this run.

  area.contact._id can only point to one leaf, so for multi-leaf areas
  each leaf's fix overwrites area.contact._id in sequence — whichever
  is applied last wins for the area pointer. The per-leaf user-settings
  and user fixes are independent and all stick.

EXIT CODES
  0  success (nothing to do, or all planned work completed)
  1  one or more errors (see summary)
  2  bad CLI usage
`;

const VALID_USERNAME_RULES = new Set([
  'first_two_lower',
  'first_last_lower',
  'full_lower',
  'name_field',
]);

function parseArgs(argv) {
  const args = {
    apply: false,
    status: false,
    refreshCache: false,
    trustStatus: false,
    couchUrl: process.env.COUCH_URL || null,
    medicDb: 'medic',
    usersDb: '_users',
    leafId: null,
    leafContactType: null,
    areaContactType: null,
    usernameRule: 'first_two_lower',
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
      case '--leaf-id': args.leafId = it.next().value; break;
      case '--leaf-contact-type': args.leafContactType = it.next().value; break;
      case '--area-contact-type': args.areaContactType = it.next().value; break;
      case '--username-rule': args.usernameRule = it.next().value; break;
      case '--yha':
      case '--yha-id':
        process.stderr.write('warning: --yha is deprecated; use --leaf-id\n');
        args.leafId = it.next().value;
        break;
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
  if (!VALID_USERNAME_RULES.has(args.usernameRule)) {
    process.stderr.write(
      `unknown --username-rule: ${args.usernameRule}\n` +
      `valid presets: ${[...VALID_USERNAME_RULES].join(', ')}\n`
    );
    process.exit(2);
  }
  // --status only reads the cache; type flags aren't needed there.
  if (!args.status) {
    if (!args.leafContactType) {
      process.stderr.write('--leaf-contact-type is required for dry-run and --apply\n');
      process.exit(2);
    }
    if (!args.areaContactType) {
      process.stderr.write('--area-contact-type is required for dry-run and --apply\n');
      process.exit(2);
    }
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
    const u = new URL(baseUrl);
    if (u.username || u.password) {
      this.authHeader = 'Basic ' + Buffer.from(
        `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`
      ).toString('base64');
      u.username = '';
      u.password = '';
    }
    this.base = u.toString().replace(/\/+$/, '');
  }

  async _req(method, urlPath, body) {
    const url = `${this.base}${urlPath}`;
    const opts = { method, headers: { 'Accept': 'application/json' } };
    if (this.authHeader) opts.headers['Authorization'] = this.authHeader;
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

// Username derivation for matching user-settings to a leaf contact when the
// contact_id-based match is unreliable (multi-leaf areas) or fails entirely
// (renamed leaves). The rule is selectable to match different deployments'
// user-provisioning conventions; default `first_two_lower` matches the
// original CHT setup.
function deriveUsername(leaf, rule) {
  const name = (leaf && typeof leaf.name === 'string') ? leaf.name.trim() : '';
  switch (rule) {
    case 'first_two_lower': {
      const parts = name.split(/\s+/).slice(0, 2);
      return parts.join('_').toLowerCase();
    }
    case 'first_last_lower': {
      const parts = name.split(/\s+/).filter(Boolean);
      if (parts.length === 0) return '';
      if (parts.length === 1) return parts[0].toLowerCase();
      return `${parts[0]}_${parts[parts.length - 1]}`.toLowerCase();
    }
    case 'full_lower': {
      return name.split(/\s+/).filter(Boolean).join('_').toLowerCase();
    }
    case 'name_field': {
      if (leaf && typeof leaf.username === 'string' && leaf.username) {
        return leaf.username;
      }
      const parts = name.split(/\s+/).slice(0, 2);
      return parts.join('_').toLowerCase();
    }
    default:
      throw new Error(`unknown --username-rule: ${rule}`);
  }
}

// ---------------------------------------------------------------------------
// dry-run detection
// ---------------------------------------------------------------------------

// Walk the leaf's parent chain and the area.contact parent chain in lockstep,
// recording the path-style label for any level where _id diverges. Works for
// any hierarchy depth: stops when both chains end. If one chain is shorter,
// the missing side compares undefined to a real _id and the level is flagged.
function detectDiscrepancy(leaf, area) {
  const issues = [];
  let leafNode = leaf;
  let areaNode = area.contact;
  let label = 'contact';
  while (leafNode || areaNode) {
    const leafId = leafNode && leafNode._id;
    const areaId = areaNode && areaNode._id;
    if (leafId !== areaId) issues.push(`${label}._id`);
    leafNode = leafNode && leafNode.parent;
    areaNode = areaNode && areaNode.parent;
    label = `${label}.parent`;
  }
  return issues;
}

function buildAreaAfter(leaf, area) {
  const after = JSON.parse(JSON.stringify(area));
  after.contact = {
    _id: leaf._id,
    parent: JSON.parse(JSON.stringify(leaf.parent || null)),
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

async function findLeavesAtArea(couch, medicDb, areaId, leafContactType) {
  const res = await couch.find(medicDb, {
    selector: {
      contact_type: leafContactType,
      'parent._id': areaId,
    },
    limit: 50,
  });
  return res.docs || [];
}

async function* iterateAllLeaves(couch, medicDb, pageSize, leafContactType) {
  let bookmark = null;
  while (true) {
    const body = {
      selector: { contact_type: leafContactType },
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
// cache layout — folder key is the leaf's _id (older layouts auto-migrate)
// ---------------------------------------------------------------------------

const CACHE_FILES = {
  leaf: 'leaf.json',
  areaBefore: 'area.before.json',
  areaAfter: 'area.after.json',
  usBefore: 'user-settings.before.json',
  usAfter: 'user-settings.after.json',
  userBefore: 'user.before.json',
  userAfter: 'user.after.json',
  summary: 'summary.json',
  status: 'status.json',
};

// Files in older yha-named caches that are renamed to the entries above on
// startup. Driven by migrateCacheLayout below.
const LEGACY_FILE_RENAMES = [
  ['yha.json', 'leaf.json'],
  ['yha_area.before.json', 'area.before.json'],
  ['yha_area.after.json', 'area.after.json'],
];

function recordDir(cacheDir, key) {
  return path.join(cacheDir, key);
}
function recordExists(cacheDir, key) {
  return fs.existsSync(path.join(recordDir(cacheDir, key), CACHE_FILES.summary));
}

function writeRecord(cacheDir, key, payload) {
  const dir = recordDir(cacheDir, key);
  ensureDir(dir);
  writeJson(path.join(dir, CACHE_FILES.leaf), payload.leaf);
  writeJson(path.join(dir, CACHE_FILES.areaBefore), payload.areaBefore);
  writeJson(path.join(dir, CACHE_FILES.areaAfter), payload.areaAfter);
  if (payload.usBefore) writeJson(path.join(dir, CACHE_FILES.usBefore), payload.usBefore);
  if (payload.usAfter) writeJson(path.join(dir, CACHE_FILES.usAfter), payload.usAfter);
  if (payload.userBefore) writeJson(path.join(dir, CACHE_FILES.userBefore), payload.userBefore);
  if (payload.userAfter) writeJson(path.join(dir, CACHE_FILES.userAfter), payload.userAfter);
  writeJson(path.join(dir, CACHE_FILES.summary), payload.summary);
  writeJson(path.join(dir, CACHE_FILES.status), payload.status);
}

function readRecord(cacheDir, key) {
  const dir = recordDir(cacheDir, key);
  // Belt-and-suspenders: migrateCacheLayout renames legacy files on startup,
  // but if a record was written by an older script and no migration ran yet,
  // fall back to the legacy filename.
  const optional = (name, legacyName) => {
    let p = path.join(dir, name);
    if (!fs.existsSync(p) && legacyName) {
      const legacyP = path.join(dir, legacyName);
      if (fs.existsSync(legacyP)) p = legacyP;
    }
    return fs.existsSync(p) ? readJson(p) : null;
  };
  return {
    dir,
    leaf: optional(CACHE_FILES.leaf, 'yha.json'),
    areaBefore: optional(CACHE_FILES.areaBefore, 'yha_area.before.json'),
    areaAfter: optional(CACHE_FILES.areaAfter, 'yha_area.after.json'),
    usBefore: optional(CACHE_FILES.usBefore),
    usAfter: optional(CACHE_FILES.usAfter),
    userBefore: optional(CACHE_FILES.userBefore),
    userAfter: optional(CACHE_FILES.userAfter),
    summary: optional(CACHE_FILES.summary),
    status: optional(CACHE_FILES.status),
  };
}

function writeStatus(cacheDir, key, status) {
  writeJson(path.join(recordDir(cacheDir, key), CACHE_FILES.status), status);
}

function newStatusEntry() {
  return { state: 'pending', applied_rev: null, applied_at: null };
}

// Manual-followup triage file lives at the cache-dir root, not per-leaf, so
// the operator has a single place to scan for cases that need human attention.
const MANUAL_FOLLOWUP_FILE = 'manual-followup.json';

function manualFollowupPath(cacheDir) {
  return path.join(cacheDir, MANUAL_FOLLOWUP_FILE);
}

function readManualFollowup(cacheDir) {
  const p = manualFollowupPath(cacheDir);
  if (!fs.existsSync(p)) return [];
  try {
    const arr = readJson(p);
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function upsertManualFollowup(cacheDir, entry) {
  ensureDir(cacheDir);
  const arr = readManualFollowup(cacheDir);
  const targetId = entry.leaf_id || entry.yha_id;
  const idx = arr.findIndex(e => (e.leaf_id || e.yha_id) === targetId);
  if (idx >= 0) arr[idx] = entry;
  else arr.push(entry);
  writeJson(manualFollowupPath(cacheDir), arr);
}

// Idempotent multi-pass migration. Safe to run on every invocation.
//
//   Pass 1: rename folders keyed by area._id to leaf._id (legacy layout).
//   Pass 2: per-folder, rename yha-named files to leaf/area names,
//           rewrite summary.{yha_id,yha_area_id} to {leaf_id,area_id},
//           and rewrite status.yha_area to status.area.
//   Pass 3: rewrite manual-followup.json entry keys.
function migrateCacheLayout(cacheDir, log) {
  if (!fs.existsSync(cacheDir)) return { migrated: 0, skipped: 0 };

  // Pass 1: folder rename. Reads legacy summary keys intentionally because
  // it runs before the key migration in pass 2.
  const initial = fs.readdirSync(cacheDir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name);
  let migrated = 0;
  let skipped = 0;
  for (const name of initial) {
    const summaryPath = path.join(cacheDir, name, CACHE_FILES.summary);
    if (!fs.existsSync(summaryPath)) continue;
    let summary;
    try { summary = readJson(summaryPath); } catch (_) { continue; }
    const summaryLeafId = summary.leaf_id || summary.yha_id;
    const summaryAreaId = summary.area_id || summary.yha_area_id;
    if (!summaryLeafId) continue;
    if (name === summaryLeafId) continue; // already leaf-keyed
    if (name !== summaryAreaId) continue; // unrecognized layout, leave alone
    const target = path.join(cacheDir, summaryLeafId);
    if (fs.existsSync(target)) {
      log('migrate-skip', { from: name, to: summaryLeafId, reason: 'target already exists' });
      skipped++;
      continue;
    }
    fs.renameSync(path.join(cacheDir, name), target);
    log('migrate', { from: name, to: summaryLeafId });
    migrated++;
  }

  // Pass 2: per-folder file/key rename.
  const folderNames = fs.readdirSync(cacheDir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name);
  for (const name of folderNames) {
    const folder = path.join(cacheDir, name);
    const renamedFiles = [];
    for (const [oldFile, newFile] of LEGACY_FILE_RENAMES) {
      const oldPath = path.join(folder, oldFile);
      const newPath = path.join(folder, newFile);
      if (fs.existsSync(oldPath) && !fs.existsSync(newPath)) {
        fs.renameSync(oldPath, newPath);
        renamedFiles.push(newFile);
      }
    }

    let summaryMutated = false;
    const summaryPath = path.join(folder, CACHE_FILES.summary);
    if (fs.existsSync(summaryPath)) {
      let summary;
      try { summary = readJson(summaryPath); } catch (_) { summary = null; }
      if (summary && typeof summary === 'object') {
        if (summary.yha_id != null) {
          if (summary.leaf_id == null) summary.leaf_id = summary.yha_id;
          delete summary.yha_id;
          summaryMutated = true;
        }
        if (summary.yha_area_id != null) {
          if (summary.area_id == null) summary.area_id = summary.yha_area_id;
          delete summary.yha_area_id;
          summaryMutated = true;
        }
        if (summaryMutated) writeJson(summaryPath, summary);
      }
    }

    let statusMutated = false;
    const statusPath = path.join(folder, CACHE_FILES.status);
    if (fs.existsSync(statusPath)) {
      let status;
      try { status = readJson(statusPath); } catch (_) { status = null; }
      if (status && typeof status === 'object' && status.yha_area != null) {
        if (status.area == null) status.area = status.yha_area;
        delete status.yha_area;
        statusMutated = true;
        writeJson(statusPath, status);
      }
    }

    if (renamedFiles.length || summaryMutated || statusMutated) {
      log('migrate-files', {
        folder: name,
        renamed: renamedFiles,
        summary: summaryMutated,
        status: statusMutated,
      });
    }
  }

  // Pass 3: manual-followup.json entry-key rewrite.
  const manualPath = manualFollowupPath(cacheDir);
  if (fs.existsSync(manualPath)) {
    let arr;
    try { arr = readJson(manualPath); } catch (_) { arr = null; }
    if (Array.isArray(arr)) {
      let mutated = false;
      for (const entry of arr) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.yha_id != null) {
          if (entry.leaf_id == null) entry.leaf_id = entry.yha_id;
          delete entry.yha_id;
          mutated = true;
        }
        if (entry.yha_name != null) {
          if (entry.leaf_name == null) entry.leaf_name = entry.yha_name;
          delete entry.yha_name;
          mutated = true;
        }
        if (entry.yha_area_id != null) {
          if (entry.area_id == null) entry.area_id = entry.yha_area_id;
          delete entry.yha_area_id;
          mutated = true;
        }
      }
      if (mutated) {
        writeJson(manualPath, arr);
        log('migrate-manual-followup', { entries: arr.length });
      }
    }
  }

  return { migrated, skipped };
}

// ---------------------------------------------------------------------------
// dry-run for a single leaf
// ---------------------------------------------------------------------------

async function planForLeaf(couch, args, leaf, knownSiblingCount, log) {
  if (!leaf.parent || !leaf.parent._id) {
    log('skipped', { leaf_id: leaf._id, reason: 'leaf has no parent._id' });
    return { outcome: 'skipped' };
  }
  const areaId = leaf.parent._id;
  const area = await couch.tryGet(args.medicDb, areaId);
  if (!area) {
    log('skipped', { leaf_id: leaf._id, area_id: areaId, reason: 'area not found' });
    return { outcome: 'skipped' };
  }
  if (area.contact_type !== args.areaContactType) {
    log('skipped', {
      leaf_id: leaf._id,
      area_id: areaId,
      reason: `parent contact_type=${area.contact_type} (expected ${args.areaContactType})`,
    });
    return { outcome: 'skipped' };
  }

  // sibling count — needed both as a warning signal and as the gate for the
  // 'corrupt contact_id' matching rule below. Bulk mode pre-computes this;
  // single-leaf mode falls through and we look it up.
  let siblingCount = knownSiblingCount;
  let siblingIds = null;
  if (siblingCount === undefined) {
    const siblings = await findLeavesAtArea(couch, args.medicDb, areaId, args.leafContactType);
    siblingCount = siblings.length;
    siblingIds = siblings.map(d => d._id);
  }
  if (siblingCount > 1) {
    log('warn', {
      area_id: areaId,
      leaf_id: leaf._id,
      msg: `area has ${siblingCount} ${args.leafContactType} leaves — area.contact._id will favor whichever leaf is applied last; per-leaf user-settings/user fixes are independent`,
      ...(siblingIds ? { siblings: siblingIds } : {}),
    });
  }

  const issues = detectDiscrepancy(leaf, area);
  if (issues.length === 0) {
    log('already-correct', { leaf_id: leaf._id, area_id: areaId });
    return { outcome: 'already-correct' };
  }

  const areaAfter = buildAreaAfter(leaf, area);
  const fieldsChanged = ['area.contact', ...issues];

  // user-settings lookup: filter by facility_id, then narrow via three rules
  // in priority order. In multi-leaf areas the corrupt rule is unsafe (the
  // bad contact_id may actually belong to a sibling leaf's creator), so we
  // gate it on siblingCount === 1.
  //   1. exact:   contact_id === leaf._id
  //   2. corrupt: contact_id === leaf.meta.created_by_person_uuid  (single-leaf only)
  //   3. username: name === deriveUsername(leaf, args.usernameRule) (any case)
  const usCandidates = await findUserSettings(couch, args.medicDb, areaId);
  let usBefore = null;
  let usAfter = null;
  let userBefore = null;
  let userAfter = null;
  let userSettingsId = null;

  const expectedCorrupt = (leaf.meta && leaf.meta.created_by_person_uuid) || null;
  const computedUsername = deriveUsername(leaf, args.usernameRule);

  const ruleExact = usCandidates.filter(d => d.contact_id === leaf._id);
  const ruleCorrupt = (siblingCount === 1 && expectedCorrupt)
    ? usCandidates.filter(d => d.contact_id === expectedCorrupt)
    : [];
  const ruleUsername = computedUsername
    ? usCandidates.filter(d => d.name === computedUsername)
    : [];

  const seen = new Set();
  const matched = [];
  for (const d of [...ruleExact, ...ruleCorrupt, ...ruleUsername]) {
    if (seen.has(d._id)) continue;
    seen.add(d._id);
    matched.push(d);
  }

  if (matched.length !== 1) {
    const reason = matched.length === 0
      ? (usCandidates.length === 0
        ? 'no user-settings found for facility_id'
        : 'no user-settings matched by contact_id, creator uuid, or computed username (likely renamed)')
      : `multiple user-settings (${matched.length}) match this leaf — manual review required`;
    const entry = {
      leaf_id: leaf._id,
      leaf_name: leaf.name || null,
      leaf_contact_type: args.leafContactType,
      computed_username: computedUsername || null,
      area_id: areaId,
      siblings_at_area: siblingCount,
      user_settings_candidates: usCandidates.map(d => ({
        _id: d._id,
        name: d.name || null,
        contact_id: d.contact_id || null,
      })),
      matched_ids: matched.map(d => d._id),
      reason,
      detected_at: nowIso(),
    };
    upsertManualFollowup(args.cacheDir, entry);
    log('manual-followup', { leaf_id: leaf._id, area_id: areaId, reason });
    return { outcome: 'manual-followup', leaf_id: leaf._id };
  }

  usBefore = matched[0];
  userSettingsId = usBefore._id;
  if (usBefore.contact_id !== leaf._id) {
    usAfter = JSON.parse(JSON.stringify(usBefore));
    usAfter.contact_id = leaf._id;
    fieldsChanged.push('user-settings.contact_id');
  }

  const userDoc = await couch.tryGet(args.usersDb, userSettingsId);
  if (!userDoc) {
    log('warn', { area_id: areaId, leaf_id: leaf._id, user_id: userSettingsId, msg: 'user doc missing in _users' });
  } else {
    const fids = Array.isArray(userDoc.facility_id) ? userDoc.facility_id : [];
    if (!fids.includes(areaId)) {
      log('warn', { area_id: areaId, leaf_id: leaf._id, user_id: userSettingsId, msg: 'user.facility_id does not contain areaId' });
    }
    userBefore = userDoc;
    if (userDoc.contact_id !== leaf._id) {
      userAfter = JSON.parse(JSON.stringify(userDoc));
      userAfter.contact_id = leaf._id;
      fieldsChanged.push('user.contact_id');
    }
  }

  const cacheKey = leaf._id;

  // existing-cache guard
  if (recordExists(args.cacheDir, cacheKey) && !args.refreshCache) {
    log('cache-exists', { leaf_id: leaf._id, area_id: areaId, msg: 'cache entry exists, refusing to overwrite — pass --refresh-cache' });
    return { outcome: 'cache-exists', leaf_id: leaf._id };
  }

  const status = {
    area: newStatusEntry(),
    'user-settings': usAfter ? newStatusEntry() : { state: 'skipped', reason: usBefore ? 'unchanged' : 'no user-settings doc matched' },
    user: userAfter ? newStatusEntry() : { state: 'skipped', reason: userBefore ? 'unchanged' : 'no user doc' },
  };

  const summary = {
    leaf_id: leaf._id,
    area_id: areaId,
    user_id: userSettingsId,
    fields_changed: fieldsChanged,
    detected_at: nowIso(),
    issues,
    siblings_at_area: siblingCount,
  };

  writeRecord(args.cacheDir, cacheKey, {
    leaf,
    areaBefore: area,
    areaAfter,
    usBefore, usAfter,
    userBefore, userAfter,
    summary, status,
  });

  log('cached', { leaf_id: leaf._id, area_id: areaId, fields: fieldsChanged });
  return { outcome: 'cached', leaf_id: leaf._id };
}

// ---------------------------------------------------------------------------
// apply mode
// ---------------------------------------------------------------------------

async function applyDoc(couch, db, before, after, statusEntry, args) {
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
  const toWrite = JSON.parse(JSON.stringify(after));
  toWrite._rev = live._rev;
  const res = await couch.put(db, toWrite);
  return { state: 'applied', applied_rev: res.rev, applied_at: nowIso() };
}

async function applyRecord(couch, args, key, log) {
  const rec = readRecord(args.cacheDir, key);
  if (!rec.summary || !rec.areaBefore || !rec.areaAfter) {
    log('error', { leaf_id: key, msg: 'incomplete cache entry' });
    return { outcome: 'error' };
  }
  const ctx = { leaf_id: rec.summary.leaf_id, area_id: rec.summary.area_id };
  const status = rec.status || {
    area: newStatusEntry(),
    'user-settings': rec.usAfter ? newStatusEntry() : { state: 'skipped' },
    user: rec.userAfter ? newStatusEntry() : { state: 'skipped' },
  };

  // 1) area
  if (status.area.state === 'pending' || status.area.state === 'stale') {
    try {
      const r = await applyDoc(couch, args.medicDb, rec.areaBefore, rec.areaAfter, status.area, args);
      Object.assign(status.area, r);
      writeStatus(args.cacheDir, key, status);
      if (r.state === 'stale') {
        log('stale', { ...ctx, doc: 'area', reason: r.reason });
        return { outcome: 'stale' };
      }
    } catch (err) {
      log('error', { ...ctx, doc: 'area', err: err.message });
      return { outcome: 'error' };
    }
  }

  // 2) user-settings
  if (rec.usAfter && (status['user-settings'].state === 'pending' || status['user-settings'].state === 'stale')) {
    try {
      const r = await applyDoc(couch, args.medicDb, rec.usBefore, rec.usAfter, status['user-settings'], args);
      Object.assign(status['user-settings'], r);
      writeStatus(args.cacheDir, key, status);
      if (r.state === 'stale') {
        log('stale', { ...ctx, doc: 'user-settings', reason: r.reason });
        return { outcome: 'partial' };
      }
    } catch (err) {
      log('error', { ...ctx, doc: 'user-settings', err: err.message });
      return { outcome: 'partial' };
    }
  }

  // 3) user
  if (rec.userAfter && (status.user.state === 'pending' || status.user.state === 'stale')) {
    try {
      const r = await applyDoc(couch, args.usersDb, rec.userBefore, rec.userAfter, status.user, args);
      Object.assign(status.user, r);
      writeStatus(args.cacheDir, key, status);
      if (r.state === 'stale') {
        log('stale', { ...ctx, doc: 'user', reason: r.reason });
        return { outcome: 'partial' };
      }
    } catch (err) {
      log('error', { ...ctx, doc: 'user', err: err.message });
      return { outcome: 'partial' };
    }
  }

  const states = [status.area.state, status['user-settings'].state, status.user.state];
  const allDone = states.every(s => s === 'applied' || s === 'skipped');
  if (allDone) {
    log('fixed', ctx);
    return { outcome: 'fixed' };
  }
  log('partial', { ...ctx, states });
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
      leaf_id: id,
      area: (s.area && s.area.state) || '?',
      user_settings: (s['user-settings'] && s['user-settings'].state) || '?',
      user: (s.user && s.user.state) || '?',
      area_id: rec.summary && rec.summary.area_id || '?',
      user_id: rec.summary && rec.summary.user_id || '-',
    });
  }
  const cols = ['leaf_id', 'area', 'user_settings', 'user', 'area_id', 'user_id'];
  const widths = {};
  for (const c of cols) {
    widths[c] = Math.max(c.length, ...rows.map(r => String(r[c]).length));
  }
  const fmt = (r) => cols.map(c => String(r[c]).padEnd(widths[c])).join('  ');
  process.stdout.write(fmt(Object.fromEntries(cols.map(c => [c, c]))) + '\n');
  process.stdout.write(cols.map(c => '-'.repeat(widths[c])).join('  ') + '\n');
  for (const r of rows) process.stdout.write(fmt(r) + '\n');

  const tally = { applied: 0, pending: 0, stale: 0, skipped: 0, partial: 0, fixed: 0 };
  for (const r of rows) {
    const states = [r.area, r.user_settings, r.user];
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
  const summary = {
    scanned: 0,
    needs_fix: 0,
    cached: 0,
    already_correct: 0,
    skipped: 0,
    manual_followup: 0,
    cache_exists: 0,
    errors: 0,
  };

  const handle = async (leaf, knownSiblingCount) => {
    summary.scanned++;
    try {
      const r = await planForLeaf(couch, args, leaf, knownSiblingCount, logger.log);
      if (r.outcome === 'cached') { summary.cached++; summary.needs_fix++; }
      else if (r.outcome === 'already-correct') summary.already_correct++;
      else if (r.outcome === 'skipped') summary.skipped++;
      else if (r.outcome === 'manual-followup') summary.manual_followup++;
      else if (r.outcome === 'cache-exists') { summary.cache_exists++; summary.needs_fix++; }
    } catch (err) {
      summary.errors++;
      logger.log('error', { leaf_id: leaf._id, err: err.message });
    }
  };

  if (args.leafId) {
    const leaf = await couch.tryGet(args.medicDb, args.leafId);
    if (!leaf) {
      logger.log('error', { leaf_id: args.leafId, msg: 'leaf doc not found' });
      summary.errors++;
    } else if (leaf.contact_type !== args.leafContactType) {
      logger.log('error', {
        leaf_id: args.leafId,
        msg: `expected contact_type=${args.leafContactType}, got ${leaf.contact_type}`,
      });
      summary.errors++;
    } else {
      // single-leaf mode: planForLeaf looks up siblings itself
      await handle(leaf, undefined);
    }
    return summary;
  }

  // bulk mode: collect all leaves, group by parent area so planForLeaf can be
  // told the sibling count without re-querying per leaf.
  const all = [];
  for await (const leaf of iterateAllLeaves(couch, args.medicDb, args.pageSize, args.leafContactType)) {
    all.push(leaf);
  }
  logger.log('collected', { leaf_count: all.length });

  const byArea = new Map();
  const orphans = [];
  for (const leaf of all) {
    const aid = leaf.parent && leaf.parent._id;
    if (!aid) { orphans.push(leaf); continue; }
    if (!byArea.has(aid)) byArea.set(aid, []);
    byArea.get(aid).push(leaf);
  }

  for (const leaf of orphans) {
    summary.scanned++;
    summary.skipped++;
    logger.log('skipped', { leaf_id: leaf._id, reason: 'leaf has no parent._id' });
  }

  for (const [, group] of byArea) {
    for (const leaf of group) {
      await handle(leaf, group.length);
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
  if (args.leafId) {
    entries = [args.leafId];
  } else {
    entries = fs.readdirSync(args.cacheDir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort();
  }

  for (const key of entries) {
    if (!recordExists(args.cacheDir, key)) {
      logger.log('skipped', { leaf_id: key, reason: 'no cache entry' });
      continue;
    }
    summary.records++;
    const before = readRecord(args.cacheDir, key);
    const beforeStates = before.status ? Object.values(before.status).map(s => s.state) : [];
    const r = await applyRecord(couch, args, key, logger.log);
    const after = readRecord(args.cacheDir, key);
    if (after.status) {
      const newlyApplied = ['area', 'user-settings', 'user'].filter((k, i) => {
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
    // run migration even on --status so the table reflects the new layout
    if (fs.existsSync(args.cacheDir)) {
      const m = migrateCacheLayout(args.cacheDir, () => {});
      if (m.migrated > 0) process.stdout.write(`(migrated ${m.migrated} cache folders to leaf-keyed layout)\n`);
    }
    printStatusTable(args.cacheDir);
    return 0;
  }

  ensureDir(args.cacheDir);
  const logger = makeLogger();

  const m = migrateCacheLayout(args.cacheDir, logger.log);
  if (m.migrated || m.skipped) logger.log('migrate-summary', m);

  const couch = new Couch(args.couchUrl);

  let summary;
  if (args.apply) {
    logger.log('start', { mode: 'apply', cache: args.cacheDir, single_leaf: args.leafId || null });
    summary = await runApply(couch, args, logger);
  } else {
    logger.log('start', { mode: 'dry-run', cache: args.cacheDir, single_leaf: args.leafId || null });
    summary = await runDryRun(couch, args, logger);
  }
  logger.log('summary', summary);
  return summary.errors ? 1 : 0;
}

main().then(code => process.exit(code)).catch(err => {
  process.stderr.write(`fatal: ${err && err.stack || err}\n`);
  process.exit(1);
});
