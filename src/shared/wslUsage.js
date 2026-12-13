'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { throwIfAborted } = require('./abortSignal');
const { emptyPeriod, extractUsageFromTokscale, mergePeriods } = require('./usage');
const { REASONIX_CLIENT } = require('./providers/reasonix/paths');
const { WSL_DATA_MARKERS, MARKER_CLIENTS } = require('./clientSourceRegistration');
const { isMcodeProfileDir } = require('./providers/mcode/paths');

const WSL_EXCLUDED_CLIENTS = new Set([REASONIX_CLIENT, 'catpaw', 'qodercn']);

const LXSS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss';

// A WSL --home scan re-parses every rollout file in the distro's home, which
// takes ~100s on a large Codex/OpenCode history. The host's 120s command
// timeout left too little headroom and the scan timed out on every window,
// leaving the WSL bundle empty even though the data was readable. Floor the
// per-window timeout so a slow-but-progressing scan can finish. The --since
// window sits right at the old 180s ceiling once the history grows, and a
// timed-out allTime window used to persist as an empty bundle; 300s leaves
// headroom without making a genuinely hung scan wait much longer.
const WSL_WINDOW_TIMEOUT_FLOOR_MS = 300 * 1000;

// Default command runner. reg output is ANSI/utf8; wsl.exe output is UTF-16LE.
// stdin is NUL ('ignore') so a non-WSL wsl.exe stub cannot block on "press any
// key to install"; a timeout backstops any hang.
function defaultExec(cmd, args) {
  const isWsl = /wsl(\.exe)?$/i.test(cmd);
  const out = execFileSync(cmd, args, {
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
    windowsHide: true,
    encoding: 'buffer'
  });
  return Buffer.from(out).toString(isWsl ? 'utf16le' : 'utf8');
}

function emptyWslBundle() {
  return { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
}

// WSL scan failures were previously invisible: the catch below only forwarded
// to a logger that the packaged app sends to a console nobody reads. Append a
// bounded diagnostic to the temp dir so a failing scan can be diagnosed from
// outside the app. Diagnostics must never throw or slow the scan down.
const DIAG_MAX_BYTES = 256 * 1024;

function wslDiagFile() {
  return path.join(os.tmpdir(), 'token-monitor-wsl-diag.log');
}

function appendWslDiag(line, deps = {}) {
  const write = deps.writeDiag;
  if (typeof write === 'function') {
    try { write(line); } catch (_) { /* diagnostics must never throw */ }
    return;
  }
  if (deps.diag === false) return;
  try {
    const file = wslDiagFile();
    let prev = '';
    try {
      const stat = fs.statSync(file);
      if (stat.size <= DIAG_MAX_BYTES) prev = fs.readFileSync(file, 'utf8');
    } catch (_) { /* first write */ }
    const next = `${prev}[${new Date().toISOString()}] ${line}\n`;
    fs.writeFileSync(file, next.slice(-DIAG_MAX_BYTES), 'utf8');
  } catch (_) { /* diagnostics must never throw */ }
}

// Install-proof gate: reg.exe is read-only and cannot trigger a WSL install. If
// the Lxss key is absent, reg exits non-zero and execFileSync throws -> false.
function isWslInstalled(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return false;
  const exec = deps.exec || defaultExec;
  try {
    exec('reg', ['query', LXSS_KEY]);
    return true;
  } catch (_) {
    return false;
  }
}

function listRunningWslDistros(deps = {}) {
  if (!isWslInstalled(deps)) return [];
  const exec = deps.exec || defaultExec;
  let out;
  try {
    out = exec('wsl.exe', ['--list', '--quiet', '--running']);
  } catch (_) {
    return [];
  }
  return String(out)
    .split(/\r?\n/)
    .map((line) => line.replace(/\u0000/g, '').trim())
    .filter(Boolean);
}

// Returns the tracked-client ids whose marker is present in this home (deduped).
// Empty array = no tracked client stores data here.
function wslHomePath(home, relativePath) {
  return `${home}\\${relativePath.replace(/\//g, '\\')}`;
}

function homeHasData(home, existsSync, readdirSync = fs.readdirSync) {
  const ids = new Set();
  for (const rel of WSL_DATA_MARKERS) {
    if (existsSync(wslHomePath(home, rel))) {
      const client = MARKER_CLIENTS[rel];
      if (client) ids.add(client);
    }
  }
  // workspaceStorage is not Copilot-specific, so require the nested source
  // Tokscale 4.5.2 actually parses instead of marking every VS Code WSL home.
  const workspaceRoot = wslHomePath(home, '.config/Code/User/workspaceStorage');
  try {
    for (const workspace of readdirSync(workspaceRoot)) {
      if (existsSync(`${workspaceRoot}\\${workspace}\\chatSessions`)) {
        ids.add('copilot');
        break;
      }
    }
  } catch (_) { /* workspaceStorage missing or unreadable */ }
  // MiniMax Code profiles (`.minimax-<profile>`, `.mavis-<profile>`) have no
  // fixed name to mark, and the fork reads them under --home too.
  if (!ids.has('mcode')) {
    try {
      for (const name of readdirSync(home)) {
        if (isMcodeProfileDir(name) && existsSync(wslHomePath(home, `${name}/v2/sessions`))) {
          ids.add('mcode');
          break;
        }
      }
    } catch (_) { /* home unreadable */ }
  }
  return [...ids];
}

function wslUsageHomes(deps = {}) {
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const existsSync = deps.existsSync || fs.existsSync;
  const homes = [];
  for (const distro of listRunningWslDistros(deps)) {
    const candidates = [];
    const homeRoot = `\\\\wsl$\\${distro}\\home`;
    try {
      for (const user of readdirSync(homeRoot)) {
        candidates.push(`${homeRoot}\\${user}`);
      }
    } catch (_) { /* distro has no /home or it is unreadable */ }
    candidates.push(`\\\\wsl$\\${distro}\\root`);
    for (const home of candidates) {
      if (homeHasData(home, existsSync, readdirSync).length > 0) homes.push(home);
    }
  }
  return homes;
}

// Cheap WSL readiness probe (no tokscale). Returns 'not-installed' (no Lxss),
// 'not-running' (installed but no running distro), or 'ok'.
function probeWslState(deps = {}) {
  if (!isWslInstalled(deps)) return 'not-installed';
  if (listRunningWslDistros(deps).length === 0) return 'not-running';
  return 'ok';
}

// A WSL snapshot's month/allTime can cross days safely, but today cannot: an
// empty today on a new date is the correct answer, not a failed window. Keeping
// yesterday's today here made the whole morning look like the previous day.
function keepsWslFallbackPeriod(period, fallbackDayKey = '', currentDayKey = '') {
  if (period !== 'today') return true;
  if (!fallbackDayKey || !currentDayKey) return true;
  return fallbackDayKey === currentDayKey;
}

async function collectWslUsage(options = {}, deps = {}) {
  const { clients, trackedClients = clients, allTimeSince, commandTimeoutMs, runTokscale, logger, decoratePeriods, fallbackBundle = null, fallbackDayKey = '', currentDayKey = '' } = options;
  const existsSync = deps.existsSync || fs.existsSync;
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const bundle = emptyWslBundle();
  const detected = new Set();
  throwIfAborted(options.signal, 'WSL usage scan aborted');
  if (!trackedClients) return { bundle, detected: [] };
  // Only attribute markers for clients the user is actually tracking — a marker
  // for an untracked client must not surface in the panel.
  // Reasonix aggregate usage is supported on the host, but remains excluded
  // from WSL scans: Tokscale's Windows PathRoot::ReasonixHome conflicts with
  // the Linux-default `.reasonix/stats` path inside WSL. Native session files
  // are local-only as well. Qoder CN is excluded for the same kind of reason:
  // under a Windows host the fork resolves its legacy database from the host's
  // APPDATA rather than from --home, so a WSL scan would recount host usage.
  const tracked = new Set(String(trackedClients).split(',').map((c) => c.trim()).filter(Boolean));
  const clientsCsv = String(clients || '').split(',').map((c) => c.trim()).filter(Boolean)
    .filter((client) => !WSL_EXCLUDED_CLIENTS.has(client))
    .join(',');
  const homes = wslUsageHomes(deps);
  appendWslDiag(
    `scan start clients=${clientsCsv} homes=${homes.length}${homes.length ? ` [${homes.join(', ')}]` : ''}`,
    deps
  );
  for (const home of homes) {
    throwIfAborted(options.signal, 'WSL usage scan aborted');
    // Attribution is marker-based, independent of whether a parser returns data.
    const homeDataClients = homeHasData(home, existsSync, readdirSync);
    appendWslDiag(`home ${home} markers=[${homeDataClients.join(',')}]`, deps);
    for (const id of homeDataClients) {
      if (tracked.has(id)) detected.add(id);
    }
    // Tokscale 4.6+ keeps explicit --home scans isolated from host-native roots,
    // so every requested client can be passed through for each discovered home.
    // Keep the empty guard because an empty --client expands to all clients.
    if (clientsCsv.length === 0 || typeof runTokscale !== 'function') {
      appendWslDiag(`home ${home} skipped clientsCsv=${clientsCsv.length} runTokscale=${typeof runTokscale}`, deps);
      continue;
    }
    const startedAt = Date.now();
    let loggedFailure = false;
    // Each window is caught independently. A WSL scan is slow (tens of seconds
    // per window on a large home), so a slow --since leg used to time out and
    // discard the today/month results that had already succeeded. Keeping them
    // is what lets the panel show today's usage at all.
    const runWindow = async (flags, label) => {
      try {
        // Serial on purpose (issue #15): never run these concurrently.
        const json = await runTokscale({
          clients: clientsCsv,
          flags: [...flags, '--home', home],
          commandTimeoutMs: Math.max(Number(commandTimeoutMs) || 0, WSL_WINDOW_TIMEOUT_FLOOR_MS),
          signal: options.signal
        });
        throwIfAborted(options.signal, 'WSL usage scan aborted');
        return json;
      } catch (error) {
        throwIfAborted(options.signal, 'WSL usage scan aborted');
        appendWslDiag(
          `home ${home} ${label} FAILED at ${Date.now() - startedAt}ms ${error && error.message}${error && error.code ? ` code=${error.code}` : ''}`,
          deps
        );
        // The diag file records every failed window; the logger reports the
        // home once so a slow leg cannot flood the console with duplicates.
        if (!loggedFailure && typeof logger === 'function') {
          loggedFailure = true;
          logger(`wsl usage scan failed for ${home}: ${error.message}`);
        }
        return null;
      }
    };
    const todayJson = await runWindow(['--today'], 'today');
    const monthJson = await runWindow(['--month'], 'month');
    const allTimeJson = await runWindow(['--since', allTimeSince], 'allTime');
    if (!todayJson && !monthJson && !allTimeJson) {
      appendWslDiag(`home ${home} all windows failed ms=${Date.now() - startedAt}`, deps);
      continue;
    }
    const periods = {
      today: todayJson ? extractUsageFromTokscale(todayJson) : emptyPeriod(),
      month: monthJson ? extractUsageFromTokscale(monthJson) : emptyPeriod(),
      allTime: allTimeJson ? extractUsageFromTokscale(allTimeJson) : emptyPeriod()
    };
    appendWslDiag(
      `home ${home} ok ms=${Date.now() - startedAt} today=${periods.today.totalTokens || 0} month=${periods.month.totalTokens || 0} allTime=${periods.allTime.totalTokens || 0}`,
      deps
    );
    if (typeof decoratePeriods === 'function') decoratePeriods(periods, home);
    bundle.today = mergePeriods(bundle.today, periods.today);
    bundle.month = mergePeriods(bundle.month, periods.month);
    bundle.allTime = mergePeriods(bundle.allTime, periods.allTime);
  }
  // A window that timed out leaves an empty period. Replacing the previous
  // snapshot with that zero drops the whole WSL contribution from the anchor
  // and the displayed total until a later scan happens to finish, so keep the
  // last good period for whichever windows failed. The previous bundle is the
  // aggregate for every home, so this happens once per scan, never per home.
  if (fallbackBundle && typeof fallbackBundle === 'object') {
    const kept = [];
    for (const period of ['today', 'month', 'allTime']) {
      if (!keepsWslFallbackPeriod(period, fallbackDayKey, currentDayKey)) {
        if (Number(fallbackBundle[period]?.totalTokens) > 0) {
          appendWslDiag('scan dropped previous today across day boundary', deps);
        }
        continue;
      }
      if (!(Number(bundle[period]?.totalTokens) > 0)
        && Number(fallbackBundle[period]?.totalTokens) > 0) {
        bundle[period] = fallbackBundle[period];
        kept.push(period);
      }
    }
    if (kept.length > 0) appendWslDiag(`scan kept previous ${kept.join(',')} after empty windows`, deps);
  }
  appendWslDiag(
    `scan end detected=[${[...detected].join(',')}] withData=[${Object.keys(bundle.allTime.clients || {}).join(',')}]`,
    deps
  );
  return { bundle, detected: [...detected] };
}

module.exports = {
  WSL_DATA_MARKERS,
  MARKER_CLIENTS,
  appendWslDiag,
  collectWslUsage,
  emptyWslBundle,
  homeHasData,
  keepsWslFallbackPeriod,
  isWslInstalled,
  listRunningWslDistros,
  probeWslState,
  wslUsageHomes
};
