import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLocalNodeChecks } from '../src/local-node-runner.js';

const inventory = ['early.test.js', 'medium.test.js', 'quick.test.js'];
const required = ['early.test.js'];
const select = (...paths) => ({ mode: 'selected', selectedChecks: paths.map((path) => ({ path })) });

function options(overrides = {}) {
  return {
    inventory, required, early: required, concurrency: 3,
    readSnapshot: () => 'verified checkout',
    plan: () => select(...inventory),
    runFiles: async () => ({ success: true }),
    runFull() { assert.fail('Unexpected full suite.'); },
    ...overrides,
  };
}

test('starts the required group while planning, with one run per selected path', async () => {
  const calls = [];
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const result = await runLocalNodeChecks(options({
    timings: { 'quick.test.js': 10, 'medium.test.js': 1 },
    plan: async () => { await started.promise; return select(...inventory); },
    runFiles: async ({ paths, concurrency, group }) => {
      calls.push({ paths, concurrency });
      if (group === 'early') {
        started.resolve();
        return finish.promise;
      }
      finish.resolve({ success: true });
      return { success: true };
    },
  }));
  assert.equal(result.mode, 'selected');
  assert.equal(result.success, true);
  assert.deepEqual(calls, [
    { paths: ['early.test.js'], concurrency: 1 },
    { paths: ['quick.test.js', 'medium.test.js'], concurrency: 2 },
  ]);
});

test('drains provisional tests before taking the full path', async () => {
  for (const [plan, reason] of [
    [() => ({ mode: 'full' }), 'local-plan-requires-full-suite'],
    [() => select('quick.test.js'), 'invalid-local-selection'],
    [() => select('early.test.js', 'surprise.test.js'), 'invalid-local-selection'],
    [() => { throw new Error('broken plan'); }, 'local-plan-failed'],
  ]) {
    const calls = [];
    const result = await runLocalNodeChecks(options({
      plan,
      async runFiles({ group }) {
        calls.push(group);
        await new Promise(setImmediate);
        calls.push('drained');
        return { success: true };
      },
      async runFull() { calls.push('full'); return { success: true }; },
    }));
    assert.equal(result.mode, 'full');
    assert.equal(result.reason, reason);
    assert.deepEqual(calls, ['early', 'drained', 'full']);
  }
});

test('keeps test failures visible and rejects edits during either phase', async () => {
  const failed = await runLocalNodeChecks(options({
    runFiles: ({ group }) => ({ success: group !== 'early' }),
  }));
  assert.equal(failed.mode, 'selected');
  assert.equal(failed.success, false);
  assert.deepEqual(failed.earlyResult, { success: false });
  const runnerError = await runLocalNodeChecks(options({
    runFiles: () => { throw new Error('incomplete test result'); },
    runFull: () => ({ success: true }),
  }));
  assert.equal(runnerError.mode, 'full');
  assert.equal(runnerError.reason, 'local-test-runner-failed');
  assert.equal(runnerError.earlyResult.error, 'incomplete test result');
  for (const driftAt of [1, 2]) {
    let read = 0;
    const changed = await runLocalNodeChecks(options({
      readSnapshot: () => read++ < driftAt ? 'the verified checkout' : 'different bytes',
      runFull: () => ({ success: true }),
    }));
    assert.equal(changed.mode, 'full');
    assert.equal(changed.reason, 'checkout-changed-during-local-run');
  }
});

test('rejects an unverified early path and respects a single-slot or cancelled run', async () => {
  const invalid = await runLocalNodeChecks(options({
    early: ['quick.test.js'], runFiles() { assert.fail('Unexpected early execution.'); },
    runFull: () => ({ success: true }),
  }));
  assert.equal(invalid.reason, 'unverified-early-check');
  const serial = await runLocalNodeChecks(options({
    concurrency: 1,
    runFiles({ paths, concurrency }) {
      assert.deepEqual(paths, inventory);
      assert.equal(concurrency, 1);
      return { success: true };
    },
  }));
  assert.equal(serial.earlyResult, null);
  const controller = new AbortController();
  const calls = [];
  await assert.rejects(runLocalNodeChecks(options({
    signal: controller.signal,
    plan() { controller.abort(); return select(...inventory); },
    runFiles({ group }) { calls.push(group); return { success: true }; },
  })), { name: 'AbortError' });
  assert.deepEqual(calls, ['early']);
});

test('concurrent Node groups report their own test counts and failures', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'auspecs-local-node-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  writeFileSync(join(root, 'pass.test.mjs'), "import test from 'node:test'; test('first', () => {});\n");
  writeFileSync(join(root, 'fail.test.mjs'), "import test from 'node:test'; test('second', () => { throw new Error('deliberate'); });\n");
  writeFileSync(join(root, 'reported.test.mjs'), `
    import test from 'node:test';
    import { writeFileSync } from 'node:fs';
    test('complete despite reporter error', () => writeFileSync('reporting-fixture-done', 'done'));
  `);
  const runner = new URL('../src/local-node-runner.js', import.meta.url).href;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const script = join(root, 'run.mjs');
  writeFileSync(script, `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    import { runNodeTestGroup } from ${JSON.stringify(runner)};
    await assert.rejects(runNodeTestGroup({paths: ['reported.test.mjs'], concurrency: 1,
      onEvent() { throw new Error('fixture reporter failed'); }}), /fixture reporter failed/);
    assert.ok(existsSync('reporting-fixture-done'));
    const results = await Promise.all(['pass.test.mjs', 'fail.test.mjs'].map((path) =>
      runNodeTestGroup({ paths: [path], concurrency: 1 })));
    console.log(JSON.stringify(results));
  `);
  const result = JSON.parse(execFileSync(process.execPath, [script], { cwd: root, env, encoding: 'utf8' }));
  assert.deepEqual(result.map(({ success, counts }) => [success, counts.tests, counts.passed, counts.failed]),
    [[true, 1, 1, 0], [false, 1, 0, 1]]);
});
