'use strict';

// OpenCode moved its per-call token accounting out of the on-disk
// `storage/message` tree and into its own SQLite database (opencode.db).
// tokscale still scans the old directory, which no longer exists, so OpenCode
// contributes zero entries even though the agent is actively writing usage —
// on both the Windows host and inside WSL (the desktop app's default server).
//
// The authoritative rows are the assistant messages in `session_message`:
// each carries `data.tokens = { input, output, reasoning, cache: { read, write } }`,
// `data.time.created` and `data.model.id`. Aggregating these per session+model
// reproduces tokscale's own numbers exactly (verified: 2026-11-18 = 20,710,432,
// matching the daily archive).
//
// Read-only supplement. It never writes to, migrates, or otherwise touches
// OpenCode's own data. WSL databases are copied out to a temp dir first because
// SQLite cannot read a live WAL file across the \\wsl$ UNC share.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeClientName } = require('../../usage');
const { resolveSqlite, openDb } = require('../../sqliteReadOnly');
let defaultListDistros = null;
try { defaultListDistros = require('../../wslUsage').listRunningWslDistros; } catch (_) { /* WSL support optional */ }

const CLIENT = 'opencode';
const RELATIVE = path.join('.local', 'share', 'opencode', 'opencode.db');
const MAX_BYTES = 8 * 1024 * 1024 * 1024;
const WSL_MAX_COPY_BYTES = 512 * 1024 * 1024;

function dbPath(home = os.homedir()) {
  return path.join(home, RELATIVE);
}

function localDayStart(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function monthStart(now) {
  const date = new Date(now);
  date.setDate(1);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

// `--since N` counts back N days inclusively, the same way tokscale and the
// Antigravity supplement do.
function windowStart(flags, now) {
  const list = Array.isArray(flags) ? flags : [];
  if (list.includes('--today')) return { from: localDayStart(now), to: Infinity };
  if (list.includes('--month')) return { from: monthStart(now), to: Infinity };
  const sinceIndex = list.indexOf('--since');
  if (sinceIndex >= 0) {
    const days = Number(list[sinceIndex + 1]);
    if (Number.isFinite(days) && days > 0) {
      const from = new Date(now);
      from.setHours(0, 0, 0, 0);
      from.setDate(from.getDate() - (days - 1));
      return { from: from.getTime(), to: Infinity };
    }
  }
  return { from: 0, to: Infinity };
}

function requestsClient(clients) {
  return String(clients || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .some((value) => normalizeClientName(value) === CLIENT);
}

function modelId(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return 'unknown';
  try {
    const parsed = JSON.parse(text);
    const id = parsed && (parsed.id || parsed.model || parsed.modelId);
    return String(id || 'unknown').trim() || 'unknown';
  } catch (_) {
    return text.toLowerCase() || 'unknown';
  }
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function fileStamp(file, statSync) {
  const main = statSync(file);
  if (!main.isFile() || main.size === 0 || main.size > MAX_BYTES) return null;
  let walStamp = '';
  try {
    const wal = statSync(`${file}-wal`);
    walStamp = `${wal.size}:${wal.mtimeMs}`;
  } catch (_) { /* no wal yet */ }
  return `${main.size}:${main.mtimeMs}:${walStamp}`;
}

// Parse rows from a database file that is safe to open directly (host home, or
// a local copy of a WSL database).
function readRows(file, sqlite) {
  let db;
  try {
    db = openDb(file, sqlite);
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_message'").get()
    );
    if (!hasTable) return [];
    const raw = db.prepare(
      `SELECT session_id, type, time_created, data FROM session_message
       WHERE type = 'assistant' AND data LIKE '%tokens%'`
    ).all();
    const rows = [];
    for (const record of raw) {
      let data;
      try { data = JSON.parse(record.data); } catch (_) { continue; }
      const tokens = data && data.tokens;
      if (!tokens) continue;
      const time = data.time || {};
      const at = num(time.completed || time.created || record.time_created);
      if (!at) continue;
      const input = num(tokens.input);
      const output = num(tokens.output);
      const reasoning = num(tokens.reasoning);
      const cache = tokens.cache || {};
      const cacheRead = num(cache.read);
      const cacheWrite = num(cache.write);
      if (input + output + reasoning + cacheRead + cacheWrite <= 0) continue;
      rows.push({
        at,
        sessionId: record.session_id ? String(record.session_id).trim() : '',
        model: modelId(data.model && data.model.id),
        input,
        output,
        cacheRead,
        cacheWrite,
        reasoning,
        cost: num(data.cost)
      });
    }
    return rows;
  } finally {
    if (db) {
      try { db.close(); } catch (_) { /* best effort */ }
    }
  }
}

// Host database: read in place, cached on its own file stamp.
const hostCache = new Map();
function cachedHostRows(home, deps) {
  const sqlite = resolveSqlite(deps);
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') return [];
  const file = dbPath(home);
  const statSync = deps.statSync || fs.statSync;
  let stamp;
  try { stamp = fileStamp(file, statSync); } catch (_) { hostCache.delete(file); return []; }
  if (!stamp) { hostCache.delete(file); return []; }
  const hit = hostCache.get(file);
  if (hit && hit.stamp === stamp) return hit.rows;
  try {
    const rows = readRows(file, sqlite);
    hostCache.set(file, { stamp, rows });
    return rows;
  } catch (_) {
    return [];
  }
}

// WSL databases: copy db + wal + shm to a local temp dir, then read. SQLite
// cannot lock the live WAL over a UNC share, but a local copy is self-consistent.
const wslCache = new Map();
function cachedWslRows(wslHome, deps) {
  const sqlite = resolveSqlite(deps);
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') return [];
  const statSync = deps.statSync || fs.statSync;
  const copyFileSync = deps.copyFileSync || fs.copyFileSync;
  const mkdtempSync = deps.mkdtempSync || fs.mkdtempSync;
  const rmSync = deps.rmSync || fs.rmSync;
  const existsSync = deps.existsSync || fs.existsSync;
  const tmpRoot = deps.tmpdir || os.tmpdir();
  const file = dbPath(wslHome);
  let stamp;
  try {
    stamp = fileStamp(file, statSync);
    if (stamp) {
      try { stamp += `:${statSync(`${file}-shm`).size}`; } catch (_) { /* no shm */ }
    }
  } catch (_) { stamp = null; }
  if (!stamp) { wslCache.delete(file); return []; }
  const hit = wslCache.get(file);
  if (hit && hit.stamp === stamp) return hit.rows;

  let work = null;
  try {
    // Guard against pathological sizes before copying anything.
    const mainSize = statSync(file).size;
    let walSize = 0;
    try { walSize = statSync(`${file}-wal`).size; } catch (_) { /* no wal */ }
    if (mainSize + walSize > WSL_MAX_COPY_BYTES) return [];
    work = mkdtempSync(path.join(tmpRoot, 'tm-oc-wsl-'));
    const localFile = path.join(work, 'opencode.db');
    for (const suffix of ['', '-wal', '-shm']) {
      try { copyFileSync(`${file}${suffix}`, `${localFile}${suffix}`); } catch (_) { /* optional suffixes */ }
    }
    if (!existsSync(localFile)) return [];
    const rows = readRows(localFile, sqlite);
    wslCache.set(file, { stamp, rows });
    return rows;
  } catch (_) {
    return [];
  } finally {
    if (work) {
      try { rmSync(work, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    }
  }
}

// Default WSL home discovery. Injected so tests (and sandboxed shells where
// reg.exe is blocked) can supply a fixed list. Mirrors wslUsage.js: enumerate
// running distros, then \\wsl$\<distro>\home\<user>.
function defaultWslHomes(deps = {}) {
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const existsSync = deps.existsSync || fs.existsSync;
  const listDistros = deps.listRunningWslDistros;
  if (typeof listDistros !== 'function') return [];
  let distros;
  try { distros = listDistros(); } catch (_) { return []; }
  const homes = [];
  for (const distro of distros || []) {
    const homeRoot = `\\\\wsl$\\${distro}\\home`;
    try {
      for (const user of readdirSync(homeRoot)) {
        const home = path.join(homeRoot, String(user));
        if (existsSync(dbPath(home))) homes.push(home);
      }
    } catch (_) { /* distro has no readable /home */ }
    const rootHome = `\\\\wsl$\\${distro}\\root`;
    if (existsSync(dbPath(rootHome))) homes.push(rootHome);
  }
  return homes;
}

function isoFromMs(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

function entriesForWindow(rows, { from, to }) {
  const buckets = new Map();
  for (const row of rows) {
    if (row.at < from || row.at >= to) continue;
    const key = `${row.sessionId}\u0000${row.model.toLowerCase()}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        client: CLIENT,
        provider: 'opencode',
        model: row.model.toLowerCase(),
        ...(row.sessionId ? { sessionId: row.sessionId } : {}),
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        messageCount: 0,
        cost: 0,
        firstAt: row.at,
        lastAt: row.at
      };
      buckets.set(key, bucket);
    }
    bucket.input += row.input;
    bucket.output += row.output;
    bucket.cacheRead += row.cacheRead;
    bucket.cacheWrite += row.cacheWrite;
    bucket.reasoning += row.reasoning;
    bucket.cost += row.cost;
    bucket.messageCount += 1;
    if (row.at < bucket.firstAt) bucket.firstAt = row.at;
    if (row.at > bucket.lastAt) bucket.lastAt = row.at;
  }
  return [...buckets.values()].map(({ firstAt, lastAt, ...entry }) => ({
    ...entry,
    startedAt: isoFromMs(firstAt),
    lastUsedAt: isoFromMs(lastAt),
    unpricedTokens: entry.input + entry.output + entry.cacheRead + entry.cacheWrite + entry.reasoning
  }));
}

function opencodeEntries(options = {}) {
  const {
    flags, clients, now = Date.now(), home,
    wslHomes: wslHomesOption,
    listRunningWslDistros,
    sqlite, statSync, copyFileSync, mkdtempSync, rmSync, readdirSync, existsSync, tmpdir
  } = options;
  if (!requestsClient(clients)) return [];
  const deps = { sqlite, statSync, copyFileSync, mkdtempSync, rmSync, readdirSync, existsSync, tmpdir };
  // Copy the cached host array before appending WSL rows. Pushing into the
  // cached array itself would mutate the cache and duplicate WSL usage on
  // every subsequent scan, inflating month/allTime over a long-running app.
  let rows = [...cachedHostRows(home, deps)];
  const wslHomes = typeof wslHomesOption === 'function'
    ? wslHomesOption(deps)
    : Array.isArray(wslHomesOption)
      ? wslHomesOption
      : defaultWslHomes({
          ...deps,
          listRunningWslDistros: listRunningWslDistros || defaultListDistros
        });
  for (const wslHome of wslHomes || []) {
    for (const row of cachedWslRows(wslHome, deps)) rows.push(row);
  }
  rows = rows.filter((row) => row.at <= now);
  if (rows.length === 0) return [];
  return entriesForWindow(rows, windowStart(flags, now));
}

// tokscale's own answer for a session wins when it has one: both sources
// describe the same session's usage. Only sessions the scan could not see are
// filled from the database.
function mergeOpenCodeEntries(result, options = {}) {
  if (!result || !Array.isArray(result.entries)) return result;
  // A `--home` scan reads another machine's files; this supplement already
  // reads the Windows host and all running WSL homes directly, so adding it to
  // a --home result would double-count.
  if (Array.isArray(options.flags) && options.flags.includes('--home')) return result;
  const nativeSessions = new Set();
  let nativeHasClient = false;
  for (const entry of result.entries) {
    if (normalizeClientName(entry?.client) !== CLIENT) continue;
    nativeHasClient = true;
    const sessionId = String(entry?.sessionId || '').trim();
    if (sessionId) nativeSessions.add(sessionId);
  }
  let extra;
  try {
    extra = opencodeEntries(options);
  } catch (_) {
    return result;
  }
  if (nativeHasClient) {
    if (nativeSessions.size === 0) return result;
    extra = extra.filter((entry) => entry.sessionId && !nativeSessions.has(entry.sessionId));
  }
  if (extra.length === 0) return result;
  return { ...result, entries: [...result.entries, ...extra] };
}

module.exports = {
  opencodeEntries,
  mergeOpenCodeEntries,
  dbPath,
  windowStart,
  defaultWslHomes
};
