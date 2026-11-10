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
const { abortReason, throwIfAborted } = require('../../abortSignal');
const { normalizeClientsCsv } = require('../../clientTracking');
const { lowerSubprocessPriority } = require('../../subprocessPriority');

const TRAE_CLIENT = 'trae';
// A month is what the ledger endpoint pages through comfortably; the card's own
// daily figures come from the provider, not from this cache.
const TRAE_SYNC_ARGS = ['trae', 'sync', '--since', '30', '--include-aux'];
const TRAE_SYNC_TIMEOUT_MS = 90 * 1000;

function createTraeSelfSync({ selfSyncThrottle, tokscaleCommand }) {
  async function runSync(logger, options = {}) {
    if (typeof options.run === 'function') {
      await options.run({ signal: options.signal });
      return;
    }
    const { bin, prefixArgs, env } = tokscaleCommand();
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

module.exports = { createTraeSelfSync, TRAE_SYNC_ARGS };
