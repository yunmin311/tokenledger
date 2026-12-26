'use strict';

// Trae publishes no local token log. Its usage reaches tokscale only through
// `tokscale trae sync`, which reads the account's session ledger and writes
// ~/AppData/Roaming/tokscale/trae-cache. Without this the scan would ask tokscale
// for a client whose cache never updates, and Trae would stay invisible in the
// token totals no matter how much it was used.
//
// Deliberately smaller than the antigravity self-sync: Trae's sync holds no lock
// this side has to reclaim, and a failure costs a refresh, not correctness — the
// cache still holds whatever the last successful sync wrote.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { abortReason, throwIfAborted } = require('../../abortSignal');
const { normalizeClientsCsv } = require('../../clientTracking');
const { lowerSubprocessPriority } = require('../../subprocessPriority');
const { tokscaleConfigDir } = require('../../tokscaleConfig');

const TRAE_CLIENT = 'trae';
// A month is what the ledger endpoint pages through comfortably; the card's own
// daily figures come from the provider, not from this cache.
const TRAE_SYNC_ARGS = ['trae', 'sync', '--since', '30', '--include-aux'];
const TRAE_SYNC_TIMEOUT_MS = 90 * 1000;
const TRAE_SYNC_LOCK_MAX_BYTES = 128;
const TRAE_SYNC_LOCK_STALE_MS = 5 * 60 * 1000;

function traeSyncLockPath(homeDir, env = process.env, platform = process.platform) {
  return path.join(tokscaleConfigDir({ env, platform, homeDir }), 'trae-cache', 'sync.lock');
}

function processIdIsAlive(pid, kill = process.kill.bind(process)) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM' || error?.code === 'EACCES';
  }
}

// tokscale refuses to replace a leftover trae sync.lock after a crashed sync,
// and every later attempt fails with the same error — silently freezing the
// Trae cache. Reclaim only the exact legacy lock record (pid + unix seconds),
// only when its owner is gone and the record has aged past a plausible live
// sync, and only after rechecking the inode and contents before unlinking.
function reclaimStaleTraeSyncLock({
  lockPath,
  fsApi = fs,
  pidIsAlive = processIdIsAlive,
  now = Date.now,
  staleMs = TRAE_SYNC_LOCK_STALE_MS
} = {}) {
  if (!lockPath) return false;
  try {
    const firstStat = fsApi.lstatSync(lockPath);
    if (!firstStat.isFile() || firstStat.isSymbolicLink() || firstStat.size > TRAE_SYNC_LOCK_MAX_BYTES) return false;
    const record = fsApi.readFileSync(lockPath, 'utf8');
    const match = record.match(/^(\d+)\s+(\d+)\s*$/);
    const pid = Number(match?.[1]);
    const recordedAt = Number(match?.[2]);
    if (!match || !Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(recordedAt) || recordedAt <= 0) return false;
    if (now() - recordedAt * 1000 < staleMs) return false;
    if (pidIsAlive(pid)) return false;
    const finalStat = fsApi.lstatSync(lockPath);
    if (firstStat.dev !== finalStat.dev || firstStat.ino !== finalStat.ino) return false;
    if (fsApi.readFileSync(lockPath, 'utf8') !== record) return false;
    fsApi.unlinkSync(lockPath);
    return true;
  } catch (_) {
    return false;
  }
}

function createTraeSelfSync({ selfSyncThrottle, tokscaleCommand }) {
  async function runSync(logger, options = {}) {
    if (typeof options.run === 'function') {
      await options.run({ signal: options.signal });
      return;
    }
    const { bin, prefixArgs, env } = tokscaleCommand();
    const lockPath = options.syncLockPath || traeSyncLockPath(options.homeDir, env);
    if (reclaimStaleTraeSyncLock({ lockPath, fsApi: options.fsApi, pidIsAlive: options.pidIsAlive, now: options.now })) {
      if (typeof logger === 'function') logger('trae sync: reclaimed stale sync.lock');
    }
    await new Promise((resolve) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error && typeof logger === 'function') logger(`trae sync failed: ${error.message}`);
        resolve();
      };
      const child = childProcess.spawn(bin, [...prefixArgs, ...TRAE_SYNC_ARGS], { env, windowsHide: true });
      lowerSubprocessPriority(child);
      const timer = setTimeout(() => {
        try { child.kill(); } catch (_) { /* already gone */ }
        finish(new Error('timed out'));
      }, options.timeoutMs || TRAE_SYNC_TIMEOUT_MS);
      child.on('error', finish);
      child.on('close', (code) => finish(code === 0 ? null : new Error(`exit ${code}`)));
    });
  }

  async function maybeSyncTrae(clientsCsv, logger, options = {}) {
    throwIfAborted(options.signal);
    const enabled = new Set(normalizeClientsCsv(clientsCsv).split(',').filter(Boolean));
    if (!enabled.has(TRAE_CLIENT)) return;
    if (!selfSyncThrottle.claim(TRAE_CLIENT, options.minIntervalMs)) return;
    const attempt = selfSyncThrottle.beginAttempt(TRAE_CLIENT);
    const cancelAttempt = () => selfSyncThrottle.cancelAttempt(TRAE_CLIENT, attempt);
    options.signal?.addEventListener('abort', cancelAttempt, { once: true });
    if (options.signal?.aborted) cancelAttempt();
    try {
      await runSync(logger, options);
      selfSyncThrottle.completeAttempt(TRAE_CLIENT, attempt, false);
    } catch (error) {
      if (options.signal?.aborted) {
        cancelAttempt();
        throw abortReason(options.signal);
      }
      if (typeof logger === 'function') logger(`trae sync failed: ${error.message}`);
      selfSyncThrottle.completeAttempt(TRAE_CLIENT, attempt, true);
    } finally {
      options.signal?.removeEventListener('abort', cancelAttempt);
    }
  }

  return { maybeSyncTrae };
}

module.exports = { createTraeSelfSync, reclaimStaleTraeSyncLock, traeSyncLockPath, TRAE_SYNC_ARGS };
