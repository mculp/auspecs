import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/ci-minutes.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/ci-minutes.json', import.meta.url));

test('replays complete job durations, rounding each execution only once', () => {
  const json = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' });
  const report = JSON.parse(json);
  assert.deepEqual(Object.keys(report).sort(), ['baseline', 'candidate', 'netSavedMinutes', 'stock']);
  const { baseline, stock, candidate, netSavedMinutes } = report;
  assert.deepEqual(baseline, { jobs: 137, minutes: 723 });
  assert.equal(stock.jobs, 4);
  assert.equal(stock.minutes, 7);
  assert.equal(candidate.jobs, 6);
  assert.equal(candidate.minutes, 6);
  assert.deepEqual(candidate.byKind, {
    suite: { jobs: 2, minutes: 2 },
    planner: { jobs: 1, minutes: 1 },
    retry: { jobs: 1, minutes: 1 },
    audit: { jobs: 1, minutes: 1 },
    other: { jobs: 1, minutes: 1 },
  });
  assert.equal(netSavedMinutes, 1);
});

test('compares a supplied full week of stock jobs to its candidate workload', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'auspex-minutes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'week.json');
  const stock = Array.from({ length: 137 }, (_, index) => ({
    id: `stock/${index}`, kind: 'suite', seconds: index < 38 ? 360 : 300,
  }));
  const candidate = stock.map(({ id, kind, seconds }) => ({ id: `candidate/${id}`, kind, seconds: seconds - 60 }));
  writeFileSync(path, JSON.stringify({ stock, candidate }));
  const report = JSON.parse(execFileSync(process.execPath, [script, path], { encoding: 'utf8' }));
  assert.equal(report.stock.jobs, 137);
  assert.equal(report.stock.minutes, 723);
  assert.equal(report.candidate.jobs, 137);
  assert.equal(report.candidate.minutes, 586);
  assert.equal(report.netSavedMinutes, 137);
});

test('rejects conflicting job records and missing or overlapping durations', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'auspex-minutes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'ledger.json');
  const job = { id: 'one', kind: 'suite', seconds: 60 };
  for (const [stock, candidate, expected] of [
    [[job, { ...job, seconds: 61 }], [], /Conflicting records/],
    [[job], [{ ...job, kind: 'retry' }], /Conflicting records/],
    [[{ id: 'unknown', kind: 'suite' }], [], /Expected only/],
    [[{ ...job, seconds: null }], [], /Invalid job/],
    [[{ ...job, seconds: -1 }], [], /Invalid job/],
    [[{ ...job, setupSeconds: 30 }], [], /Expected only/],
  ]) {
    writeFileSync(path, JSON.stringify({ stock, candidate }));
    const result = spawnSync(process.execPath, [script, path], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.equal(result.stdout, '');
  }
});
