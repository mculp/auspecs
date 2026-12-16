#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { repositoryRoot } from '../src/git.js';
import { isRepoPath } from '../src/planner.js';
import { snapshot, stockSettings } from './node-shadow-inputs.mjs';
import { compareRuns, readResults } from './node-shadow-results.mjs';

const planner = fileURLToPath(new URL('../bin/auspex.js', import.meta.url));
const reporter = fileURLToPath(new URL('./node-shadow-reporter.mjs', import.meta.url));
const usage = 'Usage: node scripts/node-shadow.mjs --root DIR --base REF [--config FILE] [--at SHA] [--timeout-ms N] [--retries N] [--evidence FILE]';

function safePath(path) {
  return isRepoPath(path) && !/[:*?{}[\]()\\\x00-\x1f\x7f]/.test(path) &&
    path.split('/').every((part) => !part.startsWith('-'));
}

function node(args, cwd, env, timeout) {
  return new Promise((done) => {
    const start = performance.now();
    const startedAt = new Date().toISOString();
    const loadStart = loadavg();
    const detached = process.platform !== 'win32';
    const child = spawn(process.execPath, args, { cwd, env, detached, stdio: ['ignore', 'pipe', 'pipe'] });
    let interrupted = null;
    let size = 0;
    const stdout = [];
    const stderr = [];
    function stop(reason) {
      if (interrupted) return;
      interrupted = reason;
      try {
        if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') interrupted = `${reason}: ${error.code}`;
      }
    }
    const timer = setTimeout(() => stop('timeout'), timeout);
    for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) {
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) stop('output-limit');
        else chunks.push(chunk);
      });
    }
    child.once('error', (error) => { interrupted ??= error.code ?? error.message; });
    child.once('close', (exit, signal) => {
      clearTimeout(timer);
      done({ argv: [process.execPath, ...args], exit, signal, interrupted,
        startedAt, wallMs: performance.now() - start, loadStart, loadEnd: loadavg(),
        stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
  });
}

function git(root, ...args) {
  return execFileSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false', ...args],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function commit(root, ref) {
  try { return git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim(); }
  catch { return null; }
}

function parseJSON(string) {
  try { return JSON.parse(string); } catch { return null; }
}

function gap(expected, actual) {
  const seen = new Set(actual);
  const planned = new Set(expected);
  return { missing: expected.filter((path) => !seen.has(path)), extra: actual.filter((path) => !planned.has(path)) };
}

function select(root, plan, config, inventory, before, base, at, full) {
  if (!plan) return 'planner-unavailable';
  if (plan.mode === 'full') return 'planner-full';
  if (!full.verified) return 'stock-run-unverified';
  if (!Array.isArray(config?.checks) || !inventory.length || new Set(inventory).size !== inventory.length) {
    return 'invalid-config-inventory';
  }
  if (inventory.length !== full.files.length || gap(inventory, full.files).missing.length || !inventory.every(safePath)) {
    return 'stock-inventory-mismatch';
  }
  if (!base || plan.refs?.head !== before.head ||
      plan.refs?.base !== base || plan.refs?.mode !== (at ? 'commit' : 'worktree')) return 'range-unverified';
  if (plan.version !== 1 || plan.mode !== 'selected' || plan.totalChecks !== inventory.length ||
      !Array.isArray(plan.fallback) || plan.fallback.length || !Array.isArray(plan.selectedChecks)) return 'invalid-plan';
  const entries = new Map(config.checks.map(({ id, path }) => [id, path]));
  const paths = new Set(plan.selectedChecks.map((entry) => entry?.path));
  if (!paths.size || paths.size !== plan.selectedChecks.length ||
      plan.selectedChecks.some((entry) => !entry || entries.get(entry.id) !== entry.path ||
        !Array.isArray(entry.reasons) || !entry.reasons.length) ||
      config.checks.some(({ path, always }) => always && !paths.has(path))) return 'invalid-selection';
  if ([...paths].some((path) => realpathSync(join(root, path)) !== join(root, path))) return 'nonliteral-selection';
  if (paths.size === inventory.length) return 'all-files-selected';
  return null;
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, root: { type: 'string' }, base: { type: 'string' },
    at: { type: 'string' }, config: { type: 'string', default: 'auspex.json' },
    'timeout-ms': { type: 'string', default: '180000' }, retries: { type: 'string', default: '1' },
    evidence: { type: 'string' },
  } });
  if (values.help) return console.log(usage);
  const timeout = Number(values['timeout-ms']);
  const retries = Number(values.retries);
  if (!values.root || !values.base || !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2 ** 31 - 1 ||
      !Number.isSafeInteger(retries) || retries < 0 || (values.at && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(values.at))) {
    throw new Error(usage);
  }
  if (process.versions.node.split('.')[0] !== '22') throw new Error('The shadow reporter requires Node 22.');
  const root = repositoryRoot(resolve(values.root));
  const configPath = resolve(root, values.config);
  const evidence = values.evidence ? JSON.parse(readFileSync(values.evidence, 'utf8')) : [];
  if (!Array.isArray(evidence)) throw new Error('Evidence must be an array.');
  const env = { ...process.env };
  const nodeArgs = ['--test', '--test-reporter', reporter];
  const stock = stockSettings(root, env, process.execArgv);
  const result = {
    version: 4, collector: 'node-shadow-v4', root, checkout: null, base: null,
    requestedBase: values.base, at: values.at ?? null, node: process.version,
    stock: { ...stock, argv: [process.execPath, ...nodeArgs] }, cpuCount: availableParallelism(),
    timeoutMs: timeout, retries, planning: null, inventory: null, inputIssues: [],
    mode: 'unverified', fallback: null, full: [], shadow: [], comparison: compareRuns([], [], null, evidence, false),
    authority: { exit: null, verified: false },
  };
  function report() {
    console.log(JSON.stringify(result));
    process.exitCode = result.authority.verified ? result.authority.exit : 2;
  }
  if (stock.issues.length) {
    result.fallback = 'unsupported-stock-invocation';
    return report();
  }
  const base = commit(root, values.base);
  const before = snapshot(root, configPath, values.at);
  result.base = base;
  result.checkout = before;
  if (before.issues.length) {
    result.fallback = 'unverified-checkout-inputs';
    return report();
  }
  const args = [planner, '--root', root, '--config', configPath, '--base', base ?? values.base, '--json'];
  if (values.at) args.push('--at', values.at);
  const { stdout, ...planning } = await node(args, root, env, timeout);
  const plan = planning.exit === 0 ? parseJSON(stdout) : null;
  result.planning = { ...planning, plan, ...(plan ? {} : { stdout }) };
  let config;
  try { config = parseJSON(readFileSync(configPath, 'utf8')); } catch { config = null; }
  const inventory = Array.isArray(config?.checks) && config.checks.every((entry) => typeof entry?.path === 'string')
    ? config.checks.map(({ path }) => path).sort() : [];

  function checkInputs(stage) {
    const observed = snapshot(root, configPath, values.at);
    const issues = observed.issues.slice();
    if (observed.digest !== before.digest) issues.push({ code: 'checkout-inputs-changed' });
    if (observed.metadataDigest !== before.metadataDigest) issues.push({ code: 'checkout-input-metadata-changed' });
    if (issues.length) result.inputIssues.push({ stage, issues, observed });
    return issues.length === 0;
  }

  async function run(stage, paths, expectedFiles) {
    if (!checkInputs(`before-${stage}`)) return null;
    const { stdout: events, ...execution } = await node(paths.length
      ? [...nodeArgs, '--', ...paths.map((path) => `./${path}`)] : nodeArgs, root, env, timeout);
    const results = readResults(root, events);
    const { missing, extra } = gap(expectedFiles ?? results.files, results.files);
    if (missing.length || extra.length) results.issues.push('execution-inventory-mismatch');
    if (execution.interrupted || ![0, 1].includes(execution.exit) ||
        results.summary?.success !== (execution.exit === 0)) results.issues.push('runner-exit-unverified');
    if (results.summary?.counts.cancelled) results.issues.push('cancelled-tests');
    if (!checkInputs(`after-${stage}`)) results.issues.push('checkout-inputs-unverified');
    return { ...execution, ...results, verified: results.issues.length === 0, missingFiles: missing, extraFiles: extra };
  }

  const { full, shadow } = result;
  const stockRun = await run('full-1', [], null);
  if (!stockRun) {
    result.fallback = 'unverified-checkout-inputs';
    return report();
  }
  full.push(stockRun);
  let fallback;
  try { fallback = select(root, plan, config, inventory, before, base, values.at, full[0]); }
  catch { fallback = 'selection-verification-failed'; }
  const paths = fallback ? [] : plan.selectedChecks.map(({ path }) => path);
  const shadowFiles = fallback ? stockRun.files : paths;
  const shadowRun = await run('shadow-1', paths, shadowFiles);
  if (shadowRun) shadow.push(shadowRun);
  for (let attempt = 0; attempt < retries; attempt++) {
    if (result.inputIssues.length) break;
    if (stockRun.exit === 1 && stockRun.verified) {
      const retry = await run(`full-${attempt + 2}`, [], stockRun.files);
      if (retry) full.push(retry);
    }
    if (result.inputIssues.length) break;
    if (shadowRun?.exit === 1 && shadowRun.verified) {
      const retry = await run(`shadow-${attempt + 2}`, paths, shadowFiles);
      if (retry) shadow.push(retry);
    }
  }
  const planned = Array.isArray(plan?.selectedChecks) ? new Set(plan.selectedChecks.map((entry) => entry?.path)) : null;
  result.inventory = { configured: inventory, stock: stockRun.files, ...gap(inventory, stockRun.files) };
  result.mode = !shadowRun || result.inputIssues.length ? 'unverified' : fallback ? 'full-fallback' : 'subset';
  result.fallback = fallback;
  result.comparison = compareRuns(full, shadow, planned, evidence, !fallback, !result.inputIssues.length);
  result.authority = { exit: stockRun.exit, verified: stockRun.verified };
  return report();
}

main().catch((error) => { console.error(`node-shadow: ${error.message}`); process.exitCode = 2; });
