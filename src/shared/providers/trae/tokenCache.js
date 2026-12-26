'use strict';

// Canonical Trae token projection shared by the Electron bridge, the collector
// worker and the standalone daemon.
//
// Tokscale's Trae reader scans every sessions/usage*.json file and deduplicates
// rows globally by session_id (first row in filename order wins). The pay
// ledger's session_id is the user message id, which is also the TraeCode hub
// task_id / token_usage.reply_to_message_id. Keying every bridged or backfilled
// row by that exact id lets us:
//   - keep one immutable session identity from first live sight through later
//     ledger publication (no session-archive zombie rows, no identity swap);
//   - mirror canonical rows in our own usage-agent.json while writing identical
//     values into zero-token ledger cache copies, so file ordering, manifest
//     contents and tokscale's artifact rotation cannot drop or duplicate usage.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sharedDataDir } = require('../../config');
const { tokscaleConfigDir } = require('../../tokscaleConfig');

const STORE_VERSION = 2;
const STORE_FILE = 'trae-agent-usage.json';
const BRIDGE_CACHE_FILE = 'usage-agent.json';
const LEGACY_DAY_FILE_RE = /^usage-agent-\d{4}-\d{2}-\d{2}\.json$/;
const MAX_EVENT_AGE_MS = 370 * 24 * 60 * 60 * 1000;
let tempCounter = 0;

function tokenCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

function localDayKey(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function normalizeTimestampMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1e11) return Math.round(n);
  if (n >= 1e9) return Math.round(n * 1000);
  return 0;
}

function normalizeAgentModel(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === '-') return '';
  const base = raw.toLowerCase().split('__')[0].trim();
  if (!base || base === '-') return '';
  if (/^deepseek-v4\.1-flash(?:-\d{4})?$/.test(base)) return 'deepseek-v4.1-flash';
  return base;
}

function canonicalModelName(primary, fallback) {
  return normalizeAgentModel(primary) || normalizeAgentModel(fallback) || 'trae-unknown';
}

function extraTokenTotal(extra) {
  if (!extra || typeof extra !== 'object') return 0;
  return tokenCount(extra.input_token) + tokenCount(extra.output_token)
    + tokenCount(extra.cache_read_token) + tokenCount(extra.cache_write_token);
}

function compareCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readdirSafe(dir) {
  try { return fs.readdirSync(dir); } catch (_) { return []; }
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  tempCounter = (tempCounter + 1) % 1000000;
  const tempPath = `${filePath}.${process.pid}.${tempCounter}.tmp`;
  fs.writeFileSync(tempPath, content, 'utf8');
  try {
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch (_) {}
    throw error;
  }
}

function bridgeStorePath(dataDir) {
  return path.join(dataDir, STORE_FILE);
}

function bridgePaths(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();
  const dataDir = options.dataDir || sharedDataDir({ env, homeDir });
  const tokscaleDir = options.tokscaleDir
    || tokscaleConfigDir({ env, homeDir, ...(options.platform ? { platform: options.platform } : {}) });
  const traeCacheDir = path.join(tokscaleDir, 'trae-cache');
  return {
    dataDir,
    tokscaleDir,
    traeCacheDir,
    sessionsDir: path.join(traeCacheDir, 'sessions'),
    storePath: bridgeStorePath(dataDir),
    manifestPath: path.join(traeCacheDir, 'manifest.json'),
    appliedPath: path.join(traeCacheDir, 'tokenledger-applied.json')
  };
}

function matchesAppliedExtra(extra, applied) {
  if (!extra || !applied) return false;
  return tokenCount(extra.input_token) === (applied.input_token || 0)
    && tokenCount(extra.output_token) === (applied.output_token || 0)
    && tokenCount(extra.cache_read_token) === (applied.cache_read_token || 0)
    && tokenCount(extra.cache_write_token) === (applied.cache_write_token || 0);
}

function compactExtra(extra) {
  return {
    cache_read_token: tokenCount(extra?.cache_read_token),
    cache_write_token: tokenCount(extra?.cache_write_token),
    input_token: tokenCount(extra?.input_token),
    output_token: tokenCount(extra?.output_token)
  };
}

function readAppliedExtraMap(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function normalizeBridgeStore(value) {
  const out = { version: STORE_VERSION, events: {}, serverTokens: {} };
  if (!value || typeof value !== 'object') return out;
  for (const [key, raw] of Object.entries(value.events || {})) {
    if (!raw || typeof raw !== 'object') continue;
    const input = tokenCount(raw.input);
    const output = tokenCount(raw.output);
    const cacheRead = tokenCount(raw.cacheRead);
    const cacheWrite = tokenCount(raw.cacheWrite);
    if (input + output + cacheRead + cacheWrite <= 0) continue;
    const at = Number(raw.at);
    const taskId = String(raw.taskId || '').trim();
    if (!taskId || !Number.isFinite(at) || at <= 0) continue;
    out.events[key] = {
      at: Math.round(at),
      taskId,
      userId: String(raw.userId || taskId).trim() || taskId,
      sessionId: String(raw.sessionId || taskId).trim() || taskId,
      model: canonicalModelName(raw.model),
      input,
      output,
      cacheRead,
      cacheWrite
    };
  }
  for (const [sid, raw] of Object.entries(value.serverTokens || {})) {
    const id = String(sid || '').trim();
    if (!id || !raw || typeof raw !== 'object') continue;
    const checkedAt = Number(raw.checkedAt);
    if (!Number.isFinite(checkedAt) || checkedAt <= 0) continue;
    const input = tokenCount(raw.input);
    const output = tokenCount(raw.output);
    const cacheRead = tokenCount(raw.cacheRead);
    const cacheWrite = tokenCount(raw.cacheWrite);
    const usageTimeSec = Number(raw.usageTimeSec);
    out.serverTokens[id] = {
      input,
      output,
      cacheRead,
      cacheWrite,
      model: canonicalModelName(raw.model),
      ...(Number.isFinite(usageTimeSec) && usageTimeSec > 0 ? { usageTimeSec: Math.floor(usageTimeSec) } : {}),
      ...(Number.isFinite(Number(raw.ledgerCredits)) ? { ledgerCredits: Number(raw.ledgerCredits) } : {}),
      checkedAt: Math.round(checkedAt),
      zeroTokens: input + output + cacheRead + cacheWrite === 0,
      ...(raw.source ? { source: String(raw.source) } : {})
    };
  }
  return out;
}

function readBridgeStore(options = {}) {
  const paths = bridgePaths(options);
  try {
    return normalizeBridgeStore(JSON.parse(fs.readFileSync(paths.storePath, 'utf8')));
  } catch (_) {
    return normalizeBridgeStore(null);
  }
}

function saveBridgeStore(store, options = {}) {
  const paths = bridgePaths(options);
  const normalized = normalizeBridgeStore(store);
  writeAtomic(paths.storePath, JSON.stringify(normalized));
  return normalized;
}

function parseHubData(entry) {
  try {
    const parsed = JSON.parse(entry.data);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

// Ingests complete JSONL files. Existing event keys are never overwritten, so
// live polling and seed archives can overlap safely. Timestamps prefer real
// event timestamps in the stream (metadata / context_usage) over poll time.
function ingestTraeHubFiles(store, files, now = Date.now()) {
  let added = 0;
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
    const pending = [];
    const modelByReply = new Map();
    const sessionByReply = new Map();
    let taskSessionId = '';
    let taskStartAt = 0;
    let taskModel = '';
    let lastStreamAt = 0;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try { entry = JSON.parse(trimmed); } catch (_) { continue; }
      if (!entry || typeof entry !== 'object') continue;
      const taskId = String(entry.task_id || '').trim();
      if (!taskId) continue;
      if (entry.type === 'metadata') {
        const data = parseHubData(entry);
        if (!data) continue;
        const at = normalizeTimestampMs(data.chat_start_time || data.created_at);
        if (at && (!taskStartAt || at < taskStartAt)) taskStartAt = at;
        if (at && at > lastStreamAt) lastStreamAt = at;
        if (data.session_id && !taskSessionId) taskSessionId = String(data.session_id);
        const reply = String(data.reply_to_message_id || taskId);
        if (data.session_id) sessionByReply.set(reply, String(data.session_id));
      } else if (entry.type === 'model_config') {
        const data = parseHubData(entry);
        if (!data) continue;
        const model = normalizeAgentModel(data.config_name || data.model_name);
        if (model) {
          taskModel = model;
          modelByReply.set(String(data.reply_to_message_id || taskId), model);
        }
      } else if (entry.type === 'context_usage') {
        const data = parseHubData(entry);
        const at = data ? normalizeTimestampMs(data.updated_at) : 0;
        if (at && at > lastStreamAt) lastStreamAt = at;
      } else if (entry.type === 'token_usage') {
        const key = `${taskId}:${entry.seq}`;
        if (Object.prototype.hasOwnProperty.call(store.events, key)) continue;
        const data = parseHubData(entry);
        if (!data) continue;
        pending.push({ key, taskId, seq: entry.seq, data, at: lastStreamAt });
      }
    }
    for (const item of pending) {
      const { key, taskId, data } = item;
      if (Object.prototype.hasOwnProperty.call(store.events, key)) continue;
      const input = tokenCount(data.prompt_tokens);
      const output = tokenCount(data.completion_tokens);
      const cacheRead = tokenCount(data.cache_read_input_tokens);
      const cacheWrite = tokenCount(data.cache_creation_input_tokens);
      if (input + output + cacheRead + cacheWrite <= 0) continue;
      const userId = String(data.reply_to_message_id || taskId).trim() || taskId;
      const model = normalizeAgentModel(data.model_name)
        || modelByReply.get(userId) || modelByReply.get(taskId) || taskModel || 'trae-unknown';
      const at = item.at > 0 ? item.at : (taskStartAt || now);
      store.events[key] = {
        at,
        taskId,
        userId,
        sessionId: sessionByReply.get(userId) || taskSessionId || taskId,
        model,
        input,
        output,
        cacheRead,
        cacheWrite
      };
      added += 1;
    }
  }
  return added;
}

function pruneOldHubEvents(store, now) {
  const cutoff = now - MAX_EVENT_AGE_MS;
  let removed = 0;
  for (const [key, event] of Object.entries(store.events)) {
    if (!event || event.at >= cutoff) continue;
    // Compact expired hub events into a serverTokens roll-up so a turn with no
    // surviving ledger tokens never disappears from the projection.
    const sid = event.userId || event.taskId;
    if (sid) {
      const prev = store.serverTokens[sid];
      if (prev && prev.source !== 'hub-rollup') {
        // Server-side turn totals or a prior canonical record already cover it.
      } else if (!prev) {
        store.serverTokens[sid] = {
          input: event.input, output: event.output, cacheRead: event.cacheRead, cacheWrite: event.cacheWrite,
          model: canonicalModelName(event.model),
          usageTimeSec: Math.floor(event.at / 1000),
          checkedAt: now,
          zeroTokens: false,
          source: 'hub-rollup'
        };
      } else {
        prev.input += event.input;
        prev.output += event.output;
        prev.cacheRead += event.cacheRead;
        prev.cacheWrite += event.cacheWrite;
        prev.zeroTokens = false;
      }
    }
    delete store.events[key];
    removed += 1;
  }
  return removed;
}

function listJsonFilesRecursive(root, depth) {
  const files = [];
  const walk = (dir, remaining) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (remaining > 0) walk(full, remaining - 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
        files.push(full);
      }
    }
  };
  walk(root, depth);
  return files.sort(compareCodeUnit);
}

function readUsageJsonRows(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function simulateDayTotals(files) {
  const sorted = [...files].sort((a, b) => compareCodeUnit(a.name, b.name));
  const seen = new Set();
  const byDay = new Map();
  for (const file of sorted) {
    for (const row of file.rows || []) {
      const sid = String(row?.session_id || '');
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      const total = extraTokenTotal(row.extra_info);
      if (total <= 0) continue;
      const seconds = Number(row.usage_time);
      if (!Number.isFinite(seconds) || seconds <= 0) continue;
      const day = localDayKey(seconds * 1000);
      byDay.set(day, (byDay.get(day) || 0) + total);
    }
  }
  return byDay;
}

// Builds canonical rows and applies them to usage-agent.json plus every
// zero-token copy in tokscale's ledger files. Pure with respect to the bridge
// store: never writes trae-agent-usage.json, so worker processes can run it
// safely between maybeSyncTrae and tokscale scans.
function syncTraeTokenCache(options = {}) {
  const paths = bridgePaths(options);
  const nowValue = typeof options.now === 'function' ? options.now() : options.now;
  const nowMs = nowValue instanceof Date ? nowValue.getTime() : Number(nowValue);
  const now = Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now();
  const todayKey = localDayKey(now);
  const store = options.store || readBridgeStore({ dataDir: paths.dataDir });
  fs.mkdirSync(paths.sessionsDir, { recursive: true });

  const names = readdirSafe(paths.sessionsDir)
    .filter((name) => /^usage.*\.json$/i.test(name)).sort(compareCodeUnit);

  const beforeFiles = [];
  const ledgerFiles = [];
  for (const name of names) {
    const file = path.join(paths.sessionsDir, name);
    const rows = readUsageJsonRows(file);
    if (rows) beforeFiles.push({ name, rows });
    if (name === BRIDGE_CACHE_FILE || LEGACY_DAY_FILE_RE.test(name)) continue;
    if (rows) ledgerFiles.push({ name, file, rows });
  }
  const beforeTotals = simulateDayTotals(beforeFiles);

  const appliedPrev = options.appliedPatches || readAppliedExtraMap(paths.appliedPath);
  const firstRowBySid = new Map();
  const nativeNonZeroBySid = new Map();
  for (const file of ledgerFiles) {
    for (const row of file.rows) {
      const sid = String(row?.session_id || '').trim();
      if (!sid) continue;
      if (!firstRowBySid.has(sid)) firstRowBySid.set(sid, row);
      // Our own previously written patches are not native ledger tokens.
      if (!nativeNonZeroBySid.has(sid) && extraTokenTotal(row.extra_info) > 0
        && !matchesAppliedExtra(row.extra_info, appliedPrev[sid])) {
        nativeNonZeroBySid.set(sid, row);
      }
    }
  }

  const hubByUser = new Map();
  for (const event of Object.values(store.events || {})) {
    if (!event) continue;
    const userId = String(event.userId || event.taskId || '').trim();
    if (!userId) continue;
    let entry = hubByUser.get(userId);
    if (!entry) {
      entry = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, firstAt: Infinity, models: new Map() };
      hubByUser.set(userId, entry);
    }
    entry.input += event.input || 0;
    entry.output += event.output || 0;
    entry.cacheRead += event.cacheRead || 0;
    entry.cacheWrite += event.cacheWrite || 0;
    entry.firstAt = Math.min(entry.firstAt, Number(event.at) || now);
    const weight = (event.input || 0) + (event.output || 0) + (event.cacheRead || 0) + (event.cacheWrite || 0);
    entry.models.set(event.model, (entry.models.get(event.model) || 0) + weight);
  }

  const canonical = new Map();
  const candidates = new Set([
    ...nativeNonZeroBySid.keys(),
    ...hubByUser.keys(),
    ...Object.keys(store.serverTokens || {})
  ]);
  for (const sid of candidates) {
    const nativeRow = nativeNonZeroBySid.get(sid);
    if (nativeRow) {
      const cloned = JSON.parse(JSON.stringify(nativeRow));
      canonical.set(sid, cloned);
      continue;
    }
    const hub = hubByUser.get(sid);
    const hubTotal = hub ? hub.input + hub.output + hub.cacheRead + hub.cacheWrite : 0;
    const sv = store.serverTokens?.[sid];
    const svTotal = sv ? sv.input + sv.output + sv.cacheRead + sv.cacheWrite : 0;
    const ledgerRow = firstRowBySid.get(sid);
    let extra = null;
    let model = 'trae-unknown';
    if (hub && hubTotal > 0) {
      extra = {
        input_token: hub.input,
        output_token: hub.output,
        cache_read_token: hub.cacheRead,
        cache_write_token: hub.cacheWrite
      };
      let bestModel = '';
      let bestWeight = -1;
      for (const [name, weight] of hub.models) {
        if (weight > bestWeight || (weight === bestWeight && name < bestModel)) {
          bestModel = name;
          bestWeight = weight;
        }
      }
      model = canonicalModelName(bestModel, sv?.model || ledgerRow?.model_name);
    } else if (sv && svTotal > 0) {
      extra = {
        input_token: sv.input,
        output_token: sv.output,
        cache_read_token: sv.cacheRead,
        cache_write_token: sv.cacheWrite
      };
      model = canonicalModelName(sv.model, ledgerRow?.model_name);
    }
    if (!extra) continue;

    let usageTimeSec;
    if (hub && hubTotal > 0 && Number.isFinite(hub.firstAt) && hub.firstAt > 0) {
      usageTimeSec = Math.floor(hub.firstAt / 1000);
    } else {
      usageTimeSec = Number(sv?.usageTimeSec);
      if (!(Number.isFinite(usageTimeSec) && usageTimeSec > 0)) usageTimeSec = Number(ledgerRow?.usage_time);
      if (!(Number.isFinite(usageTimeSec) && usageTimeSec > 0)) usageTimeSec = Math.floor(now / 1000);
    }
    usageTimeSec = Math.floor(usageTimeSec);

    canonical.set(sid, {
      amount_float: 0,
      billing_sources: ['trae'],
      cost_money_float: 0,
      credits_by_source: { trae: '0' },
      credits_float: 0,
      dollar_float: 0,
      extra_info: extra,
      mode: 'Max',
      model_name: model,
      product_type_list: [2],
      session_id: sid,
      usage_group_details: [],
      usage_source: 0,
      usage_time: usageTimeSec,
      use_max_mode: true,
      user_input_preview: ''
    });
  }

  const bridgeRows = [...canonical.values()]
    .sort((a, b) => compareCodeUnit(a.session_id, b.session_id));
  const bridgeContent = JSON.stringify(bridgeRows);
  const bridgeFile = path.join(paths.sessionsDir, BRIDGE_CACHE_FILE);
  let existingBridgeContent = null;
  try { existingBridgeContent = fs.readFileSync(bridgeFile, 'utf8'); } catch (_) {}
  if (existingBridgeContent !== bridgeContent) {
    try { writeAtomic(bridgeFile, bridgeContent); } catch (_) {}
  }

  // Patch zero-token copies and copies we previously patched; native non-zero
  // ledger rows are never overwritten. Identical values in every copy make
  // tokscale's first-row-wins deduplication deterministic regardless of file
  // order or sync churn.
  const nextApplied = {};
  for (const [sid, row] of canonical) {
    if (!nativeNonZeroBySid.has(sid)) nextApplied[sid] = compactExtra(row.extra_info);
  }
  for (const file of ledgerFiles) {
    let changed = false;
    for (const row of file.rows) {
      const sid = String(row?.session_id || '');
      if (!sid) continue;
      const nativeRowHere = extraTokenTotal(row.extra_info) > 0 && !matchesAppliedExtra(row.extra_info, appliedPrev[sid]);
      if (nativeRowHere) continue;
      const target = canonical.get(sid);
      if (!target) continue;
      const nextExtra = compactExtra(target.extra_info);
      if (JSON.stringify(row.extra_info || {}) !== JSON.stringify(nextExtra)
        || row.model_name !== target.model_name
        || row.usage_time !== target.usage_time) {
        row.extra_info = nextExtra;
        row.model_name = target.model_name;
        row.usage_time = target.usage_time;
        changed = true;
      }
    }
    if (changed) {
      try { writeAtomic(file.file, JSON.stringify(file.rows)); } catch (_) {}
    }
  }
  const appliedJson = JSON.stringify(nextApplied);
  let prevAppliedJson = null;
  try { prevAppliedJson = fs.readFileSync(paths.appliedPath, 'utf8'); } catch (_) {}
  if (prevAppliedJson !== appliedJson) {
    try { writeAtomic(paths.appliedPath, appliedJson); } catch (_) {}
  }

  // Remove prototype-era per-day synthetic files and their manifest entries.
  for (const name of names) {
    if (!LEGACY_DAY_FILE_RE.test(name)) continue;
    try { fs.unlinkSync(path.join(paths.sessionsDir, name)); } catch (_) {}
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'));
    if (manifest && Array.isArray(manifest.sessions)
      && manifest.sessions.some((s) => String(s?.session_id || '').startsWith('agent-'))) {
      manifest.sessions = manifest.sessions.filter((s) => !String(s?.session_id || '').startsWith('agent-'));
      writeAtomic(paths.manifestPath, JSON.stringify(manifest));
    }
  } catch (_) {}

  const afterFiles = [];
  for (const name of names) {
    if (LEGACY_DAY_FILE_RE.test(name)) continue;
    if (name === BRIDGE_CACHE_FILE) {
      afterFiles.push({ name, rows: bridgeRows });
      continue;
    }
    const ledger = ledgerFiles.find((entry) => entry.name === name);
    if (ledger) afterFiles.push({ name, rows: ledger.rows });
  }
  const afterTotals = simulateDayTotals(afterFiles);
  const changedDays = new Set();
  for (const day of new Set([...beforeTotals.keys(), ...afterTotals.keys()])) {
    if ((beforeTotals.get(day) || 0) !== (afterTotals.get(day) || 0)) changedDays.add(day);
  }
  const changedDayList = [...changedDays].sort();
  return {
    changedDays: changedDayList,
    changedPastUsage: changedDayList.some((day) => day < todayKey),
    changedToday: changedDays.has(todayKey),
    changed: changedDayList.length > 0,
    canonicalCount: bridgeRows.length,
    hubEventCount: Object.keys(store.events || {}).length
  };
}

// Native (non-zero ledger cache) session ids, used to skip unnecessary server
// fetches when local ledger cache already carries real token counts.
function nativeNonZeroSessionIds(options = {}) {
  const paths = bridgePaths(options);
  const result = new Set();
  const names = readdirSafe(paths.sessionsDir);
  for (const name of names) {
    if (!/^usage.*\.json$/i.test(name) || name === BRIDGE_CACHE_FILE || LEGACY_DAY_FILE_RE.test(name)) continue;
    const rows = readUsageJsonRows(path.join(paths.sessionsDir, name));
    if (!rows) continue;
    for (const row of rows) {
      const sid = String(row?.session_id || '').trim();
      if (sid && extraTokenTotal(row.extra_info) > 0) result.add(sid);
    }
  }
  return result;
}

module.exports = {
  BRIDGE_CACHE_FILE,
  bridgePaths,
  canonicalModelName,
  extraTokenTotal,
  ingestTraeHubFiles,
  listJsonFilesRecursive,
  localDayKey,
  nativeNonZeroSessionIds,
  normalizeAgentModel,
  normalizeBridgeStore,
  normalizeTimestampMs,
  pruneOldHubEvents,
  readBridgeStore,
  saveBridgeStore,
  simulateDayTotals,
  syncTraeTokenCache,
  tokenCount,
  writeAtomic
};
