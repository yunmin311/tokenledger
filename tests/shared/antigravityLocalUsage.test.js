'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  antigravityEntries,
  mergeAntigravityEntries,
  normalizeAntigravityUnknownModels,
  usagePath,
  windowStart
} = require('../../src/shared/providers/antigravity/localUsage');
const { projectIdentity } = require('../../src/shared/sessionMetadata');

const NOW = new Date(2026, 10, 14, 12, 0, 0).getTime();

function at(...args) {
  return Math.floor(new Date(...args).getTime() / 1000);
}

function fixture(t, lines) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-antigravity-local-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (lines) {
    fs.mkdirSync(path.dirname(usagePath(home)), { recursive: true });
    fs.writeFileSync(usagePath(home), lines.map((line) => (
      typeof line === 'string' ? line : JSON.stringify(line)
    )).join('\n') + '\n');
  }
  return home;
}

function record(overrides = {}) {
  return {
    ts: at(2026, 10, 14, 10, 0, 0),
    sessionId: 'session-a',
    project: '',
    projectName: '',
    model: 'Gemini 4 Hydrogen (Low)',
    input: 1000,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    ...overrides
  };
}

const options = { now: NOW, clients: 'antigravity', projectIdentity };

test('unknown antigravity rows resolve from the session transcript before capture', (t) => {
  const home = fixture(t);
  const writeTranscript = (sessionId, steps) => {
    const dir = path.join(home, '.gemini', 'antigravity', 'brain', sessionId,
      '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), steps.map((step) => JSON.stringify(step)).join('\n') + '\n');
  };
  const selection = (model) => ({
    type: 'USER_INPUT',
    content: `The user changed setting \`Model Selection\` from Claude Opus 5.5 (Medium) to ${model}. No need to comment on this change if the user doesn't ask about it.`
  });
  writeTranscript('planner', [
    selection('Gemini 4 Hydrogen (Low)'),
    { type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-medium' }
  ]);
  writeTranscript('selection', [selection('Gemini 4 Hydrogen (Low)')]);
  const result = { entries: [
    { client: 'antigravity', sessionId: 'planner', model: 'unknown', input: 10, output: 0 },
    { client: 'antigravity', sessionId: 'selection', model: '', input: 20, output: 0 },
    { client: 'antigravity', sessionId: 'missing', model: 'unknown', input: 30, output: 0 },
    { client: 'claude', sessionId: 'other', model: 'unknown', input: 40, output: 0 }
  ] };
  const normalized = normalizeAntigravityUnknownModels(result, { home });
  assert.equal(normalized.entries[0].model, 'gemini-4-neon');
  assert.equal(normalized.entries[1].model, 'gemini-4-hydrogen');
  assert.equal(normalized.entries[2].model, 'gemini-4-neon');
  assert.equal(normalized.entries[3].model, 'unknown');
  assert.equal(normalized.entries[0].input, 10);
});

test('groups the export per session and model so session rows survive', (t) => {
  const home = fixture(t, [
    record(),
    record({ ts: at(2026, 10, 14, 11, 0, 0), input: 500, output: 5 }),
    record({ sessionId: 'session-b', ts: at(2026, 10, 14, 9, 0, 0), input: 7, output: 3 })
  ]);
  const entries = antigravityEntries({ ...options, flags: ['--today'], home });
  assert.equal(entries.length, 2);
  const a = entries.find((entry) => entry.sessionId === 'session-a');
  assert.equal(a.client, 'antigravity');
  assert.equal(a.model, 'gemini-4-hydrogen');
  assert.equal(a.input, 1500);
  assert.equal(a.output, 15);
  assert.equal(a.messageCount, 2);
  assert.equal(a.startedAt, new Date(2026, 10, 14, 10).toISOString());
  assert.equal(a.lastUsedAt, new Date(2026, 10, 14, 11).toISOString());
  assert.equal(a.unpricedTokens, 1515);
  assert.equal(entries.find((entry) => entry.sessionId === 'session-b').input, 7);
});

test('applies the scan window: today, month and --since N', (t) => {
  const home = fixture(t, [
    record({ ts: at(2026, 10, 14, 10, 0, 0) }),
    record({ ts: at(2026, 10, 13, 10, 0, 0), sessionId: 'yesterday' }),
    record({ ts: at(2026, 9, 20, 10, 0, 0), sessionId: 'last-month' })
  ]);
  const ids = (flags) => antigravityEntries({ ...options, flags, home }).map((entry) => entry.sessionId).sort();
  assert.deepEqual(ids(['--today']), ['session-a']);
  assert.deepEqual(ids(['--since', '2']), ['session-a', 'yesterday']);
  assert.deepEqual(ids(['--month']), ['session-a', 'yesterday']);
  assert.deepEqual(ids(['--since', '30']), ['last-month', 'session-a', 'yesterday']);
});

test('windowStart counts --since inclusively from local midnight', () => {
  assert.equal(windowStart(['--today'], NOW).from, new Date(2026, 10, 14).getTime());
  assert.equal(windowStart(['--month'], NOW).from, new Date(2026, 10, 1).getTime());
  assert.equal(windowStart(['--since', '3'], NOW).from, new Date(2026, 10, 12).getTime());
});

test('project metadata becomes the same identity the rest of the app uses', (t) => {
  const project = 'E:\\1project\\alpha';
  const home = fixture(t, [record({ project, projectName: 'alpha' })]);
  const [entry] = antigravityEntries({ ...options, flags: ['--today'], home });
  assert.deepEqual(
    { projectId: entry.projectId, projectLabel: entry.projectLabel },
    projectIdentity(project)
  );
});

test('an unbound workspace contributes tokens but no project identity', (t) => {
  const home = fixture(t, [record({ project: '', projectName: '' })]);
  const [entry] = antigravityEntries({ ...options, flags: ['--today'], home });
  assert.equal(entry.input, 1000);
  assert.ok(!('projectId' in entry));
  assert.ok(!('projectLabel' in entry));
});

test('unrequested clients, missing files and unusable lines contribute nothing', (t) => {
  const home = fixture(t, [
    record(),
    '{ this line is still being appended',
    record({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
    record({ ts: 0 }),
    record({ ts: at(2026, 10, 15, 10, 0, 0), sessionId: 'future' })
  ]);
  assert.deepEqual(antigravityEntries({ ...options, flags: ['--today'], home, clients: 'codex' }), []);
  assert.deepEqual(antigravityEntries({ ...options, flags: ['--today'], home: fixture(t) }), []);
  const entries = antigravityEntries({ ...options, flags: ['--today'], home });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].sessionId, 'session-a');
});

test('antigravity-cli aliases still read the export', (t) => {
  const home = fixture(t, [record()]);
  assert.equal(antigravityEntries({ ...options, flags: ['--today'], home, clients: 'codex,antigravity-cli' }).length, 1);
});

test('an appended line is read on the next tick', (t) => {
  const home = fixture(t, [record()]);
  assert.equal(antigravityEntries({ ...options, flags: ['--today'], home }).length, 1);
  fs.appendFileSync(usagePath(home), JSON.stringify(record({ sessionId: 'session-b' })) + '\n');
  assert.equal(antigravityEntries({ ...options, flags: ['--today'], home }).length, 2);
});

test('sessions tokscale already reported are never counted twice', (t) => {
  const home = fixture(t, [record()]);
  const native = { entries: [{ client: 'antigravity-extension', model: 'gemini-4-hydrogen', sessionId: 'session-a', input: 17706 }] };
  assert.equal(mergeAntigravityEntries(native, { ...options, flags: ['--today'], home }), native);

  const partial = {
    entries: [
      { client: 'antigravity-extension', model: 'gemini-4-hydrogen', sessionId: 'session-a', input: 17706 },
      { client: 'codex', model: 'gpt', input: 1 }
    ]
  };
  const merged = mergeAntigravityEntries(partial, { ...options, flags: ['--today'], home });
  assert.equal(merged, partial);

  const elsewhere = { entries: [{ client: 'antigravity-cli', model: 'gemini-4-hydrogen', sessionId: 'other-session', input: 1 }] };
  const filled = mergeAntigravityEntries(elsewhere, { ...options, flags: ['--today'], home });
  assert.equal(filled.entries.length, 2);
  assert.equal(filled.entries[1].sessionId, 'session-a');
});

test('a native entry without a session id leaves nothing to attribute', (t) => {
  const home = fixture(t, [record()]);
  const native = { entries: [{ client: 'antigravity', model: 'gemini', input: 1 }] };
  assert.equal(mergeAntigravityEntries(native, { ...options, flags: ['--today'], home }), native);
});

test('a WSL home scan never re-adds the Windows export', (t) => {
  const home = fixture(t, [record()]);
  const scan = { entries: [{ client: 'codex', model: 'gpt', input: 1 }] };
  const wslFlags = ['--today', '--home', '\\\\wsl.localhost\\Ubuntu-24.04\\home\\lqy'];
  assert.equal(mergeAntigravityEntries(scan, { ...options, flags: wslFlags, home }), scan);
});

test('a supplement never mutates the scan result', (t) => {
  const home = fixture(t, [record()]);
  const scan = { entries: [{ client: 'codex', model: 'gpt', input: 1 }] };
  const merged = mergeAntigravityEntries(scan, { ...options, flags: ['--today'], home });
  assert.equal(scan.entries.length, 1);
  assert.equal(merged.entries.length, 2);
  assert.equal(merged.entries[1].client, 'antigravity');
});

test('sessions already counted by the WSL snapshot are excluded from the Windows export', (t) => {
  const home = fixture(t, [
    record({ sessionId: 'session-a' }),
    record({ sessionId: 'session-b' })
  ]);
  const scan = { entries: [{ client: 'codex', model: 'gpt', input: 1 }] };
  const merged = mergeAntigravityEntries(scan, {
    ...options, flags: ['--today'], home, excludeSessionIds: new Set(['session-a'])
  });
  assert.deepEqual(
    merged.entries.filter((entry) => entry.client === 'antigravity').map((entry) => entry.sessionId),
    ['session-b']
  );
  assert.deepEqual(
    antigravityEntries({ ...options, flags: ['--today'], home, excludeSessionIds: ['session-a', 'session-b'] }),
    []
  );
});

test('export model names fold reasoning efforts and new model spellings without a name table', (t) => {
  const home = fixture(t, [
    record({ model: 'Gemini Carbon (High)', sessionId: 'carbon', input: 10 }),
    record({ model: 'gemini-helium-medium', sessionId: 'helium', input: 20 }),
    record({ model: 'gemini-4-hydrogen-tiered-high', sessionId: 'tiered', input: 30 }),
    record({ model: 'gemini-4-argon-trial', sessionId: 'trial', input: 40 }),
    record({ model: 'gemini 4 neon (low)', sessionId: 'neon', input: 50 })
  ]);
  const entries = antigravityEntries({ ...options, flags: ['--today'], home });
  const bySession = Object.fromEntries(entries.map((entry) => [entry.sessionId, entry.model]));
  assert.deepEqual(bySession, {
    carbon: 'gemini-carbon',
    helium: 'gemini-helium',
    tiered: 'gemini-4-hydrogen-tiered',
    trial: 'gemini-4-argon-trial',
    neon: 'gemini-4-neon'
  });
});

test('the unknown-model fallback uses the canonical effort-folded id', (t) => {
  const home = fixture(t);
  const normalized = normalizeAntigravityUnknownModels({
    entries: [{ client: 'antigravity', sessionId: 'missing', model: 'unknown', input: 1 }]
  }, { home });
  assert.equal(normalized.entries[0].model, 'gemini-4-neon');
});
