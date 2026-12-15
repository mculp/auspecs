#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { repositoryRoot } from '../src/git.js';
import { isRepoPath } from '../src/planner.js';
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
      interrupted ??= reason;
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

function snapshot(root, configPath) {
  const head = commit(root, 'HEAD');
  const index = git(root, 'diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--');
  const dirty = git(root, 'diff', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--');
  const changed = git(root, 'diff', '--name-only', '-z', 'HEAD', '--');
  const untracked = git(root, 'ls-files', '-z', '--others', '--exclude-standard');
  const hash = createHash('sha256');
  hash.update(JSON.stringify([head, index, dirty, untracked]));
  for (const path of [...new Set([...(changed + untracked).split('\0').filter(Boolean), configPath])]) {
    const file = resolve(root, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    hash.update(JSON.stringify([path, stat?.mode, stat?.size]));
    if (stat?.isFile()) hash.update(readFileSync(file));
    if (stat?.isSymbolicLink()) hash.update(readlinkSync(file));
  }
  return { head, clean: !index && !dirty && !untracked, digest: hash.digest('hex') };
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
  if (!base || (at && (!before.clean || at !== before.head)) || plan.refs?.head !== before.head ||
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
  const configDigest = () => {
    try { return createHash('sha256').update(readFileSync(configPath)).digest('hex'); } catch { return null; }
  };
  const configBefore = configDigest();
  const base = commit(root, values.base);
  let before;
  try { before = snapshot(root, configPath); }
  catch (error) { before = { head: commit(root, 'HEAD'), clean: false, error: error.message }; }
  const evidence = values.evidence ? JSON.parse(readFileSync(values.evidence, 'utf8')) : [];
  if (!Array.isArray(evidence)) throw new Error('Evidence must be an array.');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^NODE_/i.test(name) || name === 'NODE_ENV'));
  const nodeArgs = ['--test', '--test-reporter', reporter];
  const args = [planner, '--root', root, '--config', configPath, '--base', base ?? values.base, '--json'];
  if (values.at) args.push('--at', values.at);
  const { stdout, ...planning } = await node(args, root, env, timeout);
  const plan = planning.exit === 0 ? parseJSON(stdout) : null;
  let config;
  try { config = parseJSON(readFileSync(configPath, 'utf8')); } catch { config = null; }
  const inventory = Array.isArray(config?.checks) && config.checks.every((entry) => typeof entry?.path === 'string')
    ? config.checks.map(({ path }) => path).sort() : [];

  async function run(paths, expectedFiles) {
    const { stdout: events, ...execution } = await node(paths.length
      ? [...nodeArgs, '--', ...paths.map((path) => `./${path}`)] : nodeArgs, root, env, timeout);
    const results = readResults(root, events);
    const { missing, extra } = gap(expectedFiles ?? results.files, results.files);
    if (missing.length || extra.length) results.issues.push('execution-inventory-mismatch');
    if (execution.interrupted || ![0, 1].includes(execution.exit) ||
        results.summary?.success !== (execution.exit === 0)) results.issues.push('runner-exit-unverified');
    if (results.summary?.counts.cancelled) results.issues.push('cancelled-tests');
    try {
      if (snapshot(root, configPath).digest !== before.digest) results.issues.push('checkout-changed');
    } catch (error) {
      results.issues.push(`checkout-verification-failed: ${error.message}`);
    }
    if (configDigest() !== configBefore) results.issues.push('config-changed');
    return { ...execution, ...results, verified: results.issues.length === 0, missingFiles: missing, extraFiles: extra };
  }

  const full = [await run([], null)];
  let fallback;
  try { fallback = select(root, plan, config, inventory, before, base, values.at, full[0]); }
  catch { fallback = 'selection-verification-failed'; }
  const paths = fallback ? [] : plan.selectedChecks.map(({ path }) => path);
  const shadow = [await run(paths, fallback ? full[0].files : paths)];
  for (let attempt = 0; attempt < retries; attempt++) {
    if (full[0].exit === 1 && full[0].verified) full.push(await run([], full[0].files));
    if (shadow[0].exit === 1 && shadow[0].verified) shadow.push(await run(paths, fallback ? full[0].files : paths));
  }
  const planned = Array.isArray(plan?.selectedChecks) ? new Set(plan.selectedChecks.map((entry) => entry?.path)) : null;
  const comparison = compareRuns(full, shadow, planned, evidence, !fallback);
  const authority = { exit: full[0].exit, verified: full[0].verified && (!values.at ||
    (before.clean && before.head === values.at)) };
  const result = {
    version: 1, root, checkout: before, base, requestedBase: values.base, at: values.at ?? null,
    node: process.version, nodeEnv: env.NODE_ENV ?? null, cpuCount: availableParallelism(), timeoutMs: timeout,
    retries, planning: { ...planning, plan, ...(plan ? {} : { stdout }) },
    inventory: { configured: inventory, stock: full[0].files, ...gap(inventory, full[0].files) },
    mode: fallback ? 'full-fallback' : 'subset', fallback, full, shadow, comparison,
    authority,
  };
  console.log(JSON.stringify(result));
  process.exitCode = authority.verified ? authority.exit : 2;
}

main().catch((error) => { console.error(`node-shadow: ${error.message}`); process.exitCode = 2; });
