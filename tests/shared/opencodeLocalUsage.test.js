'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch (_) { /* skipped below */ }

const {
  opencodeEntries,
  mergeOpenCodeEntries,
  dbPath,
  windowStart
} = require('../../src/shared/providers/opencode/localUsage');

const NOW = new Date(2026, 10, 19, 13, 0, 0).getTime();
const at = (dayOffset, hour = 12) => new Date(2026, 10, 19 - dayOffset, hour, 0, 0).getTime();

function assistant(sessionId, atMs, model, tokens) {
  return {
    session_id: sessionId,
    type: 'assistant',
    time_created: atMs,
    data: JSON.stringify({
      time: { created: atMs, completed: atMs },
      model: { id: model, providerID: 'opencode' },
      tokens: {
        input: tokens.input || 0,
        output: tokens.output || 0,
        reasoning: tokens.reasoning || 0,
        cache: { read: tokens.cacheRead || 0, write: tokens.cacheWrite || 0 }
      }
    })
  };
}

function makeHome(msgs) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-local-'));
  const file = dbPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new sqlite.DatabaseSync(file);
  db.exec(`CREATE TABLE session_message (
    session_id TEXT, type TEXT, time_created INTEGER, data TEXT
  )`);
  const insert = db.prepare('INSERT INTO session_message VALUES (?,?,?,?)');
  for (const m of msgs) insert.run(m.session_id, m.type, m.time_created, m.data);
  db.close();
  return home;
}

test('windowStart maps today / since / month / all', () => {
  assert.equal(new Date(windowStart(['--today'], NOW).from).getDate(), 19);
  assert.equal(new Date(windowStart(['--since', '2'], NOW).from).getDate(), 18);
  assert.equal(new Date(windowStart(['--month'], NOW).from).getDate(), 1);
  assert.equal(windowStart([], NOW).from, 0);
});

test('opencodeEntries aggregates assistant messages by time and session+model', { skip: !sqlite }, () => {
  const home = makeHome([
    assistant('s1', at(0, 11), 'm1', { input: 100, output: 20, cacheRead: 5, cacheWrite: 2, reasoning: 3 }),
    assistant('s1', at(0, 11, 30), 'm1', { input: 50, output: 10, cacheRead: 1 }),
    assistant('s1', at(0, 12), 'm2', { input: 7 }),
    assistant('s2', at(1, 21), 'm2', { input: 500, output: 50 }),
    assistant('s3', at(10), 'm3', { input: 9 }),
    { session_id: 's1', type: 'user', time_created: at(0, 11), data: '{"tokens":{"input":999}}' }
  ]);
  const today = opencodeEntries({ flags: ['--today'], clients: 'opencode', now: NOW, home, wslHomes: [], sqlite });
  assert.equal(today.length, 2);
  const m1 = today.find((e) => e.model === 'm1');
  assert.equal(m1.sessionId, 's1');
  assert.equal(m1.client, 'opencode');
  assert.equal(m1.input, 150);
  assert.equal(m1.output, 30);
  assert.equal(m1.cacheRead, 6);
  assert.equal(m1.reasoning, 3);
  assert.equal(m1.messageCount, 2);
  assert.equal(m1.unpricedTokens, 191);
});

test('yesterday messages are filled under a prior-day window', { skip: !sqlite }, () => {
  const home = makeHome([assistant('syest', at(1, 21), 'm', { input: 700, output: 70 })]);
  const yest = opencodeEntries({ flags: ['--today'], clients: 'opencode', now: at(1, 23), home, wslHomes: [], sqlite });
  assert.equal(yest.length, 1);
  assert.equal(yest[0].sessionId, 'syest');
  assert.equal(yest[0].input, 700);
  const since2 = opencodeEntries({ flags: ['--since', '2'], clients: 'opencode', now: NOW, home, wslHomes: [], sqlite });
  assert.equal(since2.length, 1);
});

test('mergeOpenCodeEntries skips sessions tokscale already reported', { skip: !sqlite }, () => {
  const home = makeHome([
    assistant('snative', at(0, 11), 'm', { input: 100, output: 10 }),
    assistant('smissing', at(0, 12), 'm', { input: 200, output: 20 })
  ]);
  const result = { entries: [{ client: 'opencode', sessionId: 'snative', input: 100, output: 10 }] };
  const merged = mergeOpenCodeEntries(result, { flags: ['--today'], clients: 'opencode', home, now: NOW, wslHomes: [], sqlite });
  assert.equal(merged.entries.length, 2);
  assert.deepEqual(merged.entries.map((e) => e.sessionId).sort(), ['smissing', 'snative']);
});

test('mergeOpenCodeEntries leaves result untouched when not requested or --home', { skip: !sqlite }, () => {
  const home = makeHome([assistant('s1', at(0), 'm', { input: 100 })]);
  const result = { entries: [] };
  assert.equal(mergeOpenCodeEntries(result, { flags: ['--today'], clients: 'claude', home, wslHomes: [], sqlite }), result);
  assert.equal(mergeOpenCodeEntries(result, { flags: ['--today', '--home'], clients: 'opencode', home, sqlite }), result);
});

test('missing database degrades to no supplement', { skip: !sqlite }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-empty-'));
  assert.deepEqual(opencodeEntries({ flags: ['--today'], clients: 'opencode', now: NOW, home, wslHomes: [], sqlite }), []);
  const result = { entries: [] };
  assert.equal(mergeOpenCodeEntries(result, { flags: ['--today'], clients: 'opencode', home, wslHomes: [], sqlite }), result);
});

test('WSL home rows are merged with host rows', { skip: !sqlite }, () => {
  const hostHome = makeHome([assistant('host-s', at(0, 11), 'm', { input: 100 })]);
  const wslHome = makeHome([assistant('wsl-s', at(0, 12), 'm', { input: 200, output: 20 })]);
  const entries = opencodeEntries({
    flags: ['--today'], clients: 'opencode', now: NOW, home: hostHome,
    wslHomes: [wslHome], sqlite
  });
  assert.deepEqual(entries.map((e) => e.sessionId).sort(), ['host-s', 'wsl-s']);
  const wsl = entries.find((e) => e.sessionId === 'wsl-s');
  assert.equal(wsl.input, 200);
  assert.equal(wsl.output, 20);
});

test('WSL copy uses local temp then cleans up', { skip: !sqlite }, () => {
  const hostHome = makeHome([]);
  const wslHome = makeHome([assistant('wsl-s', at(0, 12), 'm', { input: 300 })]);
  let copiedTo = null;
  let removed = null;
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-tmp-'));
  const entries = opencodeEntries({
    flags: ['--today'], clients: 'opencode', now: NOW, home: hostHome,
    wslHomes: [wslHome], sqlite,
    tmpdir: tmpBase,
    copyFileSync: (src, dest) => { copiedTo = dest; return fs.copyFileSync(src, dest); },
    rmSync: (dir, opts) => { removed = dir; return fs.rmSync(dir, opts); }
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].sessionId, 'wsl-s');
  assert.ok(copiedTo && copiedTo.includes('opencode.db'), 'copy target should be a local opencode.db');
  assert.ok(removed && fs.existsSync(removed) === false, 'temp dir should be removed after read');
  fs.rmSync(tmpBase, { recursive: true, force: true });
});

test('repeated scans do not accumulate WSL rows into the host cache', { skip: !sqlite }, () => {
  const hostHome = makeHome([]);
  const wslHome = makeHome([
    assistant('wsl-a', at(0, 12), 'm', { input: 100, cacheRead: 1000 }),
    assistant('wsl-b', at(0, 13), 'm', { input: 200, cacheRead: 2000 })
  ]);
  const call = () => {
    const e = opencodeEntries({
      flags: ['--today'], clients: 'opencode', now: NOW,
      home: hostHome, wslHomes: [wslHome], sqlite
    });
    return { n: e.length, cr: e.reduce((a, x) => a + x.cacheRead, 0) };
  };
  const first = call();
  const second = call();
  const third = call();
  assert.deepEqual(first, second);
  assert.deepEqual(second, third);
  assert.equal(first.cr, 3000);
});

test('--home scan skips supplement entirely (no WSL double-count)', { skip: !sqlite }, () => {
  const hostHome = makeHome([assistant('s1', at(0), 'm', { input: 100 })]);
  const wslHome = makeHome([assistant('s2', at(0), 'm', { input: 200 })]);
  const result = { entries: [] };
  const merged = mergeOpenCodeEntries(result, {
    flags: ['--today', '--home'], clients: 'opencode', now: NOW,
    home: hostHome, wslHomes: [wslHome], sqlite
  });
  assert.equal(merged, result);
  assert.equal(merged.entries.length, 0);
});
