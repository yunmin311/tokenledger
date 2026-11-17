'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const {
  CLIENT_LAUNCH_CANDIDATES,
  discoverClientExecutable,
  resolveClientExecutable,
  resolveClientPackage
} = require('../../src/electron/clientLaunch');

// The resolver returns the candidate string verbatim, so the expected value is
// derived from the same table instead of repeating Windows separators here.
const env = { LOCALAPPDATA: 'C:/Users/test/AppData/Local', ProgramFiles: 'C:/Program Files' };
const candidate = (provider, index) => CLIENT_LAUNCH_CANDIDATES[provider][index]
  .replace('%LOCALAPPDATA%', env.LOCALAPPDATA)
  .replace('%ProgramFiles%', env.ProgramFiles);

const dirEntry = (name) => ({ name, isDirectory: () => true, isFile: () => false });
const fileEntry = (name) => ({ name, isDirectory: () => false, isFile: () => true });
const folderOf = (dir) => dir.split(/[\\/]/).filter(Boolean).pop();
const fakeTree = (tree, seen) => (dir) => {
  const key = folderOf(dir);
  seen?.push(key);
  return tree[key] || [];
};

test('a provider resolves to the first desktop app that exists', () => {
  const trae = candidate('trae', 0);
  assert.equal(resolveClientExecutable('trae', { env, existsSync: (file) => file === trae, discover: false }), trae);
});

test('missing earlier candidates fall through to the later ones', () => {
  const installed = candidate('workbuddy', 0);
  const portable = candidate('workbuddy', 2);
  assert.equal(resolveClientExecutable('workbuddy', { env, existsSync: (file) => file === portable, discover: false }), portable);
  assert.equal(resolveClientExecutable('workbuddy', { env, existsSync: (file) => file === installed, discover: false }), installed);
});

test('providers without a desktop app resolve to nothing', () => {
  assert.deepEqual(Object.keys(CLIENT_LAUNCH_CANDIDATES).sort(), ['antigravity', 'trae', 'workbuddy']);
  assert.equal(resolveClientExecutable('codex', { env, existsSync: () => true, discover: false }), '');
  assert.equal(resolveClientExecutable('deepseek', { env, existsSync: () => true, discover: false }), '');
  assert.equal(resolveClientExecutable('', { env, existsSync: () => true, discover: false }), '');
});

test('an unset environment root is skipped instead of handed to openPath', () => {
  const seen = [];
  assert.equal(resolveClientExecutable('trae', {
    env: {},
    existsSync: (file) => { seen.push(file); return true; },
    discover: false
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
    },
    discover: false
  }), portable);
});

test('an installed app is discovered when no candidate names its folder', () => {
  const readdirSync = fakeTree({
    Programs: [dirEntry('Trae CN')],
    'Trae CN': [fileEntry('Trae CN Helper.exe'), fileEntry('Trae CN.exe')]
  });
  const found = discoverClientExecutable('trae', { env, readdirSync, now: () => 1_000 });
  assert.ok(found.endsWith('Trae CN.exe'), found);
  assert.ok(found.includes('Trae CN'), 'the executable comes from its own folder');
});

test('the shortest matching name wins over helpers and updaters', () => {
  const readdirSync = fakeTree({
    Programs: [dirEntry('Cursor')],
    Cursor: [fileEntry('Cursor Helper.exe'), fileEntry('Cursor.exe'), fileEntry('Uninstall Cursor.exe')]
  });
  assert.ok(discoverClientExecutable('cursor', { env, readdirSync, now: () => 2_000 }).endsWith('Cursor.exe'));
});

test('a folder that does not name the provider is ignored', () => {
  const readdirSync = fakeTree({
    Programs: [dirEntry('Some Other App')],
    'Some Other App': [fileEntry('Qoder.exe')]
  });
  assert.equal(discoverClientExecutable('qoder', { env, readdirSync, now: () => 3_000 }), '');
});

test('a miss is cached so a second press does not walk the program folders again', () => {
  const seen = [];
  const readdirSync = fakeTree({ Programs: [] }, seen);
  assert.equal(discoverClientExecutable('antigravity', { env, readdirSync, now: () => 4_000 }), '');
  const firstWalk = seen.length;
  assert.equal(discoverClientExecutable('antigravity', { env, readdirSync, now: () => 4_001 }), '');
  assert.equal(seen.length, firstWalk, 'the negative cache answers the second press');
  discoverClientExecutable('antigravity', { env, readdirSync, now: () => 4_000 + 61_000 });
  assert.ok(seen.length > firstWalk, 'the cache expires so a later install is found');
});

test('an unknown provider is discovered from its own id', () => {
  const readdirSync = fakeTree({
    Programs: [dirEntry('Prime Agent'), dirEntry('Prism')],
    'Prime Agent': [fileEntry('Prime Agent.exe')],
    Prism: [fileEntry('Prism.exe')]
  });
  assert.ok(discoverClientExecutable('primeagent', { env, readdirSync, now: () => 6_000 }).endsWith('Prime Agent.exe'));
});

test('ids too short to be a safe alias never scan the filesystem', () => {
  const seen = [];
  assert.equal(discoverClientExecutable('pi', { env, readdirSync: fakeTree({}, seen), now: () => 5_000 }), '');
  assert.deepEqual(seen, []);
});

test('a packaged client resolves to its AppUserModelId when registered', () => {
  const winEnv = { LOCALAPPDATA: path.win32.join('C:', 'Users', 'test', 'AppData', 'Local') };
  const marker = path.win32.join(winEnv.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'OpenAI.Codex_2p2nqsd0c76g0');
  assert.equal(
    resolveClientPackage('codex', { env: winEnv, existsSync: (file) => file === marker }),
    'OpenAI.Codex_2p2nqsd0c76g0!App'
  );
  assert.equal(resolveClientPackage('codex', { env: winEnv, existsSync: () => false }), '');
  assert.equal(resolveClientPackage('workbuddy', { env: winEnv, existsSync: () => true }), '');
});
