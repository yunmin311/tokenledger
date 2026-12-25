'use strict';

// One WSL usage scan in its own process (see runWslScanInChild in collector.js).
//
// \\wsl$ is a 9P share: when the distro or the share wedges, a synchronous
// stat/readdir/copy never returns and no subprocess timeout can rescue it. The
// collector used to make those calls on its own thread, so one hung read froze
// every later tick (no publishes, refresh stuck disabled). Isolating the scan
// lets the parent hard-kill this process and keep collecting host usage.

const path = require('node:path');
const { tokscaleConfigDir } = require('./tokscaleConfig');

// WSL --home scans write \\wsl$ paths into tokscale's source-message-cache. If
// they land in the host's config dir, every later host claude/codex scan tries
// to revalidate those 9P files and blocks while the share is stalled. Give
// this scan its own tokscale config dir so the host cache stays host-only.
process.env.TOKSCALE_CONFIG_DIR = path.join(path.dirname(tokscaleConfigDir({ env: process.env })), 'tokscale-wsl');

const { collectWslUsage } = require('./wslUsage');
const { applySessionMetadata, applyTokscaleSessionMetadata } = require('./sessionMetadata');
const { runTokscale } = require('./collector');

function tokscaleFor(options, projectsEnabled) {
  return async (input) => {
    const json = await runTokscale({
      ...input,
      workspaces: projectsEnabled,
      customScanPaths: options.customScanPaths,
      homeDir: options.homeDir,
      offlinePricing: options.offlinePricing
    });
    applyTokscaleSessionMetadata(json, { resolveProjects: projectsEnabled });
    return json;
  };
}

process.once('message', async (options = {}) => {
  let reply;
  try {
    const projectsEnabled = options.projectsEnabled !== false;
    const result = await collectWslUsage({
      clients: options.clients,
      trackedClients: options.trackedClients || options.clients,
      allTimeSince: options.allTimeSince,
      commandTimeoutMs: options.commandTimeoutMs,
      allTimeTimeoutMs: options.allTimeTimeoutMs,
      minWindowTimeoutMs: options.minWindowTimeoutMs,
      fallbackBundle: options.fallbackBundle,
      fallbackDayKey: options.fallbackDayKey,
      currentDayKey: options.currentDayKey,
      runTokscale: tokscaleFor(options, projectsEnabled),
      decoratePeriods: (periods, home) => applySessionMetadata(periods, home, {
        scopedHome: true,
        resolveProjects: projectsEnabled
      })
    }, options.platform ? { platform: options.platform } : {});
    reply = { ok: true, bundle: result.bundle, detected: result.detected };
  } catch (error) {
    reply = { ok: false, error: error?.message || String(error) };
  }
  if (process.connected) process.send(reply, () => process.disconnect());
  else process.exitCode = 1;
});
