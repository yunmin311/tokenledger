'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { CLIENT_LAUNCH_CANDIDATES, resolveClientExecutable } = require('../../src/electron/clientLaunch');

// The resolver only substitutes the variable and returns the candidate string
// verbatim, so the expected value is derived from the same table instead of
// repeating Windows separators in the test.
const env = { LOCALAPPDATA: 'C:/Users/test/AppData/Local', ProgramFiles: 'C:/Program Files' };
const candidate = (provider, index) => CLIENT_LAUNCH_CANDIDATES[provider][index]
  .replace('%LOCALAPPDATA%', env.LOCALAPPDATA)
  .replace('%ProgramFiles%', env.ProgramFiles);

test('a provider resolves to the first desktop app that exists', () => {
  const trae = candidate('trae', 0);
  assert.equal(resolveClientExecutable('trae', { env, existsSync: (file) => file === trae }), trae);
});

test('missing earlier candidates fall through to the later ones', () => {
  const installed = candidate('workbuddy', 0);
  const portable = candidate('workbuddy', 2);
  assert.equal(resolveClientExecutable('workbuddy', { env, existsSync: (file) => file === portable }), portable);
  assert.equal(resolveClientExecutable('workbuddy', { env, existsSync: (file) => file === installed }), installed);
});

test('providers without a desktop app resolve to nothing', () => {
  assert.deepEqual(Object.keys(CLIENT_LAUNCH_CANDIDATES).sort(), ['antigravity', 'trae', 'workbuddy']);
  assert.equal(resolveClientExecutable('codex', { env, existsSync: () => true }), '');
  assert.equal(resolveClientExecutable('deepseek', { env, existsSync: () => true }), '');
  assert.equal(resolveClientExecutable('', { env, existsSync: () => true }), '');
});

test('an unset environment root is skipped instead of handed to openPath', () => {
  const seen = [];
  assert.equal(resolveClientExecutable('trae', {
    env: {},
    existsSync: (file) => { seen.push(file); return true; }
  }), '');
  assert.deepEqual(seen, [], 'a candidate that still holds %VAR% must not be probed');
});

test('a throwing existence check on one candidate does not hide the next', () => {
  const portable = candidate('workbuddy', 2);
  assert.equal(resolveClientExecutable('workbuddy', {
    env,
    existsSync: (file) => {
      if (file !== portable) throw new Error('EACCES');
      return true;
    }
  }), portable);
});
