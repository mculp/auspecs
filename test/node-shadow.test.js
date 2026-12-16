import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { snapshot } from '../scripts/node-shadow-inputs.mjs';
import { compareRuns, readResults } from '../scripts/node-shadow-results.mjs';

const cli = fileURLToPath(new URL('../scripts/node-shadow.mjs', import.meta.url));
const reporter = fileURLToPath(new URL('../scripts/node-shadow-reporter.mjs', import.meta.url));
const node22 = process.versions.node.startsWith('22.');
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  name !== 'NODE_TEST_CONTEXT' && !/^npm_lifecycle_/i.test(name)));
const testId = (file, definitions) => JSON.stringify([file, definitions.map(([line, column, name]) =>
  [file, line, column, name, 1])]);

function fixture(t, { scoped = false, extra = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'auspex-shadow-'));
  const root = join(dir, 'repo');
  mkdirSync(root);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (file, contents) => {
    mkdirSync(join(root, posix.dirname(file)), { recursive: true });
    writeFileSync(join(root, file), contents);
  };
  git('init', '-q');
  git('config', 'user.name', 'Auspex Tests');
  git('config', 'user.email', 'auspex@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  write('.gitignore', '/generated.test.js\n');
  write('package.json', '{"type":"module","scripts":{"test":"node --test"}}');
  write('value.js', 'export const value = 1;\n');
  write('value.txt', 'good');
  write('policy.txt', 'good');
  write('always.test.js', `import test from 'node:test';
test.skip('intentional skip', () => {});
test.todo('intentional todo');
`);
  write('with space.test.js', `import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { value } from './value.js';
describe('same', () => { it('duplicate', () => assert.equal(value, 1)); });
describe('same', () => { it('duplicate', () => {}); });
`);
  write('empty.test.js', 'export {};');
  for (const [file, contents] of Object.entries(extra)) write(file, contents);
  git('add', '.');
  git('commit', '-qm', 'seed passing inputs');
  const checks = ['always.test.js', 'empty.test.js', 'with space.test.js', ...Object.keys(extra)]
    .map((path) => ({ id: path, path, ...(path === 'always.test.js' ? { always: true } : {}) }));
  const config = join(dir, 'config.json');
  const scope = scoped ? { version: 1, auditedAt: git('rev-parse', 'HEAD'), paths: [
    { path: 'value.js', checks: ['with space.test.js'] },
    { path: 'value.txt', checks: ['always.test.js'] },
    { path: 'policy.txt', checks: ['always.test.js'] },
  ] } : undefined;
  const policy = scoped ? { readRules: ['value.txt', 'policy.txt'].map((glob) => ({
    glob, readers: ['always.test.js'],
  })) } : {};
  writeFileSync(config, JSON.stringify({ checks, scope, policy }));
  function runWith({ env = {}, flags = [] }, ...args) {
    const execution = spawnSync(process.execPath, [...flags, cli, '--root', root, '--config', config,
      '--base', 'HEAD', ...args], { cwd: root, encoding: 'utf8', env: { ...cleanEnv, ...env } });
    assert.ok(execution.stdout, execution.stderr);
    return { exit: execution.status, result: JSON.parse(execution.stdout) };
  }
  return { dir, root: realpathSync(root), config, git, write, runWith, run: (...args) => runWith({}, ...args) };
}

test('shadow records matched and missed failures with evidence, skips and stable Node identities', { skip: !node22 }, (t) => {
  const extra = {
    'outside.test.js': `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
test('module', async () => assert.equal((await import('./' + ['value.js'].join(''))).value, 1));
test('runtime read', () => assert.equal(readFileSync(new URL(['./value.txt'].join(''), import.meta.url), 'utf8'), 'good'));
test('shared policy', () => assert.equal(readFileSync(new URL(['./policy.txt'].join(''), import.meta.url), 'utf8'), 'good'));
`,
  };
  const { dir, write, run } = fixture(t, { scoped: true, extra });
  write('value.js', 'export const value = 2;\n');
  write('value.txt', 'bad');
  write('policy.txt', 'bad');
  const evidence = join(dir, 'evidence.json');
  const findings = [
    ['module', 4, 'static-graph', 'The computed import of the changed module has no edge in the audited graph.'],
    ['runtime read', 5, 'runtime-read', 'The computed URL reads the changed data file without a read rule.'],
    ['shared policy', 6, 'policy-config', 'The fixture treats policy.txt as shared; the seed omits its full-suite trigger.'],
  ].map(([name, line, category, detail]) => ({
    id: testId('outside.test.js', [[line, 1, name]]), category, detail,
  }));
  writeFileSync(evidence, JSON.stringify(findings));
  const { exit, result } = run('--evidence', evidence);
  assert.equal(exit, 1);
  assert.equal(result.mode, 'subset', JSON.stringify(result.planning.plan.fallback));
  assert.deepEqual(result.authority, { exit: 1, verified: true });
  assert.deepEqual(result.shadow[0].argv.slice(-3), ['--', './always.test.js', './with space.test.js']);
  assert.equal(result.full[0].summary.counts.skipped, 1);
  assert.equal(result.full[0].summary.counts.todo, 1);
  assert.equal(result.comparison.matchedFailures.length, 1);
  assert.deepEqual(result.comparison.failuresOutsidePlan.map(({ status, explanation }) => [status, explanation.category]),
    findings.map(({ category }) => ['reproduced', category]));
  assert.deepEqual(result.comparison.flakes, []);
  assert.deepEqual(result.comparison.differences, []);
});

test('shadow reports range evidence for a reproduced miss in a pinned checkout', { skip: !node22 }, (t) => {
  const { dir, git, write, run } = fixture(t);
  const original = git('rev-parse', 'HEAD');
  write('value.js', 'export const value = 2;\n');
  git('commit', '-qam', 'regression omitted by the chosen base');
  const evidence = join(dir, 'range-evidence.json');
  writeFileSync(evidence, JSON.stringify([{
    id: testId('with space.test.js', [[4, 1, 'same'], [4, 26, 'duplicate']]),
    category: 'diff-range', detail: `value.js changed since ${original}, before the supplied base.`,
  }]));
  const { exit, result } = run('--evidence', evidence, '--at', git('rev-parse', 'HEAD'));
  assert.equal(exit, 1);
  assert.equal(result.mode, 'subset');
  assert.equal(result.planning.plan.refs.mode, 'commit');
  assert.equal(result.shadow[0].exit, 0);
  assert.equal(result.comparison.failuresOutsidePlan.length, 1);
  assert.ok(result.comparison.failuresOutsidePlan.some(({ status, explanation }) =>
    status === 'reproduced' && explanation?.category === 'diff-range'), JSON.stringify(result.comparison));
  assert.deepEqual(result.comparison.flakes, []);
});

test('stock discovery includes ignored files and turns a planner subset into a full fallback', { skip: !node22 }, (t) => {
  const { write, run } = fixture(t);
  write('generated.test.js', "import test from 'node:test'; test('generated', () => {});");
  const { exit, result } = run();
  assert.equal(exit, 0);
  assert.equal(result.planning.plan.mode, 'selected');
  assert.equal(result.mode, 'full-fallback');
  assert.equal(result.fallback, 'stock-inventory-mismatch');
  assert.deepEqual(result.inventory.extra, ['generated.test.js']);
  assert.deepEqual(result.shadow[0].files, result.full[0].files);
  assert.equal(result.comparison.comparable, false);
});

test('shadow reports a file failure after its individual tests complete', { skip: !node22 }, (t) => {
  const { run } = fixture(t, { extra: { 'file.test.js': `import test from 'node:test';
test('passes before process exits', () => {});
process.exitCode = 1;
` } });
  const { exit, result } = run();
  assert.equal(exit, 1);
  assert.equal(result.authority.verified, true);
  assert.equal(result.comparison.failuresOutsidePlan.length, 1);
  const failure = result.full[0].fileResults.find(({ id }) => id === result.comparison.failuresOutsidePlan[0].id);
  assert.equal(failure.file, 'file.test.js');
  assert.equal(failure.kind, 'file');
});

test('shadow preserves a missing full result after timeout', { skip: !node22 }, (t) => {
  const { run } = fixture(t, { extra: { 'hung.test.js': 'setInterval(() => {}, 1_000);' } });
  const { exit, result } = run('--timeout-ms', '500');
  assert.equal(exit, 2);
  assert.equal(result.authority.verified, false);
  assert.equal(result.full[0].interrupted, 'timeout');
  assert.ok(result.full[0].issues.includes('missing-summary'));
  assert.equal(result.comparison.comparable, false);
});

test('shadow refuses stock authority for Node preloads, conditions and inherited test mode', { skip: !node22 }, (t) => {
  const { root, git, write, runWith } = fixture(t);
  write('package.json', JSON.stringify({ type: 'module', scripts: { test: 'node --test' }, imports: {
    '#value': { development: './development.js', default: './value.js' },
  } }));
  write('development.js', 'export const value = 2;');
  write('preload.cjs', 'globalThis.preloaded = true;');
  write('always.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { value } from '#value';
test('stock checks the active module and preloads', () => {
  assert.equal(value, 1);
  assert.equal(globalThis.preloaded, undefined);
});`);
  git('add', '.');
  git('commit', '-qm', 'stock environment fixture');
  for (const options of [
    { env: { NODE_OPTIONS: '--require ./preload.cjs' } },
    { env: { NODE_OPTIONS: '--conditions=development' } },
    { flags: ['--conditions=development'] },
  ]) {
    const stock = spawnSync(process.execPath, [...(options.flags ?? []), '--test'],
      { cwd: root, env: { ...cleanEnv, ...options.env }, encoding: 'utf8' });
    assert.equal(stock.status, 1, stock.stderr);
    const { exit, result } = runWith(options);
    assert.equal(exit, 2);
    assert.deepEqual(result.authority, { exit: null, verified: false });
    assert.deepEqual(result.full, []);
    assert.equal(result.stock.issues[0].code, options.flags ? 'unsupported-node-argv' : 'unsupported-environment');
    assert.doesNotMatch(JSON.stringify(result), /preload\.cjs|--conditions/);
  }
  for (const env of [{ NODE_TEST_CONTEXT: 'child-v8' }, { npm_config_node_options: '--require ./preload.cjs' }]) {
    const { exit, result } = runWith({ env });
    assert.equal(exit, 2);
    assert.deepEqual(result.stock.issues, [{ code: 'unsupported-environment', names: Object.keys(env) }]);
  }
});

test('shadow rejects custom package commands and lifecycle hooks before running stock', { skip: !node22 }, (t) => {
  const { write, run } = fixture(t);
  for (const [scripts, code] of [
    [{ test: 'node --test only.test.js' }, 'unsupported-stock-script'],
    [{ test: 'node --test', pretest: 'exit 1' }, 'unsupported-package-lifecycle'],
    [{ test: 'node --test', posttest: 'exit 1' }, 'unsupported-package-lifecycle'],
  ]) {
    write('package.json', JSON.stringify({ type: 'module', scripts }));
    const { exit, result } = run();
    assert.equal(exit, 2);
    assert.deepEqual(result.stock.issues, [{ code }]);
    assert.equal(result.planning, null);
    assert.deepEqual(result.full, []);
  }
});

test('pinned stock authority independently verifies normalized bytes, index flags and mode settings', { skip: !node22 }, (t) => {
  const { root, git, write, run } = fixture(t);
  write('always.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
test('pinned LF fixture fails', () => assert.equal(readFileSync('value.txt', 'utf8'), 'good\\r\\n'));`);
  write('value.txt', 'good\n');
  git('commit', '-qam', 'pinned authority fixture');
  const target = git('rev-parse', 'HEAD');
  git('config', 'core.autocrlf', 'input');
  const genuine = run('--at', target, '--base', 'missing-base');
  assert.equal(genuine.exit, 1);
  assert.equal(genuine.result.authority.verified, true);
  assert.equal(genuine.result.mode, 'full-fallback');

  write('value.txt', 'good\r\n');
  assert.equal(git('diff', '--name-only'), '');
  const normalized = spawnSync(process.execPath, ['--test'], { cwd: root, env: cleanEnv });
  assert.equal(normalized.status, 0);
  const different = run('--at', target);
  assert.equal(different.exit, 2);
  assert.ok(different.result.checkout.issues.some(({ code, path }) =>
    code === 'snapshot-converted-bytes' && path === 'value.txt'));
  assert.deepEqual(different.result.full, []);

  write('value.txt', 'good\n');
  git('update-index', '--assume-unchanged', 'value.txt');
  const hidden = run('--at', target);
  assert.equal(hidden.exit, 2);
  assert.ok(hidden.result.checkout.issues.some(({ code }) => code === 'incomplete-index'));
  git('update-index', '--no-assume-unchanged', 'value.txt');
  git('config', 'core.fileMode', 'false');
  const mode = run('--at', target);
  assert.equal(mode.exit, 2);
  assert.ok(mode.result.checkout.issues.some(({ code, detail }) => code === 'relaxed-git-stat' && detail === 'core.fileMode'));
});

test('shadow stops before selection if stock changes an ignored input', { skip: !node22 }, (t) => {
  const { write, git, run } = fixture(t);
  write('.gitignore', '/ignored-state\n');
  write('always.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
test('reads and changes local state', () => {
  assert.equal(readFileSync('ignored-state', 'utf8'), 'good');
  writeFileSync('ignored-state', 'bad');
});`);
  git('commit', '-qam', 'ignored input fixture');
  write('ignored-state', 'good');
  const { exit, result } = run();
  assert.equal(exit, 2);
  assert.deepEqual(result.authority, { exit: 0, verified: false });
  assert.equal(result.full[0].verified, false);
  assert.deepEqual(result.shadow, []);
  assert.equal(result.comparison.comparable, false);
  assert.equal(result.comparison.stableInputs, false);
  assert.deepEqual(result.comparison.flakes, []);
  assert.equal(result.inputIssues[0].stage, 'after-full-1');
});

test('a top-level test named for its file survives stock and explicit discovery', { skip: !node22 }, (t) => {
  const { write, git, run } = fixture(t);
  write('always.test.js', "test('always.test.js', () => {});\nimport test from 'node:test';\n");
  git('commit', '-qam', 'line one name fixture');
  const { exit, result } = run();
  assert.equal(exit, 0);
  assert.equal(result.comparison.comparable, true);
  for (const attempt of [result.full[0], result.shadow[0]]) {
    assert.deepEqual(attempt.issues, []);
    assert.equal(attempt.tests.find(({ file }) => file === 'always.test.js').kind, 'test');
    assert.equal(attempt.fileResults.find(({ file }) => file === 'always.test.js').exit, 0);
  }
});

test('a completed standalone cleanup hook failure is authoritative and retried', { skip: !node22 }, (t) => {
  const { run } = fixture(t, { extra: { 'cleanup.test.js': `import { test, after } from 'node:test';
test('passes before cleanup', () => {});
after(() => { throw new Error('cleanup failed'); });
` } });
  const { exit, result } = run();
  assert.equal(exit, 1);
  assert.equal(result.authority.verified, true);
  assert.equal(result.full.length, 2);
  for (const attempt of result.full) {
    assert.deepEqual(attempt.issues, []);
    assert.equal(attempt.tests.find(({ kind }) => kind === 'hook').status, 'fail');
  }
  assert.equal(result.comparison.failuresOutsidePlan[0].status, 'reproduced');
});

function observe(root, env = {}) {
  const child = spawnSync(process.execPath, ['--test', '--test-reporter', reporter],
    { cwd: root, encoding: 'utf8', env: { ...cleanEnv, ...env } });
  const data = readResults(root, child.stdout);
  assert.deepEqual(data.issues, []);
  return { ...data, verified: true, exit: child.status };
}

test('stable file process IDs match failure with a later success', { skip: !node22 }, (t) => {
  const { root } = fixture(t, { extra: { 'process.test.js': `import test from 'node:test';
test('passes', () => {});
if (process.env.PLA15_FAILURE_PROBE) process.exitCode = 1;
` } });
  const fail = observe(root, { PLA15_FAILURE_PROBE: '1' });
  const pass = observe(root);
  assert.equal(fail.exit, 1);
  assert.equal(pass.exit, 0);
  const id = JSON.stringify(['file', 'process.test.js']);
  assert.equal(fail.fileResults.find((file) => file.id === id).exit, 1);
  assert.equal(pass.fileResults.find((file) => file.id === id).exit, 0);
  const result = compareRuns([fail, pass], [pass], new Set(['always.test.js']), [], true);
  assert.deepEqual(result.flakes, [{ mode: 'full', id }]);
  assert.equal(result.failuresOutsidePlan[0].status, 'flake');
});

test('nested failure matches use parent definitions and flag same-site siblings', { skip: !node22 }, (t) => {
  const { root, write } = fixture(t);
  const suite = `import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
const reverse = Boolean(process.env.PLA15_ORDER_PROBE);
function leaf(number) { it('same child', () => assert.equal(number, 2)); }
function a() { describe('same parent', () => { leaf(reverse ? 2 : 1); }); }
function b() { describe('same parent', () => { leaf(reverse ? 1 : 2); }); }
if (reverse) { b(); a(); } else { a(); b(); }
`;
  write('always.test.js', suite);
  const selected = new Set(['always.test.js']);
  const first = observe(root);
  const second = observe(root, { PLA15_ORDER_PROBE: '1' });
  const result = compareRuns([first], [second], selected, [], true);
  assert.equal(result.comparable, true);
  assert.deepEqual(result.matchedFailures, []);
  assert.equal(result.differences.filter(({ id }) => JSON.parse(id)[1].at(-1)[3] === 'same child').length, 2);

  write('always.test.js', suite.replace('leaf(reverse ? 2 : 1);', 'leaf(reverse ? 2 : 1); leaf(reverse ? 1 : 2);'));
  const ambiguous = compareRuns([observe(root)], [observe(root, { PLA15_ORDER_PROBE: '1' })], selected, [], true);
  assert.equal(ambiguous.comparableIdentities, false);
  assert.equal(ambiguous.comparable, false);
  assert.deepEqual(ambiguous.matchedFailures, []);
});

test('observed Windows boundaries use Git paths and POSIX keeps literal backslashes', () => {
  const name = 'nested\\unit.test.js';
  for (const [pathApi, root, expected] of [
    [win32, 'C:\\repo', 'nested/unit.test.js'], [posix, '/repo', name],
  ]) {
    const file = pathApi.join(root, name);
    const definition = { name, nesting: 0, file, line: 1, column: 1 };
    const events = [
      { type: 'test:enqueue', ...definition },
      { type: 'test:complete', ...definition, details: { passed: true } },
      { type: 'test:start', ...definition },
      { type: 'test:pass', ...definition, details: { type: 'test' } },
      { type: 'test:summary', success: true, counts: { tests: 1, suites: 0 } },
    ].map((event) => JSON.stringify(event)).join('\n');
    const result = readResults(root, events, pathApi);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.files, [expected]);
    assert.equal(result.fileResults[0].file, expected);
  }
});

for (const ignored of [false, true]) {
  test(`shadow invalidates metadata-only changes to ${ignored ? 'ignored' : 'pinned tracked'} inputs`, { skip: !node22 }, (t) => {
    const { root, git, write, run } = fixture(t);
    if (ignored) write('.gitignore', '/asset.txt\n');
    write('asset.txt', 'same bytes');
    write('always.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync, utimesSync } from 'node:fs';
test('fixture cache is fresh', () => {
  assert.equal(statSync('asset.txt').mtimeMs, 1700000000000);
  utimesSync('asset.txt', 1700000001, 1700000001);
});`);
    git('add', '.');
    git('commit', '-qm', 'metadata fixture');
    utimesSync(join(root, 'asset.txt'), 1700000000, 1700000000);
    const target = git('rev-parse', 'HEAD');
    const { exit, result } = run('--at', target, '--retries', '0');
    assert.equal(exit, 2);
    assert.deepEqual(result.authority, { exit: 0, verified: false });
    assert.equal(result.comparison.comparable, false);
    assert.equal(result.inputIssues[0].observed.digest, result.checkout.digest);
    assert.notEqual(result.inputIssues[0].observed.metadataDigest, result.checkout.metadataDigest);
    assert.deepEqual(result.inputIssues[0].issues, [{ code: 'checkout-input-metadata-changed' }]);
    assert.deepEqual(result.shadow, []);
    assert.equal(git('status', '--porcelain'), '');
  });
}

test('fresh clone hooks have identical IDs and retain user test names', { skip: !node22 }, (t) => {
  const { dir, root, git, write, run } = fixture(t);
  write('always.test.js', `import { test, after } from 'node:test';
test(import.meta.filename, () => {});
after(() => { throw new Error('ordinary cleanup failure'); });
`);
  git('commit', '-qam', 'cleanup fixture');
  const other = join(dir, 'fresh');
  git('clone', '-q', '--local', root, other);
  const config = join(dir, 'config.json');
  utimesSync(join(other, 'always.test.js'), 1700000000, 1700000000);
  const before = snapshot(root, config);
  const fresh = snapshot(realpathSync(other), config);
  assert.equal(before.digest, fresh.digest);
  assert.notEqual(before.metadataDigest, fresh.metadataDigest);
  const first = run('--retries', '0');
  const otherRun = spawnSync(process.execPath, [cli, '--root', other, '--config', config,
    '--base', 'HEAD', '--retries', '0'], { cwd: other, encoding: 'utf8', env: cleanEnv });
  assert.equal(otherRun.status, 1, otherRun.stderr);
  const second = JSON.parse(otherRun.stdout);
  const hookId = ({ full }) => full[0].tests.find(({ kind }) => kind === 'hook').id;
  assert.equal(first.exit, 1);
  assert.equal(first.result.comparison.comparable, true);
  assert.equal(second.comparison.comparable, true);
  assert.equal(hookId(first.result), hookId(second));
  for (const [result, cwd] of [[first.result, root], [second, realpathSync(other)]]) {
    assert.deepEqual(result.comparison.matchedFailures, [hookId(result)]);
    assert.equal(result.full[0].tests.find(({ file, kind }) => file === 'always.test.js' && kind === 'test').names[0],
      join(cwd, 'always.test.js'));
  }
});

function linkDirectory(target, destination) {
  symlinkSync(target, destination, process.platform === 'win32' ? 'junction' : 'dir');
}

function addSubmodule({ dir, git }, files = {}) {
  const source = join(dir, 'source');
  mkdirSync(source);
  git('-C', source, 'init', '-q');
  writeFileSync(join(source, 'entry.js'), 'export const answer = 42;\n');
  writeFileSync(join(source, '.gitignore'), '/local.txt\n/nested/\n');
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(join(source, posix.dirname(file)), { recursive: true });
    writeFileSync(join(source, file), contents);
  }
  git('-C', source, 'add', '.');
  git('-C', source, '-c', 'user.name=Auspex Tests', '-c', 'user.email=auspex@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'submodule working files');
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '--', source, 'vendor/shared');
  git('commit', '-qam', 'pin submodule');
}

test('pinned stock checks every required gitlink in a clean clone, including nested gitlinks', { skip: !node22 }, (t) => {
  const middle = fixture(t);
  addSubmodule(middle, { 'test/codec.test.cjs': `const test = require('node:test');
test('pinned codec fails', () => { throw new Error('pinned failure'); });` });
  const parent = fixture(t);
  const { dir, config, git } = parent;
  addSubmodule(parent);
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '--', middle.root, 'vendor/middle');
  git('commit', '-qam', 'pin middle repository');
  const at = git('rev-parse', 'HEAD');
  const clone = join(dir, 'clone');
  git('clone', '--no-recurse-submodules', parent.root, clone);
  const path = realpathSync(clone);
  const nested = 'vendor/middle/vendor/shared';
  const inClone = (...args) => git('-C', clone, ...args);
  function run(...args) {
    const execution = spawnSync(process.execPath, [cli, '--root', path, '--config', config, '--base', 'HEAD',
      '--retries', '0', ...args], { cwd: path, encoding: 'utf8', env: cleanEnv });
    assert.ok(execution.stdout, execution.stderr);
    return { exit: execution.status, result: JSON.parse(execution.stdout) };
  }
  const expectedIssues = (...paths) => paths.map((path) => ({ code: 'unverified-submodule-checkout', path }));
  function rejects(...paths) {
    const { exit, result } = run('--at', at);
    assert.equal(exit, 2);
    assert.deepEqual(result.authority, { exit: null, verified: false });
    assert.deepEqual(result.full, []);
    assert.deepEqual(result.checkout.issues, expectedIssues(...paths));
  }

  assert.equal(inClone('rev-parse', 'HEAD'), at);
  assert.equal(inClone('status', '--porcelain', '--ignore-submodules=none'), '');
  assert.equal(existsSync(join(clone, 'vendor/shared/.git')), false);
  assert.equal(existsSync(join(clone, 'vendor/middle/.git')), false);
  const worktree = run();
  assert.equal(worktree.exit, 0);
  assert.deepEqual(worktree.result.authority, { exit: 0, verified: true });
  rejects('vendor/middle', 'vendor/shared');

  rmSync(join(clone, 'vendor/shared'), { recursive: true, force: true });
  assert.ok(snapshot(path, config, at).issues.some(({ code, path }) =>
    code === 'unverified-submodule-checkout' && path === 'vendor/shared'));

  inClone('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', 'vendor/middle', 'vendor/shared');
  assert.equal(inClone('status', '--porcelain', '--ignore-submodules=none'), '');
  assert.equal(existsSync(join(clone, nested, '.git')), false);
  rejects(nested);

  inClone('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive');
  assert.equal(inClone('status', '--porcelain', '--ignore-submodules=none'), '');
  const complete = run('--at', at);
  assert.equal(complete.exit, 1);
  assert.deepEqual(complete.result.authority, { exit: 1, verified: true });
  assert.ok(complete.result.full[0].files.includes(`${nested}/test/codec.test.cjs`));
});

test('a case-folded marker preserves checkout validation at a verified submodule root', { skip: !node22 }, (t) => {
  const parent = fixture(t);
  const { root, config, git } = parent;
  addSubmodule(parent);
  const at = git('rev-parse', 'HEAD');
  const module = join(root, 'vendor/shared');
  const before = snapshot(root, config, at);
  assert.deepEqual(before.issues, []);

  const marker = join(module, '.git');
  const temporary = join(module, 'git-marker');
  renameSync(marker, temporary);
  renameSync(temporary, join(module, '.GIT'));
  assert.ok(readdirSync(module).includes('.GIT'));
  const after = snapshot(root, config, at);
  if (!existsSync(marker)) {
    assert.ok(after.issues.some(({ code, path }) =>
      code === 'unverified-submodule-checkout' && path === 'vendor/shared'));
    return;
  }
  assert.equal(realpathSync(git('-C', module, 'rev-parse', '--show-toplevel')), module);
  assert.deepEqual(after.issues, []);
  assert.equal(after.digest, before.digest);
  assert.equal(after.ignoredCount, before.ignoredCount);
  const link = join(module, 'local.txt');
  symlinkSync('.GIT', link, 'file');
  assert.deepEqual(snapshot(root, config, at).issues,
    [{ code: 'unverified-input-link', path: 'vendor/shared/local.txt' }]);
  rmSync(link);
  git('-C', module, 'config', 'core.fileMode', 'false');
  assert.deepEqual(snapshot(root, config, at).issues,
    [{ code: 'relaxed-git-stat', detail: 'core.fileMode', path: 'vendor/shared' }]);
});

test('pinned stock rejects a sparse submodule that omits a committed test', { skip: !node22 }, (t) => {
  const parent = fixture(t);
  const { root, git, run } = parent;
  const module = 'vendor/shared';
  const testPath = 'test/codec.test.cjs';
  addSubmodule(parent, { [testPath]: `const test = require('node:test');
test('pinned codec fails', () => { throw new Error('pinned failure'); });` });
  const at = git('rev-parse', 'HEAD');
  const sub = (...args) => git('-C', module, ...args);
  const pin = sub('rev-parse', 'HEAD');

  const complete = run('--at', at, '--retries', '0');
  assert.equal(complete.exit, 1);
  assert.deepEqual(complete.result.authority, { exit: 1, verified: true });
  assert.equal(complete.result.mode, 'full-fallback');
  assert.ok(complete.result.full[0].files.includes(`${module}/${testPath}`));

  sub('sparse-checkout', 'set', '--cone', 'included');
  assert.equal(sub('ls-files', '-v', testPath), `S ${testPath}`);
  assert.equal(existsSync(join(root, module, testPath)), false);
  assert.equal(sub('rev-parse', 'HEAD'), pin);
  assert.equal(sub('status', '--porcelain'), '');
  assert.equal(git('status', '--porcelain', '--ignore-submodules=none'), '');
  assert.equal(spawnSync(process.execPath, ['--test'], { cwd: root, env: cleanEnv }).status, 0);

  for (const args of [['--at', at], []]) {
    const { exit, result } = run(...args, '--retries', '0');
    assert.equal(exit, 2);
    assert.deepEqual(result.authority, { exit: null, verified: false });
    assert.deepEqual(result.full, []);
    assert.deepEqual(result.checkout.issues, [{ code: 'incomplete-index', path: `${module}/${testPath}` }]);
  }
});

test('stock rejects converted and assume-unchanged inputs at a nested gitlink', { skip: !node22 }, (t) => {
  const middle = fixture(t);
  addSubmodule(middle, { '.gitattributes': 'asset.txt text\n', 'asset.txt': 'pinned LF\n' });
  const parent = fixture(t);
  const { root, git, write, run } = parent;
  const module = 'vendor/middle/vendor/shared';
  const asset = `${module}/asset.txt`;
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '--', middle.root, 'vendor/middle');
  git('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive');
  write('always.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
test('line-ending-sensitive consumer', () => {
  assert.equal(readFileSync('${asset}', 'utf8'), 'pinned LF\\r\\n');
});`);
  git('commit', '-qam', 'pin a recursive submodule checkout');
  const at = git('rev-parse', 'HEAD');
  const sub = (...args) => git('-C', module, ...args);
  const pin = sub('rev-parse', 'HEAD');

  const complete = run('--at', at, '--retries', '0');
  assert.equal(complete.exit, 1);
  assert.deepEqual(complete.result.authority, { exit: 1, verified: true });
  assert.equal(complete.result.mode, 'full-fallback');

  function reject(args, code) {
    assert.equal(sub('rev-parse', 'HEAD'), pin);
    assert.equal(sub('status', '--porcelain'), '');
    assert.equal(git('status', '--porcelain', '--ignore-submodules=none'), '');
    const { exit, result } = run(...args, '--retries', '0');
    assert.equal(exit, 2);
    assert.deepEqual(result.authority, { exit: null, verified: false });
    assert.deepEqual(result.full, []);
    assert.deepEqual(result.checkout.issues, [{ code, path: asset }]);
  }

  sub('config', 'core.autocrlf', 'true');
  rmSync(join(root, asset));
  sub('checkout-index', '--force', '--index', '--', 'asset.txt');
  assert.equal(readFileSync(join(root, asset), 'utf8'), 'pinned LF\r\n');
  assert.equal(spawnSync(process.execPath, ['--test'], { cwd: root, env: cleanEnv }).status, 0);
  reject(['--at', at], 'snapshot-converted-bytes');
  reject([], 'worktree-converted-bytes');

  sub('config', 'core.autocrlf', 'false');
  write(asset, 'pinned LF\n');
  sub('update-index', '--assume-unchanged', 'asset.txt');
  write(asset, 'pinned LF\r\n');
  reject(['--at', at], 'incomplete-index');
});

test('initialized submodule working files verify stock and reveal ignored input drift', { skip: !node22 }, (t) => {
  const parent = fixture(t);
  const { write, git, run } = parent;
  addSubmodule(parent);
  write('always.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { answer } from './vendor/shared/entry.js';
test('local submodule input', () => {
  assert.equal(answer, 42);
  const file = 'vendor/shared/local.txt';
  const value = readFileSync(file, 'utf8');
  assert.ok(['ready', 'change'].includes(value));
  if (value === 'change') writeFileSync(file, 'changed');
});`);
  git('commit', '-qam', 'read the submodule working files');
  const at = git('rev-parse', 'HEAD');
  write('vendor/shared/local.txt', 'ready');
  assert.equal(git('status', '--porcelain', '--ignore-submodules=none'), '');

  const clean = run('--at', at, '--retries', '0');
  assert.equal(clean.exit, 0, JSON.stringify(clean.result.checkout.issues));
  assert.deepEqual(clean.result.authority, { exit: 0, verified: true });
  assert.equal(clean.result.shadow[0].verified, true);
  assert.equal(clean.result.full[0].tests.find(({ file }) => file === 'always.test.js').status, 'pass');

  write('vendor/shared/local.txt', 'change');
  const changed = run('--at', at, '--retries', '0');
  assert.equal(changed.exit, 2);
  assert.deepEqual(changed.result.authority, { exit: 0, verified: false });
  assert.deepEqual(changed.result.shadow, []);
  assert.equal(changed.result.inputIssues[0].stage, 'after-full-1');
  assert.ok(changed.result.inputIssues[0].issues.some(({ code }) => code === 'checkout-inputs-changed'));
  assert.equal(git('status', '--porcelain', '--ignore-submodules=none'), '');
});

test('stock rejects unverified submodule markers and links to excluded metadata', { skip: !node22 }, (t) => {
  const parent = fixture(t);
  const { dir, root, write, git, run } = parent;
  addSubmodule(parent);
  function rejects(code, path) {
    const { exit, result } = run('--retries', '0');
    assert.equal(exit, 2);
    assert.deepEqual(result.authority, { exit: null, verified: false });
    assert.deepEqual(result.full, []);
    assert.ok(result.checkout.issues.some((issue) => issue.code === code && issue.path === path),
      JSON.stringify(result.checkout.issues));
  }

  write('vendor/shared/nested/.git', 'arbitrary nested marker');
  rejects('unverified-input-path', 'vendor/shared/nested/.git');
  rmSync(join(root, 'vendor/shared/nested'), { recursive: true });
  write('vendor/shared/nested/.GIT', 'arbitrary case-folded marker');
  rejects('unverified-input-path', 'vendor/shared/nested/.GIT');
  rmSync(join(root, 'vendor/shared/nested'), { recursive: true });

  const marker = join(root, 'vendor/shared/.git');
  const markerContents = readFileSync(marker);
  write('vendor/shared/.git', 'invalid gitfile');
  rejects('unverified-input-path', 'vendor/shared/.git');
  rmSync(marker);
  const replacement = join(dir, 'gitfile');
  writeFileSync(replacement, markerContents);
  symlinkSync(replacement, marker, 'file');
  rejects('unverified-input-path', 'vendor/shared/.git');
  rmSync(marker);
  writeFileSync(marker, markerContents);

  const localLink = join(root, 'vendor/shared/local.txt');
  symlinkSync('.git', localLink, 'file');
  rejects('unverified-input-link', 'vendor/shared/local.txt');
  rmSync(localLink);

  git('-C', 'vendor/shared', '-c', 'user.name=Auspex Tests', '-c', 'user.email=auspex@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'different submodule revision');
  rejects('unverified-input-path', 'vendor/shared/.git');
});

test('ignored local workspace links are verified with complete tracked and ignored descendants', { skip: !node22 }, (t) => {
  const { root, git, write, run } = fixture(t);
  write('.gitignore', '/node_modules/\n/packages/shared/generated.txt\n');
  write('packages/shared/package.json', '{"name":"shared","type":"module","exports":"./entry.js"}');
  write('packages/shared/entry.js', 'export const value = 2;');
  write('packages/shared/generated.txt', 'ready');
  write('always.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { value } from 'shared';
test('linked workspace', () => {
  assert.equal(value, 2);
  assert.equal(readFileSync('node_modules/shared/generated.txt', 'utf8'), 'ready');
});`);
  git('add', '.');
  git('commit', '-qm', 'workspace fixture');
  mkdirSync(join(root, 'node_modules'));
  linkDirectory(join(root, 'packages/shared'), join(root, 'node_modules/shared'));
  const { exit, result } = run();
  assert.equal(exit, 0);
  assert.equal(result.authority.verified, true);
  assert.equal(result.mode, 'full-fallback');
  assert.equal(result.shadow[0].verified, true);
  assert.equal(result.full[0].tests.find(({ file }) => file === 'always.test.js').status, 'pass');
});

test('ignored directory links reject external targets, cycles and uncovered descendants', { skip: !node22 }, (t) => {
  const { dir, root, git, write, run } = fixture(t);
  write('.gitignore', '/node_modules/\n');
  write('packages/shared/index.js', 'export {};');
  git('add', '.');
  git('commit', '-qm', 'workspace inventory fixture');
  mkdirSync(join(root, 'node_modules'));
  mkdirSync(join(dir, 'external'));
  const link = join(root, 'node_modules/shared');
  linkDirectory(join(dir, 'external'), link);
  let observed = run();
  assert.equal(observed.exit, 2);
  assert.deepEqual(observed.result.checkout.issues, [{ code: 'unverified-input-link', path: 'node_modules/shared' }]);
  rmSync(link);

  linkDirectory(join(root, 'packages/shared'), link);
  const cycle = join(root, 'packages/shared/cycle');
  linkDirectory(join(root, 'packages/shared'), cycle);
  observed = run();
  assert.equal(observed.exit, 2);
  assert.ok(observed.result.checkout.issues.some(({ code, path }) =>
    code === 'unverified-input-link' && path === 'packages/shared/cycle'));
  rmSync(cycle);

  write('packages/shared/.git', 'outside the supported descendant inventory');
  observed = run();
  assert.equal(observed.exit, 2);
  assert.ok(observed.result.checkout.issues.some(({ code, path }) =>
    code === 'unverified-input-path' && path === 'packages/shared/.git'));
});

test('verified shallow checkout uses stock when history prevents selection', { skip: !node22 }, (t) => {
  const { root, dir, git, write } = fixture(t);
  git('commit', '--allow-empty', '-qm', 'intermediate fixture revision');
  write('value.js', 'export const value = 2;\n');
  git('commit', '-qam', 'second fixture revision');
  const shallow = join(dir, 'shallow');
  git('clone', '-q', '--depth=2', pathToFileURL(root).href, shallow);
  assert.equal(git('-C', shallow, 'rev-parse', '--is-shallow-repository'), 'true');
  const at = git('rev-parse', 'HEAD');
  const execution = spawnSync(process.execPath, [cli, '--root', shallow, '--config', join(dir, 'config.json'),
    '--base', 'HEAD^', '--at', at, '--retries', '0'], { cwd: shallow, encoding: 'utf8', env: cleanEnv });
  assert.equal(execution.status, 1, execution.stderr);
  const result = JSON.parse(execution.stdout);
  assert.deepEqual(result.authority, { exit: 1, verified: true });
  assert.deepEqual(result.checkout.issues, []);
  assert.equal(result.mode, 'full-fallback');
  assert.ok(result.planning.plan.fallback.some(({ code }) => code === 'shallow-history'));
  assert.deepEqual(result.full[0].files, result.shadow[0].files);
});

test('ordinary empty directories are inventoried and creation during stock blocks selection', { skip: !node22 }, (t) => {
  const { root, git, write, run } = fixture(t);
  write('fixtures/seed.txt', 'tracked bytes');
  mkdirSync(join(root, 'fixtures/existing'));
  write('always.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
test('existing empty fixture directory', () => assert.equal(existsSync('fixtures/existing'), true));`);
  git('add', '.');
  git('commit', '-qm', 'stable empty directory fixture');
  const stable = run();
  assert.equal(stable.exit, 0);
  assert.equal(stable.result.comparison.comparable, true);

  write('always.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
test('empty incoming directory is absent', () => {
  assert.equal(existsSync('fixtures/queued'), false);
  mkdirSync('fixtures/queued');
});`);
  git('commit', '-qam', 'create an empty directory during stock');
  const changed = run('--retries', '0');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(changed.exit, 2);
  assert.deepEqual(changed.result.authority, { exit: 0, verified: false });
  assert.deepEqual(changed.result.shadow, []);
  assert.equal(changed.result.comparison.stableInputs, false);
  assert.ok(changed.result.inputIssues[0].issues.some(({ code }) => code === 'checkout-inputs-changed'));
});

for (const directory of [false, true]) {
  test(`verifies components of ${directory ? 'workspace' : 'file'} links that detour outside`, { skip: !node22 }, (t) => {
    const { dir, root, git, write, run } = fixture(t);
    write('.gitignore', '/node_modules/\n/route/\n');
    write('packages/good/value.txt', 'good');
    write('packages/bad/value.txt', 'bad');
    const external = join(dir, 'external');
    mkdirSync(external);
    const relay = join(external, 'return');
    const good = join(root, directory ? 'packages/good' : 'packages/good/value.txt');
    const bad = join(root, directory ? 'packages/bad' : 'packages/bad/value.txt');
    symlinkSync(good, relay, directory ? 'dir' : 'file');
    const target = directory ? 'node_modules/probe/value.txt' : 'node_modules/probe';
    write('always.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, symlinkSync } from 'node:fs';
test('passing input reached through an external relay', () => {
  assert.equal(readFileSync(${JSON.stringify(target)}, 'utf8'), 'good');
  unlinkSync(${JSON.stringify(relay)});
  symlinkSync(${JSON.stringify(bad)}, ${JSON.stringify(relay)}, ${JSON.stringify(directory ? 'dir' : 'file')});
});`);
    git('add', '.');
    git('commit', '-qm', 'external relay fixture');
    mkdirSync(join(root, 'node_modules'));
    linkDirectory(external, join(root, 'route'));
    symlinkSync(join(root, 'route', 'return'), join(root, 'node_modules/probe'), directory ? 'dir' : 'file');
    if (directory) {
      linkDirectory(good, join(root, 'node_modules/other-good'));
      linkDirectory(bad, join(root, 'node_modules/other-bad'));
    }
    const { exit, result } = run('--retries', '0');
    assert.equal(exit, 2);
    assert.deepEqual(result.authority, { exit: null, verified: false });
    assert.deepEqual(result.full, []);
    assert.ok(result.checkout.issues.some(({ code, path }) =>
      code === 'unverified-input-link' && path === 'node_modules/probe'));
    assert.equal(realpathSync(relay), good);
  });
}
