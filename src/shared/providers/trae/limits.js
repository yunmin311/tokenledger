'use strict';

const { BROWSER_USER_AGENT } = require('../../browserUserAgent');
const { hashKey } = require('../../hashKey');
const { normalizeLimitProvider } = require('../../limits/core');
const { numberOrNull } = require('../../limits/providerHelpers');
const { runWithProbeDeadline } = require('../../probeDeadline');
const spendHistory = require('./spendHistory');

const TRAE_FETCH_TIMEOUT_MS = 12_000;
const TRAE_API_ORIGIN = 'https://api.trae.cn';
const TRAE_ENT_USAGE_PATH = '/trae/api/v2/pay/ide_user_ent_usage';

function cleanSecret(value) {
  if (typeof value !== 'string') return '';
  let raw = value.trim();
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim();
  }
  return /[\r\n]/.test(raw) ? '' : raw;
}

// Deliberately not the shared firstSetting: a Trae credential goes into a
// request header, so it must be cleaned by the local cleanSecret above, which
// also rejects a value carrying CR/LF.
function firstSetting(options, env, settingName, envNames) {
  const explicit = cleanSecret(options?.[settingName]);
  if (explicit) return explicit;
  for (const name of envNames) {
    const value = cleanSecret(env?.[name]);
    if (value) return value;
  }
  return '';
}

function traeAccessToken(env = process.env, options = {}) {
  return firstSetting(options, env, 'traeAccessToken', [
    'TOKEN_MONITOR_TRAE_ACCESS_TOKEN',
    'TRAE_ACCESS_TOKEN'
  ])
    .replace(/^authorization\s*:\s*/i, '')
    .replace(/^cloud-ide-jwt\s+/i, '')
    .trim();
}

function traeDeviceId(env = process.env, options = {}) {
  return firstSetting(options, env, 'traeDeviceId', [
    'TOKEN_MONITOR_TRAE_DEVICE_ID',
    'TRAE_DEVICE_ID'
  ]);
}

function traeCookie(env = process.env, options = {}) {
  return firstSetting(options, env, 'traeCookie', [
    'TOKEN_MONITOR_TRAE_COOKIE', 'TRAE_COOKIE'
  ]).replace(/^cookie\s*:\s*/i, '').trim();
}

function traeEntUsageUrl() {
  return `${TRAE_API_ORIGIN}${TRAE_ENT_USAGE_PATH}`;
}

function entitlementPacks(body) {
  if (Array.isArray(body?.user_entitlement_pack_list)) return body.user_entitlement_pack_list;
  if (Array.isArray(body?.userEntitlementPackList)) return body.userEntitlementPackList;
  throw new Error('Trae credits response has no entitlement pack list');
}

function parseTraeEntUsage(body) {
  const packs = entitlementPacks(body);
  let limit = 0;
  let used = 0;
  let activePackCount = 0;

  for (const pack of packs) {
    const rawLimit = pack?.entitlement_base_info?.quota?.credits_limit
      ?? pack?.entitlementBaseInfo?.quota?.creditsLimit;
    const rawUsed = pack?.usage?.credits_amount ?? pack?.usage?.creditsAmount;
    const quota = pack?.entitlement_base_info?.quota ?? pack?.entitlementBaseInfo?.quota;
    const packLimit = numberOrNull(rawLimit);
    const packUsed = numberOrNull(rawUsed);

    // A pack whose quota carries no credits_limit is a feature entitlement
    // (free-tier solo toggles), not balance, and contributes nothing. Usage on
    // such a pack — or a pack with no quota at all — is a shape whose spend we
    // cannot sum, so a partial aggregate stays unsafe to publish.
    if (packLimit === null) {
      if (quota && packUsed === null) continue;
      throw new Error('Trae credits response contains an unusable active entitlement pack');
    }
    // An untouched pack reports an empty usage object: zero consumed, not malformed.
    const consumed = packUsed === null ? 0 : packUsed;

    // Zero-limit rows do not contribute to the spendable balance. Any other
    // unusable row makes a partial aggregate unsafe to publish.
    if (packLimit === 0 && consumed === 0) continue;
    activePackCount += 1;
    if (packLimit <= 0 || consumed < 0) {
      throw new Error('Trae credits response contains an unusable active entitlement pack');
    }
    limit += packLimit;
    used += consumed;
  }

  if (activePackCount === 0) throw new Error('Trae credits response has no usable entitlement packs');
  // Preserve reported usage even when it exceeds an individual pack or the
  // aggregate limit. Present the spendable balance as exhausted rather than
  // treating an otherwise numeric response as unavailable.
  const remaining = Math.max(0, limit - used);
  const usedPercent = Math.min(100, (used / limit) * 100);
  return {
    packCount: activePackCount,
    window: {
      kind: 'billing',
      label: 'Credits',
      metric: 'credits',
      currency: 'CREDITS',
      used,
      limit,
      remaining,
      usedPercent,
      remainingPercent: 100 - usedPercent,
      resetsAt: null,
      showMeter: true
    }
  };
}

function fetchJsonWithDeadline(url, init, deps = {}) {
  const deadlineMs = Number(deps.traeFetchTimeoutMs || deps.fetchTimeoutMs || TRAE_FETCH_TIMEOUT_MS);
  return runWithProbeDeadline(
    async ({ signal }) => {
      const response = await (deps.fetch || fetch)(url, { ...init, signal });
      const body = response.ok ? await response.json() : null;
      return { response, body };
    },
    { signal: deps.signal, deadlineMs }
  );
}

// The credit balance is the sum of grant packs (welcome offer, daily check-in,
// monthly login, student verification…), and the web dashboard shows exactly
// that breakdown. The API returns one entry per pack — 14 identical "签到奖励"
// rows in practice — so aggregate by name before it becomes a tooltip.
function creditGrantRows(packs) {
  const byName = new Map();
  for (const pack of Array.isArray(packs) ? packs : []) {
    if (!pack || pack.is_hide === true) continue;
    const quota = pack.quota || pack.entitlement_base_info?.quota || {};
    const limit = Number(quota.credits_limit);
    if (!Number.isFinite(limit) || limit <= 0) continue;
    const usedRaw = Number(pack?.usage?.credits_amount);
    const used = Number.isFinite(usedRaw) ? usedRaw : 0;
    const remaining = Math.max(0, limit - used);
    if (remaining <= 0) continue;
    const name = String(pack.display_desc || pack.group_name || '').trim().slice(0, 24);
    if (!name) continue;
    const exp = Number(pack.expire_time);
    const expiresAt = Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
    const entry = byName.get(name);
    if (!entry) {
      byName.set(name, { limit, remaining, expiresAt, count: 1 });
      continue;
    }
    entry.limit += limit;
    entry.remaining += remaining;
    entry.count += 1;
    if (expiresAt !== null && (entry.expiresAt === null || expiresAt < entry.expiresAt)) entry.expiresAt = expiresAt;
  }
  const amount = (value) => value.toLocaleString('en-US', { maximumFractionDigits: 2 });
  const rows = [...byName.entries()]
    .sort(([, a], [, b]) => (a.expiresAt || Infinity) - (b.expiresAt || Infinity))
    .map(([name, entry]) => {
      const date = entry.expiresAt === null
        ? ''
        : new Date(entry.expiresAt).toISOString().slice(0, 10);
      const label = entry.count > 1 ? `${name} ×${entry.count}` : name;
      return [label, `${amount(entry.remaining)} / ${amount(entry.limit)}`, date];
    });
  return rows.length > 0 ? rows : undefined;
}

// The per-session ledger is the only Trae surface that dates its own usage, so
// it answers what the cumulative counter cannot: how much was spent today, and
// on which model. Sampled balances could only ever measure the window the app
// happened to be running in.
function localDayKey(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

async function fetchTraeSessionUsage(post, token, { now, days, maxPages }) {
  const endMs = now;
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  from.setDate(from.getDate() - (days - 1));
  const start = Math.floor(from.getTime() / 1000);
  const end = Math.floor(endMs / 1000);
  const rows = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const body = await post('/trae/api/v1/pay/query_user_usage_group_by_session', {
      start_time: start, end_time: end, page_size: 20, page_num: page, usage_type: [7]
    }, { Authorization: `Cloud-IDE-JWT ${token}` });
    const batch = Array.isArray(body?.user_usage_group_by_sessions) ? body.user_usage_group_by_sessions : [];
    rows.push(...batch);
    const total = Number(body?.total);
    if (batch.length === 0) break;
    if (Number.isFinite(total) && rows.length >= total) break;
    if (batch.length < 20) break;
  }
  return rows;
}

function summarizeTraeUsage(rows, now) {
  const today = localDayKey(now);
  const byDay = new Map();
  let todayCredits = 0;
  let todayTokens = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const seconds = Number(row?.usage_time);
    if (!Number.isFinite(seconds) || seconds <= 0) continue;
    const key = localDayKey(seconds * 1000);
    const credits = Number(row?.credits_float) || 0;
    const extra = row?.extra_info || {};
    const tokens = (Number(extra.input_token) || 0) + (Number(extra.output_token) || 0)
      + (Number(extra.cache_read_token) || 0) + (Number(extra.cache_write_token) || 0);
    const day = byDay.get(key) || { credits: 0, tokens: 0 };
    day.credits += credits;
    day.tokens += tokens;
    byDay.set(key, day);
    if (key === today) {
      todayCredits += credits;
      todayTokens += tokens;
    }
  }
  return {
    todayCredits,
    todayTokens,
    days: [...byDay.entries()].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
      .map(([day, value]) => ({ day, credits: Math.round(value.credits * 100) / 100, tokens: value.tokens }))
  };
}

async function fetchTraeWebCredits(cookie, deps) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Cookie: cookie,
    Origin: 'https://www.trae.cn',
    Referer: 'https://www.trae.cn/',
    'User-Agent': BROWSER_USER_AGENT
  };
  async function post(path, body, extraHeaders = {}) {
    const result = await fetchJsonWithDeadline(`${TRAE_API_ORIGIN}${path}`, {
      method: 'POST', headers: { ...headers, ...extraHeaders },
      body: JSON.stringify(body), redirect: 'error', credentials: 'omit'
    }, deps);
    if (!result.response.ok || result.body?.code === 1001) {
      const error = new Error('Trae web credits request failed');
      error.status = [401, 403].includes(result.response.status) || result.body?.code === 1001
        ? 'unauthorized' : result.response.status === 429 ? 'sourceRateLimited' : 'unavailable';
      throw error;
    }
    return result.body;
  }
  // Exchange on every refresh; never persist or share JWTs between accounts.
  const tokenPayload = await post('/cloudide/api/v3/common/GetUserToken', {});
  const token = cleanSecret(tokenPayload?.Result?.Token);
  if (!token) throw new Error('Trae token exchange returned no usable token');
  const payload = await post('/trae/api/v2/pay/user_current_entitlement_list', {
    require_usage: true, full_data: true
  }, { Authorization: `Cloud-IDE-JWT ${token}` });
  const limit = payload?.usage_summary?.total_amount;
  const used = payload?.usage_summary?.consumed_amount;
  if (payload?.is_credits_billing !== true || !Number.isFinite(limit) || limit < 0
    || !Number.isFinite(used) || used < 0) {
    throw new Error('Trae credits response has no usable usage summary');
  }
  const usedPercent = limit > 0 ? Math.min(100, used / limit * 100) : null;
  const grants = creditGrantRows(payload?.user_entitlement_pack_list);
  // Exact, dated usage from the session ledger. A failure here must not cost the
  // card its balance, so it degrades to the sampled estimate downstream. Attached
  // non-enumerably: it is a local input to the caller, not part of the window that
  // gets normalised, serialised or sent to the Hub.
  // `sessionUsage: false` opts out for callers that only need the balance (and for
  // fixtures that assert the exact request sequence).
  let usage;
  if (deps.sessionUsage !== false) {
    try {
      const usageNow = (deps.now || Date.now)();
      usage = summarizeTraeUsage(
        await fetchTraeSessionUsage(post, token, { now: usageNow, days: 30, maxPages: 60 }),
        usageNow
      );
    } catch (_) {
      usage = null;
    }
  }
  const window = {
    kind: 'billing', label: 'Credits', metric: 'credits', currency: 'CREDITS',
    used, limit, remaining: Math.max(0, limit - used), usedPercent,
    remainingPercent: usedPercent === null ? null : 100 - usedPercent,
    resetsAt: null, showMeter: limit > 0,
    ...(grants ? { detailEntries: grants } : {})
  };
  if (usage) Object.defineProperty(window, 'usage', { value: usage, enumerable: false });
  return window;
}

async function fetchTraeLimits(options = {}, deps = {}) {
  const env = deps.env || process.env;
  const updatedAt = new Date((deps.now || Date.now)()).toISOString();
  const accessToken = traeAccessToken(env, options);
  const cookie = traeCookie(env, options);
  if (!accessToken && !cookie) {
    return normalizeLimitProvider({
      provider: 'trae',
      source: 'api',
      status: 'notConfigured',
      updatedAt,
      windows: [],
      region: 'cn'
    });
  }

  const deviceId = traeDeviceId(env, options);
  try {
    let window;
    let usage;
    if (cookie) {
      window = await fetchTraeWebCredits(cookie, deps);
      usage = window.usage || null;
    } else {
      const { response, body } = await fetchJsonWithDeadline(traeEntUsageUrl(), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Cloud-IDE-JWT ${accessToken}`,
          'X-User-Region': 'CN',
          'User-Agent': BROWSER_USER_AGENT,
          ...(deviceId ? { 'X-Device-Id': deviceId } : {})
        },
        body: '{}',
        redirect: 'error',
        credentials: 'omit'
      }, deps);
      if (!response.ok) {
        const error = new Error(`Trae credits request returned ${response.status}`);
        error.status = response.status === 401 || response.status === 403
          ? 'unauthorized'
          : response.status === 429 ? 'sourceRateLimited' : 'unavailable';
        throw error;
      }
      ({ window } = parseTraeEntUsage(body));
    }
    // Trae publishes one cumulative counter and no history, so the only way to
    // say anything about *spend* is to remember the counter between polls.
    //
    // Only when a caller hands us a store: the limits runtime resolves one path
    // for the app and the agent, while unit tests and one-off probes pass none —
    // otherwise a fixture with `used: 10` would poison the real counter and
    // manufacture a five-figure "spend" on the next real poll.
    const spend = deps.spendHistoryPath
      ? spendHistory.trackSpend({
        used: window.used,
        at: (deps.now || Date.now)(),
        options: {
          spendHistoryPath: deps.spendHistoryPath,
          env: deps.env,
          platform: deps.platform,
          homeDir: deps.homeDir
        }
      })
      : null;
    const todayKey = localDayKey((deps.now || Date.now)());
    // The session ledger can lag the running balance by a day or more. When it
    // has nothing for today, keep today's spend from the polled counter so the
    // card does not report zero while credits are actively being consumed.
    const usageHasToday = Boolean(usage && usage.days.some((entry) => entry.day === todayKey));
    // The card can only show one number; the ⓘ carries the rest: this week's
    // daily spend (poll-derived, see spendHistory) above the grant breakdown
    // that explains where the balance came from.
    if (usage && usage.days.length > 0) {
      const rows = [{ full: 'Daily spend', caption: true }];
      const dayRows = [];
      if (!usageHasToday && spend && spend.todaySpend > 0) {
        dayRows.push([todayKey.slice(5), `\u2212${spend.todaySpend.toLocaleString('en-US', { maximumFractionDigits: 2 })}`]);
      }
      for (const entry of usage.days) {
        if (dayRows.length >= 7) break;
        dayRows.push([entry.day.slice(5), `\u2212${entry.credits.toLocaleString('en-US', { maximumFractionDigits: 2 })}`]);
      }
      rows.push(...dayRows);
      const grants = Array.isArray(window?.detailEntries) ? window.detailEntries : [];
      if (grants.length > 0) {
        rows.push({ full: 'Grants', caption: true, separated: true });
        rows.push(...grants);
      }
      if (Number(window.used) > 0) {
        rows.push({ full: 'Total spent', caption: true, separated: true });
        rows.push(['Credits', Number(window.used).toLocaleString('en-US', { maximumFractionDigits: 2 })]);
      }
      window = { ...window, detailEntries: rows };
    } else if (deps.spendHistoryPath) {
      const days = spendHistory.dailyRows(spendHistory.readHistory({
        spendHistoryPath: deps.spendHistoryPath,
        env: deps.env,
        platform: deps.platform,
        homeDir: deps.homeDir
      }), { now: (deps.now || Date.now)() });
      const today = spendHistory.dayKey((deps.now || Date.now)());
      const rows = [];
      if (days.length > 0) {
        rows.push({ full: 'Daily spend', caption: true });
        for (const entry of days) {
          const label = entry.day === today ? 'Today' : entry.day.slice(5);
          rows.push([label, `\u2212${entry.spend.toLocaleString('en-US', { maximumFractionDigits: 2 })}`]);
        }
      }
      const grants = Array.isArray(window?.detailEntries) ? window.detailEntries : [];
      if (grants.length > 0) {
        rows.push({ full: 'Grants', caption: true, separated: rows.length > 0 });
        rows.push(...grants);
      }
      if (rows.length > 0) window = { ...window, detailEntries: rows };
    }
    return normalizeLimitProvider({
      provider: 'trae',
      accountKey: hashKey('trae', cookie || accessToken),
      sourceDetail: cookie ? 'managed' : 'ide',
      source: cookie ? 'web' : 'api',
      status: 'ok',
      updatedAt,
      windows: [window],
      balance: {
        amount: window.remaining,
        currency: 'CREDITS',
        // The counter itself is the only lifetime figure Trae gives; today's and
        // the rolling windows come from the poll history above.
        allTimeSpend: window.used,
        ...(usageHasToday
          ? { todaySpend: Math.round(usage.todayCredits * 100) / 100, todaySpendExact: true, todayTokens: usage.todayTokens }
          : spend
            ? {
              todaySpend: spend.todaySpend,
              weekSpend: spend.weekSpend,
              monthSpend: spend.monthSpend
            }
            : usage
              ? { todaySpend: 0, todaySpendExact: true, todayTokens: 0 }
              : {})
      },
      region: 'cn'
    });
  } catch (error) {
    return normalizeLimitProvider({
      provider: 'trae',
      source: cookie ? 'web' : 'api',
      sourceDetail: cookie ? 'managed' : 'ide',
      status: error?.status === 'timeout' ? 'unavailable' : error?.status || 'unavailable',
      updatedAt,
      windows: [],
      region: 'cn'
    });
  }
}

module.exports = {
  TRAE_API_ORIGIN,
  TRAE_FETCH_TIMEOUT_MS,
  fetchTraeLimits,
  parseTraeEntUsage,
  traeAccessToken,
  traeDeviceId,
  traeCookie,
  traeEntUsageUrl
};
