import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { repositoryRoot } from '../git.js';
import { configFile, readConfig, runners } from './config.js';
import { learn, recordMiss, score } from './learn.js';
import { createSuitePlan, historyPath } from './plan.js';
import { runSuites } from './run.js';
import { readHistory, storeDirectory } from './store.js';

const usage = `Usage: auspecs init --runner RUNNER            write a starting ${configFile}
       auspecs plan  [--json]                  show what would run and why
       auspecs run   [--full | --shadow] [--json]
                                               run it; --shadow runs everything and reports misses
       auspecs miss  TEST...                   report a failure that a full run found somewhere else
       auspecs learn [--write | --pr] [--json] turn misses into rules
       auspecs score [--json]                  recall and savings from shadow runs
Options for all: --root DIR, --config FILE. For plan, run and miss: --base REF. For plan and run: --suite NAME.
Exit codes: 0 passed, 1 tests failed, 2 the result could not be verified.`;

export const commands = ['init', 'plan', 'run', 'miss', 'learn', 'score'];

const accepted = {
  init: ['runner'], plan: ['base', 'suite', 'json'], run: ['base', 'suite', 'json', 'full', 'shadow'],
  miss: ['base'], learn: ['write', 'pr', 'json'], score: ['json'],
};

const percent = (value) => value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;

function explain({ code, path, paths, detail, score: rank, because }) {
  const files = paths ? [...paths.slice(0, 3), ...(paths.length > 3 ? [`${paths.length - 3} more`] : [])].join(', ') : path;
  return [code.replaceAll('-', ' '), files && `: ${files}`, detail && ` (${detail})`, rank !== undefined && ` (score ${rank})`,
    because && ` because: ${because}`].filter(Boolean).join('');
}

function describePlan(plan) {
  const lines = plan.predictionFailed ? [`Prediction failed: ${plan.predictionFailed}`] : [];
  for (const { name, evidence, mode, total, full = [], tests } of plan.suites) {
    lines.push(`${name}: ${tests.length} of ${total} test files${mode === 'full' ? ' (full suite)' : ''}, ${evidence} evidence`);
    for (const reason of full) lines.push(`  Full suite: ${explain(reason)}`);
    if (!full.length) for (const { path, reasons } of tests) lines.push(`  ${path}: ${reasons.map(explain).join('; ')}`);
  }
  return lines.join('\n');
}

function describeRun({ suites, notes }) {
  return [...suites.flatMap(({ name, total, planned, ran, error, failed, missed, flaky }) => [
    `${name}: ran ${ran.length} of ${total} test files, ${error ? `not verified: ${error}`
      : !ran.length ? 'none needed' : !failed ? 'failed' : failed.length ? `${failed.length} failed` : 'passed'}`,
    ...(failed ?? []).map((path) => `  Failed: ${path}`),
    ...(missed ? [`  The plan would have run ${planned} and missed ${missed.length} real failure${missed.length === 1 ? '' : 's'}`] : []),
    ...(missed ?? []).map((path) => `  Missed: ${path}`),
    ...(flaky ?? []).map((path) => `  Passed when repeated: ${path}`),
  ]), ...notes].join('\n');
}

export async function main([name, ...args]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: name === 'miss', options: {
    root: { type: 'string' }, config: { type: 'string' }, base: { type: 'string' }, suite: { type: 'string' },
    runner: { type: 'string' }, json: { type: 'boolean' }, full: { type: 'boolean' }, shadow: { type: 'boolean' },
    write: { type: 'boolean' }, pr: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return void console.log(usage);
  const extra = Object.keys(values).find((key) => !['root', 'config', ...accepted[name]].includes(key));
  if (extra) throw new Error(`auspecs ${name} does not accept --${extra}.`);
  const root = repositoryRoot(values.root ?? process.cwd());
  const configPath = values.config ? resolve(values.config) : join(root, configFile);
  const { base, suite: only, json } = values;
  const print = (value, text) => console.log(json ? JSON.stringify(value) : text);

  if (name === 'init') {
    if (!Object.hasOwn(runners, values.runner ?? '')) throw new Error(`Choose --runner ${Object.keys(runners).join(', ')}.`);
    if (existsSync(configPath)) throw new Error(`${configPath} already exists.`);
    const rules = values.runner === 'rspec' ? [{ match: 'app/{path}.rb', run: ['spec/{path}_spec.rb'] },
      { match: 'lib/{path}.rb', run: ['spec/lib/{path}_spec.rb', 'spec/{path}_spec.rb'] }] : [];
    writeFileSync(configPath, `${JSON.stringify({ version: 1, rules, suites: [{ name: values.runner, runner: values.runner }] }, null, 2)}\n`);
    console.log(`Wrote ${configPath}. Try: auspecs plan`);
    return;
  }
  const config = readConfig(configPath);
  if (name === 'plan') {
    const plan = createSuitePlan({ root, config, base, only });
    print({ ...plan, suites: plan.suites.map(({ all, shared, ...suite }) => suite) }, describePlan(plan));
  } else if (name === 'run') {
    if (values.full && values.shadow) throw new Error('Choose one of --full and --shadow.');
    const result = await runSuites({ root, config, base, only, full: values.full, shadow: values.shadow, quiet: json });
    print({ ran: result.suites.flatMap(({ ran }) => ran), pass: result.ok, verified: result.verified, notes: result.notes,
      suites: result.suites.map(({ ran, ...suite }) => ({ ...suite, ran: ran.length })) }, describeRun(result));
    process.exitCode = result.ok ? 0 : result.verified ? 1 : 2;
  } else if (name === 'miss') {
    if (!positionals.length) throw new Error('Name at least one test file.');
    const missed = recordMiss({ root, config, base, tests: positionals });
    console.log(missed.length ? `Recorded: ${missed.join(', ')}. Next: auspecs learn` : 'The plan already selects these tests.');
  } else if (name === 'learn') {
    if (values.write && values.pr) throw new Error('Choose one of --write and --pr.');
    const result = learn({ root, config, configPath, write: values.write, pr: values.pr });
    print(result, [...result.rules.map(({ match, run }) => `${match} -> ${run.join(', ')}`),
      ...result.unexplained.map(({ test, at }) => `No rule can explain the miss of ${test} at ${at}`),
      result.url ? `Pull request: ${result.url}` : result.rules.length ? (values.write ? `Added to ${configPath}` : 'Use --write or --pr to keep these.')
        : 'No new rules.'].join('\n'));
  } else {
    const result = score(readHistory(historyPath(root, config, storeDirectory(root))));
    print(result, result.length ? result.map((suite) => [
      `${suite.name}: caught ${suite.caught} of ${suite.failingRuns} failing runs (${percent(suite.recall)}, at least ${percent(suite.recallFloor)} with 95% confidence)`,
      `  ran ${percent(suite.testsRun)} of test files over ${suite.shadowRuns} shadow runs`,
      suite.proven ? '  99% recall is shown' : '  99% recall is not shown yet',
      ...(suite.unattributed ? [`  ${suite.unattributed} failing runs could not name the failed files`] : []),
      ...(suite.fillNeeded !== undefined ? [`  a ${suite.fillNeeded}% fill would have caught every recorded miss`] : []),
    ].join('\n')).join('\n') : 'No runs yet. Try: auspecs run --shadow');
  }
}
