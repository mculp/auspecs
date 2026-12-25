import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint } from '../planner.js';
import { failedFiles } from './junit.js';
import { createSuitePlan, historyPath } from './plan.js';
import { rankTests } from './rank.js';
import { appendHistory, dropRecord, inputReader, listFiles, readHistory, storeDirectory, writePass } from './store.js';

const driver = fileURLToPath(new URL('./node-driver.mjs', import.meta.url));
const recorder = fileURLToPath(new URL('./node-recorder.cjs', import.meta.url));

function start(file, args, { root, env, input, quiet }) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: root, env, stdio: [input === undefined ? 'ignore' : 'pipe', quiet ? 2 : 1, 2] });
    child.on('error', (error) => resolve({ error: error.code ?? error.message }));
    child.on('close', (status, signal) => resolve({ status, signal }));
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

const checkout = (root) => fingerprint(listFiles(root).map((path) => {
  const { mtimeMs, ctimeMs, size, ino, mode } = lstatSync(join(root, path));
  return [path, mtimeMs, ctimeMs, size, ino, mode];
}));

const readLines = (path) => {
  try {
    return readFileSync(path, 'utf8').split('\n').filter(Boolean);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

function readLogs(directory) {
  const logs = new Map();
  for (const name of readdirSync(directory).sort()) {
    let test;
    const log = { inputs: new Set(), unwatched: new Set(), counts: { process: 0, worker: 0 }, launched: { process: 0, worker: 0 } };
    for (const line of readLines(join(directory, name))) {
      const [kind, value] = JSON.parse(line);
      if (kind === 'process' || kind === 'worker') {
        test ??= value;
        log.counts[kind] += 1;
      } else if (kind === 'launch') log.launched[value] += 1;
      else if (kind === 'unwatched') log.unwatched.add(value);
      else log.inputs.add(`${kind}:${value}`);
    }
    // Every process and worker a test starts must have been watched too.
    if (log.counts.process !== log.launched.process + 1 || log.counts.worker !== log.launched.worker) {
      log.unwatched.add('starts a process or worker that was not recorded');
    }
    logs.set(test, log);
  }
  return logs;
}

async function runRecorded({ root, store, suite, paths, shared, quiet }) {
  const directory = mkdtempSync(join(tmpdir(), 'auspecs-'));
  const logs = join(directory, 'logs');
  const results = join(directory, 'results.jsonl');
  try {
    mkdirSync(logs);
    const before = checkout(root);
    const started = Date.now();
    const env = { ...process.env, ...suite.env, AUSPECS_ROOT: root, AUSPECS_RECORD_DIR: logs,
      NODE_OPTIONS: [suite.env.NODE_OPTIONS ?? process.env.NODE_OPTIONS, `--require=${JSON.stringify(recorder)}`].filter(Boolean).join(' ') };
    delete env.NODE_TEST_CONTEXT;
    delete env.AUSPECS_TEST;
    const run = await start(process.execPath, [driver],
      { root, env, quiet, input: JSON.stringify({ files: paths.map((path) => join(root, path)), results }) });
    if (run.error) return { error: run.error };
    const outcomes = new Map();
    let total;
    for (const line of readLines(results)) {
      const { file, ...outcome } = JSON.parse(line);
      if (file === null) total = outcome;
      else {
        const path = relative(root, file).split(sep).join('/');
        const earlier = outcomes.get(path);
        outcomes.set(path, { success: outcome.success && earlier?.success !== false,
          skipped: outcome.skipped + (earlier?.skipped ?? 0) });
      }
    }
    if (!total) return { error: 'the Node runner did not finish' };
    const missing = paths.filter((path) => !outcomes.has(path));
    if (missing.length) return { error: `no result for ${missing.join(', ')}` };
    const failed = paths.filter((path) => !outcomes.get(path).success);
    if (total.success !== !failed.length) return { error: 'the Node results do not add up' };
    for (const path of failed) dropRecord(store, suite.name, path);
    if (checkout(root) !== before) return { failed, note: 'Files changed during the run, so its passes were not recorded.' };

    const read = inputReader(root);
    const recorded = readLogs(logs);
    for (const path of paths) {
      if (failed.includes(path)) continue;
      const log = recorded.get(path) ?? { inputs: new Set(), unwatched: new Set(['ran without the recorder']) };
      const inputs = {};
      for (const key of [...log.inputs].sort()) {
        const split = key.indexOf(':');
        const target = key.slice(split + 1);
        const info = lstatSync(join(root, target), { throwIfNoEntry: false });
        if (info?.isFile() && info.ctimeMs >= started) log.unwatched.add('reads a file it also writes');
        inputs[key] = read(key.slice(0, split), target);
      }
      const { skipped } = outcomes.get(path);
      if (skipped) log.unwatched.add(`skipped ${skipped} test${skipped === 1 ? '' : 's'}`);
      try {
        writePass(store, suite.name, path, { at: new Date(started).toISOString(), shared, inputs, unwatched: [...log.unwatched].sort() });
      } catch (error) {
        return { failed, note: `Passes were not recorded, so these tests will run again: ${error.message}` };
      }
    }
    return { failed };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function runCommand({ root, suite, paths, full, quiet, known }) {
  const argv = full ? suite.all : suite.command.flatMap((part) => part === '{files}' ? paths : [part]);
  const report = suite.results && join(root, suite.results);
  if (report) rmSync(report, { force: true });
  const env = { ...process.env, ...suite.env };
  const run = await start(argv[0], argv.slice(1), { root, env, quiet });
  if (run.error) return { error: `cannot start ${argv[0]}: ${run.error}` };
  if (run.signal) return { error: `${argv[0]} was stopped by ${run.signal}` };
  let failed = run.status === 0 ? [] : null;
  if (run.status !== 0 && report) {
    const xml = readLines(report).join('\n');
    const found = xml && failedFiles(xml, known, root);
    if (found?.length) failed = found;
  }
  return { failed };
}

// Runs what the plan selects. With `shadow` it runs everything instead and reports what the plan would
// have missed. `ok` is true only when every test the run needed was started, finished and passed.
export async function runSuites({ root, config, base, only, full = false, shadow = false, quiet = false }) {
  const plan = createSuitePlan({ root, config, base, only });
  const store = storeDirectory(root);
  const log = historyPath(root, config, store);
  const history = readHistory(log);
  const files = new Set(listFiles(root));
  const suites = [];
  for (const planned of plan.suites) {
    const suite = config.suites.find(({ name }) => name === planned.name);
    const chosen = planned.tests.map(({ path }) => path);
    const everything = full || shadow || planned.mode === 'full';
    const every = everything && planned.mode !== 'full' ? planned.all : chosen;
    const execute = (paths, all) => suite.recorded
      ? runRecorded({ root, store, suite, paths, shared: planned.shared, quiet })
      : runCommand({ root, suite, paths, full: all, quiet, known: planned.all });
    const result = { name: suite.name, evidence: planned.evidence, total: planned.total, planned: chosen.length, ran: every };
    suites.push(result);
    if (!planned.total) {
      result.error = 'no tests found';
      continue;
    }
    if (!every.length) {
      result.failed = [];
      continue;
    }
    Object.assign(result, await execute(every, everything));
    if (!shadow || result.error || !result.failed) continue;
    const outside = result.failed.filter((path) => !chosen.includes(path));
    result.missed = [];
    result.flaky = [];
    for (const path of outside) {
      const again = await execute([path], false);
      if (again.error) result.error = again.error;
      else (again.failed?.length === 0 ? result.flaky : result.missed).push(path);
    }
    if (suite.fill && result.missed.length) {
      const reasons = new Map(planned.tests.map(({ path, reasons }) => [path, reasons]));
      const rest = planned.all.filter((path) => !reasons.get(path)?.some(({ code }) => code !== 'ranked-fill'));
      const order = rankTests({ tests: rest, changes: plan.changes, history, suite: suite.name }).map(({ path }) => path);
      const last = Math.max(...result.missed.map((path) => order.indexOf(path) + 1));
      result.fillNeeded = Math.ceil(last / planned.total * 1000) / 10;
    }
  }
  const ok = suites.every(({ error, failed }) => !error && failed?.length === 0);
  const verified = suites.every(({ error }) => !error);
  const entry = { id: plan.fingerprint, at: new Date().toISOString(), head: plan.refs.head,
    mode: shadow ? 'shadow' : full ? 'full' : 'selected', changes: plan.changes,
    suites: Object.fromEntries(suites.filter(({ error }) => !error).map(({ name, total, planned, ran, failed, missed, flaky, fillNeeded }) =>
      [name, { total, planned, ran: ran.length, failed: failed?.filter((path) => files.has(path)) ?? null, missed, flaky, fillNeeded }])) };
  const notes = suites.flatMap(({ note }) => note ?? []);
  try {
    appendHistory(log, entry);
  } catch (error) {
    notes.push(`The run history was not saved: ${error.message}`);
  }
  return { ok, verified, plan, suites, notes };
}
