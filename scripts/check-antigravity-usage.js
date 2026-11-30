#!/usr/bin/env node
'use strict';

// Acceptance check for the Antigravity usage export that Token Monitor reads as
// its fallback source (`~/.gemini/antigravity/usage.jsonl`).
//
// A line without a model cannot be attributed, so the collector shows it as an
// unknown model row. This checker makes "no empty model" a pass/fail fact
// instead of something a human has to eyeball.
//
// Usage:
//   node scripts/check-antigravity-usage.js [path] [--since YYYY-MM-DD]
//
// `--since` judges only calls at or after that local date. Rows before it are
// still counted and listed, so a legacy gap can be acknowledged without
// pretending it does not exist.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function parseArgs(argv) {
  const args = argv.slice(2);
  let file = '';
  let since = 0;
  let sinceLabel = '';
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--since') {
      const raw = args[index + 1] || '';
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) {
        parsed.setHours(0, 0, 0, 0);
        since = parsed.getTime();
        sinceLabel = raw;
      }
      index += 1;
      continue;
    }
    if (!file) file = args[index];
  }
  return { file, since, sinceLabel };
}

const options = parseArgs(process.argv);
const file = options.file || path.join(os.homedir(), '.gemini', 'antigravity', 'usage.jsonl');

function num(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function tokensOf(row) {
  return num(row.input) + num(row.output) + num(row.cacheRead) + num(row.cacheWrite);
}

function main() {
  if (!fs.existsSync(file)) {
    console.log(`FAIL  no export at ${file}`);
    return 1;
  }
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');

  let invalid = 0;
  let noTs = 0;
  let emptyCalls = 0;
  let emptyTokens = 0;
  let emptyInScope = 0;
  let unknownCalls = 0;
  let unknownTokens = 0;
  let totalTokens = 0;
  const perModel = new Map();
  const emptySessions = new Map();

  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch (_) {
      invalid += 1;
      continue;
    }
    if (!(num(row.ts) > 0)) {
      noTs += 1;
      continue;
    }
    const tokens = tokensOf(row);
    totalTokens += tokens;
    const model = String(row.model == null ? '' : row.model).trim();
    if (model === '') {
      const at = num(row.ts) * 1000;
      emptyCalls += 1;
      emptyTokens += tokens;
      if (at >= options.since) emptyInScope += 1;
      const key = String(row.sessionId || '(no session)');
      const bucket = emptySessions.get(key) || { calls: 0, tokens: 0 };
      bucket.calls += 1;
      bucket.tokens += tokens;
      emptySessions.set(key, bucket);
      continue;
    }
    if (model.toLowerCase() === 'unknown') {
      unknownCalls += 1;
      unknownTokens += tokens;
    }
    const entry = perModel.get(model) || { calls: 0, tokens: 0 };
    entry.calls += 1;
    entry.tokens += tokens;
    perModel.set(model, entry);
  }

  const mb = (value) => `${(value / 1e6).toFixed(2)}M`;

  console.log(`file            ${file}`);
  console.log(`scope           ${options.since ? `calls on/after ${options.sinceLabel}` : 'all calls'}`);
  console.log(`lines           ${lines.length}`);
  console.log(`total tokens    ${mb(totalTokens)}`);
  console.log(`unparsable      ${invalid}`);
  console.log(`missing ts      ${noTs}`);
  console.log(`empty model     ${emptyCalls} calls / ${mb(emptyTokens)}`);
  console.log(`  in scope      ${emptyInScope}`);
  console.log(`literal unknown ${unknownCalls} calls / ${mb(unknownTokens)}`);

  if (perModel.size > 0) {
    console.log('\nper model');
    const rows = [...perModel].sort((a, b) => b[1].tokens - a[1].tokens).slice(0, 10);
    for (const [model, entry] of rows) {
      console.log(`  ${model.padEnd(32)} ${String(entry.calls).padStart(5)} calls  ${mb(entry.tokens).padStart(9)}`);
    }
  }

  if (emptySessions.size > 0) {
    console.log('\nsessions with an empty model');
    for (const [session, entry] of [...emptySessions].sort((a, b) => b[1].tokens - a[1].tokens)) {
      console.log(`  ${session.padEnd(40)} ${String(entry.calls).padStart(4)} calls  ${mb(entry.tokens).padStart(9)}`);
    }
  }

  const ok = invalid === 0 && noTs === 0 && emptyInScope === 0;
  console.log('');
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${ok
    ? 'every call in scope carries a model'
    : 'a call in scope has no model and cannot be attributed'}`);
  return ok ? 0 : 1;
}

process.exitCode = main();
