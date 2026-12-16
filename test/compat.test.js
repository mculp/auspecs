import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('auspecs and auspex run the same CLI through bin links', { skip: process.platform === 'win32' }, (t) => {
  assert.deepEqual(manifest.bin, { auspecs: 'bin/auspex.js', auspex: 'bin/auspex.js' });
  const dir = mkdtempSync(join(tmpdir(), 'auspecs-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, target] of Object.entries(manifest.bin)) {
    const link = join(dir, name);
    symlinkSync(fileURLToPath(new URL(`../${target}`, import.meta.url)), link);
    assert.match(execFileSync(process.execPath, [link, '--help'], { encoding: 'utf8' }), /^Usage: auspecs /);
  }
});

test('the old package name and import paths still resolve', async () => {
  assert.equal(manifest.name, 'auspex');
  assert.equal(manifest.private, true);
  assert.equal(typeof (await import('auspex')).createPlan, 'function');
  assert.equal(typeof (await import('auspex/git')).readChangeSet, 'function');
  assert.equal(typeof (await import('auspex/node')).nodeImportGraph, 'function');
});
