'use strict';

// OpenCode moved its per-call token accounting out of the on-disk
// `storage/message` tree and into its own SQLite database
// (`~/.local/share/opencode/opencode.db`). tokscale still scans the old
// directory, which no longer exists, so OpenCode contributes zero entries even
// though the agent is actively writing usage.
//
// The authoritative rows are the assistant messages in `session_message`:
// each carries `data.tokens = { input, output, reasoning, cache: { read, write } }`,
// `data.time.created` and `data.model.id`. Aggregating these per session+model
// reproduces tokscale's own numbers exactly (verified against the daily
// archive: 2026-11-18 = 20,710,432 tokens).
//
// This is a read-only supplement, mirroring providers/antigravity/localUsage.js.
// It never writes to, migrates, or otherwise touches OpenCode's own data.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeClientName } = require('../../usage');
const { resolveSqlite, openDb } = require('../../sqliteReadOnly');

const CLIENT = 'opencode';
const RELATIVE = path.join('.local', 'share', 'opencode', 'opencode.db');
const MAX_BYTES = 8 * 1024 * 1024 * 1024;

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

// Three period scans and every watch tick ask for the same rows. Key the cache
// on the db + wal stamps so a freshly written WAL is picked up while an idle
// multi-gigabyte database is not re-parsed every few seconds.
let rowCache = null;

function cachedRows(home, deps = {}) {
  const sqlite = resolveSqlite(deps);
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') return [];
  const file = dbPath(home);
  let stamp;
  try {
    const main = fs.statSync(file);
    if (!main.isFile() || main.size === 0 || main.size > MAX_BYTES) return [];
    let walStamp = '';
    try {
      const wal = fs.statSync(`${file}-wal`);
      walStamp = `${wal.size}:${wal.mtimeMs}`;
    } catch (_) { /* no wal yet */ }
    stamp = `${main.size}:${main.mtimeMs}:${walStamp}`;
  } catch (_) {
    rowCache = null;
    return [];
  }
  if (rowCache && rowCache.file === file && rowCache.stamp === stamp) return rowCache.rows;

  let db;
  try {
    db = openDb(file, sqlite);
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_message'").get()
    );
    if (!hasTable) {
      rowCache = { file, stamp, rows: [] };
      return [];
    }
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
    rowCache = { file, stamp, rows };
    return rows;
  } catch (_) {
    return [];
  } finally {
    if (db) {
      try { db.close(); } catch (_) { /* best effort */ }
    }
  }
}

function isoFromMs(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

// One entry per session and model — the shape tokscale's own
// `--group-by session,model` output uses, so downstream aggregation cannot
// tell the two sources apart.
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

function opencodeEntries({ flags, clients, now = Date.now(), home, sqlite } = {}) {
  if (!requestsClient(clients)) return [];
  const rows = cachedRows(home, { sqlite }).filter((row) => row.at <= now);
  if (rows.length === 0) return [];
  return entriesForWindow(rows, windowStart(flags, now));
}

// tokscale's own answer for a session wins when it has one: both sources
// describe the same session's usage. Only sessions the scan could not see are
// filled from the database.
function mergeOpenCodeEntries(result, options = {}) {
  if (!result || !Array.isArray(result.entries)) return result;
  // A `--home` scan reads another machine's files; this database always
  // describes this Windows home, so adding it would double-count.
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
  windowStart
};
