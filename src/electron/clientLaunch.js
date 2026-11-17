'use strict';

// The dock's cells are readings, not launchers, so a launch target exists only
// for providers that ship a desktop app of their own. Codex is a CLI on
// Windows and DeepSeek has no client at all, so "open the agent" would be a dead
// click for half the rail; those cells keep the card they already have.
//
// The candidate list is the fast path and the one place a machine-specific
// install location can be pinned. Everything else is discovered: install roots
// are scanned for an executable whose name and folder both name the provider.
// Both halves matter, because "Code.exe", "Trae CN.exe" and a helper binary in a
// matching folder are otherwise indistinguishable from the app itself.

const fs = require('node:fs');
const path = require('node:path');

const CLIENT_LAUNCH_CANDIDATES = Object.freeze({
  workbuddy: Object.freeze([
    '%LOCALAPPDATA%\\Programs\\WorkBuddy\\WorkBuddy.exe',
    '%ProgramFiles%\\WorkBuddy\\WorkBuddy.exe',
    'E:\\APP\\WorkBuddy\\WorkBuddy.exe'
  ]),
  trae: Object.freeze([
    '%LOCALAPPDATA%\\Programs\\Trae CN\\Trae CN.exe'
  ]),
  antigravity: Object.freeze([
    '%LOCALAPPDATA%\\Programs\\antigravity\\Antigravity.exe'
  ])
});

// Which executable belongs to which provider, as normalized fragments. The
// folder has to match too, so a shared `node_modules` copy or an unrelated
// `*-helper.exe` inside a matching folder is not mistaken for the app.
const CLIENT_LAUNCH_ALIASES = Object.freeze({
  workbuddy: Object.freeze(['workbuddy']),
  trae: Object.freeze(['trae']),
  antigravity: Object.freeze(['antigravity']),
  cursor: Object.freeze(['cursor']),
  claude: Object.freeze(['claude']),
  gemini: Object.freeze(['gemini']),
  zcode: Object.freeze(['zcode']),
  qoder: Object.freeze(['qoder']),
  qodercn: Object.freeze(['qoder']),
  codex: Object.freeze(['codex']),
  kilo: Object.freeze(['kilo']),
  kilocode: Object.freeze(['kilo'])
});

const DISCOVERY_ROOTS = Object.freeze([
  '%LOCALAPPDATA%\\Programs',
  '%ProgramFiles%',
  '%ProgramFiles(x86)%'
]);

// A packaged (MSIX) client has no .exe path to hand to openPath: the shell
// launches it by AppUserModelId. The WindowsApps marker is what proves the
// package is registered for this user, without querying the package manager on
// every press; the family name is stable across versions.
const CLIENT_LAUNCH_PACKAGES = Object.freeze({
  codex: Object.freeze({
    appUserModelId: 'OpenAI.Codex_2p2nqsd0c76g0!App',
    marker: '%LOCALAPPDATA%\\Microsoft\\WindowsApps\\OpenAI.Codex_2p2nqsd0c76g0'
  })
});

// A miss is cached briefly: clicking a provider that has no desktop build must
// not re-walk three program folders on every attempt.
const NEGATIVE_CACHE_MS = 60 * 1000;
const discoveryCache = new Map();
// Binaries that live beside an app without being it. Without this, a folder
// match plus a name match is not enough: `Trae CN Helper.exe` satisfies both.
const NON_APP_EXECUTABLE = /(helper|unins\d*|uninstall|updater?|crashpad?|elevate|notification|service)/i;

function expandPath(value, env) {
  return String(value || '').replace(/%([^%]+)%/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(env, name) ? env[name] : match
  ));
}

function normalizeName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\.exe$/i, '')
    .replace(/[\s._-]+/g, '');
}

function readDir(readdir, dir) {
  try {
    return readdir(dir, { withFileTypes: true }) || [];
  } catch (_) {
    return [];
  }
}

// Among several matching executables the shortest name is the app: helpers,
// updaters and crash handlers all add words on top of it.
function bestExecutable(folderName, entries, aliases) {
  const folder = normalizeName(folderName);
  let best = null;
  for (const entry of entries) {
    if (!entry?.isFile?.() || !/\.exe$/i.test(entry.name)) continue;
    const file = normalizeName(entry.name);
    if (!file || NON_APP_EXECUTABLE.test(entry.name)) continue;
    if (!aliases.some((alias) => folder.includes(alias) && file.includes(alias))) continue;
    if (!best || file.length < best.file.length) best = { name: entry.name, file };
  }
  return best ? best.name : '';
}

function discoverClientExecutable(provider, options = {}) {
  // A provider this table has never seen still gets a chance: its own id is the
  // best available alias, and the folder+name rule keeps a four-letter id from
  // matching half of Program Files.
  const aliases = CLIENT_LAUNCH_ALIASES[provider]
    || (normalizeName(provider).length >= 4 ? [normalizeName(provider)] : null);
  if (!aliases) return '';
  const env = options.env || process.env;
  const readdir = options.readdirSync || fs.readdirSync;
  const now = typeof options.now === 'function' ? options.now() : Date.now();
  const cached = discoveryCache.get(provider);
  if (cached && cached.at + NEGATIVE_CACHE_MS > now) return cached.path;
  for (const rootTemplate of DISCOVERY_ROOTS) {
    const root = expandPath(rootTemplate, env);
    if (!root || root.includes('%')) continue;
    for (const appDir of readDir(readdir, root)) {
      if (!appDir?.isDirectory?.()) continue;
      const dir = path.join(root, appDir.name);
      const executable = bestExecutable(appDir.name, readDir(readdir, dir), aliases);
      if (!executable) continue;
      const file = path.join(dir, executable);
      discoveryCache.set(provider, { path: file, at: now });
      return file;
    }
  }
  discoveryCache.set(provider, { path: '', at: now });
  return '';
}

function resolveClientExecutable(provider, options = {}) {
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const id = String(provider || '').trim().toLowerCase();
  for (const candidate of CLIENT_LAUNCH_CANDIDATES[id] || []) {
    const file = expandPath(candidate, env);
    // An unexpanded variable means the environment does not name that root;
    // passing it to openPath would only fail later.
    if (!file || file.includes('%')) continue;
    try {
      if (existsSync(file)) return file;
    } catch (_) {
      // A permission error on one candidate must not hide the next one.
    }
  }
  if (options.discover === false) return '';
  return discoverClientExecutable(id, options);
}

// The AUMID of a packaged client, or '' when the package is not registered.
function resolveClientPackage(provider, options = {}) {
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const target = CLIENT_LAUNCH_PACKAGES[String(provider || '').trim().toLowerCase()];
  if (!target) return '';
  const marker = expandPath(target.marker, env);
  if (!marker || marker.includes('%')) return '';
  try {
    return existsSync(marker) ? target.appUserModelId : '';
  } catch (_) {
    return '';
  }
}

module.exports = {
  CLIENT_LAUNCH_ALIASES,
  CLIENT_LAUNCH_CANDIDATES,
  CLIENT_LAUNCH_PACKAGES,
  DISCOVERY_ROOTS,
  discoverClientExecutable,
  resolveClientExecutable,
  resolveClientPackage
};
