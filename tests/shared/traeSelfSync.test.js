'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  createTraeSelfSync,
  reclaimStaleTraeSyncLock,
  traeSyncLockPath
} = require('../../src/shared/providers/trae/selfSync');

function tempLock(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-trae-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'sync.lock');
  fs.writeFileSync(lockPath, content);
  return lockPath;
}

const NOW = 1794588000 * 1000;

test('traeSyncLockPath follows TOKSCALE_CONFIG_DIR', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-trae-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(
    traeSyncLockPath(os.homedir(), { TOKSCALE_CONFIG_DIR: dir }, 'win32'),
    path.join(dir, 'trae-cache', 'sync.lock')
  );
});

test('a stale lock whose owner is gone is reclaimed', (t) => {
  const lockPath = tempLock(t, '83124 1794585641\n');
  const reclaimed = reclaimStaleTraeSyncLock({
    lockPath, now: () => NOW, pidIsAlive: () => false
  });
  assert.equal(reclaimed, true);
  assert.equal(fs.existsSync(lockPath), false);
});

test('a live owner, a fresh lock, and malformed records are preserved', (t) => {
  const live = tempLock(t, '83124 1794585641\n');
  assert.equal(reclaimStaleTraeSyncLock({ lockPath: live, now: () => NOW, pidIsAlive: () => true }), false);
  assert.equal(fs.existsSync(live), true);

  const fresh = tempLock(t, `4242 ${Math.floor(NOW / 1000)}\n`);
  assert.equal(reclaimStaleTraeSyncLock({ lockPath: fresh, now: () => NOW, pidIsAlive: () => false }), false);
  assert.equal(fs.existsSync(fresh), true);

  const malformed = tempLock(t, 'not-a-lock-record');
  assert.equal(reclaimStaleTraeSyncLock({ lockPath: malformed, now: () => NOW, pidIsAlive: () => false }), false);
  assert.equal(fs.existsSync(malformed), true);
});

test('a reclaimed lock is removed before the next sync spawns', async (t) => {
  const lockPath = tempLock(t, '83124 1794585641\n');
  const { maybeSyncTrae } = createTraeSelfSync({
    selfSyncThrottle: {
      claim: () => true,
      beginAttempt: () => 1,
      completeAttempt: () => {},
      cancelAttempt: () => {}
    },
    tokscaleCommand: () => ({ bin: process.execPath, prefixArgs: ['-e', '0'], env: { ...process.env } })
  });
  const logger = [];
  await maybeSyncTrae('trae', (message) => logger.push(message), {
    syncLockPath: lockPath,
    pidIsAlive: () => false,
    now: () => NOW,
    timeoutMs: 5000
  });
  assert.equal(fs.existsSync(lockPath), false);
  assert.ok(logger.some((line) => line.includes('reclaimed stale sync.lock')));
});
