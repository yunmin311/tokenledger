'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { throwIfAborted } = require('./abortSignal');
const { emptyPeriod, extractUsageFromTokscale, mergePeriods } = require('./usage');
const { REASONIX_CLIENT } = require('./providers/reasonix/paths');
const { WSL_DATA_MARKERS, MARKER_CLIENTS } = require('./clientSourceRegistration');
const { isMcodeProfileDir } = require('./providers/mcode/paths');

const WSL_EXCLUDED_CLIENTS = new Set([REASONIX_CLIENT, 'catpaw']);

const LXSS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss';

// stdin is NUL ('ignore') so a non-WSL wsl.exe stub cannot block on "press any
// key to install"; a timeout backstops any hang.
function defaultExec(cmd, args) {
  return childProcess.execFileSync(cmd, args, {
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
    windowsHide: true,
    encoding: 'buffer'
  });
}

function parseRunningWslDistros(output) {
  if (Buffer.isBuffer(output)) {
    // wsl.exe emits UTF-16LE by default and may emit UTF-8 with WSL_UTF8=1.
    // UTF-16LE line endings contain NUL bytes, which cannot occur in UTF-8 distro names.
    const utf16 = output.includes(0) || (output[0] === 0xff && output[1] === 0xfe);
    output = output.toString(utf16 ? 'utf16le' : 'utf8');
  }
  return String(output)
    .split(/\r?\n/)
    .map((line) => line.replace(/\u0000/g, '').trim())
    .filter(Boolean);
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
  return parseRunningWslDistros(out);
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
  const { clients, trackedClients = clients, allTimeSince, commandTimeoutMs, allTimeTimeoutMs = commandTimeoutMs, minWindowTimeoutMs = 0, runTokscale, logger, decoratePeriods, fallbackBundle = null, fallbackDayKey = '', currentDayKey = '' } = options;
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
  // the Linux-default `.reasonix/stats` path inside WSL.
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
    const runWindow = async (flags, label, timeoutMs = commandTimeoutMs) => {
      try {
        // Serial on purpose (issue #15): never run these concurrently.
        const json = await runTokscale({
          clients: clientsCsv,
          flags: [...flags, '--home', home],
          // A large 9P home can take minutes per window; production callers
          // request a floor so a slow-but-progressing scan is not discarded.
          commandTimeoutMs: Math.max(Number(timeoutMs) || 0, Number(minWindowTimeoutMs) || 0),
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
    const allTimeJson = await runWindow(['--since', allTimeSince], 'allTime', allTimeTimeoutMs);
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

function defaultExecAsync(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile(cmd, args, {
      timeout: 5000,
      windowsHide: true,
      encoding: 'buffer'
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin?.end();
  });
}

async function pathExistsAsync(target) {
  try {
    await fs.promises.access(target);
    return true;
  } catch (_) {
    return false;
  }
}

async function detectWslClientsAsync(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return [];
  const target = deps.clients ? new Set([...deps.clients].map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)) : null;
  if (target && target.size === 0) return [];
  const exec = deps.exec || defaultExecAsync;
  const exists = deps.exists || pathExistsAsync;
  const readdir = deps.readdir || fs.promises.readdir;
  try {
    await exec('reg', ['query', LXSS_KEY]);
  } catch (_) {
    return [];
  }
  let out;
  try {
    out = await exec('wsl.exe', ['--list', '--quiet', '--running']);
  } catch (_) {
    return [];
  }
  const distros = parseRunningWslDistros(out);
  const ids = new Set();
  const wants = (client) => Boolean(client) && !ids.has(client) && (!target || target.has(client));
  for (const distro of distros) {
    const candidates = [];
    const homeRoot = `\\\\wsl$\\${distro}\\home`;
    try {
      for (const user of await readdir(homeRoot)) {
        candidates.push(`${homeRoot}\\${user}`);
      }
    } catch (_) { /* distro has no /home or it is unreadable */ }
    candidates.push(`\\\\wsl$\\${distro}\\root`);
    for (const home of candidates) {
      for (const rel of WSL_DATA_MARKERS) {
        const client = MARKER_CLIENTS[rel];
        if (!wants(client)) continue;
        if (await exists(wslHomePath(home, rel))) ids.add(client);
      }
      if (wants('copilot')) {
        const workspaceRoot = wslHomePath(home, '.config/Code/User/workspaceStorage');
        try {
          for (const workspace of await readdir(workspaceRoot)) {
            if (await exists(`${workspaceRoot}\\${workspace}\\chatSessions`)) {
              ids.add('copilot');
              break;
            }
          }
        } catch (_) { /* workspaceStorage missing or unreadable */ }
      }
      if (wants('mcode')) {
        try {
          for (const name of await readdir(home)) {
            if (isMcodeProfileDir(name) && await exists(wslHomePath(home, `${name}/v2/sessions`))) {
              ids.add('mcode');
              break;
            }
          }
        } catch (_) { /* home unreadable */ }
      }
      if (target && ids.size === target.size) return [...ids];
    }
  }
  return [...ids];
}

module.exports = {
  WSL_DATA_MARKERS,
  MARKER_CLIENTS,
  appendWslDiag,
  collectWslUsage,
  detectWslClientsAsync,
  emptyWslBundle,
  homeHasData,
  keepsWslFallbackPeriod,
  isWslInstalled,
  listRunningWslDistros,
  probeWslState,
  wslUsageHomes
};
