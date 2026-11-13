'use strict';

// Antigravity's IDE runs its language server inside WSL, so the Windows process
// scan in probe.js can never see the `--csrf_token` flag it looks for, and the
// Limits card stays empty even while the client is in use. The server does accept
// connections from Windows (WSL forwards 127.0.0.1), and the token/ports are
// readable from the distro's own process table — so the snapshot is fetched that
// way when the native path finds nothing.
//
// Read-only: one `ps`, one `ss`, then the same protobuf RPC the IDE makes.

const childProcess = require('node:child_process');
const { callLs, _quotaSummaryWindows } = require('./probe');

const WSL_TIMEOUT_MS = 4000;
const RPC_TIMEOUT_MS = 6000;

function wsl(args, options = {}) {
  return childProcess.execFileSync('wsl.exe', args, {
    timeout: options.timeoutMs || WSL_TIMEOUT_MS,
    windowsHide: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  });
}

function clean(output) {
  // wsl.exe emits UTF-16 on some Windows builds: strip the interleaved NULs.
  return String(output || '').replace(/\u0000/g, '');
}

// Only the distros whose state is Running. Asking a stopped one anything starts
// it, and doing that from a 90-second timer is what wedged the VM.
let stateCache = { at: 0, running: [] };
const STATE_TTL_MS = 30 * 1000;

function runningDistros() {
  if (Date.now() - stateCache.at < STATE_TTL_MS) return stateCache.running;
  const running = [];
  try {
    const output = clean(wsl(['-l', '-v'], { timeoutMs: 2000 }));
    for (const line of output.split('\n')) {
      const match = line.replace(/^\s*\*?\s*/, '').match(/^(\S+)\s+(Running|Stopped|Installing|Converting)\s/i);
      if (match && /^running$/i.test(match[2])) running.push(match[1]);
    }
  } catch (_) {
    // No answer: treat as nothing running rather than retry.
  }
  stateCache = { at: Date.now(), running };
  return running;
}

function languageServerProcess(distro) {
  const script = "ps -eo pid,args | grep -m1 'language_server --standalone' | grep -v grep";
  let line;
  try {
    line = clean(wsl(['-d', distro, '--', 'sh', '-c', script])).trim();
  } catch (_) {
    return null;
  }
  if (!line) return null;
  const match = line.match(/^\s*(\d+)\s+(.*)$/);
  if (!match) return null;
  const args = match[2];
  const token = args.match(/--csrf_token[=\s]+([^\s]+)/);
  if (!token) return null;
  return { pid: match[1], csrfToken: token[1] };
}

function listeningPorts(distro, pid) {
  const script = `ss -ltnp 2>/dev/null | grep 'pid=${pid},'`;
  let output;
  try {
    output = clean(wsl(['-d', distro, '--', 'sh', '-c', script]));
  } catch (_) {
    return [];
  }
  const ports = new Set();
  for (const line of output.split('\n')) {
    const match = line.match(/127\.0\.0\.1:(\d+)\s/);
    if (match) ports.add(Number(match[1]));
  }
  return [...ports];
}

async function snapshotFromDistro(distro, options = {}) {
  const process_ = languageServerProcess(distro);
  if (!process_) return null;
  const ports = listeningPorts(distro, process_.pid);
  if (ports.length === 0) return null;
  for (const port of ports) {
    try {
      const summary = await callLs({
        scheme: 'https',
        host: '127.0.0.1',
        port,
        csrfToken: process_.csrfToken,
        method: 'RetrieveUserQuotaSummary',
        body: { forceRefresh: true },
        timeoutMs: options.timeoutMs || RPC_TIMEOUT_MS
      });
      const windows = _quotaSummaryWindows(summary);
      if (windows.some((window) => window.remainingFraction !== null)) {
        return { windows, accountPlan: null, accountEmail: null };
      }
    } catch (_) {
      // Wrong port of the pair (one speaks plain HTTP), or a stale token: the
      // next candidate decides.
    }
  }
  return null;
}

// Booting a stopped distro is expensive and, when two probes race, it wedges the
// VM (the distro stops answering and the IDE can no longer reach its own
// language server). So: only talk to a distro that is already running, never
// overlap a probe with itself, and back off for a minute after any attempt.
const PROBE_COOLDOWN_MS = 60 * 1000;
let probeInFlight = false;
let probeAttemptAt = 0;

async function probeAntigravityFromWsl(options = {}) {
  if (probeInFlight) return null;
  if (Date.now() - probeAttemptAt < PROBE_COOLDOWN_MS) return null;
  probeInFlight = true;
  probeAttemptAt = Date.now();
  try {
    for (const distro of runningDistros()) {
      const snapshot = await snapshotFromDistro(distro, options);
      if (snapshot) return snapshot;
    }
    return null;
  } finally {
    probeInFlight = false;
  }
}

module.exports = { probeAntigravityFromWsl };
