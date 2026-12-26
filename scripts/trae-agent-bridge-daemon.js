'use strict';

// Standalone TokenLedger Trae token bridge daemon.
// Launched at user logon via the "TokenLedger Trae Bridge" Startup shortcut
// (electron.exe as host: GUI subsystem, so no console window ever appears).
// Keeps hub_event_cache token_usage events being captured while TokenLedger is
// closed or restarting. Shares a file lease with TokenLedger's bridge so only
// one process writes at any moment, and Electron's own single-instance lock
// prevents duplicate daemons.

const fs = require('node:fs');
const path = require('node:path');
const { sharedDataDir } = require('../src/shared/config');
const { createTraeAgentUsageBridge } = require('../src/electron/traeAgentUsage');

const dataDir = sharedDataDir();
const logPath = path.join(dataDir, 'trae-agent-daemon.log');

function log(message) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    try {
      const stat = fs.statSync(logPath);
      if (stat.size > 512 * 1024) {
        const tail = fs.readFileSync(logPath, 'utf8').slice(-128 * 1024);
        fs.writeFileSync(logPath, tail, 'utf8');
      }
    } catch (_) {}
    fs.appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch (_) {}
}

let electronApp = null;
let isPrimary = true;
if (process.versions.electron) {
  electronApp = require('electron').app;
  electronApp.disableHardwareAcceleration();
  electronApp.setAppUserModelId('com.javis.tokenmonitor.traebridge');
  isPrimary = electronApp.requestSingleInstanceLock();
  if (!isPrimary) {
    log(`duplicate daemon instance exiting (pid ${process.pid})`);
    electronApp.quit();
  } else {
    electronApp.on('window-all-closed', () => {});
  }
}

function startBridge() {
  if (!isPrimary) return;
  const bridge = createTraeAgentUsageBridge({
    unrefTimer: false,
    logger: log,
    onUpdate: (info) => {
      if (info.pastChanged) log('trae-agent usage cache updated');
    }
  });
  bridge.start();
  log(`daemon started (pid ${process.pid}, host ${process.versions.electron ? 'electron' : 'node'})`);

  const shutdown = () => {
    try { bridge.stop(); } catch (_) {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (electronApp) electronApp.on('before-quit', () => { try { bridge.stop(); } catch (_) {} });
}

process.on('uncaughtException', (error) => {
  log(`uncaught exception: ${error?.stack || error}`);
});
process.on('unhandledRejection', (error) => {
  log(`unhandled rejection: ${error?.stack || error}`);
});

if (electronApp) {
  if (electronApp.isReady()) startBridge();
  else electronApp.whenReady().then(startBridge).catch((error) => log(`ready failed: ${error.message}`));
} else {
  startBridge();
}
