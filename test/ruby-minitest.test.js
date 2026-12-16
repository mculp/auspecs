import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../adapters/ruby-minitest/cli.js', import.meta.url));

function fixture(t, { wrapper, reviewed = false, extraSuites = 0 } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'auspex-ruby-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'checkout');
  mkdirSync(root);
  const auditPath = join(scratch, 'audit.json');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
  const put = (path, source, mode = 0o644) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source, { mode });
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const minitest = (name, input) => [
    'require "minitest/autorun"',
    'require_relative "../lib/' + input + '"',
    'class ' + name + 'Test < Minitest::Test',
    '  def test_whole_file',
    '    assert_equal 1, ' + name,
    '  end',
    '  def test_second_check',
    '    assert_kind_of Integer, ' + name,
    '  end',
    'end',
    '',
  ].join('\n');
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.test');
  put('bin/test', '#!/bin/bash\n# This fixture exercises the planner and runs a selected wrapper directly.\nexit 99\n', 0o755);
  put('.gitignore', 'ignored\n');
  put('tests/a_test.rb', minitest('A', 'a'));
  put('tests/b_test.rb', minitest('B', 'b'));
  put('tests/a_test.sh', wrapper ?? '#!/bin/bash\nset -eu\nruby tests/a_test.rb\n');
  put('tests/smoke_test.sh', '#!/bin/bash\nset -eu\ntrue\n');
  for (let index = 0; index < extraSuites; index++) {
    put('tests/smoke_' + index + '_test.sh', '#!/bin/bash\nset -eu\ntrue\n');
  }
  put('lib/a.rb', "require_relative('value.rb')\nA = Value\n");
  put('lib/value.rb', 'Value = 1\n');
  put('lib/b.rb', 'B = 1\n');
  put('evals/grade_test.py', 'assert True\n');
  put('evals/build/grade_test.py', 'assert True\n');
  const base = commit();
  const audit = {
    version: 1, base, checks: reviewed ? ['tests/b_test.rb'] : ['tests/a_test.sh', 'tests/b_test.rb'],
    paths: ['lib/value.rb', 'lib/b.rb', 'tests/a_test.rb'], external: ['minitest/autorun'],
    wrappers: reviewed ? { 'tests/a_test.sh': ['tests/a_test.rb'] } : {},
  };
  const writeAudit = () => writeFileSync(auditPath, JSON.stringify(audit));
  writeAudit();
  function plan(at, format = 'plan') {
    return JSON.parse(execFileSync(process.execPath, [
      cli, '--root', root, '--audit', auditPath, '--base', base, '--at', at,
      '--subject', 'fixture:progress', '--format', format,
    ], { encoding: 'utf8', env }));
  }
  return { root, git, put, base, commit, plan, audit, writeAudit };
}

test('emits a deterministic whole-file selection, including the wrapper and always-run suites', (t) => {
  const f = fixture(t);
  f.put('lib/value.rb', 'Value = 1 # edited\n');
  const at = f.commit();
  const result = f.plan(at);
  assert.equal(result.mode, 'selected');
  assert.equal(result.candidate, at);
  assert.equal(result.subject, 'fixture:progress');
  assert.deepEqual(result.plan.selectedChecks.find(({ path }) => path === 'tests/a_test.sh').reasons, [{
    code: 'import', path: 'lib/value.rb', via: ['tests/a_test.sh', 'tests/a_test.rb', 'lib/a.rb', 'lib/value.rb'],
  }]);
  assert.deepEqual(result.selection, [
    { path: 'evals/build/grade_test.py', reason: 'always-run' },
    { path: 'evals/grade_test.py', reason: 'always-run' },
    { path: 'tests/a_test.sh', reason: 'import lib/value.rb' },
    { path: 'tests/smoke_test.sh', reason: 'always-run' },
  ]);
  assert.deepEqual(f.plan(at, 'selection'), result.selection);
  assert.deepEqual(f.plan(at), result);
  const run = execFileSync('bash', ['tests/a_test.sh'], { cwd: f.root, encoding: 'utf8' });
  assert.match(run, /2 runs, 2 assertions, 0 failures, 0 errors, 0 skips/);
});

test('opaque wrappers with reviewed suppression always run', (t) => {
  const f = fixture(t, { wrapper: '#!/bin/bash\nexec ruby tests/a_test.rb\n', reviewed: true });
  // Two optional tests are needed to show omission while changing one. Here
  // stock already covers every selected check, so the adapter escapes.
  f.put('lib/b.rb', 'B = 1 # edited\n');
  const result = f.plan(f.commit());
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.fallback, [{ code: 'ruby-no-subset' }]);
  assert.ok(result.plan.selectedChecks.some(({ path, reasons }) =>
    path === 'tests/a_test.sh' && reasons[0].code === 'always-run'));
});

test('an audited test edit can narrow even when only one other suite can be omitted', (t) => {
  const f = fixture(t, { wrapper: '#!/bin/bash\nexec ruby tests/a_test.rb\n', reviewed: true });
  f.put('tests/a_test.rb', 'require "minitest/autorun"\nrequire_relative "../lib/a"\n# edited\n');
  const result = f.plan(f.commit());
  assert.equal(result.mode, 'selected');
  assert.deepEqual(result.selection.map(({ path }) => path), [
    'evals/build/grade_test.py', 'evals/grade_test.py', 'tests/a_test.sh', 'tests/smoke_test.sh',
  ]);
});

test('falls back for unproved suppression, including a comment that stock would match', (t) => {
  const f = fixture(t, { wrapper: '#!/bin/bash\nset -eu\n# ruby tests/a_test.rb\ntrue\n' });
  f.put('lib/value.rb', 'Value = 1 # edited\n');
  const result = f.plan(f.commit());
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.fallback, [{ code: 'ruby-unverified-wrapper', path: 'tests/a_test.sh' }]);
  assert.deepEqual(result.selection, []);
  assert.deepEqual(result.stock, { argv: ['bin/test'], env: { GIRAFFE_TEST_JOBS: '1' } });
});

test('computed and unresolved loads escape; modified wrapped tests stay whole', (t) => {
  const f = fixture(t);
  f.put('tests/a_test.rb', 'require "minitest/autorun"\nrequire_relative "../lib/a"\n# edited\n');
  const result = f.plan(f.commit());
  assert.equal(result.mode, 'selected');
  assert.deepEqual(result.selection.find(({ path }) => path === 'tests/a_test.sh'),
    { path: 'tests/a_test.sh', reason: 'import tests/a_test.rb' });
  f.put('lib/value.rb', 'require_relative "../lib/#{name}"\nValue = 1\n');
  const computed = f.plan(f.commit());
  assert.equal(computed.mode, 'full');
  assert.ok(computed.fallback.some(({ code }) => code === 'ruby-opaque-source'));
  f.put('lib/value.rb', 'require_relative "../lib/missing"\nValue = 1\n');
  const at = f.commit();
  const unresolved = f.plan(at);
  assert.ok(unresolved.fallback.some(({ code }) => code === 'ruby-unresolved-load'));
  assert.deepEqual(f.plan(at, 'selection'), []);
});

test('candidate drift, inventory drift, and ignored files escape', (t) => {
  const f = fixture(t);
  assert.equal(f.plan(f.base).fallback[0].code, 'ruby-no-changes');
  f.put('lib/value.rb', 'Value = 1 # edited\n');
  const at = f.commit();
  f.put('ignored', 'shadow\n');
  assert.equal(f.plan(at).fallback[0].code, 'ruby-unverified-checkout');
  f.put('tests/new_test.rb', '# new suite\n');
  assert.equal(f.plan(at).fallback[0].code, 'snapshot-worktree-dirty');
  const newer = f.commit();
  assert.ok(f.plan(at).fallback.some(({ code }) => code === 'snapshot-not-checked-out'));
  rmSync(join(f.root, 'ignored'));
  assert.equal(f.plan(newer).fallback[0].code, 'ruby-outside-audit');
});

test('transport accepts 500 complete rows and escapes instead of truncating 501', (t) => {
  for (const extraSuites of [496, 497]) {
    const f = fixture(t, { extraSuites });
    f.put('lib/value.rb', 'Value = 1 # edited\n');
    const result = f.plan(f.commit());
    if (extraSuites === 496) {
      assert.equal(result.mode, 'selected');
      assert.equal(result.selection.length, 500);
      assert.equal(new Set(result.selection.map(({ path }) => path)).size, 500);
    } else {
      assert.deepEqual(result.fallback, [{ code: 'ruby-unusable-selection' }]);
      assert.deepEqual(result.selection, []);
    }
  }
});
