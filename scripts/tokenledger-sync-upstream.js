#!/usr/bin/env node
'use strict';

// TokenLedger fork maintenance: merge upstream/main into main while preserving
// the fork's changes, verify with the project gates, push the origin backup and
// restart the running widget. Scheduled daily by Windows Task Scheduler.
//
// States are written to %APPDATA%/TokenLedger/upstream-sync/status.json and all
// steps are appended to sync.log there. Conflicts outside generated files and
// any gate failure roll main back to the pre-merge commit and restart the old
// widget, leaving the working tree clean.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const STATE_DIR = process.env.TOKENLEDGER_SYNC_STATE_DIR
  || path.join(process.env.APPDATA || os.homedir(), 'TokenLedger', 'upstream-sync');
const LOG_PATH = path.join(STATE_DIR, 'sync.log');
const STATUS_PATH = path.join(STATE_DIR, 'status.json');
const LOCK_PATH = path.join(STATE_DIR, 'sync.lock');
const MAX_LOG_BYTES = 1024 * 1024;

const GIT_EXTRA_DIRS = [
  'C:\\Program Files\\Git\\cmd',
  'C:\\Program Files\\Git\\bin',
  'E:\\Git\\cmd',
  'C:\\Program Files\\GitHub CLI'
];

const ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function rotateLog() {
  try {
    ensureStateDir();
    const stat = fs.statSync(LOG_PATH);
    if (stat.size > MAX_LOG_BYTES) {
      const tail = fs.readFileSync(LOG_PATH).subarray(-Math.floor(MAX_LOG_BYTES / 2)).toString('utf8');
      fs.writeFileSync(LOG_PATH, tail);
    }
  } catch (_) { /* first run or unreadable log */ }
}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  try {
    ensureStateDir();
    fs.appendFileSync(LOG_PATH, `${line}\n`);
  } catch (_) { /* logging must never break the sync */ }
}

function readStatus() {
  try {
    return JSON.parse(fs.readFileSync(STATUS_PATH, 'utf8'));
  } catch (_) {
    return {};
  }
}

function writeStatus(patch) {
  const next = { ...readStatus(), ...patch, updatedAt: new Date().toISOString() };
  try {
    ensureStateDir();
    fs.writeFileSync(STATUS_PATH, `${JSON.stringify(next, null, 2)}\n`);
  } catch (_) { /* status is best effort */ }
  return next;
}

function acquireLock() {
  ensureStateDir();
  try {
    const fd = fs.openSync(LOCK_PATH, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      const stat = fs.statSync(LOCK_PATH);
      if (Date.now() - stat.mtimeMs > 4 * 60 * 60 * 1000) {
        fs.rmSync(LOCK_PATH, { force: true });
        return acquireLock();
      }
    } catch (_) { /* lock vanished between open and stat */ }
    return false;
  }
}

function releaseLock() {
  try {
    fs.rmSync(LOCK_PATH, { force: true });
  } catch (_) { /* already gone */ }
}

function pathEnvKey(env) {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:https?|all|no)_proxy$/i.test(key)) delete env[key];
  }
  const key = pathEnvKey(env);
  const extraDirs = [
    path.dirname(process.execPath),
    ...GIT_EXTRA_DIRS
  ].filter((dir) => fs.existsSync(dir));
  const current = String(env[key] || '').split(path.delimiter).filter(Boolean);
  env[key] = [...new Set([...extraDirs, ...current])].join(path.delimiter);
  env.GIT_TERMINAL_PROMPT = '0';
  return { ...env, ...extra };
}

function run(command, args, options = {}) {
  const {
    cwd = REPO_ROOT,
    env = {},
    timeoutMs = 120000,
    shell = false,
    input
  } = options;
  const result = spawnSync(command, args, {
    cwd,
    env: baseEnv(env),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    shell,
    input
  });
  const status = typeof result.status === 'number' ? result.status : (result.error ? 1 : 0);
  return {
    status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    error: result.error || null,
    timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT')
  };
}

function outputTail(result, lines = 12) {
  if (!result) return '';
  const text = [result.stderr, result.stdout, result.error ? result.error.message : '']
    .filter(Boolean)
    .join('\n')
    .trim();
  return text.split(/\r?\n/).slice(-lines).join('\n');
}

function gateFailure(label, result) {
  const error = new Error(`${label}: ${outputTail(result, 5)}`);
  error.detail = outputTail(result, 40);
  return error;
}

function git(args, options = {}) {
  return run('git', ['-c', 'core.quotepath=false', ...args], { timeoutMs: 5 * 60 * 1000, ...options });
}

function gitText(args, options = {}) {
  const result = git(args, options);
  return result.status === 0 ? result.stdout.trim() : '';
}

function runNpm(args, options = {}) {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(npmCli)) return run(process.execPath, [npmCli, ...args], options);
  return run(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    ...options,
    shell: process.platform === 'win32'
  });
}

function readPackageVersion(ref) {
  const result = git(['show', `${ref}:package.json`]);
  if (result.status !== 0) return 'unknown';
  try {
    return JSON.parse(result.stdout).version || 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

async function fetchUpstream() {
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    log(`fetching upstream (attempt ${attempt}/3)`);
    last = git(['fetch', '--no-tags', 'upstream', 'main:refs/remotes/upstream/main'], {
      timeoutMs: 10 * 60 * 1000
    });
    if (last.status === 0) return { ok: true };
    log(`fetch failed: ${outputTail(last, 3)}`);
    if (attempt < 3) await sleep(5000 * attempt);
  }
  return { ok: false, message: outputTail(last, 8) };
}

async function pushOrigin() {
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    log(`pushing main to origin (attempt ${attempt}/3)`);
    last = git(['push', 'origin', 'main'], { timeoutMs: 10 * 60 * 1000 });
    if (last.status === 0) return { ok: true };
    log(`push failed: ${outputTail(last, 4)}`);
    if (attempt < 3) await sleep(4000 * attempt);
  }
  return { ok: false, message: outputTail(last, 8) };
}

function findWidgetPids() {
  if (process.platform !== 'win32') return [];
  const needle = REPO_ROOT.replace(/'/g, "''");
  const script = `Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.CommandLine -like '*${needle}*' } | Select-Object -ExpandProperty ProcessId`;
  const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 30000
  });
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

async function stopWidget() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const pids = findWidgetPids();
    if (pids.length === 0) return true;
    for (const pid of pids) {
      run('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: 30000 });
    }
    await sleep(1000);
  }
  return findWidgetPids().length === 0;
}

function cleanLaunchEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:electron_run_as_node|node_options)$/i.test(key)) delete env[key];
  }
  return env;
}

function findShortcut() {
  const candidates = [
    path.join(os.homedir(), 'Desktop', 'TokenLedger.lnk'),
    path.join(os.homedir(), 'OneDrive', 'Desktop', 'TokenLedger.lnk'),
    path.join(os.homedir(), 'OneDrive', '桌面', 'TokenLedger.lnk')
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

async function launchWidget() {
  const env = cleanLaunchEnv();
  const shortcut = findShortcut();
  if (shortcut) {
    const child = spawn('explorer.exe', [shortcut], { cwd: REPO_ROOT, detached: true, stdio: 'ignore', env });
    child.unref();
  } else {
    const binary = path.join(
      REPO_ROOT,
      'node_modules',
      'electron',
      'dist',
      process.platform === 'win32' ? 'electron.exe' : 'electron'
    );
    if (!fs.existsSync(binary)) return false;
    const child = spawn(binary, [REPO_ROOT], { cwd: REPO_ROOT, detached: true, stdio: 'ignore', env });
    child.unref();
  }
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await sleep(1000);
    if (findWidgetPids().length > 0) {
      await sleep(3000);
      return findWidgetPids().length > 0;
    }
  }
  return false;
}

async function downloadVendoredTokscale(ensureScript) {
  const manifestPath = path.join(REPO_ROOT, 'scripts', 'vendor', 'tokscale.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const platformKey = `${process.platform}-${process.arch}`;
  const entry = manifest.platforms && manifest.platforms[platformKey];
  if (!entry) throw new Error(`No vendored tokscale entry for ${platformKey}`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-tokscale-'));
  try {
    let downloaded = false;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      log(`downloading ${entry.asset} (${manifest.releaseTag}) via gh (attempt ${attempt}/2)`);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.mkdirSync(tmpDir, { recursive: true });
      const dl = run('gh', [
        'release', 'download', manifest.releaseTag,
        '--repo', manifest.releaseRepo,
        '--pattern', entry.asset,
        '--dir', tmpDir,
        '--clobber'
      ], { timeoutMs: 40 * 60 * 1000 });
      if (dl.status === 0 && fs.existsSync(path.join(tmpDir, entry.asset))) {
        downloaded = true;
        break;
      }
      log(`gh release download failed: ${outputTail(dl, 3)}`);
    }
    if (!downloaded) throw new Error('gh release download failed after retries');
    const binName = process.platform === 'win32' ? 'tokscale.exe' : 'tokscale';
    const dest = path.join(REPO_ROOT, 'node_modules', entry.package, 'bin', binName);
    if (!fs.existsSync(path.dirname(dest))) {
      throw new Error(`tokscale package not installed at ${path.dirname(dest)}`);
    }
    fs.copyFileSync(path.join(tmpDir, entry.asset), dest);
    const verify = run(process.execPath, [ensureScript], { timeoutMs: 2 * 60 * 1000 });
    if (verify.status !== 0) throw gateFailure('vendored tokscale verification failed', verify);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function ensureBinaries() {
  const nm = path.join(REPO_ROOT, 'node_modules');
  const electronBin = path.join(nm, 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (!fs.existsSync(electronBin)) {
    log('restoring Electron binary from mirror');
    const install = run(process.execPath, [path.join(nm, 'electron', 'install.js')], {
      env: { ELECTRON_MIRROR },
      timeoutMs: 15 * 60 * 1000
    });
    if (install.status !== 0 || !fs.existsSync(electronBin)) {
      throw gateFailure('Electron binary install failed', install);
    }
  }
  const ensureScript = path.join(REPO_ROOT, 'scripts', 'ensure-vendored-tokscale.js');
  const ensure = run(process.execPath, [ensureScript], { timeoutMs: 5 * 60 * 1000 });
  if (ensure.status === 0) return;
  log(`ensure-vendored-tokscale failed: ${outputTail(ensure, 2)}`);
  await downloadVendoredTokscale(ensureScript);
}

const isGeneratedPath = (file) => (
  file === 'src/shared/hubBuildRegistry.json' || file.startsWith('worker/src/shared/')
);

async function main() {
  rotateLog();
  ensureStateDir();
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  if (!acquireLock()) {
    log('another upstream sync is already running; skipping');
    return 0;
  }
  let preSha;
  let nodeModulesBackup = null;
  let wasRunning;
  let upstreamVersion;
  let behind;
  // The gate test suite runs while the widget is stopped; a few collector
  // tests can touch the default shared data dir. Keep the real anchor intact.
  const anchorFile = process.env.APPDATA
    ? path.join(process.env.APPDATA, 'Token Monitor', 'collector-anchor.json')
    : null;
  let anchorBytes = null;
  const snapshotAnchor = () => {
    if (!anchorFile) return;
    try {
      if (fs.existsSync(anchorFile)) anchorBytes = fs.readFileSync(anchorFile);
    } catch (_) { /* best effort */ }
  };
  const restoreAnchorSnapshot = () => {
    if (!anchorFile || !anchorBytes) return;
    try {
      const current = fs.existsSync(anchorFile) ? fs.readFileSync(anchorFile) : null;
      if (!current || !current.equals(anchorBytes)) {
        fs.writeFileSync(anchorFile, anchorBytes);
        log('restored collector-anchor.json after gate tests');
      }
    } catch (_) { /* best effort */ }
  };
  try {
    // A crashed previous run can leave the node_modules backup behind. The
    // lock is ours now, so restore the known-good tree before checking state.
    const staleBackup = path.join(REPO_ROOT, 'node_modules.sync-backup');
    if (fs.existsSync(staleBackup)) {
      const nm = path.join(REPO_ROOT, 'node_modules');
      log('restoring node_modules from an interrupted sync backup');
      if (fs.existsSync(nm)) fs.rmSync(nm, { recursive: true, force: true });
      fs.renameSync(staleBackup, nm);
    }
    const branch = gitText(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (branch !== 'main') {
      const message = `expected branch main, got ${branch || 'detached HEAD'}`;
      log(message);
      writeStatus({ state: 'failed', message });
      return 1;
    }
    const dirty = gitText(['status', '--porcelain']);
    if (dirty) {
      const message = 'working tree is not clean; refusing to sync';
      log(`${message}:\n${dirty.slice(0, 1000)}`);
      writeStatus({ state: 'failed', message });
      return 1;
    }
    writeStatus({
      state: 'checking', startedAt: new Date().toISOString(),
      message: '', files: [], detail: null
    });
    const fetched = await fetchUpstream();
    if (!fetched.ok) {
      log(`upstream fetch failed: ${fetched.message}`);
      writeStatus({ state: 'fetch-failed', message: fetched.message });
      return 5;
    }
    const pendingPush = readStatus().pendingPush === true;
    behind = Number(gitText(['rev-list', '--count', 'main..upstream/main'])) || 0;
    upstreamVersion = readPackageVersion('upstream/main');
    if (behind === 0) {
      if (pendingPush && !checkOnly) {
        const push = await pushOrigin();
        if (push.ok) {
          log('pending push to origin succeeded');
          writeStatus({
            state: 'up-to-date', upstreamVersion, behind: 0,
            pendingPush: false, pushed: true, pushError: null, message: '', files: [], detail: null
          });
        } else {
          log('pending push to origin failed again');
          writeStatus({
            state: 'up-to-date', upstreamVersion, behind: 0,
            pendingPush: true, pushError: push.message
          });
        }
      } else {
        writeStatus({ state: 'up-to-date', upstreamVersion, behind: 0, message: '', files: [], detail: null });
      }
      log(`already up to date with upstream/main (v${upstreamVersion})`);
      return 0;
    }
    log(`upstream/main is ahead by ${behind} commit(s); target v${upstreamVersion}`);
    if (checkOnly) {
      writeStatus({ state: 'update-available', upstreamVersion, behind });
      log('check-only: update available');
      return 0;
    }
    preSha = gitText(['rev-parse', 'HEAD']);
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    git(['branch', '-f', `backup/pre-sync-${stamp}`, preSha]);
    wasRunning = findWidgetPids().length > 0;
    if (wasRunning) {
      log('stopping running TokenLedger widget before updating');
      const stopped = await stopWidget();
      if (!stopped) log('warning: some TokenLedger processes are still running');
    }
    try {
      const merge = git([
        '-c', 'core.editor=true',
        'merge', '--no-edit', '-m', `Merge upstream/main (v${upstreamVersion})`, 'upstream/main'
      ], { timeoutMs: 5 * 60 * 1000 });
      if (merge.status !== 0) {
        const conflicted = gitText(['diff', '--name-only', '--diff-filter=U'])
          .split(/\r?\n/)
          .filter(Boolean);
        if (conflicted.length === 0 || !conflicted.every(isGeneratedPath)) {
          git(['merge', '--abort']);
          log(`merge conflicts in: ${conflicted.join(', ') || 'unknown'}`);
          const restarted = wasRunning ? await launchWidget() : false;
          if (wasRunning) log(restarted ? 'restarted TokenLedger after aborted merge' : 'failed to restart TokenLedger after aborted merge');
          writeStatus({
            state: 'conflicts', upstreamVersion, behind, files: conflicted,
            message: 'manual conflict resolution required', restarted
          });
          return 2;
        }
        log(`auto-resolving generated-file conflicts: ${conflicted.join(', ')}`);
        for (const file of conflicted) git(['checkout', '--theirs', '--', file]);
        git(['add', '--', ...conflicted]);
        const commit = git(['commit', '--no-edit', '-m', `Merge upstream/main (v${upstreamVersion})`]);
        if (commit.status !== 0) throw gateFailure('merge commit failed', commit);
      } else {
        log(`merged upstream/main v${upstreamVersion}`);
      }
      const mergedSha = gitText(['rev-parse', 'HEAD']);
      const depsChanged = Boolean(gitText([
        'diff', '--name-only', preSha, mergedSha, '--', 'package.json', 'package-lock.json'
      ]).trim());
      if (depsChanged) {
        log('dependencies changed; running npm ci');
        const nm = path.join(REPO_ROOT, 'node_modules');
        const backup = path.join(REPO_ROOT, 'node_modules.sync-backup');
        if (fs.existsSync(backup)) fs.rmSync(backup, { recursive: true, force: true });
        if (fs.existsSync(nm)) {
          fs.renameSync(nm, backup);
          nodeModulesBackup = backup;
        }
        const install = runNpm(['ci', '--no-audit', '--no-fund'], {
          env: { ELECTRON_MIRROR },
          timeoutMs: 30 * 60 * 1000
        });
        if (install.status !== 0) throw gateFailure('npm ci failed', install);
        await ensureBinaries();
      }
      log('regenerating hub/worker shared files');
      const regenA = run(process.execPath, [path.join(REPO_ROOT, 'scripts', 'update-hub-build.js')], {
        timeoutMs: 120000
      });
      if (regenA.status !== 0) throw gateFailure('update:hub-build failed', regenA);
      const regenB = run(process.execPath, [path.join(REPO_ROOT, 'scripts', 'sync-worker-shared.js')], {
        timeoutMs: 120000
      });
      if (regenB.status !== 0) throw gateFailure('sync:worker failed', regenB);
      const dirtyAfter = gitText(['status', '--porcelain']);
      if (dirtyAfter) {
        const changed = dirtyAfter.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3));
        const unexpected = changed.filter((file) => !isGeneratedPath(file));
        if (unexpected.length > 0) {
          throw new Error(`unexpected working tree changes after merge: ${unexpected.join(', ')}`);
        }
        git(['add', '--', ...changed]);
        const regenCommit = git(['commit', '-m', 'chore(hub): regenerate build registry after upstream sync']);
        if (regenCommit.status !== 0) throw gateFailure('generated-file commit failed', regenCommit);
        log('committed regenerated hub/worker files');
      }
      log('running ESLint');
      const lint = run(process.execPath, [
        path.join(REPO_ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js'), '.'
      ], { timeoutMs: 10 * 60 * 1000 });
      if (lint.status !== 0) throw gateFailure('eslint failed', lint);
      log('running typecheck');
      const typecheck = run(process.execPath, [
        path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
        '--project', 'tsconfig.json'
      ], { timeoutMs: 10 * 60 * 1000 });
      if (typecheck.status !== 0) throw gateFailure('typecheck failed', typecheck);
      snapshotAnchor();
      for (const dir of ['tests/shared', 'tests/electron', 'tests/hub']) {
        log(`running ${dir} tests`);
        const pattern = `${dir}/**/*.test.js`;
        let tests = run(process.execPath, ['--test', pattern], { timeoutMs: 30 * 60 * 1000 });
        if (tests.status !== 0) {
          log(`${dir} tests failed; retrying once to rule out a timing flake`);
          tests = run(process.execPath, ['--test', pattern], { timeoutMs: 30 * 60 * 1000 });
        }
        if (tests.status !== 0) {
          restoreAnchorSnapshot();
          throw gateFailure(`${dir} tests failed`, tests);
        }
      }
      restoreAnchorSnapshot();
      log('all gates passed');
      if (nodeModulesBackup) {
        fs.rmSync(nodeModulesBackup, { recursive: true, force: true });
        nodeModulesBackup = null;
      }
      const push = await pushOrigin();
      const pushed = push.ok;
      let restarted = false;
      if (wasRunning) {
        restarted = await launchWidget();
        log(restarted ? 'restarted TokenLedger' : 'warning: failed to relaunch TokenLedger');
      }
      const state = pushed && (!wasRunning || restarted) ? 'updated' : 'updated-with-warnings';
      writeStatus({
        state,
        upstreamVersion,
        behind,
        commit: gitText(['rev-parse', 'HEAD']),
        previousCommit: preSha,
        pushed,
        pushError: pushed ? null : push.message,
        pendingPush: !pushed,
        restarted,
        wasRunning,
        message: '',
        files: [],
        detail: null
      });
      log(`sync complete: upstream v${upstreamVersion} merged (${behind} commits), pushed=${pushed}, restarted=${restarted}`);
      return 0;
    } catch (error) {
      log(`sync failed: ${error.message}`);
      if (error.detail) log(`failure detail:\n${error.detail}`);
      restoreAnchorSnapshot();
      try {
        if (gitText(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) git(['merge', '--abort']);
        git(['reset', '--hard', preSha]);
        log(`rolled back main to ${preSha.slice(0, 10)}`);
      } catch (rollbackError) {
        log(`git rollback failed: ${rollbackError.message}`);
      }
      if (nodeModulesBackup) {
        try {
          const nm = path.join(REPO_ROOT, 'node_modules');
          if (fs.existsSync(nm)) fs.rmSync(nm, { recursive: true, force: true });
          fs.renameSync(nodeModulesBackup, nm);
          nodeModulesBackup = null;
          log('restored previous node_modules');
        } catch (rollbackError) {
          log(`node_modules rollback failed: ${rollbackError.message}`);
        }
      }
      if (wasRunning && findWidgetPids().length === 0) {
        const restarted = await launchWidget();
        log(restarted ? 'restarted previous TokenLedger' : 'failed to restart previous TokenLedger');
      }
      writeStatus({
        state: 'failed',
        upstreamVersion,
        behind,
        message: error.message,
        detail: error.detail || null,
        rolledBackTo: preSha
      });
      return 3;
    }
  } finally {
    releaseLock();
  }
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  }, (error) => {
    log(`fatal: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main };
