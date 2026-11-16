'use strict';

// The dock's cells are readings, not launchers, so a launch target exists only
// for providers that ship a desktop app of their own. Codex is a CLI on
// Windows and DeepSeek has no client at all, so "open the agent" would be a dead
// click for half the rail; those cells keep the card they already have.
//
// A candidate that does not exist is skipped rather than reported, which lets a
// machine-specific install location ride along without affecting anywhere else.

const fs = require('node:fs');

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

function expandPath(value, env) {
  return String(value || '').replace(/%([^%]+)%/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(env, name) ? env[name] : match
  ));
}

function resolveClientExecutable(provider, options = {}) {
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const candidates = CLIENT_LAUNCH_CANDIDATES[String(provider || '').trim().toLowerCase()] || [];
  for (const candidate of candidates) {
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
  return '';
}

module.exports = { CLIENT_LAUNCH_CANDIDATES, resolveClientExecutable };
