'use strict';

const { applyArchivedClientUsage } = require('./clientUsageArchive');
const {
  applySessionDayArchive,
  applySessionUsageArchive,
  normalizeSessionUsageArchive,
  sessionUsageArchiveDate
} = require('./sessionUsageArchive');
const { readSessionUsageArchiveSnapshot } = require('./sessionUsageArchiveStore');
const { applyProjectRollups, projectRollupFromSessions } = require('../usage');

// Every setting project() and transform() read. A transform running on another
// thread is handed exactly these (see usageTransformSettings).
const USAGE_TRANSFORM_SETTING_KEYS = Object.freeze([
  'archivedClientUsage',
  'clients',
  'manualUsageBases',
  'projectsEnabled',
  'sessionUsageArchiveEnabled'
]);

// TokenLedger: a fixed, user-declared offset for tools whose historical usage
// predates local tracking (rolling logs, desktop clients without token
// detail, other machines). Applied to allTime only, after every other
// projection step, so the anchored delta math stays exact — a constant offset
// cancels in deltas and never compounds, because project() starts from the
// raw collector summary.
//
// A base is either flat ({tool, tokens}) or per-model ({tool, models:
// [{model, tokens, output?, cacheRead?, cacheWrite?, cost?}]}) so declared
// history can carry real model and component attribution (outputs, cache
// reads/writes, cost) instead of degrading into Unclassified. Per-model
// component sums fold into the period's component fields and maps.
function applyManualUsageBases(summary, bases) {
  if (!Array.isArray(bases) || bases.length === 0) return summary;
  // Collector summaries carry periods at the top level (allTime/today/month);
  // normalized device records nest them under .periods. Handle both shapes.
  const allTime = summary?.allTime || summary?.periods?.allTime;
  if (!allTime || typeof allTime !== 'object') return summary;
  for (const base of bases) {
    const tool = String(base?.tool || '').trim();
    if (!tool) continue;
    let flatTokens = Math.max(0, Math.trunc(Number(base?.tokens) || 0));
    const modelEntries = [];
    if (Array.isArray(base?.models)) {
      for (const entry of base.models) {
        const model = String(entry?.model || '').trim();
        const parts = {
          tokens: Math.max(0, Math.trunc(Number(entry?.tokens) || 0)),
          output: Math.max(0, Math.trunc(Number(entry?.output) || 0)),
          cacheRead: Math.max(0, Math.trunc(Number(entry?.cacheRead) || 0)),
          cacheWrite: Math.max(0, Math.trunc(Number(entry?.cacheWrite) || 0)),
          cost: Number(entry?.cost) || 0
        };
        if (model && Object.values(parts).some((v) => v > 0)) {
          modelEntries.push({ model, ...parts });
        }
      }
      if (modelEntries.length > 0) flatTokens = 0;
    }
    const total = modelEntries.length > 0
      ? modelEntries.reduce((sum, e) => sum + e.tokens, 0)
      : flatTokens;
    if (total === 0) continue;
    allTime.totalTokens = (allTime.totalTokens || 0) + total;
    // The per-client token map is `clients` (normalizePeriod's shape) — not
    // clientTokens. Writing the wrong key here is what previously made the
    // bases show up as Unclassified rows in the Tools view.
    const clients = allTime.clients || (allTime.clients = {});
    clients[tool] = (clients[tool] || 0) + total;
    if (modelEntries.length === 0) continue;
    const models = allTime.models || (allTime.models = {});
    const clientModels = allTime.clientModels || (allTime.clientModels = {});
    const perClient = clientModels[tool] || (clientModels[tool] = {});
    // Component sums fold into the period fields and the per-client maps.
    let sumOutput = 0;
    let sumCacheRead = 0;
    let sumCacheWrite = 0;
    let sumCost = 0;
    for (const { model, tokens, output, cacheRead, cacheWrite, cost } of modelEntries) {
      if (tokens > 0) {
        models[model] = (models[model] || 0) + tokens;
        perClient[model] = (perClient[model] || 0) + tokens;
      }
      if (output > 0) {
        const map = allTime.modelOutputs || (allTime.modelOutputs = {});
        map[model] = (map[model] || 0) + output;
        sumOutput += output;
      }
      if (cacheRead > 0) {
        const map = allTime.modelCacheReads || (allTime.modelCacheReads = {});
        map[model] = (map[model] || 0) + cacheRead;
        sumCacheRead += cacheRead;
      }
      if (cacheWrite > 0) {
        const map = allTime.modelCacheWrites || (allTime.modelCacheWrites = {});
        map[model] = (map[model] || 0) + cacheWrite;
        sumCacheWrite += cacheWrite;
      }
      if (cost > 0) {
        const map = allTime.modelCosts || (allTime.modelCosts = {});
        map[model] = (map[model] || 0) + cost;
        sumCost += cost;
      }
    }
    if (sumOutput > 0) {
      allTime.outputTokens = (allTime.outputTokens || 0) + sumOutput;
      const cm = allTime.clientOutputs || (allTime.clientOutputs = {});
      cm[tool] = (cm[tool] || 0) + sumOutput;
    }
    if (sumCacheRead > 0) {
      allTime.cacheReadTokens = (allTime.cacheReadTokens || 0) + sumCacheRead;
      const cm = allTime.clientCacheReads || (allTime.clientCacheReads = {});
      cm[tool] = (cm[tool] || 0) + sumCacheRead;
    }
    if (sumCacheWrite > 0) {
      allTime.cacheWriteTokens = (allTime.cacheWriteTokens || 0) + sumCacheWrite;
      const cm = allTime.clientCacheWrites || (allTime.clientCacheWrites = {});
      cm[tool] = (cm[tool] || 0) + sumCacheWrite;
    }
    if (sumCost > 0) {
      allTime.costUsd = (allTime.costUsd || 0) + sumCost;
      const cm = allTime.clientCosts || (allTime.clientCosts = {});
      cm[tool] = (cm[tool] || 0) + sumCost;
    }
  }
  return summary;
}

function usageTransformSettings(settings = {}) {
  const picked = {};
  for (const key of USAGE_TRANSFORM_SETTING_KEYS) {
    if (settings?.[key] !== undefined) picked[key] = settings[key];
  }
  return picked;
}

// Retained legacy data can contain a Month total without exact daily slices.
// Keep publishing the ordinary record if day rows cannot reconstruct its usage.
function dailySessionsCoverSummary(days, summary) {
  const today = summary.periodWindows?.today?.key;
  const windows = {
    ...summary.nativeRangeWindows,
    today: { start: today, end: today },
    month: { start: today?.slice(0, 7) + '-01', end: today }
  };
  // Hub aggregates expose USD to six decimal places. Allow sub-resolution
  // noise from summing the same observations in different orders.
  const costsMatch = (left, right) => Math.abs((left || 0) - (right || 0)) <= 0.0000005;
  for (const [name, window] of Object.entries(windows)) {
    const expected = name === 'today' || name === 'month' ? summary[name] : summary.nativeRanges?.[name];
    if (!expected || !window.end) return false;
    const totals = new Map();
    let tokens = 0;
    let cost = 0;
    for (const [day, period] of Object.entries(days)) {
      if (day < window.start || day > window.end) continue;
      tokens += period.totalTokens;
      cost += period.costUsd || 0;
      for (const [key, row] of Object.entries(period.sessions || {})) {
        const total = totals.get(key) || { tokens: 0, cost: 0 };
        total.tokens += row.totalTokens;
        total.cost += row.costUsd || 0;
        totals.set(key, total);
      }
    }
    const sessions = Object.entries(expected.sessions || {});
    if (tokens !== expected.totalTokens || !costsMatch(cost, expected.costUsd) || totals.size !== sessions.length
      || sessions.some(([key, row]) => {
        const total = totals.get(key);
        return !total || total.tokens !== row.totalTokens || !costsMatch(total.cost, row.costUsd);
      })) return false;
  }
  return true;
}

function projectDailySessionPeriods(days, summary, archive, { projectsEnabled, ...archiveOptions }) {
  if (!days) return;
  const windows = Object.fromEntries(Object.keys(days).map(day => [day, { start: day, end: day }]));
  const restored = archive
    ? applySessionDayArchive({ nativeRanges: days, nativeRangeWindows: windows }, archive, archiveOptions).nativeRanges
    : days;
  if (dailySessionsCoverSummary(restored, summary)) {
    summary.dailySessionPeriods = Object.fromEntries(Object.entries(restored).map(([day, period]) => [day, {
      ...period,
      projects: projectsEnabled === false ? {} : projectRollupFromSessions(period.sessions)
    }]));
  } else {
    delete summary.dailySessionPeriods;
  }
}

// The widget's usage transform: every collected summary passes through here on
// its way to DeviceState. It owns the in-memory session archive and reads the
// settings it depends on through `getSettings()` at call time, so it holds no
// reference into the main process and can run wherever the collector runs.
function createUsageTransform(options = {}) {
  const store = options.store;
  const getSettings = options.getSettings || (() => ({}));
  const readSnapshot = options.readSnapshot || store?.snapshot || readSessionUsageArchiveSnapshot;
  const onCaptureFailure = options.onCaptureFailure || (() => {});
  const log = options.log || ((message) => console.log(message));
  // TokenLedger: optional summary extra attached after projection so worker
  // and in-process paths enrich identically. Must be fail-soft by contract.
  const attachCredits = options.attachCredits || null;
  let sessionArchive = null;
  let lastUpdate = {
    at: null,
    durationMs: null,
    failureCode: null
  };

  function ensureLoaded() {
    if (sessionArchive) return sessionArchive;
    try {
      sessionArchive = store.read();
    } catch (error) {
      log(`[session-archive] read failed: ${error.message}`);
      throw error;
    }
    return sessionArchive;
  }

  function capture(summary, now) {
    const startedAt = Date.now();
    const finish = (failureCode = null) => {
      lastUpdate = {
        at: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedAt),
        failureCode
      };
    };
    try {
      const result = store.capture(summary, now);
      if (result.error) throw result.error;
      sessionArchive = result.archive;
    } catch (error) {
      finish('archive-write-failed');
      onCaptureFailure(error);
      log(`[session-archive] write failed: ${error.message}`);
      // A loaded object may be stale or contain an uncommitted mutation. Do
      // not project it as a successful tick; DeviceState keeps its usagePart.
      throw error;
    }
    finish();
    return sessionArchive;
  }

  // Read-only projection of both archives onto a summary. Un-tracked clients and
  // retained sessions add to the period totals, not just to the breakdowns, so
  // anything rendered without this reads low. Takes the session archive as an
  // argument because capturing into it is a separate decision, see below.
  function projectSummary(summary, archive, now, live = false) {
    const settings = getSettings() || {};
    const archiveOptions = { now, canonical: true, activeClients: settings.clients };
    // Past-day sessions are capture input only; dailySessionPeriods is rebuilt below.
    const { nativeRangeDays: _days, dailySessionPeriods: days, ...published } = summary;
    const withArchivedClients = applyArchivedClientUsage(published, settings.archivedClientUsage, {
      activeClients: settings.clients,
      now,
      shareSessions: true,
      canonicalSummary: live
    });
    const visibleSummary = settings.sessionUsageArchiveEnabled === false
      ? withArchivedClients
      : applySessionDayArchive(applySessionUsageArchive(withArchivedClients, archive, {
          now,
          canonical: true,
          canonicalSummary: true,
          mutate: true,
          shareSessions: live
        }), archive, archiveOptions);
    delete visibleSummary.sessionUsageArchiveFullScan;
    projectDailySessionPeriods(days, visibleSummary,
      settings.sessionUsageArchiveEnabled === false ? null : archive,
      { ...archiveOptions, projectsEnabled: settings.projectsEnabled });
    const rolledUp = settings.projectsEnabled === false ? visibleSummary : applyProjectRollups(visibleSummary);
    const withBases = applyManualUsageBases(rolledUp, settings.manualUsageBases);
    return attachCredits ? attachCredits(withBases) : withBases;
  }

  // Public project() may receive disk-loaded anchors and hand its return value
  // outside DeviceState, so only live transform() opts into canonical sharing.
  const project = (summary, archive, now) => projectSummary(summary, archive, now, false);

  function transform(summary, _reason, meta = {}) {
    const now = sessionUsageArchiveDate(summary);
    if (getSettings()?.sessionUsageArchiveEnabled === false) return projectSummary(summary, null, now, meta.preview !== true);
    if (meta.preview === true) return projectSummary(summary, readSnapshot({ strict: true }), now, false);
    return projectSummary(summary, capture(summary, now), now, true);
  }

  return {
    ensureLoaded,
    project,
    transform,
    // The same transform can safely load again if collection falls back here.
    release() {
      sessionArchive = null;
      store.release();
    },
    // For a store that was just cleared: the empty archive is what it now holds.
    reset() {
      sessionArchive = normalizeSessionUsageArchive({});
    },
    getState() {
      return {
        loaded: sessionArchive !== null,
        sessionCount: sessionArchive !== null ? Object.keys(sessionArchive?.sessions || {}).length : null,
        lastUpdate
      };
    }
  };
}

module.exports = {
  USAGE_TRANSFORM_SETTING_KEYS,
  createUsageTransform,
  projectDailySessionPeriods,
  usageTransformSettings
};
