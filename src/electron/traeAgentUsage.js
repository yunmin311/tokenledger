'use strict';

// Orchestrates TraeCode token capture and tokscale cache projection.
//
// - Polls the transient hub event cache every 2s while running.
// - Persists per-call events to trae-agent-usage.json (keyed by task_id:seq) and
//   projects canonical per-userMessage rows into tokscale's Trae cache via
//   shared/providers/trae/tokenCache.js.
// - Runs an official get_session_usage backfill sweep for zero-token ledger
//   rows on a separate cadence (never inside synchronous pollOnce, keeping
//   local polling deterministic and offline-safe).
// - Uses a small cross-process lease so TokenLedger's main process and the
//   standalone autostart daemon never double-write the store at the same time;
//   when either stops, the survivor takes over within seconds.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sharedDataDir } = require('../shared/config');
const {
  bridgePaths,
  ingestTraeHubFiles,
  listJsonFilesRecursive,
  localDayKey,
  normalizeAgentModel,
  pruneOldHubEvents,
  readBridgeStore,
  saveBridgeStore,
  syncTraeTokenCache,
  writeAtomic
} = require('../shared/providers/trae/tokenCache');
const { createTraeTokenBackfiller } = require('../shared/providers/trae/tokenBackfill');

const POLL_INTERVAL_MS = 2000;
const BACKFILL_INTERVAL_MS = 5 * 60 * 1000;
const INITIAL_BACKFILL_DELAY_MS = 4000;
const LEASE_TTL_MS = 15 * 1000;
const LEASE_FILE = 'trae-agent-bridge.lease';
const SEED_DIR = 'trae-agent-events';

function processIdIsAlive(pid, kill = process.kill.bind(process)) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM' || error?.code === 'EACCES';
  }
}

function createTraeAgentUsageBridge(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const tokscaleDir = options.tokscaleDir;
  const env = options.env || process.env;
  const resolvedDataDir = options.dataDir || sharedDataDir({ env, homeDir });
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : null;
  const leaseEnabled = options.leaseEnabled !== false;
  const effectiveLeasePath = path.join(resolvedDataDir, LEASE_FILE);

  const storePaths = { dataDir: resolvedDataDir, homeDir, tokscaleDir, env };
  const hubRoot = path.join(homeDir, '.trae-cn', 'hub_event_cache', 'TraeCode');
  const seedDir = path.join(resolvedDataDir, SEED_DIR);
  const seenFingerprints = new Map();
  const pidIsAlive = options.pidIsAlive || ((pid) => processIdIsAlive(pid));

  let store = null;
  let timer = null;
  let backfillTimer = null;
  let initialBackfillTimer = null;
  let abortController = null;
  let stopped = false;
  let leader = false;
  let lastLeaseHeartbeat = 0;
  let lastExternalSignature = null;
  let lastExternalServerCount = -1;

  function loadStore() {
    if (!store) store = readBridgeStore({ dataDir: resolvedDataDir });
    return store;
  }

  function persistStore() {
    if (store) saveBridgeStore(store, { dataDir: resolvedDataDir });
  }

  function isLeaseHolder(renew = true) {
    if (!leaseEnabled) return true;
    const wallNow = Date.now();
    try {
      const record = JSON.parse(fs.readFileSync(effectiveLeasePath, 'utf8'));
      if (record && Number(record.pid) !== process.pid
        && Number.isFinite(record.at) && wallNow - record.at < LEASE_TTL_MS
        && pidIsAlive(Number(record.pid))) {
        return false;
      }
    } catch (_) {}
    if (!renew && wallNow - lastLeaseHeartbeat < 2000) return leader;
    try {
      writeAtomic(effectiveLeasePath, JSON.stringify({ pid: process.pid, at: wallNow }));
      lastLeaseHeartbeat = wallNow;
      return true;
    } catch (error) {
      logger(`[trae-agent-usage] lease write failed: ${error.message}`);
      return true;
    }
  }

  function jsonlFiles() {
    return [
      ...listJsonFilesRecursive(seedDir, 0),
      ...listJsonFilesRecursive(hubRoot, 3)
    ];
  }

  function fileFingerprint(file) {
    try {
      const stat = fs.statSync(file);
      return `${stat.size}:${Math.round(stat.mtimeMs)}`;
    } catch (_) {
      return '';
    }
  }

  function notifyUpdate(info) {
    if (!onUpdate) return;
    try { onUpdate(info); } catch (error) { logger(`[trae-agent-usage] onUpdate failed: ${error.message}`); }
  }

  function projectCache() {
    const current = loadStore();
    return syncTraeTokenCache({ ...storePaths, store: current, now });
  }

  function pollOnce() {
    const current = loadStore();
    const capturedAt = now();
    const files = jsonlFiles();
    const changed = [];
    for (const file of files) {
      const fingerprint = fileFingerprint(file);
      if (!fingerprint || seenFingerprints.get(file) === fingerprint) continue;
      changed.push({ file, fingerprint });
    }
    let added = 0;
    if (changed.length > 0) {
      added = ingestTraeHubFiles(current, changed.map((entry) => entry.file), capturedAt);
      for (const entry of changed) seenFingerprints.set(entry.file, entry.fingerprint);
    }
    const pruned = pruneOldHubEvents(current, capturedAt);
    if (added > 0 || pruned > 0) persistStore();
    const cacheSync = projectCache();
    if (added > 0 || cacheSync.changed) {
      notifyUpdate({
        hubChanged: added > 0,
        backfill: false,
        pastChanged: cacheSync.changedPastUsage,
        todayChanged: cacheSync.changedToday || added > 0
      });
    }
    return added;
  }

  const backfiller = createTraeTokenBackfiller({
    ...storePaths,
    fetch: options.fetch,
    logger,
    requestDelayMs: options.requestDelayMs,
    pageDelayMs: options.pageDelayMs,
    ledgerDays: options.ledgerDays,
    maxPages: options.maxPages,
    maxPerSweep: options.maxPerSweep,
    timeoutMs: options.backfillTimeoutMs,
    getStore: loadStore,
    saveStore: persistStore,
    shouldContinue: () => !stopped && isLeaseHolder(),
    onBatch: (batchSummary) => {
      const cacheSync = projectCache();
      if (cacheSync.changed) {
        notifyUpdate({
          hubChanged: false,
          backfill: true,
          pastChanged: cacheSync.changedPastUsage,
          todayChanged: cacheSync.changedToday,
          batch: batchSummary
        });
      }
    }
  });

  async function runBackfill() {
    if (stopped || backfiller.running) return null;
    if (!isLeaseHolder()) return null;
    const signal = abortController?.signal;
    try {
      const result = await backfiller.sweep({ signal });
      if (result && result.fetched > 0) {
        const cacheSync = projectCache();
        notifyUpdate({
          hubChanged: false,
          backfill: true,
          pastChanged: cacheSync.changedPastUsage || result.nonZero > 0,
          todayChanged: cacheSync.changedToday,
          backfillResult: result
        });
      }
      return result;
    } catch (error) {
      logger(`[trae-agent-usage] backfill failed: ${error.message}`);
      return null;
    }
  }

  function externalStoreSignature(current) {
    let bridgeSize = 0;
    try {
      bridgeSize = fs.statSync(path.join(bridgePaths(storePaths).sessionsDir, 'usage-agent.json')).size;
    } catch (_) {}
    return `${Object.keys(current.events).length}:${Object.keys(current.serverTokens || {}).length}:${bridgeSize}`;
  }

  function timerTick() {
    if (stopped) return;
    const holder = isLeaseHolder();
    if (holder && !leader) {
      // Leadership handover: another process may have written new events or
      // server tokens. Reload and re-read hub files (dedup is by event key).
      leader = true;
      store = null;
      seenFingerprints.clear();
    } else if (!holder) {
      leader = false;
      // Another process (the standalone daemon or a sibling app) owns writes.
      // Still observe their persisted store/projection so this host's
      // collector refreshes promptly instead of waiting for its interval.
      store = null;
      const current = loadStore();
      const serverCount = Object.keys(current.serverTokens || {}).length;
      const signature = externalStoreSignature(current);
      if (lastExternalSignature !== null && signature !== lastExternalSignature) {
        const pastChanged = serverCount !== lastExternalServerCount;
        notifyUpdate({ externalUpdate: true, backfill: pastChanged, pastChanged, todayChanged: true, hubChanged: !pastChanged });
      }
      lastExternalSignature = signature;
      lastExternalServerCount = serverCount;
      return;
    }
    lastExternalSignature = null;
    try { pollOnce(); } catch (error) { logger(`[trae-agent-usage] poll failed: ${error.message}`); }
  }

  function unrefIfAllowed(handle) {
    if (options.unrefTimer !== false) handle?.unref?.();
    return handle;
  }

  return {
    pollOnce,
    projectCache,
    backfillNow: runBackfill,
    loadStore,
    start() {
      if (timer) return;
      stopped = false;
      abortController = new AbortController();
      timerTick();
      timer = unrefIfAllowed(setInterval(timerTick, options.intervalMs || POLL_INTERVAL_MS));
      backfillTimer = unrefIfAllowed(setInterval(() => { void runBackfill(); }, options.backfillIntervalMs || BACKFILL_INTERVAL_MS));
      initialBackfillTimer = unrefIfAllowed(setTimeout(() => {
        initialBackfillTimer = null;
        void runBackfill();
      }, options.initialBackfillDelayMs ?? INITIAL_BACKFILL_DELAY_MS));
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (backfillTimer) clearInterval(backfillTimer);
      if (initialBackfillTimer) clearTimeout(initialBackfillTimer);
      timer = null;
      backfillTimer = null;
      initialBackfillTimer = null;
      abortController?.abort();
      abortController = null;
      leader = false;
      try {
        const record = JSON.parse(fs.readFileSync(effectiveLeasePath, 'utf8'));
        if (Number(record?.pid) === process.pid) fs.unlinkSync(effectiveLeasePath);
      } catch (_) {}
    }
  };
}

module.exports = {
  createTraeAgentUsageBridge,
  localDayKey,
  normalizeAgentModel
};
