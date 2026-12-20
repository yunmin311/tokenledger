'use strict';

// A WSL --home scan writes \\wsl$ session paths into tokscale's
// source-message-cache. If that cache is the host's, a stalled 9P share makes
// every later host claude/codex scan block while it revalidates the cache.
// WSL scans therefore run against their own tokscale config dir.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { tokscaleCommand, wslTokscaleConfigDir } = require('../../src/shared/collector');
const { tokscaleConfigDir } = require('../../src/shared/tokscaleConfig');

test('the WSL tokscale config dir sits beside the host config dir, never inside it', () => {
  const env = { APPDATA: path.join(osTmp(), 'Roaming') };
  const host = tokscaleConfigDir({ env });
  const wsl = wslTokscaleConfigDir(env);

  assert.notEqual(wsl, host);
  assert.equal(path.dirname(wsl), path.dirname(host));
  assert.equal(wsl.startsWith(`${host}${path.sep}`), false, 'WSL cache must not pollute the host cache');
});

test('tokscaleCommand applies a config-dir override without mutating process.env', () => {
  const before = process.env.TOKSCALE_CONFIG_DIR;
  const override = path.join(osTmp(), 'tokscale-wsl');
  try {
    const command = tokscaleCommand({ env: { TOKSCALE_CONFIG_DIR: override } });
    assert.equal(command.env.TOKSCALE_CONFIG_DIR, override);
    const plain = tokscaleCommand();
    assert.equal(plain.env.TOKSCALE_CONFIG_DIR, before, 'the default command must leave the host env untouched');
  } finally {
    if (before === undefined) delete process.env.TOKSCALE_CONFIG_DIR;
    else process.env.TOKSCALE_CONFIG_DIR = before;
  }
});

function osTmp() {
  return path.join(require('node:os').tmpdir(), 'token-monitor-tokscale-config');
}
