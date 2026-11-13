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

// `\\wsl.localhost\<distro>\home\<user>\.gemini\...` — the file lives on the Linux
// side, so the Windows path never has it. Enumerating distros keeps this working
// when the user has more than one installed.
// Listing the \\wsl.localhost root is not something Node can do reliably — the
// namespace answers for a distro path but returns ENOENT for the root — so the
// distro names come from `wsl.exe -l -q`, cached for the life of the process.
let cachedDistros = null;

function wslDistros() {
  if (cachedDistros) return cachedDistros;
  const listed = [];
  try {
    const output = require('node:child_process').execFileSync('wsl.exe', ['-l', '-q'], {
      timeout: 4000,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    for (const line of String(output || '').split('\n')) {
      // wsl.exe emits UTF-16 on some builds; strip the interleaved NULs.
      const name = line.replace(/\u0000/g, '').trim();
      if (name) listed.push(name);
    }
  } catch (_) {
    return [];
  }
  cachedDistros = listed;
  return listed;
}

function wslCandidates() {
  const distros = wslDistros();
  if (distros.length === 0) return [];
  const root = '\\\\wsl.localhost';
  const candidates = [];
  for (const distro of distros) {
    const homes = path.posix.join(root, distro, 'home');
    let users;
    try {
      users = fs.readdirSync(homes, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch (_) {
      continue;
    }
    for (const user of users) {
      candidates.push(path.join(homes, user, RELATIVE));
    }
    candidates.push(path.join(root, distro, 'root', RELATIVE));
  }
  return candidates;
}

function usageCandidates(home = os.homedir()) {
  return [windowsCandidate(home), ...wslCandidates()];
}

function readUsageLines(home) {
  for (const candidate of usageCandidates(home)) {
    let stat;
    try {
      stat = fs.statSync(candidate);
    } catch (_) {
      continue;
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BYTES) continue;
    let text;
    try {
      text = fs.readFileSync(candidate, 'utf8');
    } catch (_) {
      continue;
    }
    return { path: candidate, text };
  }
  return null;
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
  const read = readUsageLines(home);
  if (!read) return [];
  const rows = parseLines(read.text);
  if (rows.length === 0) return [];
  return entriesForWindow(rows, windowStart(flags, now));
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

module.exports = { antigravityEntries, mergeAntigravityEntries, usageCandidates, windowStart };
