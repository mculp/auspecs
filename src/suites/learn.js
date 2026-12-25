import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprint } from '../planner.js';
import { configFile, parseConfig, readConfig } from './config.js';
import { matcher, ruleTargets } from './patterns.js';
import { createSuitePlan, historyPath } from './plan.js';
import { appendHistory, readHistory, storeDirectory } from './store.js';

const plain = (path) => !/[*?{}]/.test(path);

// The 95% lower bound on recall: how low the real rate could be, given this many caught out of this many.
export function recallFloor(caught, total) {
  if (!total || !caught) return 0;
  let low = 0;
  let high = 1;
  for (let step = 0; step < 60; step += 1) {
    const rate = (low + high) / 2;
    // The chance of catching at least this many when the real rate is `rate`.
    let tail = 0;
    let term = rate ** total;
    for (let hits = total; hits >= caught; hits -= 1) {
      tail += term;
      term *= (hits / (total - hits + 1)) * ((1 - rate) / rate);
    }
    if (tail > 0.05) high = rate;
    else low = rate;
  }
  return low;
}

// Only a run of everything can show what a plan would have missed.
export function score(history, target = 0.99) {
  const names = [...new Set(history.flatMap((entry) => Object.keys(entry.suites)))].sort();
  return names.map((name) => {
    const runs = history.filter((entry) => entry.mode === 'shadow' && entry.suites[name]).map((entry) => entry.suites[name]);
    const usable = runs.filter(({ failed }) => failed);
    const failing = usable.filter(({ failed, flaky = [] }) => failed.length > flaky.length);
    const caught = failing.filter(({ missed = [] }) => !missed.length).length;
    const planned = runs.reduce((sum, run) => sum + run.planned, 0);
    const total = runs.reduce((sum, run) => sum + run.total, 0);
    const floor = recallFloor(caught, failing.length);
    const fills = runs.map(({ fillNeeded }) => fillNeeded).filter((value) => value !== undefined);
    return { name, shadowRuns: runs.length, unattributed: runs.length - usable.length, failingRuns: failing.length, caught,
      recall: failing.length ? caught / failing.length : null, recallFloor: floor, proven: floor >= target,
      testsRun: total ? planned / total : null, ...(fills.length && { fillNeeded: Math.max(...fills) }) };
  });
}

// Records a failure found somewhere else, such as a full CI run, as a miss if the plan here leaves it out.
export function recordMiss({ root, config, base, tests }) {
  const plan = createSuitePlan({ root, config, base });
  const suites = {};
  for (const path of tests) {
    const owner = plan.suites.find(({ all }) => all.includes(path));
    if (!owner) throw new Error(`${path} is not in any suite.`);
    const entry = suites[owner.name] ??= { total: owner.total, planned: owner.tests.length, ran: owner.total, failed: [], missed: [] };
    entry.failed.push(path);
    if (!owner.tests.some((test) => test.path === path)) entry.missed.push(path);
  }
  appendHistory(historyPath(root, config, storeDirectory(root)), { id: plan.fingerprint, at: new Date().toISOString(),
    head: plan.refs.head, mode: 'shadow', changes: plan.changes, suites });
  return Object.values(suites).flatMap(({ missed }) => missed);
}

// Turns each miss that the current rules would repeat into rules for the files that changed.
export function proposeRules(config, history) {
  const ignored = matcher(config.ignore);
  const proposals = new Map();
  const unexplained = [];
  for (const entry of history) {
    for (const [suite, { missed = [] }] of Object.entries(entry.suites)) {
      for (const test of missed) {
        if (entry.changes.some((path) => config.rules.some((rule) => ruleTargets(rule, path, [test])?.length))) continue;
        const suspects = entry.changes.filter((path) => path !== test && !ignored(path) && plain(path));
        if (!suspects.length || !plain(test)) {
          unexplained.push({ suite, test, at: entry.at });
          continue;
        }
        for (const match of suspects) {
          const rule = proposals.get(match) ?? { match, run: [], because: `Missed on ${entry.at.slice(0, 10)}.` };
          if (!rule.run.includes(test)) rule.run.push(test);
          proposals.set(match, rule);
        }
      }
    }
  }
  const rules = [...proposals.keys()].sort().map((match) => ({ ...proposals.get(match), run: proposals.get(match).run.sort() }));
  return { rules, unexplained };
}

function withRules(path, rules) {
  const value = JSON.parse(readFileSync(path, 'utf8'));
  value.rules = [...(value.rules ?? []), ...rules];
  parseConfig(value);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function learn({ root, config, configPath, write = false, pr = false }) {
  const history = readHistory(historyPath(root, config, storeDirectory(root)));
  const { rules, unexplained } = proposeRules(config, history);
  if (rules.length && write) withRules(configPath, rules);
  const url = rules.length && pr ? openPullRequest({ root, config, history }) : undefined;
  return { rules, unexplained, ...(url && { url }) };
}

// Works in a temporary worktree on top of the base branch, so the caller's checkout stays as it is.
function openPullRequest({ root, config, history }) {
  const [, remote, branch] = /^([^/]+)\/(.+)$/.exec(config.base) ?? [];
  if (!remote) throw new Error(`--pr needs a remote base such as origin/main, not ${config.base}.`);
  const command = (cwd, file, args) => execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  command(root, 'git', ['fetch', remote, branch]);
  const directory = mkdtempSync(join(tmpdir(), 'auspecs-learn-'));
  const checkout = join(directory, 'checkout');
  try {
    command(root, 'git', ['worktree', 'add', '--detach', checkout, 'FETCH_HEAD']);
    const path = join(checkout, configFile);
    const { rules } = proposeRules(readConfig(path), history);
    if (!rules.length) return 'already covered on the base branch';
    const topic = `auspecs/missed-${fingerprint(rules).slice(0, 12)}`;
    if (command(checkout, 'git', ['ls-remote', '--heads', remote, topic])) return `already proposed on ${topic}`;
    withRules(path, rules);
    const title = 'Select tests that Auspecs missed';
    const body = ['A full run failed on tests that the plan left out. These rules select them next time.', '',
      ...rules.map(({ match, run }) => `- \`${match}\` runs ${run.map((test) => `\`${test}\``).join(', ')}`), '',
      'Each file changed together with the miss gets a rule. Drop any that did not cause it.'].join('\n');
    command(checkout, 'git', ['checkout', '-b', topic]);
    command(checkout, 'git', ['add', configFile]);
    command(checkout, 'git', ['commit', '-m', title, '-m', body]);
    command(checkout, 'git', ['push', remote, topic]);
    return command(checkout, 'gh', ['pr', 'create', '--draft', '--base', branch, '--head', topic, '--title', title, '--body', body]);
  } finally {
    try {
      command(root, 'git', ['worktree', 'remove', '--force', checkout]);
    } catch {
      // The worktree was never added.
    }
    rmSync(directory, { recursive: true, force: true });
  }
}
