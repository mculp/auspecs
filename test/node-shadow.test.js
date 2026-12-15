import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/node-shadow.mjs', import.meta.url));
const node22 = process.versions.node.startsWith('22.');

function fixture(t, { scoped = false, extra = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'auspex-shadow-'));
  const root = join(dir, 'repo');
  mkdirSync(root);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (file, contents) => writeFileSync(join(root, file), contents);
  git('init', '-q');
  git('config', 'user.name', 'Auspex Tests');
  git('config', 'user.email', 'auspex@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  write('.gitignore', '/generated.test.js\n');
  write('package.json', '{"type":"module"}');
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
  function run(...args) {
    const execution = spawnSync(process.execPath, [cli, '--root', root, '--config', config,
      '--base', 'HEAD', ...args], { encoding: 'utf8' });
    assert.ok(execution.stdout, execution.stderr);
    return { exit: execution.status, result: JSON.parse(execution.stdout) };
  }
  return { dir, git, write, run };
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
    id: JSON.stringify(['outside.test.js', 'outside.test.js', line, 1, [name], 1]), category, detail,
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

test('shadow reports range evidence and distinguishes a reproduced miss from a flake', { skip: !node22 }, (t) => {
  const extra = {
    'flaky.test.js': `import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
test('one-time failure', () => {
  const marker = './.git/flake-marker';
  const seen = existsSync(marker);
  writeFileSync(marker, 'seen');
  assert.ok(seen);
});
`,
  };
  const { dir, git, write, run } = fixture(t, { extra });
  const original = git('rev-parse', 'HEAD');
  write('value.js', 'export const value = 2;\n');
  git('commit', '-qam', 'regression omitted by the chosen base');
  const evidence = join(dir, 'range-evidence.json');
  writeFileSync(evidence, JSON.stringify([{
    id: JSON.stringify(['with space.test.js', 'with space.test.js', 4, 26, ['same', 'duplicate'], 1]),
    category: 'diff-range', detail: `value.js changed since ${original}, before the supplied base.`,
  }]));
  const { exit, result } = run('--evidence', evidence, '--at', git('rev-parse', 'HEAD'));
  assert.equal(exit, 1);
  assert.equal(result.mode, 'subset');
  assert.equal(result.planning.plan.refs.mode, 'commit');
  assert.equal(result.shadow[0].exit, 0);
  assert.equal(result.comparison.failuresOutsidePlan.length, 2);
  assert.ok(result.comparison.failuresOutsidePlan.some(({ status, explanation }) =>
    status === 'reproduced' && explanation?.category === 'diff-range'), JSON.stringify(result.comparison));
  assert.equal(result.comparison.flakes.length, 1);
  assert.equal(result.comparison.failuresOutsidePlan.find(({ status }) => status === 'flake').explanation, null);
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
  const failure = result.full[0].tests.find(({ id }) => id === result.comparison.failuresOutsidePlan[0].id);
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
