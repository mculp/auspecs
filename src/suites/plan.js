import { join } from 'node:path';
import { readChangeSet } from '../git.js';
import { fingerprint } from '../planner.js';
import { configFile } from './config.js';
import { matcher, ruleTargets } from './patterns.js';
import { predictTests } from './predict.js';
import { rankTests } from './rank.js';
import { inputReader, listFiles, readHistory, readRecord, sharedState, staleReason, storeDirectory } from './store.js';

// A change to one of these can change any result, so a suite without recorded evidence runs in full.
const sharedPaths = matcher(['**/package.json', '**/{package-lock.json,npm-shrinkwrap.json,pnpm-lock.yaml,yarn.lock,bun.lock,bun.lockb}',
  '**/{Gemfile,Gemfile.lock,.ruby-version,.rspec,.node-version,.nvmrc,.tool-versions,mise.toml}',
  '**/{pyproject.toml,poetry.lock,uv.lock,conftest.py,pytest.ini,tox.ini,setup.cfg}', '**/requirements*.txt',
  '**/tsconfig*.json', '**/{jest,vitest,vite,playwright,babel,webpack,next}.config.*', '**/{spec_helper,rails_helper}.rb',
  'spec/support/**', '.github/workflows/**', configFile]);

export const historyPath = (root, config, store) => config.history ? join(root, config.history) : join(store, 'history.jsonl');

// Tests are selected by reason. Rules and predictions only ever add tests. They never remove one that
// other evidence asked for.
function planRecorded({ suite, tests, files, root, store, config, now, add, readInput }) {
  const shared = sharedState(root, files, suite, config.runAllOn);
  for (const path of tests) {
    const stale = staleReason(readRecord(store, suite.name, path), shared, readInput, now);
    if (stale) add(path, stale);
  }
  return { shared, evidence: 'recorded' };
}

function planRanked({ suite, tests, changeSet, config, history, mapped, selected, add, prediction }) {
  const full = prediction?.failed ? [{ code: 'prediction-failed', detail: prediction.failed }] : [];
  const ignored = matcher([...config.ignore, ...suite.ignore]);
  const runAll = matcher(config.runAllOn);
  const own = new Set(tests);
  const paths = changeSet.changes.flatMap(({ path, from }) => from ? [path, from] : [path]);
  const changes = [...new Set(paths)].filter((path) => !ignored(path)).sort();
  for (const issue of changeSet.issues) full.push({ code: issue.code, ...(issue.path && { path: issue.path }) });
  for (const { status, path } of changeSet.changes) {
    if (!['A', 'M', '?'].includes(status) && !ignored(path)) full.push({ code: 'moved-or-deleted', path });
  }
  for (const path of changes) {
    if (sharedPaths(path) || runAll(path)) full.push({ code: 'shared-input-changed', path });
    else if (own.has(path)) add(path, { code: 'changed-test' });
    else if (!mapped.has(path)) full.push({ code: 'unmapped-change', path });
  }
  if (!full.length && changes.length && !suite.fill) full.push({ code: 'no-fill-set' });
  if (!full.length && changes.length) {
    const rest = tests.filter((path) => !selected.has(path));
    const count = Math.ceil(tests.length * suite.fill.percent / 100);
    for (const { path, score } of rankTests({ tests: rest, changes, history, suite: suite.name }).slice(0, count)) {
      add(path, { code: 'ranked-fill', score });
    }
  }
  return { evidence: 'estimated', full };
}

export function createSuitePlan({ root, config, base = config.base, only, now = Date.now() }) {
  if (only && !config.suites.some(({ name }) => name === only)) throw new Error(`Unknown suite ${JSON.stringify(only)}.`);
  const store = storeDirectory(root);
  const files = listFiles(root);
  const readInput = inputReader(root);
  const suites = config.suites.map((suite) => {
    const included = matcher(suite.files);
    const excluded = matcher(suite.exclude);
    return { suite, tests: files.filter((path) => included(path) && !excluded(path)) };
  });
  const changeSet = readChangeSet(root, { base });
  const changed = [...new Set(changeSet.changes.flatMap(({ path, from }) => from ? [path, from] : [path]))].sort();
  const history = readHistory(historyPath(root, config, store));
  const every = [...new Set(suites.flatMap(({ tests }) => tests))].sort();
  const prediction = config.predict && changed.length && !changeSet.issues.length
    ? predictTests({ root, store, predict: config.predict, base: changeSet.refs.mergeBase, changes: changed,
      digest: changeSet.digest, candidates: every })
    : undefined;

  const planned = suites.filter(({ suite }) => !only || suite.name === only).map(({ suite, tests }) => {
    const selected = new Map();
    const known = new Set(tests);
    function add(path, reason) {
      if (!selected.has(path)) selected.set(path, []);
      selected.get(path).push(reason);
    }
    const always = matcher(suite.always);
    for (const path of tests) if (always(path)) add(path, { code: 'always-run' });
    const mapped = new Set();
    for (const path of changed) {
      for (const rule of config.rules) {
        for (const target of ruleTargets(rule, path, tests) ?? []) {
          mapped.add(path);
          add(target, { code: 'rule', path, detail: rule.match, ...(rule.because && { because: rule.because }) });
        }
      }
    }
    for (const { path, reason } of prediction?.tests ?? []) {
      if (known.has(path)) add(path, { code: 'predicted', ...(reason && { detail: reason }) });
    }
    const context = { suite, tests, files, root, store, config, now, changeSet, history, mapped, selected, add, readInput, prediction };
    const { evidence, shared, full = [] } = suite.recorded ? planRecorded(context) : planRanked(context);
    if (!tests.length) full.push({ code: 'no-tests-found' });
    const all = full.length > 0;
    return {
      name: suite.name, evidence, mode: all || selected.size === tests.length ? 'full' : 'selected', total: tests.length,
      ...(all && { full }), ...(shared && { shared }),
      all: tests,
      tests: tests.filter((path) => all || selected.has(path))
        .map((path) => ({ path, reasons: selected.get(path) ?? [{ code: 'full-suite' }] })),
    };
  });
  return {
    version: 1, refs: changeSet.refs, changes: changed,
    fingerprint: fingerprint([1, changeSet.digest, config, planned, prediction?.key ?? null]),
    ...(prediction?.failed && { predictionFailed: prediction.failed }),
    suites: planned,
  };
}
