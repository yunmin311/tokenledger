'use strict';

// Recovers real per-turn Trae token counts from Trae's official per-session
// usage endpoint when the pay ledger's extra_info carries zeros.
//
// Ledger rows expose session_id (= user message id), usage_time and credits.
// get_session_usage takes that same id as `session_id` and returns server-side
// token counters. Coverage is not 100% of ledger credits and a few rows return
// zero; values are stored verbatim (never scaled or estimated from credits).
// Rows with native non-zero tokens in the local ledger cache are left to native.

const fs = require('node:fs');
const path = require('node:path');
const { canonicalModelName, extraTokenTotal, nativeNonZeroSessionIds, normalizeAgentModel, tokenCount } = require('./tokenCache');

const TRAE_API_ORIGIN = 'https://api.trae.cn';
const TRAE_AGENT_ORIGIN = 'https://trae-api-cn.mchost.guru';
const JWT_TTL_MS = 45 * 60 * 1000;
const ZERO_RECHECK_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 12_000;

function cleanSecret(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  return /[\r\n]/.test(raw) ? '' : raw;
}

function findCookieInObject(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8) return '';
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'traeCookie') {
      const cookie = cleanSecret(entry);
      if (cookie.length > 50) return cookie;
    }
  }
  for (const entry of Object.values(value)) {
    if (entry && typeof entry === 'object') {
      const found = findCookieInObject(entry, depth + 1);
      if (found) return found;
    }
  }
  return '';
}

function resolveTraeCookie({ dataDir, env = process.env, traeCookie } = {}) {
  const explicit = cleanSecret(traeCookie);
  if (explicit) return explicit;
  const fromEnv = cleanSecret(env.TOKEN_MONITOR_TRAE_COOKIE) || cleanSecret(env.TRAE_COOKIE);
  if (fromEnv) return fromEnv;
  if (!dataDir) return '';
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'credentials.json'), 'utf8'));
    return findCookieInObject(raw);
  } catch (_) {
    return '';
  }
}

function timeoutSignal(timeoutMs, outerSignal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return outerSignal && typeof AbortSignal.any === 'function' ? AbortSignal.any([outerSignal, timeout]) : timeout;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

function extractUsageTokens(usage) {
  const details = Array.isArray(usage?.usage_group_details) ? usage.usage_group_details : [];
  const sources = details.length > 0 && details.every((d) => d && typeof d.extra_info === 'object')
    ? details.map((d) => d.extra_info)
    : [usage?.extra_info || {}];
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const extra of sources) {
    sum.input += tokenCount(extra.input_token);
    sum.output += tokenCount(extra.output_token);
    sum.cacheRead += tokenCount(extra.cache_read_token);
    sum.cacheWrite += tokenCount(extra.cache_write_token);
  }
  const detailModel = details.map((d) => d?.model_display_name).find((name) => name && name !== '-') || '';
  const model = canonicalModelName(
    normalizeAgentModel(usage?.model_name) || normalizeAgentModel(detailModel),
    ''
  );
  return { ...sum, model, total: sum.input + sum.output + sum.cacheRead + sum.cacheWrite };
}

function createTraeTokenBackfiller(options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const requestDelayMs = options.requestDelayMs ?? 120;
  const pageDelayMs = options.pageDelayMs ?? 60;
  const ledgerDays = options.ledgerDays || 90;
  const maxPages = options.maxPages || 80;
  const maxPerSweep = options.maxPerSweep || 200;
  const zeroRecheckMs = options.zeroRecheckMs || ZERO_RECHECK_MS;
  const getStore = options.getStore || (() => options.store);
  const saveStore = typeof options.saveStore === 'function' ? options.saveStore : () => {};

  let jwt = '';
  let jwtAt = 0;
  let running = false;
  let rateLimitedUntil = 0;

  async function postJson(url, body, extraHeaders, signal) {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: timeoutSignal(timeoutMs, signal)
    });
    let parsed = null;
    try { parsed = await response.json(); } catch (_) {}
    return { status: response.status, ok: response.ok, body: parsed };
  }

  function isAuthFailure(result) {
    return result.status === 401 || result.body?.code === 1001;
  }

  async function ensureToken(signal, force = false) {
    if (!force && jwt && now() - jwtAt < JWT_TTL_MS) return jwt;
    const cookie = resolveTraeCookie({
      dataDir: options.dataDir,
      env: options.env || process.env,
      traeCookie: options.traeCookie
    });
    if (!cookie) {
      const error = new Error('Trae cookie unavailable');
      error.code = 'no-cookie';
      throw error;
    }
    const result = await postJson(`${TRAE_API_ORIGIN}/cloudide/api/v3/common/GetUserToken`, {}, {
      Cookie: cookie,
      Origin: 'https://www.trae.cn',
      Referer: 'https://www.trae.cn/'
    }, signal);
    const token = cleanSecret(result.body?.Result?.Token);
    if (!result.ok || !token) throw new Error(`Trae token exchange failed (${result.status})`);
    jwt = token.replace(/^cloud-ide-jwt\s+/i, '');
    jwtAt = now();
    return jwt;
  }

  async function authedPost(url, body, signal) {
    let token = await ensureToken(signal);
    let result = await postJson(url, body, { Authorization: `Cloud-IDE-JWT ${token}` }, signal);
    if (isAuthFailure(result)) {
      token = await ensureToken(signal, true);
      result = await postJson(url, body, { Authorization: `Cloud-IDE-JWT ${token}` }, signal);
    }
    return result;
  }

  async function sweep(sweepOptions = {}) {
    if (running) return { skipped: true, reason: 'running' };
    if (typeof fetchImpl !== 'function') return { skipped: true, reason: 'no-fetch' };
    const clock = now();
    if (clock < rateLimitedUntil) return { skipped: true, reason: 'rate-limited' };
    const signal = sweepOptions.signal || options.signal;
    const shouldContinue = typeof options.shouldContinue === 'function' ? options.shouldContinue : () => true;

    running = true;
    const summary = { ok: false, fetched: 0, nonZero: 0, zero: 0, candidates: 0 };
    try {
      const store = getStore();
      if (!store) return summary;
      const endSec = Math.floor(clock / 1000);
      const startSec = endSec - ledgerDays * 86400;
      const ledgerRows = new Map();
      for (let page = 1; page <= maxPages; page += 1) {
        if (signal?.aborted || !shouldContinue()) return { ...summary, aborted: true };
        const result = await authedPost(`${TRAE_API_ORIGIN}/trae/api/v1/pay/query_user_usage_group_by_session`, {
          start_time: startSec, end_time: endSec, page_size: 20, page_num: page, usage_type: [7]
        }, signal);
        if (!result.ok || (result.body?.code !== undefined && result.body?.code !== 0)) {
          if (result.status === 429) rateLimitedUntil = now() + 5 * 60 * 1000;
          throw new Error(`Trae ledger query failed (${result.status})`);
        }
        const batch = Array.isArray(result.body?.user_usage_group_by_sessions)
          ? result.body.user_usage_group_by_sessions : [];
        for (const row of batch) {
          const sid = String(row?.session_id || '').trim();
          if (sid && !ledgerRows.has(sid)) ledgerRows.set(sid, row);
        }
        const total = Number(result.body?.total);
        if (batch.length === 0 || (Number.isFinite(total) && page * 20 >= total) || batch.length < 20) break;
        await sleep(pageDelayMs, signal);
      }

      const nativeLocal = nativeNonZeroSessionIds(options);
      const at = now();
      const candidates = [];
      for (const [sid, row] of ledgerRows) {
        if (extraTokenTotal(row.extra_info) > 0 || nativeLocal.has(sid)) continue;
        const sv = store.serverTokens?.[sid];
        if (sv) {
          if (!sv.zeroTokens) continue;
          if (at - sv.checkedAt < zeroRecheckMs) continue;
        }
        const usageTime = Number(row.usage_time) || 0;
        candidates.push({ sid, row, usageTime });
      }
      // Newest turns first so the rolling 7D / 30D windows fill immediately.
      candidates.sort((a, b) => b.usageTime - a.usageTime || a.sid.localeCompare(b.sid));
      summary.candidates = candidates.length;
      const limit = Math.min(candidates.length, maxPerSweep);

      for (let index = 0; index < limit; index += 1) {
        if (signal?.aborted || !shouldContinue()) break;
        const { sid, row, usageTime } = candidates[index];
        let result;
        try {
          result = await authedPost(`${TRAE_AGENT_ORIGIN}/api/v1/commercial/get_session_usage`, {
            session_id: sid
          }, signal);
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') break;
          logger(`trae token backfill request failed for turn: ${error.message}`);
          await sleep(requestDelayMs * 5, signal);
          continue;
        }
        if (result.status === 429) {
          rateLimitedUntil = now() + 5 * 60 * 1000;
          logger('trae token backfill rate limited; pausing sweeps for 5 minutes');
          break;
        }
        if (!result.ok || isAuthFailure(result)) continue;
        const usage = result.body?.user_usage_group_by_session
          || result.body?.data?.user_usage_group_by_session
          || null;
        if (!usage || typeof usage !== 'object') continue;
        if (result.body?.code !== undefined && result.body?.code !== 0) continue;

        const parsed = extractUsageTokens(usage);
        const model = canonicalModelName(parsed.model, row.model_name);
        const previousUsageTime = store.serverTokens[sid]?.usageTimeSec;
        store.serverTokens[sid] = {
          input: parsed.input,
          output: parsed.output,
          cacheRead: parsed.cacheRead,
          cacheWrite: parsed.cacheWrite,
          model,
          ...(usageTime > 0
            ? { usageTimeSec: usageTime }
            : previousUsageTime ? { usageTimeSec: previousUsageTime } : {}),
          ledgerCredits: Number(row.credits_float) || 0,
          checkedAt: now(),
          zeroTokens: parsed.total === 0,
          source: 'trae:get_session_usage'
        };
        summary.fetched += 1;
        if (parsed.total > 0) summary.nonZero += 1;
        else summary.zero += 1;

        if (summary.fetched % 4 === 0 || index === limit - 1) {
          saveStore();
          options.onBatch?.(summary);
        }
        await sleep(requestDelayMs, signal);
      }

      saveStore();
      summary.ok = true;
      return summary;
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') return { ...summary, aborted: true };
      logger(`trae token backfill sweep failed: ${error.message}`);
      try { saveStore(); } catch (_) {}
      return summary;
    } finally {
      running = false;
    }
  }

  return {
    sweep,
    get running() { return running; }
  };
}

module.exports = {
  TRAE_AGENT_ORIGIN,
  TRAE_API_ORIGIN,
  createTraeTokenBackfiller,
  extractUsageTokens,
  findCookieInObject,
  resolveTraeCookie
};
