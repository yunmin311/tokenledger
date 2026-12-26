'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  extraTokenTotal,
  ingestTraeHubFiles,
  localDayKey,
  normalizeBridgeStore,
  readBridgeStore,
  saveBridgeStore,
  simulateDayTotals,
  syncTraeTokenCache
} = require('../../src/shared/providers/trae/tokenCache');
const {
  createTraeTokenBackfiller,
  extractUsageTokens
} = require('../../src/shared/providers/trae/tokenBackfill');
const {
  captureLiveDailyHistory,
  graphFromDailyHistoryArchive,
  readDailyHistoryArchive,
  reconcileTraeDailyHistory,
  retainLiveDailyHistory
} = require('../../src/shared/dailyHistoryArchive');
const { parseGraphResult } = require('../../src/shared/history');
const { normalizePeriod } = require('../../src/shared/usage');
const {
  applySessionUsageArchive,
  captureSessionUsageArchive,
  updateSessionUsageArchive
} = require('../../src/shared/usage/sessionUsageArchive');

function makeTemp(t, prefix = 'tl-trae-core-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function pathsFor(root) {
  const dataDir = path.join(root, 'data');
  const homeDir = path.join(root, 'home');
  const tokscaleDir = path.join(root, 'tokscale');
  const sessionsDir = path.join(tokscaleDir, 'trae-cache', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  return { dataDir, homeDir, tokscaleDir, sessionsDir, env: { ...process.env, TOKSCALE_CONFIG_DIR: tokscaleDir, APPDATA: dataDir } };
}

function hubLine(taskId, seq, type, data) {
  return JSON.stringify({ task_id: taskId, seq, type, data: JSON.stringify(data) });
}

function ledgerRow(sid, timeSec, model, extra, credits = 1.5) {
  return {
    session_id: sid, usage_time: timeSec, model_name: model, credits_float: credits,
    extra_info: { input_token: 0, output_token: 0, cache_read_token: 0, cache_write_token: 0, ...(extra || {}) }
  };
}

test('simulated tokscale totals dedup by session_id in code-unit filename order', () => {
  const files = [
    { name: 'usage-agent.json', rows: [ledgerRow('a', 100, 'kimi-k3.2-flash', { input_token: 100 })] },
    { name: 'usage-2026.json', rows: [ledgerRow('a', 100, 'kimi-k3.2-flash', { input_token: 999 }), ledgerRow('b', 100, 'deepseek-v4.1-flash', { input_token: 50, cache_read_token: 10 })] }
  ];
  // 'usage-2026...' sorts before 'usage-agent...' under code-unit order, so
  // its s1 copy wins dedup: this is why ledger copies must be patched too.
  assert.equal([...simulateDayTotals(files).values()].reduce((x, y) => x + y, 0), 1059);
  const reversed = simulateDayTotals([files[1], { ...files[0], name: 'usage-0000-agent.json' }]);
  assert.equal([...reversed.values()].reduce((x, y) => x + y, 0), 160);
});

test('zero-token ledger copies patched to canonical values never shadow or duplicate native or live tokens', (t) => {
  const root = makeTemp(t);
  const p = pathsFor(root);
  const now = new Date(2026, 11, 25, 12, 0, 0).getTime();
  const sid = '6b27fdcce611bdf740946bb4';
  const nativeSid = '6af7322bb02eadf7407e3e0f';
  const nativeSec = Math.floor(new Date(2026, 10, 13, 10).getTime() / 1000);
  fs.writeFileSync(path.join(p.sessionsDir, 'usage-20261113T000000.000.json'), JSON.stringify([
    ledgerRow(nativeSid, nativeSec, 'DeepSeek-V4.1-Flash', { input_token: 1000, output_token: 50, cache_read_token: 200 })
  ]));
  // Overlapping stale zero copy for nativeSid plus zero row for sid.
  fs.writeFileSync(path.join(p.sessionsDir, 'usage-20261225T000000.000.json'), JSON.stringify([
    ledgerRow(nativeSid, nativeSec, 'DeepSeek-V4.1-Flash', {}),
    ledgerRow(sid, Math.floor(new Date(2026, 11, 21, 10).getTime() / 1000), 'DeepSeek-V4.1-Flash-1214', {})
  ]));

  const store = normalizeBridgeStore({
    serverTokens: {
      [sid]: { input: 5000, output: 200, cacheRead: 1200, cacheWrite: 0, model: 'deepseek-v4.1-flash-1214', checkedAt: now, usageTimeSec: Math.floor(new Date(2026, 11, 21, 10).getTime() / 1000) }
    }
  });
  const r1 = syncTraeTokenCache({ ...p, store, now });
  assert.equal(r1.changed, true);
  assert.ok(r1.changedPastUsage);

  const nativeFile = JSON.parse(fs.readFileSync(path.join(p.sessionsDir, 'usage-20261113T000000.000.json'), 'utf8'));
  assert.equal(nativeFile[0].extra_info.input_token, 1000, 'native nonzero ledger row untouched');
  const newFile = JSON.parse(fs.readFileSync(path.join(p.sessionsDir, 'usage-20261225T000000.000.json'), 'utf8'));
  const patchedSid = newFile.find((row) => row.session_id === sid);
  assert.equal(patchedSid.extra_info.input_token, 5000);
  assert.equal(patchedSid.model_name, 'deepseek-v4.1-flash', 'snapshot suffix normalized so model row does not split');
  const bridgeRows = JSON.parse(fs.readFileSync(path.join(p.sessionsDir, 'usage-agent.json'), 'utf8'));
  assert.equal(bridgeRows.length, 2, 'both native mirror and backfilled row present, no duplicate');

  // Simulate tokscale scanning every usage*.json file in name order.
  const onDisk = fs.readdirSync(p.sessionsDir).filter((n) => n.startsWith('usage') && n.endsWith('.json'))
    .map((name) => ({ name, rows: JSON.parse(fs.readFileSync(path.join(p.sessionsDir, name), 'utf8')) }));
  const dayTotals = simulateDayTotals(onDisk);
  assert.equal(dayTotals.get('2026-12-21'), 5000 + 200 + 1200, 'input + output + cacheRead counted once');
  assert.equal(dayTotals.get(localDayKey(nativeSec * 1000)), 1000 + 50 + 200);

  saveBridgeStore(store, { dataDir: p.dataDir });
  const r2 = syncTraeTokenCache({ ...p, now });
  assert.equal(r2.changed, false, 'second pass reads persisted store and is a no-op');

  // Later native ledger gains nonzero tokens for sid: native wins over serverTokens and hub.
  const liveHub = ingestTraeHubFiles(store, [], now);
  assert.equal(liveHub, 0);
  const store2 = normalizeBridgeStore(store);
  store2.events[`${sid}:1`] = { at: now, taskId: sid, userId: sid, sessionId: sid, model: 'deepseek-v4.1-flash', input: 9000, output: 500, cacheRead: 0, cacheWrite: 0 };
  syncTraeTokenCache({ ...p, store: store2, now });
  const rowsAfterHub = JSON.parse(fs.readFileSync(path.join(p.sessionsDir, 'usage-agent.json'), 'utf8'));
  const hubRow = rowsAfterHub.find((row) => row.session_id === sid);
  assert.equal(hubRow.extra_info.input_token, 9000, 'live hub turn overrides backfill for the same turn without adding');
  assert.equal(rowsAfterHub.filter((row) => row.session_id === sid).length, 1);

  // Native cache row now carries native tokens -> canonical switches to native (no double count).
  const files = JSON.parse(fs.readFileSync(path.join(p.sessionsDir, 'usage-20261225T000000.000.json'), 'utf8'));
  const target = files.find((row) => row.session_id === sid);
  target.extra_info.input_token = 6000;
  target.extra_info.output_token = 300;
  fs.writeFileSync(path.join(p.sessionsDir, 'usage-20261225T000000.000.json'), JSON.stringify(files));
  syncTraeTokenCache({ ...p, store: store2, now });
  const bridgeFinal = JSON.parse(fs.readFileSync(path.join(p.sessionsDir, 'usage-agent.json'), 'utf8')).find((row) => row.session_id === sid);
  assert.equal(bridgeFinal.extra_info.input_token, 6000);
  assert.equal(bridgeFinal.extra_info.output_token, 300);
});

test('hub ingestion never invents deepseek when model_config is absent and reads stream timestamps', () => {
  const store = normalizeBridgeStore({});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-hub-ingest-'));
  try {
    const file = path.join(root, 't.jsonl');
    const task = 'task123';
    const atMs = new Date(2026, 11, 20, 9, 15, 0).getTime();
    fs.writeFileSync(file, [
      hubLine(task, 1, 'metadata', { session_id: 'chat1', reply_to_message_id: task, chat_start_time: atMs }),
      hubLine(task, 20, 'context_usage', { updated_at: Math.floor((atMs + 5000) / 1000) }),
      hubLine(task, 21, 'token_usage', { prompt_tokens: 100, completion_tokens: 10, reply_to_message_id: task })
    ].join('\n') + '\n');
    assert.equal(ingestTraeHubFiles(store, [file], atMs + 3600_000), 1);
    const ev = store.events[`${task}:21`];
    assert.equal(ev.at, atMs + 5000, 'uses stream context timestamp rather than import time');
    assert.equal(ev.model, 'trae-unknown', 'no fabricated deepseek fallback');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('backfiller fetches get_session_usage for zero-token ledger rows and stores verbatim server tokens', async (t) => {
  const root = makeTemp(t);
  const p = pathsFor(root);
  fs.mkdirSync(p.dataDir, { recursive: true });
  fs.writeFileSync(path.join(p.dataDir, 'credentials.json'), JSON.stringify({
    credentials: { providers: { trae: { accountSlots: [{ values: { traeCookie: 'session_key=fake-cookie-value-for-unit-test-1234567890' } }] } } }
  }));
  const recentSec = Math.floor(new Date(2026, 11, 22, 13, 0, 0).getTime() / 1000);
  const olderSec = Math.floor(new Date(2026, 11, 14, 13, 0, 0).getTime() / 1000);
  const calls = [];
  const fetchMock = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url, hasAuth: Boolean(init.headers.Authorization || init.headers.Cookie) });
    if (url.includes('GetUserToken')) {
      return { ok: true, status: 200, json: async () => ({ Result: { Token: 'fake-jwt-token-for-unit-test' } }) };
    }
    if (url.includes('query_user_usage_group_by_session')) {
      assert.deepEqual(body.usage_type, [7]);
      assert.equal(body.page_size, 20);
      return {
        ok: true, status: 200,
        json: async () => ({
          total: 3,
          user_usage_group_by_sessions: [
            { session_id: 'turn-new', usage_time: recentSec, model_name: 'DeepSeek-V4.1-Flash-1214', credits_float: 10.25, extra_info: { input_token: 0, output_token: 0 } },
            { session_id: 'turn-old', usage_time: olderSec, model_name: 'DeepSeek-V4.1-Flash', credits_float: 5.5, extra_info: { input_token: 0, output_token: 0 } },
            { session_id: 'turn-zero', usage_time: olderSec, model_name: '', credits_float: 0, extra_info: { input_token: 0, output_token: 0 } }
          ]
        })
      };
    }
    if (url.includes('get_session_usage')) {
      const responses = {
        'turn-new': { model_name: 'DeepSeek-V4.1-Flash-1214', usage_time: 0, extra_info: { input_token: 12345, output_token: 678, cache_read_token: 12000, cache_write_token: 0 } },
        'turn-old': { model_name: 'DeepSeek-V4.1-Flash', usage_time: 0, extra_info: { input_token: 2000, output_token: 100, cache_read_token: 0, cache_write_token: 0 } },
        'turn-zero': { model_name: '-', usage_time: 0, extra_info: { input_token: 0, output_token: 0, cache_read_token: 0, cache_write_token: 0 } }
      };
      const usage = responses[body.session_id];
      return { ok: true, status: 200, json: async () => ({ user_usage_group_by_session: usage }) };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const store = normalizeBridgeStore({});
  let savedCount = 0;
  const backfiller = createTraeTokenBackfiller({
    ...p,
    fetch: fetchMock,
    requestDelayMs: 0,
    pageDelayMs: 0,
    getStore: () => store,
    saveStore: () => { savedCount += 1; }
  });
  const result = await backfiller.sweep();
  assert.equal(result.ok, true);
  assert.equal(result.fetched, 3);
  assert.equal(result.nonZero, 2);
  assert.equal(result.zero, 1);
  assert.ok(savedCount > 0);
  assert.equal(store.serverTokens['turn-new'].input, 12345);
  assert.equal(store.serverTokens['turn-new'].cacheRead, 12000);
  assert.equal(store.serverTokens['turn-new'].usageTimeSec, recentSec, 'uses ledger usage_time, not zero from get_session_usage');
  assert.equal(store.serverTokens['turn-new'].model, 'deepseek-v4.1-flash');
  assert.equal(store.serverTokens['turn-old'].input, 2000);
  assert.equal(store.serverTokens['turn-zero'].zeroTokens, true);
  assert.equal(store.serverTokens['turn-zero'].input, 0);
  assert.equal(store.serverTokens['turn-zero'].model, 'trae-unknown');

  // Order: newest candidates queried before older ones.
  const detailCalls = calls.filter((c) => c.url.includes('get_session_usage'));
  assert.equal(detailCalls.length, 3);
  assert.ok(calls.every((c) => c.hasAuth), 'credentials never omitted');

  // Second sweep skips settled nonzero entries and recently checked zero rows.
  await backfiller.sweep();
  assert.equal(calls.filter((c) => c.url.includes('get_session_usage')).length, 3);
});

test('extractUsageTokens sums multi-detail extra_info without adding cache twice', () => {
  const parsed = extractUsageTokens({
    model_name: '-',
    extra_info: { input_token: 1, output_token: 1 },
    usage_group_details: [
      { model_display_name: 'DeepSeek-V4.1-Flash-1214', extra_info: { input_token: 100, output_token: 10, cache_read_token: 80, cache_write_token: 0 } },
      { model_display_name: 'DeepSeek-V4.1-Flash-1214', extra_info: { input_token: 50, output_token: 5, cache_read_token: 40, cache_write_token: 0 } }
    ]
  });
  assert.equal(parsed.input, 150);
  assert.equal(parsed.output, 15);
  assert.equal(parsed.cacheRead, 120);
  assert.equal(parsed.model, 'deepseek-v4.1-flash');
});

test('reconcileTraeDailyHistory fills pre-since backfills and liveDays in both calendar and legacy files', (t) => {
  const dir = makeTemp(t, 'tl-trae-history-');
  const timeZone = 'Asia/Shanghai';
  const todayKey = '2026-12-25';
  const baseOptions = { env: { ...process.env, TOKEN_MONITOR_SHARED_DIR: dir }, timeZone, todayKey };
  // Legacy history with pre-since liveDays where trae is 0.
  const legacy = {
    version: 1,
    days: {
      '2026-12-20': { date: '2026-12-20', activeTimeMs: 0, observations: [{ client: 'claude', modelId: 'opus', tokens: 1000, cost: 1, messages: 1 }] },
      '2026-12-25': { date: '2026-12-25', activeTimeMs: 0, observations: [{ client: 'claude', modelId: 'opus', tokens: 2000, cost: 2, messages: 1 }] }
    },
    liveDays: {
      '2026-12-25': { date: '2026-12-25', activeTimeMs: 0, observations: [{ client: 'claude', modelId: 'opus', tokens: 9000, cost: 9, messages: 1 }] }
    }
  };
  fs.writeFileSync(path.join(dir, 'daily-history-archive.json'), JSON.stringify(legacy));
  retainLiveDailyHistory(legacy.liveDays['2026-12-25'] ? {
    totalTokens: 9000, costUsd: 9, clients: { claude: 9000 }, clientCosts: { claude: 9 },
    models: { opus: 9000 }, modelCosts: { opus: 9 }, clientModels: { claude: { opus: 9000 } }, clientModelCosts: { claude: { opus: 9 } }
  } : null, baseOptions);

  const graph = [{
    contributions: [
      { date: '2026-12-20', clients: [{ client: 'trae', modelId: 'deepseek-v4.1-flash', tokens: { input: 100000, output: 2000, cacheRead: 50000, cacheWrite: 0 }, cost: 0, messages: 3 }] },
      { date: '2026-12-25', clients: [{ client: 'trae', modelId: 'deepseek-v4.1-flash', tokens: { input: 300000, output: 4000, cacheRead: 100000, cacheWrite: 0 }, cost: 0, messages: 4 }] }
    ]
  }];
  const livePeriod = {
    totalTokens: 394000, costUsd: 0, clients: { trae: 404000 },
    clientCosts: { trae: 0 }, models: { 'deepseek-v4.1-flash': 404000 }, modelCosts: { 'deepseek-v4.1-flash': 0 },
    clientModels: { trae: { 'deepseek-v4.1-flash': 404000 } }, clientModelCosts: { trae: { 'deepseek-v4.1-flash': 0 } },
    cacheReadTokens: 100000, outputTokens: 4000, clientCacheReads: { trae: 100000 }, clientOutputs: { trae: 4000 },
    modelCacheReads: { 'deepseek-v4.1-flash': 100000 }, modelOutputs: { 'deepseek-v4.1-flash': 4000 },
    capabilities: { tokenComponents: true }
  };

  reconcileTraeDailyHistory(graph, { ...baseOptions, livePeriod, reconcilePast: true });

  const activeGraph = graphFromDailyHistoryArchive([], readDailyHistoryArchive(baseOptions), { timeZone, todayKey });
  const activeParsed = parseGraphResult(activeGraph);
  const d20 = activeParsed.contributions.find((row) => row.date === '2026-12-20');
  const d25 = activeParsed.contributions.find((row) => row.date === '2026-12-25');
  assert.equal(d20.perClient.trae.tokens, 152000);
  assert.equal(d20.perModel['deepseek-v4.1-flash'].tokens, 152000);
  assert.equal(d25.perModel['deepseek-v4.1-flash'].tokens, 404000, 'today uses live trae in liveDays');
  assert.ok(Object.values(activeParsed.contributions.flatMap((r) => Object.keys(r.perClient))).includes('claude'));

  const legacyFile = path.join(dir, 'daily-history-archive.json');
  const legacyArchive = readDailyHistoryArchive({ path: legacyFile });
  assert.ok(Object.values(legacyArchive.liveDays['2026-12-25'].observations).some((o) => o.client === 'trae' && o.tokens === 404000));
  assert.ok(Object.values(legacyArchive.days['2026-12-25'].observations).some((o) => o.client === 'trae' && o.tokens > 0));

  // Live-day capture with authoritative clients keeps trae even when whole-day total shrinks.
  const shrunk = captureLiveDailyHistory(legacyArchive, { ...livePeriod, totalTokens: 5000, clients: { trae: 404000 } }, {
    todayKey, authoritativeLiveClients: ['trae']
  });
  assert.ok(Object.values(shrunk.liveDays[todayKey].observations).some((o) => o.client === 'trae' && o.tokens === 404000));
});

test('session usage archive retires prototype trae:agent- rows to non-replaying zeros', () => {
  const day = new Date();
  const mkSummary = (sessions) => {
    const total = sessions.reduce((sum, s) => sum + s.totalTokens, 0);
    const period = () => normalizePeriod({
      totalTokens: total, costUsd: 0, clients: total ? { trae: total } : {}, models: total ? { 'deepseek-v4.1-flash': total } : {},
      clientModels: total ? { trae: { 'deepseek-v4.1-flash': total } } : {},
      sessions: Object.fromEntries(sessions.map((s) => [`trae:${s.sessionId}`, {
        client: 'trae', sessionId: s.sessionId, totalTokens: s.totalTokens, costUsd: 0, models: { 'deepseek-v4.1-flash': s.totalTokens }
      }]))
    });
    return { today: period(), month: period(), allTime: period() };
  };
  const oldProto = { sessionId: 'agent-chat1-2026-12-25', totalTokens: 500, costUsd: 0 };
  const archive = captureSessionUsageArchive({}, mkSummary([oldProto]), day, { canonicalSummary: true });
  const freshProto = mkSummary([]);
  const zeroed = updateSessionUsageArchive(archive, freshProto, day, { canonicalSummary: true });
  assert.equal(zeroed.archive.sessions['trae:agent-chat1-2026-12-25'].periods.allTime.totalTokens, 0);

  const nextSummary = mkSummary([{ sessionId: 'usermsg123', totalTokens: 500, costUsd: 0 }]);
  const captured = captureSessionUsageArchive(zeroed.archive, nextSummary, day, { canonicalSummary: true });
  const projected = applySessionUsageArchive(nextSummary, captured, { now: day, canonical: true, canonicalSummary: true });
  assert.equal(projected.allTime.clients.trae, 500);
  assert.equal(projected.allTime.totalTokens, 500);
  assert.equal(Object.keys(projected.allTime.sessions).length, 1);
});

test('normalizeBridgeStore and save/load round-trip keeps server tokens', (t) => {
  const root = makeTemp(t);
  const store = normalizeBridgeStore({ serverTokens: { a: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, model: 'DeepSeek-V4.1-Flash-1214', checkedAt: Date.now(), usageTimeSec: 123456 } } });
  saveBridgeStore(store, { dataDir: root });
  const loaded = readBridgeStore({ dataDir: root });
  assert.equal(loaded.serverTokens.a.input, 10);
  assert.equal(loaded.serverTokens.a.model, 'deepseek-v4.1-flash');
  assert.equal(loaded.serverTokens.a.usageTimeSec, 123456);
  assert.equal(extraTokenTotal({ input_token: 1, output_token: 2, cache_read_token: 3, cache_write_token: 4 }), 10);
  assert.match(localDayKey(Date.now()), /^\d{4}-\d{2}-\d{2}$/);
});
