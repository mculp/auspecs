import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlan } from '../src/planner.js';

const checks = [
  { id: 'z-smoke', path: 'smoke.test.js', always: true },
  { id: 'unrelated', path: 'other.test.js' },
  { id: 'app', path: 'app.test.js' },
];
const edges = [
  ['app.test.js', 'src/entry.js'],
  ['src/entry.js', 'src/lib.js'],
  ['src/lib.js', 'src/entry.js'],
];
const refs = { base: 'base-sha', head: 'head-sha', mergeBase: 'base-sha' };
const change = (path, status = 'M', from) => ({ status, path, from });

function plan(changes, { issues = [], graphIssues = [], policy, digest = 'diff' } = {}) {
  return createPlan({
    changeSet: { changes, refs, issues, digest },
    checks,
    providers: [{ version: 'fixture', edges, issues: graphIssues }],
    policy,
  });
}

test('selects changed checks, reverse import chains, explicit reads, and smoke checks', () => {
  const changes = ['app.test.js', 'src/lib.js', 'assets/nested/data.json', 'settings.yml'].map((path) => change(path));
  const policy = { readRules: [
    { glob: 'assets/**/*.json', readers: ['src/lib.js'] },
    { glob: 'settings.yml', readers: ['app.test.js'] },
  ] };
  const result = plan(changes, { policy });
  assert.equal(result.mode, 'selected');
  assert.deepEqual(result.selectedChecks, [
    { id: 'app', path: 'app.test.js', reasons: [
      { code: 'changed-check', path: 'app.test.js', via: ['app.test.js'] },
      { code: 'import', path: 'src/lib.js', via: ['app.test.js', 'src/entry.js', 'src/lib.js'] },
      {
        code: 'read-rule', path: 'assets/nested/data.json', detail: 'assets/**/*.json',
        via: ['app.test.js', 'src/entry.js', 'src/lib.js', 'assets/nested/data.json'],
      },
      { code: 'read-rule', path: 'settings.yml', detail: 'settings.yml', via: ['app.test.js', 'settings.yml'] },
    ] },
    { id: 'z-smoke', path: 'smoke.test.js', reasons: [{ code: 'always-run' }] },
  ]);
  assert.deepEqual(result, createPlan({
    changeSet: {
      changes: changes.toReversed(), refs: { head: refs.head, mergeBase: refs.mergeBase, base: refs.base },
      issues: [], digest: 'diff',
    },
    checks: checks.toReversed(),
    providers: [{ version: 'fixture', edges: edges.toReversed(), issues: [] }],
    policy: { readRules: policy.readRules.toReversed() },
  }));
  assert.notEqual(result.fingerprint, plan(changes, { policy, digest: 'different' }).fingerprint);
});

test('uses smoke checks for a verified empty diff', () => {
  assert.deepEqual(plan([]).selectedChecks.map(({ id }) => id), ['z-smoke']);
});

test('requires a dependency provider before pruning', () => {
  const result = createPlan({
    changeSet: { changes: [], refs, issues: [], digest: 'diff' }, checks, providers: [],
  });
  assert.deepEqual(result.fallback, [{ code: 'missing-provider' }]);
  assert.equal(result.selectedChecks.length, checks.length);
});

test('uses the full inventory when a provider result is malformed', () => {
  const valid = { version: 'fixture', edges, issues: [] };
  for (const invalid of [
    { ...valid, version: '' },
    { ...valid, edges: [['app.test.js', '../outside.js']] },
    { ...valid, issues: undefined },
    { ...valid, issues: [{}] },
  ]) {
    const result = createPlan({
      changeSet: { changes: [change('src/lib.js')], refs, issues: [], digest: 'diff' },
      checks,
      providers: [valid, invalid],
    });
    assert.equal(result.mode, 'full');
    assert.deepEqual(result.fallback, [{ code: 'invalid-provider' }]);
    assert.equal(result.selectedChecks.length, checks.length);
  }
});

for (const [label, path, expected, options = {}, status, from] of [
  ['unmapped path', 'unknown.data', 'unmapped-change'],
  ['unmapped read', 'asset.svg', 'unmapped-read', {
    policy: { readRules: [{ glob: 'asset.svg', readers: ['app.test.js', 'missing.js'] }] },
  }],
  ['parser failure', 'src/lib.js', 'parse-failure', { graphIssues: [{ code: 'parse-failure', path: 'bad.js' }] }],
  ['resolution failure', 'src/lib.js', 'resolution-failure', {
    graphIssues: [{ code: 'resolution-failure', path: 'bad.js', detail: './missing.js' }],
  }],
  ['rename', 'new.js', 'rename', {}, 'R', 'old.js'],
  ['deletion', 'src/lib.js', 'deletion', {}, 'D'],
  ['manifest', 'packages/example/package.json', 'package-manifest'],
  ...['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb']
    .map((path) => [path, path, 'lockfile']),
  ['workflow', '.github/workflows/check.yml', 'workflow'],
  ['policy', 'auspex.json', 'selector-policy'],
  ['HTML', 'public/index.html', 'shared-entrypoint'],
  ['boot', 'src/boot-loader.js', 'shared-entrypoint'],
  ['test harness', 'test/helpers/common.js', 'test-harness'],
  ['policy glob', 'custom/shared.js', 'policy-full-suite', { policy: { fullSuiteOn: ['custom/**'] } }],
  ['git conflict', 'src/lib.js', 'unsupported-change', {}, 'U'],
  ['incomplete diff', 'src/lib.js', 'incomplete-diff', { issues: [{ code: 'incomplete-diff' }] }],
]) {
  test(`falls back for ${label}`, () => {
    const result = plan([change(path, status, from)], options);
    assert.equal(result.mode, 'full');
    assert.ok(result.fallback.some(({ code }) => code === expected));
    assert.deepEqual(result.selectedChecks.map(({ id }) => id), ['app', 'unrelated', 'z-smoke']);
    assert.ok(result.selectedChecks.every(({ reasons }) => reasons[0]?.code === 'full-suite'));
    if (from) assert.equal(result.fallback.find(({ code }) => code === expected).from, from);
  });
}

test('rejects invalid check inventories and policy keys', () => {
  const changeSet = { refs, changes: [], issues: [] };
  assert.throws(() => createPlan({ changeSet, checks: [], providers: [] }), /inventory/);
  assert.throws(() => createPlan({ changeSet, checks: [checks[0], checks[0]], providers: [] }), /unique ID/);
  assert.throws(() => plan([], { policy: { readRule: [] } }), /Invalid policy/);
});
