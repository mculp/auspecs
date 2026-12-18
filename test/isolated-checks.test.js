import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/auspex.js', import.meta.url));

test('local isolated check pins resolution and only connects to its own loopback listener', {
  skip: process.platform !== 'darwin' || process.version !== 'v22.22.3',
}, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'auspecs-isolated-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, body) => writeFileSync(join(root, path), body);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { cwd: root, encoding: 'utf8' }).trim();
  const run = (...args) => spawnSync(process.execPath, [cli, '--root', root, ...args],
    { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } });
  git('init', '-q');
  write('.gitignore', '/node_modules/\n/recipe.json\n');
  write('package.json', '{"type":"module","dependencies":{"fixture":"1.0.0"}}');
  write('package-lock.json', '{"packages":{"node_modules/fixture":{"version":"1.0.0","integrity":"sha512-fixture"}}}');
  mkdirSync(join(root, 'node_modules/fixture'), { recursive: true });
  write('node_modules/fixture/package.json', '{"name":"fixture","version":"1.0.0","main":"index.cjs"}');
  write('node_modules/fixture/index.cjs', 'module.exports = "ok";');
  write('quick.test.js', 'export const thing = 1;\n');
  const source = `
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';
import message from 'fixture';
test('serves the pinned package value', async () => {
  assert.equal(createRequire(import.meta.url)('fixture'), message);
  const server = createServer((_, response) => response.end(message));
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  try {
    const response = await fetch('http://127.0.0.1:' + server.address().port);
    assert.equal(await response.text(), 'ok');
  } finally { server.close(); }
});
`;
  write('slow.test.js', source);
  git('add', '.');
  git('commit', '-qm', 'Audit base');
  const auditedAt = git('rev-parse', 'HEAD');
  const recipe = join(root, 'recipe.json');
  write('recipe.json', JSON.stringify({
    inputs: ['package.json', 'package-lock.json', 'slow.test.js'],
    packages: ['fixture'],
  }));
  const record = () => run('--record-isolated-check', 'slow.test.js', '--inputs', recipe);
  const receipt = record();
  assert.equal(receipt.status, 0, receipt.stderr);
  const proof = JSON.parse(receipt.stdout);
  assert.equal(proof.tests, 1);
  write('policy.json', JSON.stringify({
    checks: [
      { id: 'quick', path: 'quick.test.js' },
      { id: 'slow', path: 'slow.test.js', always: true },
    ],
    scope: { version: 1, auditedAt, paths: [{ path: 'quick.test.js', checks: ['quick.test.js'] }],
      isolatedChecks: [proof] },
  }));
  git('add', 'policy.json');
  git('commit', '-qm', 'Anchor receipt');
  const base = git('rev-parse', 'HEAD');
  write('quick.test.js', 'export const thing = 2;\n');
  git('commit', '-qam', 'Unrelated edit');
  const plan = (...args) => {
    const result = run('--json', '--config', 'policy.json', '--base', base, '--at', 'HEAD', ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(plan().selectedChecks.map(({ id }) => id), ['quick', 'slow']);
  const selected = plan('--use-isolated-checks');
  assert.deepEqual(selected.selectedChecks.map(({ id }) => id), ['quick']);
  assert.equal(selected.scope.isolatedOmissions[0].path, 'slow.test.js');

  write('node_modules/fixture/index.cjs', 'module.exports = "changed";');
  assert.deepEqual(plan('--use-isolated-checks').selectedChecks.map(({ id }) => id), ['quick', 'slow']);
  write('node_modules/fixture/index.cjs', 'module.exports = "ok";');
  write('slow.test.js', source + `
test('caught capability error still invalidates the run', async () => {
  await assert.rejects(() => fetch('http://127.0.0.1:32123'));
});
`);
  git('commit', '-qam', 'Check loopback denial');
  const denied = record();
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /auspecs isolation: connect requires a listener owned by this check/);
});
