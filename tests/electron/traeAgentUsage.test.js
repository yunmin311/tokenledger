'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  createTraeAgentUsageBridge,
  normalizeAgentModel
} = require('../../src/electron/traeAgentUsage');

const TASK = '6b2e8119b4af56f8931956ef';
const SESSION = '6b1a4794d3d7517acf9e5e62';
const NOW = new Date(2026, 11, 25, 22, 30, 0).getTime();

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-trae-agent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const homeDir = path.join(root, 'home');
  const tokscaleDir = path.join(root, 'tokscale');
  const hubDir = path.join(homeDir, '.trae-cn', 'hub_event_cache', 'TraeCode', 'device-1');
  fs.mkdirSync(hubDir, { recursive: true });
  return { root, dataDir, homeDir, tokscaleDir, hubDir };
}

function line(taskId, seq, type, data) {
  return JSON.stringify({ task_id: taskId, seq, type, data: JSON.stringify(data) });
}

function usageEvent(seq, prompt, completion, extra = {}) {
  return line(TASK, seq, 'token_usage', {
    prompt_tokens: prompt,
    completion_tokens: completion,
    reasoning_tokens: 10,
    total_tokens: prompt + completion,
    ...extra
  });
}

function bridgeFor(paths, now = NOW, extra = {}) {
  return createTraeAgentUsageBridge({
    dataDir: paths.dataDir,
    homeDir: paths.homeDir,
    tokscaleDir: paths.tokscaleDir,
    leaseEnabled: false,
    now: () => now,
    ...extra
  });
}

function readBridgeRows(paths) {
  return JSON.parse(fs.readFileSync(
    path.join(paths.tokscaleDir, 'trae-cache', 'sessions', 'usage-agent.json'), 'utf8'
  ));
}

function readManifest(paths) {
  return JSON.parse(fs.readFileSync(path.join(paths.tokscaleDir, 'trae-cache', 'manifest.json'), 'utf8'));
}

test('normalizes TraeCode model snapshot and effort suffixes onto base model ids', () => {
  assert.equal(normalizeAgentModel('deepseek-v4.1-flash-1214'), 'deepseek-v4.1-flash');
  assert.equal(normalizeAgentModel('DeepSeek-V4.1-Flash'), 'deepseek-v4.1-flash');
  assert.equal(normalizeAgentModel('kimi-k3.2-flash__max'), 'kimi-k3.2-flash');
  assert.equal(normalizeAgentModel('glm-5.4'), 'glm-5.4');
  assert.equal(normalizeAgentModel('-'), '');
  assert.equal(normalizeAgentModel(''), '');
});

test('harvests token_usage keyed by user message id into tokscale Trae cache', (t) => {
  const paths = fixture(t);
  const taskFile = path.join(paths.hubDir, `${TASK}.jsonl`);
  fs.writeFileSync(taskFile, [
    line(TASK, 1, 'metadata', { session_id: SESSION, reply_to_message_id: TASK, chat_start_time: NOW - 30_000 }),
    line(TASK, 4, 'model_config', { config_name: 'deepseek-v4.1-flash-1214' }),
    usageEvent(202, 400000, 3000, { cache_read_input_tokens: 120000 }),
    usageEvent(333, 420000, 2500)
  ].join('\n') + '\n');
  const bridge = bridgeFor(paths);
  assert.equal(bridge.pollOnce(), 2);
  const rows = readBridgeRows(paths);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model_name, 'deepseek-v4.1-flash');
  assert.equal(rows[0].session_id, TASK);
  assert.equal(rows[0].extra_info.input_token, 820000);
  assert.equal(rows[0].extra_info.output_token, 5500);
  assert.equal(rows[0].extra_info.cache_read_token, 120000);
  assert.equal(rows[0].usage_time, Math.floor((NOW - 30_000) / 1000));
});

test('manifest keeps foreign entries, drops prototype agent entries, and is not required for bridge rows', (t) => {
  const paths = fixture(t);
  const traeCache = path.join(paths.tokscaleDir, 'trae-cache');
  const sessions = path.join(traeCache, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(traeCache, 'manifest.json'), JSON.stringify({
    version: 1,
    last_synced_at: 123,
    sessions: [
      { session_id: 'ledger-session', usage_time: 99, artifact_path: 'sessions/usage-ledger.json' },
      { session_id: `agent-${SESSION}-2026-12-24`, usage_time: 50, artifact_path: 'sessions/usage-agent-2026-12-24.json' }
    ]
  }));
  fs.writeFileSync(path.join(sessions, 'usage-agent-2026-12-24.json'), JSON.stringify([
    { session_id: `agent-${SESSION}-2026-12-24`, usage_time: 50, model_name: 'deepseek-v4.1-flash', extra_info: { input_token: 999, output_token: 0 } }
  ]));
  const taskFile = path.join(paths.hubDir, `${TASK}.jsonl`);
  fs.writeFileSync(taskFile, [
    line(TASK, 1, 'metadata', { session_id: SESSION, reply_to_message_id: TASK, chat_start_time: NOW - 1000 }),
    line(TASK, 4, 'model_config', { config_name: 'deepseek-v4.1-flash-1214' }),
    usageEvent(202, 100, 10)
  ].join('\n') + '\n');
  assert.equal(bridgeFor(paths).pollOnce(), 1);
  const manifest = readManifest(paths);
  assert.equal(manifest.last_synced_at, 123);
  assert.deepEqual(manifest.sessions.map((session) => session.session_id), ['ledger-session']);
  assert.deepEqual(fs.readdirSync(sessions), ['usage-agent.json']);
  assert.equal(readBridgeRows(paths)[0].session_id, TASK);
});

test('re-polling after appends adds only new events and survives the hub file disappearing', (t) => {
  const paths = fixture(t);
  const taskFile = path.join(paths.hubDir, `${TASK}.jsonl`);
  const header = [
    line(TASK, 1, 'metadata', { session_id: SESSION, reply_to_message_id: TASK, chat_start_time: NOW - 60_000 }),
    line(TASK, 4, 'model_config', { config_name: 'deepseek-v4.1-flash-1214' })
  ];
  fs.writeFileSync(taskFile, [...header, usageEvent(202, 100, 10)].join('\n') + '\n');
  const bridge = bridgeFor(paths);
  assert.equal(bridge.pollOnce(), 1);
  fs.appendFileSync(taskFile, usageEvent(333, 200, 20) + '\n');
  assert.equal(bridge.pollOnce(), 1);
  assert.equal(bridge.pollOnce(), 0);
  fs.rmSync(taskFile);
  assert.equal(bridge.pollOnce(), 0);
  const row = readBridgeRows(paths)[0];
  assert.equal(row.extra_info.input_token, 300);
  assert.equal(row.extra_info.output_token, 30);
});

test('a seed archive and live hub file deduplicate overlapping events without time drift', (t) => {
  const paths = fixture(t);
  const eventAt = NOW - 120_000;
  fs.mkdirSync(path.join(paths.dataDir, 'trae-agent-events'), { recursive: true });
  const seed = path.join(paths.dataDir, 'trae-agent-events', 'seed.jsonl');
  const sharedLines = [
    line(TASK, 1, 'metadata', { session_id: SESSION, reply_to_message_id: TASK, chat_start_time: eventAt }),
    line(TASK, 4, 'model_config', { config_name: 'deepseek-v4.1-flash-1214' }),
    line(TASK, 41, 'context_usage', { updated_at: Math.floor(eventAt / 1000) }),
    usageEvent(202, 1000, 100)
  ];
  fs.writeFileSync(seed, sharedLines.join('\n') + '\n');
  fs.writeFileSync(path.join(paths.hubDir, `${TASK}.jsonl`), [...sharedLines, usageEvent(333, 2000, 200)].join('\n') + '\n');
  const bridge = bridgeFor(paths);
  assert.equal(bridge.pollOnce(), 2);
  assert.equal(bridge.pollOnce(), 0);
  const row = readBridgeRows(paths)[0];
  assert.equal(row.extra_info.input_token, 3000);
  assert.equal(row.extra_info.output_token, 300);
});

test('two turns in the same chat session get distinct stable session ids so neither model is dropped', (t) => {
  const paths = fixture(t);
  const otherTask = '6b2e8200b4af56f893195700';
  fs.writeFileSync(path.join(paths.hubDir, `${TASK}.jsonl`), [
    line(TASK, 1, 'metadata', { session_id: SESSION, reply_to_message_id: TASK, chat_start_time: NOW - 60_000 }),
    line(TASK, 4, 'model_config', { config_name: 'deepseek-v4.1-flash-1214' }),
    usageEvent(10, 100, 10)
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(paths.hubDir, `${otherTask}.jsonl`), [
    line(otherTask, 1, 'metadata', { session_id: SESSION, reply_to_message_id: otherTask, chat_start_time: NOW - 30_000 }),
    line(otherTask, 4, 'model_config', { config_name: 'kimi-k3.2-flash' }),
    line(otherTask, 11, 'token_usage', { prompt_tokens: 500, completion_tokens: 50 })
  ].join('\n') + '\n');
  assert.equal(bridgeFor(paths).pollOnce(), 2);
  const rows = readBridgeRows(paths);
  assert.deepEqual(rows.map((row) => row.session_id), [TASK, otherTask].sort());
  assert.deepEqual(rows.map((row) => row.model_name).sort(), ['deepseek-v4.1-flash', 'kimi-k3.2-flash']);
});

test('a non-holder process does not poll or write the shared store while the lease is fresh', async (t) => {
  const paths = fixture(t);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.writeFileSync(path.join(paths.dataDir, 'trae-agent-bridge.lease'), JSON.stringify({
    pid: process.pid === 1 ? 2 : process.pid + 100000, at: Date.now()
  }));
  // Keep the other pid's record from expiring and inject liveness via pidIsAlive.
  const bridge = createTraeAgentUsageBridge({
    dataDir: paths.dataDir,
    homeDir: paths.homeDir,
    tokscaleDir: paths.tokscaleDir,
    pidIsAlive: () => true,
    intervalMs: 15,
    initialBackfillDelayMs: 60_000,
    unrefTimer: false
  });
  // Rewrite lease with a fake foreign pid that pidIsAlive reports alive.
  fs.writeFileSync(path.join(paths.dataDir, 'trae-agent-bridge.lease'), JSON.stringify({ pid: 99999901, at: Date.now() }));
  t.after(() => bridge.stop());
  bridge.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  bridge.stop();
  assert.equal(fs.existsSync(path.join(paths.dataDir, 'trae-agent-usage.json')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(paths.dataDir, 'trae-agent-bridge.lease'), 'utf8')).pid, 99999901);
});
