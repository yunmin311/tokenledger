'use strict';

// Antigravity 2.32 on Windows keeps per-call model usage in the agent's own
// transcript (`brain/<session>/.system_generated/logs/transcript.jsonl`).
// tokscale parses most conversations from `~/.gemini/antigravity/conversations`,
// but a session it cannot parse there (an unregistered source, a transcript kept
// on the Linux side, a database it skips) contributes nothing, so the usage
// silently disappears. The agent can be asked to flatten its transcript into
// `~/.gemini/antigravity/usage.jsonl`; this reads that file to fill exactly
// those missing sessions.
//
// Deliberately a supplement, not a replacement, and deliberately read-only: no
// WSL probe, no RPC, no process enumeration. Sessions tokscale reported are
// dropped from the export before merging, because both describe the same calls.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeClientName } = require('../../usage');
const { normalizeAntigravityModelId } = require('../../history');

const CLIENT = 'antigravity';
const PROVIDER = 'google';
const RELATIVE = path.join('.gemini', 'antigravity', 'usage.jsonl');
const MAX_BYTES = 32 * 1024 * 1024;

function usagePath(home = os.homedir()) {
  return path.join(home, RELATIVE);
}

// Tokscale parses the conversation databases directly. A session whose model
// never made it into that database (a resumed old conversation, an
// agent-spawned subagent) still reports its token counts, but under the literal
// `unknown` model. The transcript next to it records the model the call
// actually used, so resolve those rows before they reach the anchor instead of
// leaving an unclassified model row that cannot be fixed in the archive later.
const TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;
const UNKNOWN_MODEL_FALLBACK = 'gemini-4-neon';
const transcriptModelCache = new Map();

function transcriptPath(home, sessionId) {
  return path.join(home, '.gemini', 'antigravity', 'brain', sessionId,
    '.system_generated', 'logs', 'transcript.jsonl');
}

// Same canonical id the shared graph/archive normalizer assigns: reasoning
// effort (parenthesized or slug-suffixed) folds onto one model id, so a new
// model name needs no hand-maintained display table.
function normalizeModelName(value) {
  const cleaned = String(value || '').trim();
  if (!cleaned) return '';
  return normalizeAntigravityModelId(cleaned);
}

function modelFromTranscript(home, sessionId) {
  const file = transcriptPath(home, sessionId);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (_) {
    return '';
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > TRANSCRIPT_MAX_BYTES) return '';
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const cached = transcriptModelCache.get(file);
  if (cached && cached.stamp === stamp) return cached.model;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return '';
  }
  let selected = '';
  let planned = '';
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let step;
    try {
      step = JSON.parse(trimmed);
    } catch (_) {
      continue;
    }
    if (step?.type === 'USER_INPUT') {
      const match = String(step.content || '')
        .match(/changed setting `Model Selection` from .*? to (.+?)\.\s*No need to comment/);
      if (match) selected = match[1];
    } else if (step?.type === 'PLANNER_RESPONSE' && step.status === 'DONE') {
      const raw = String(step.model || '').trim();
      if (raw) planned = raw;
    }
  }
  const model = normalizeModelName(planned) || normalizeModelName(selected);
  transcriptModelCache.set(file, { stamp, model });
  return model;
}

function normalizeAntigravityUnknownModels(result, options = {}) {
  if (!result || !Array.isArray(result.entries)) return result;
  const home = options.home || os.homedir();
  let changed = false;
  const entries = result.entries.map((entry) => {
    if (normalizeClientName(entry?.client) !== CLIENT) return entry;
    const model = String(entry?.model || '').trim();
    if (model && model.toLowerCase() !== 'unknown') return entry;
    const sessionId = String(entry?.sessionId || '').trim();
    const resolved = (sessionId && modelFromTranscript(home, sessionId)) || UNKNOWN_MODEL_FALLBACK;
    changed = true;
    return { ...entry, model: resolved };
  });
  return changed ? { ...result, entries } : result;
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

// `--since N` counts back N days inclusively, the same way tokscale does.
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

// A client the caller did not ask for must never contribute rows: the entry
// would then be scanned past the partition the scan was scoped to. Aliases are
// resolved through the same normalizer the scan result goes through.
function requestsClient(clients) {
  return String(clients || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .some((value) => normalizeClientName(value) === CLIENT);
}

// The three period scans of one tick and every watch tick re-ask for the same
// file. Keyed on the file stamp, so an appended line is still picked up, while
// an unchanged export is not re-parsed every few seconds.
let rowCache = null;

function cachedRows(home) {
  const file = usagePath(home);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (_) {
    rowCache = null;
    return [];
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BYTES) return [];
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  if (rowCache && rowCache.file === file && rowCache.stamp === stamp) return rowCache.rows;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return [];
  }
  const rows = parseLines(text);
  rowCache = { file, stamp, rows };
  return rows;
}

// Appends can land mid-line while the exporter is writing; an unparsable line is
// simply the record that is not complete yet, so it is skipped, never repaired.
function parseLines(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch (_) {
      continue;
    }
    const ts = Number(row?.ts);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const input = Number(row?.input) || 0;
    const output = Number(row?.output) || 0;
    const cacheRead = Number(row?.cacheRead) || 0;
    const cacheWrite = Number(row?.cacheWrite) || 0;
    if (input + output + cacheRead + cacheWrite <= 0) continue;
    rows.push({
      at: ts * 1000,
      sessionId: row?.sessionId ? String(row.sessionId).trim() : '',
      project: typeof row?.project === 'string' ? row.project.trim() : '',
      model: String(row?.model || 'unknown').trim() || 'unknown',
      input,
      output,
      cacheRead,
      cacheWrite
    });
  }
  return rows;
}

function isoFromMs(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

// One entry per session and model: the shape tokscale's own
// `--group-by session` output uses, so downstream aggregation cannot tell the
// two sources apart. Aggregating per model alone would drop every session row.
function entriesForWindow(rows, { from, to, projectIdentity }) {
  const buckets = new Map();
  for (const row of rows) {
    if (row.at < from || row.at >= to) continue;
    const model = normalizeModelName(row.model) || 'unknown';
    const key = `${row.sessionId}\u0000${model}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      const identity = row.project && typeof projectIdentity === 'function'
        ? projectIdentity(row.project) : {};
      bucket = {
        client: CLIENT,
        provider: PROVIDER,
        model,
        ...(row.sessionId ? { sessionId: row.sessionId } : {}),
        ...(identity?.projectId ? { projectId: identity.projectId } : {}),
        ...(identity?.projectLabel ? { projectLabel: identity.projectLabel } : {}),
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
    bucket.messageCount += 1;
    if (row.at < bucket.firstAt) bucket.firstAt = row.at;
    if (row.at > bucket.lastAt) bucket.lastAt = row.at;
  }
  return [...buckets.values()].map(({ firstAt, lastAt, ...entry }) => ({
    ...entry,
    startedAt: isoFromMs(firstAt),
    lastUsedAt: isoFromMs(lastAt),
    // Nothing prices these model names, so the totals stay visible while the
    // cost they could not contribute is reported instead of silently dropped.
    unpricedTokens: entry.input + entry.output + entry.cacheRead + entry.cacheWrite
  }));
}

function sessionIdSet(value) {
  if (!value) return null;
  if (value instanceof Set) return value.size > 0 ? value : null;
  if (Array.isArray(value) || typeof value[Symbol.iterator] === 'function') {
    const set = new Set([...value].filter((id) => typeof id === 'string' && id));
    return set.size > 0 ? set : null;
  }
  return null;
}

function antigravityEntries({ flags, clients, now = Date.now(), home, projectIdentity, excludeSessionIds } = {}) {
  if (!requestsClient(clients)) return [];
  const excluded = sessionIdSet(excludeSessionIds);
  const rows = cachedRows(home).filter((row) => row.at <= now && !(excluded && row.sessionId && excluded.has(row.sessionId)));
  if (rows.length === 0) return [];
  return entriesForWindow(rows, { ...windowStart(flags, now), projectIdentity });
}

// tokscale's own answer for a session wins when it has one: it reconciles the
// cache with the live conversation database, and the export describes the same
// calls. Tokscale names this client `antigravity-cli`/`antigravity-extension`
// when it parses one of the sub-sources, so the comparison has to normalize.
// Only sessions tokscale could not see are filled from the export; a native
// entry without a session id leaves nothing attributable to fill.
function mergeAntigravityEntries(result, options = {}) {
  if (!result || !Array.isArray(result.entries)) return result;
  // A `--home` scan reads another machine's files (the WSL leg). The export
  // always describes this Windows home, so adding it there would re-count what
  // the host scan already attributed — and identical session keys are summed,
  // not replaced, when the two bundles merge.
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
    extra = antigravityEntries(options);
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
  antigravityEntries,
  mergeAntigravityEntries,
  normalizeAntigravityUnknownModels,
  usagePath,
  windowStart
};
