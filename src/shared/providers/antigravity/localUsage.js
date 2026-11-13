'use strict';

// Antigravity runs its agent inside a WSL distro (the Windows app is only a
// shell), and tokscale's own sync expects the conversation API that distro never
// registers here — it reports zero sessions every time. What the distro *does*
// keep is a per-call transcript, and the agent can be asked to flatten it into
// ~/.gemini/antigravity/usage.jsonl. This reads that file so the client's tokens
// reach the same periods every other tool does.
//
// Deliberately a supplement, not a replacement: if tokscale ever learns to sync
// Antigravity itself, its reconciled entries win and this file is ignored.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLIENT = 'antigravity';
const RELATIVE = path.join('.gemini', 'antigravity', 'usage.jsonl');
const MAX_BYTES = 32 * 1024 * 1024;

function windowsCandidate(home) {
  return path.join(home, RELATIVE);
}

// `wsl.exe` drives the read instead of the \\wsl.localhost share: a stopped
// distro makes that share block for tens of seconds, and the scan cannot wait.
// The distro list and its state are asked for once and cached — a stopped distro
// is skipped rather than probed, which is also what keeps the row from vanishing
// on every idle shutdown.
let cachedDistros = null;

function cleanWslOutput(output) {
  // wsl.exe emits UTF-16 on some Windows builds: strip the interleaved NULs.
  return String(output || '').replace(/\u0000/g, '');
}

function wslDistros() {
  // State is re-read every half minute: caching it for the process lifetime would
  // keep reporting "Stopped" long after the distro came back.
  if (cachedDistros && Date.now() - cachedDistros.at < 30 * 1000) return cachedDistros.list;
  let listed = [];
  try {
    const output = cleanWslOutput(require('node:child_process').execFileSync('wsl.exe', ['-l', '-v'], {
      timeout: 2500,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }));
    for (const line of output.split('\n')) {
      // "* Ubuntu-24.04   Running   2" — name is first token, state second.
      const match = line.replace(/^\s*\*?\s*/, '').match(/^(\S+)\s+(\S+)/);
      if (match && /^(Running|Stopped|Installing|Converting)$/i.test(match[2])) {
        listed.push({ name: match[1], running: /^running$/i.test(match[2]) });
      }
    }
  } catch (_) {
    listed = [];
  }
  cachedDistros = { at: Date.now(), list: listed };
  return listed;
}

function readFromWsl(distro) {
  try {
    // $HOME is expanded *inside* the distro — the default user's home is the one
    // the IDE writes to. No globbing here: it is the shell's argv, not a host
    // pattern, and a mistyped quote used to make this silently return nothing.
    const output = require('node:child_process').execFileSync('wsl.exe', [
      '-d', distro, '--', 'sh', '-c',
      'cat "$HOME/.gemini/antigravity/usage.jsonl" 2>/dev/null'
    ], {
      timeout: 2500,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: MAX_BYTES,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return cleanWslOutput(output);
  } catch (_) {
    return '';
  }
}

// Last known rows, so a WSL shutdown or a transient failure does not silently
// delete a client the user watched a minute ago. Refreshed on every good read.
let cachedRows = null;
let cachedAt = 0;
const STALE_MS = 6 * 60 * 60 * 1000;
// How long to leave WSL alone after one look, successful or not.
const WSL_RETRY_MS = 2 * 60 * 1000;
let wslAttemptAt = 0;

function readUsageLines(home = os.homedir()) {
  const local = windowsCandidate(home);
  try {
    const stat = fs.statSync(local);
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_BYTES) {
      const text = fs.readFileSync(local, 'utf8');
      if (text.trim()) return text;
    }
  } catch (_) {
    // No Windows-side copy; the distro is the only source.
  }
  // `wsl.exe` costs a second or more even when the distro is stopped, and the scan
  // is on a timer: one attempt, then a cooldown, so a cold WSL can never stall a
  // tick (or a test that drives one).
  if (Date.now() - wslAttemptAt < WSL_RETRY_MS) return '';
  wslAttemptAt = Date.now();
  for (const distro of wslDistros()) {
    if (!distro.running) continue;
    const text = readFromWsl(distro.name);
    if (text.trim()) return text;
  }
  return '';
}

function localDayStart(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function monthStart(now) {
  const date = new Date(now);
  date.setDate(1);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

// `--since N` counts back N days inclusively, the same way tokscale does.
function windowStart(flags, now) {
  const list = Array.isArray(flags) ? flags : [];
  if (list.includes('--today')) return { from: localDayStart(now), to: Infinity };
  if (list.includes('--month')) return { from: monthStart(now), to: Infinity };
  const sinceIndex = list.indexOf('--since');
  if (sinceIndex >= 0) {
    const days = Number(list[sinceIndex + 1]);
    if (Number.isFinite(days) && days > 0) {
      const from = new Date(now);
      from.setHours(0, 0, 0, 0);
      from.setDate(from.getDate() - (days - 1));
      return { from: from.getTime(), to: Infinity };
    }
  }
  return { from: 0, to: Infinity };
}

function parseLines(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch (_) {
      continue;
    }
    const ts = Number(row?.ts);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const input = Number(row?.input) || 0;
    const output = Number(row?.output) || 0;
    const cacheRead = Number(row?.cacheRead) || 0;
    const cacheWrite = Number(row?.cacheWrite) || 0;
    if (input + output + cacheRead + cacheWrite <= 0) continue;
    rows.push({
      at: ts * 1000,
      sessionId: row?.sessionId ? String(row.sessionId) : '',
      model: String(row?.model || 'unknown').trim() || 'unknown',
      input,
      output,
      cacheRead,
      cacheWrite
    });
  }
  return rows;
}

// One entry per model for the requested window, which is the shape tokscale's own
// --json output uses; the aggregation downstream never sees the difference.
function entriesForWindow(rows, { from, to }) {
  const buckets = new Map();
  for (const row of rows) {
    if (row.at < from || row.at >= to) continue;
    const key = row.model.toLowerCase();
    const bucket = buckets.get(key) || {
      client: CLIENT,
      mergedClients: null,
      model: key,
      provider: CLIENT,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      messageCount: 0,
      cost: 0,
      performance: {
        msPer1KTokens: null,
        totalDurationMs: 0,
        timedTokens: 0,
        timedOutputTokens: 0,
        timedReasoningTokens: 0,
        sampleCount: 0,
        tokenCoverage: 0
      }
    };
    bucket.input += row.input;
    bucket.output += row.output;
    bucket.cacheRead += row.cacheRead;
    bucket.cacheWrite += row.cacheWrite;
    bucket.messageCount += 1;
    buckets.set(key, bucket);
  }
  return [...buckets.values()];
}

function antigravityEntries({ flags, clients, now = Date.now(), home } = {}) {
  const enabled = new Set(String(clients || '').split(',').filter(Boolean));
  if (!enabled.has(CLIENT)) return [];
  const text = readUsageLines(home);
  const rows = text ? parseLines(text) : [];
  if (rows.length > 0) {
    cachedRows = rows;
    cachedAt = now;
  } else if (!cachedRows || now - cachedAt > STALE_MS) {
    // Nothing read and nothing recent to fall back on: report absence rather than
    // an old figure that may no longer mean anything.
    return [];
  }
  return entriesForWindow(cachedRows, windowStart(flags, now));
}

// tokscale's own answer for this client wins when it has one: it reconciles the
// cache with the live API, and adding our file on top would double count.
function mergeAntigravityEntries(result, options = {}) {
  if (!result || !Array.isArray(result.entries)) return result;
  if (result.entries.some((entry) => entry?.client === CLIENT)) return result;
  let extra;
  try {
    extra = antigravityEntries(options);
  } catch (_) {
    return result;
  }
  if (extra.length === 0) return result;
  return { ...result, entries: [...result.entries, ...extra] };
}

module.exports = { antigravityEntries, mergeAntigravityEntries, windowStart };
