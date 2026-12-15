import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readChangeSet } from '../src/git.js';

const cli = fileURLToPath(new URL('../bin/auspex.js', import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'auspex-'));
  const root = join(dir, 'repo');
  const config = join(dir, 'config.json');
  mkdirSync(root);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  function write(path, content) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  git('init', '-q');
  git('config', 'user.name', 'Auspex Tests');
  git('config', 'user.email', 'auspex@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  write('.gitignore', '/ignored.txt\n');
  write('package.json', '{ "type": "module" }');
  write('app.test.js', "import assert from 'node:assert/strict';\nimport { x } from './entry.js';\nawait import('./lazy.js');\nassert.ok(x);\n");
  write('entry.js', "export { x } from './lib.js';\n");
  write('lib.js', 'export const x = 1;\n');
  write('lazy.js', 'export default 1;\n');
  write('legacy.test.cjs', "require('./legacy.cjs');\n");
  write('legacy.cjs', 'module.exports = 1;\n');
  write('other.test.js', 'export {};\n');
  write('smoke.test.js', 'export {};\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFileSync(config, JSON.stringify({
    checks: [
      { id: 'legacy', path: 'legacy.test.cjs' },
      { id: 'other', path: 'other.test.js' },
      { id: 'app', path: 'app.test.js' },
      { id: 'smoke', path: 'smoke.test.js', always: true },
    ],
    policy: { readRules: [{ glob: 'assets/**', readers: ['lib.js'] }] },
  }));
  const run = (...args) => execFileSync(process.execPath, [cli, '--root', root, '--config', config, ...args],
    { encoding: 'utf8' });
  return { root, config, git, write, run, json: (...args) => JSON.parse(run('--json', ...args)) };
}

test('real CLI combines committed, staged, unstaged, and NUL-safe untracked changes', (t) => {
  const { root, git, write, run, json } = fixture(t);
  write('lib.js', 'export const x = 2;\n');
  git('add', 'lib.js');
  git('commit', '-qm', 'branch edit');
  write('legacy.cjs', 'module.exports = 2;\n');
  git('add', 'legacy.cjs');
  write('lazy.js', 'export default 2;\n');
  const asset = 'assets/data with\ttab and\nnewline.json';
  write(asset, '{"value":1}');
  write('ignored.txt', 'ignored');
  const plan = json();
  assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
  assert.deepEqual(plan.selectedChecks.map(({ id }) => id), ['app', 'legacy', 'smoke']);
  assert.deepEqual(plan.selectedChecks[0].reasons.map(({ path }) => path), ['lazy.js', 'lib.js', asset]);
  assert.deepEqual(plan.selectedChecks[0].reasons[1].via, ['app.test.js', 'entry.js', 'lib.js']);
  assert.deepEqual(plan.selectedChecks[0].reasons[2].via, ['app.test.js', 'entry.js', 'lib.js', asset]);
  assert.equal(plan.refs.head, git('rev-parse', 'HEAD'));
  assert.equal(plan.refs.mergeBase, git('rev-parse', 'origin/main'));
  assert.deepEqual(plan, json());
  const dry = run('--dry');
  assert.match(dry, /3\/4 checks/);
  assert.match(dry, /read rule/);
  assert.ok(dry.includes(JSON.stringify(asset)));
  assert.doesNotMatch(dry, /green|passed|success/i);
  write(asset, '{"value":2}');
  assert.notEqual(json().fingerprint, plan.fingerprint);
  assert.equal(readChangeSet(root).files.has('ignored.txt'), false);
});

for (const [label, path, source, expected] of [
  ['invalid JavaScript', 'lib.js', 'export const x = ;', 'parse-failure'],
  ['invalid module syntax', 'lib.js', 'return;', 'parse-failure'],
  ['unresolved import', 'lib.js', "import './missing.js'; export const x = 1;", 'resolution-failure'],
  ['extensionless ESM import', 'lib.js', "import './lazy'; export const x = 1;", 'resolution-failure'],
  ['unresolved package', 'lib.js', "import 'definitely-not-installed'; export const x = 1;", 'resolution-failure'],
  ['computed import', 'lib.js', "const name = './lazy.js'; import(name); export const x = 1;", 'computed-import'],
  ['computed template', 'lib.js', 'import(`./${name}.js`); export const x = 1;', 'computed-import'],
  ['computed require', 'legacy.cjs', "const name = './other.test.js'; require(name);", 'computed-import'],
]) {
  test(`real provider falls back for ${label}`, (t) => {
    const { write, json } = fixture(t);
    write(path, source);
    const plan = json();
    assert.equal(plan.mode, 'full');
    assert.equal(plan.selectedChecks.length, 4);
    assert.ok(plan.fallback.some((reason) => reason.code === expected && reason.path === path));
  });
}

test('follows a dynamic import with a static template', (t) => {
  const { write, git, json } = fixture(t);
  write('app.test.js', 'await import(`./lazy.js`);');
  git('commit', '-qam', 'use static template');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write('lazy.js', 'export default 2;');
  const plan = json();
  assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
  assert.deepEqual(plan.selectedChecks[0].reasons,
    [{ code: 'import', path: 'lazy.js', via: ['app.test.js', 'lazy.js'] }]);
});

test('retains both sides of renames and deletions in Git plans', (t) => {
  const { root, git, json } = fixture(t);
  git('mv', 'lazy.js', 'renamed\tlazy.js');
  git('rm', 'other.test.js');
  const result = json();
  assert.equal(result.mode, 'full');
  assert.ok(result.fallback.some(({ code, path, from }) =>
    code === 'rename' && path === 'renamed\tlazy.js' && from === 'lazy.js'));
  assert.ok(result.fallback.some(({ code, path }) => code === 'deletion' && path === 'other.test.js'));
  assert.deepEqual(readChangeSet(root).changes.map(({ status }) => status).sort(), ['D', 'R']);
});

test('falls back for missing history and for index flags that hide edits', (t) => {
  const { git, json } = fixture(t);
  assert.equal(json('--base', 'missing').fallback[0].code, 'incomplete-diff');
  git('update-index', '--skip-worktree', 'lazy.js');
  assert.deepEqual(json().fallback, [{ code: 'incomplete-index', path: 'lazy.js' }]);
});

test('falls back for a shallow checkout even with resolvable local refs', (t) => {
  const { root, config } = fixture(t);
  const clone = join(dirname(root), 'shallow');
  execFileSync('git', ['clone', '-q', '--depth=1', `file://${root}`, clone]);
  const result = JSON.parse(execFileSync(process.execPath,
    [cli, '--root', clone, '--config', config, '--json', '--base', 'HEAD'], { encoding: 'utf8' }));
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.fallback, [{ code: 'shallow-history' }]);
});

test('pinned checkout mode requires the requested commit and a clean checkout', (t) => {
  const { git, write, json } = fixture(t);
  const before = git('rev-parse', 'HEAD');
  write('lazy.js', 'export default 2;');
  git('commit', '-qam', 'next');
  const result = json('--at', 'HEAD');
  assert.equal(result.refs.mode, 'commit');
  assert.equal(result.mode, 'selected');
  assert.deepEqual(result.selectedChecks.map(({ id }) => id), ['app', 'smoke']);
  assert.deepEqual(json('--at', before).fallback, [{ code: 'snapshot-not-checked-out' }]);
  write('lazy.js', 'export default 3;');
  assert.deepEqual(json('--at', 'HEAD').fallback, [{ code: 'snapshot-worktree-dirty' }]);
});

test('uses full suite when the active policy file changes', (t) => {
  const { write, run, git } = fixture(t);
  write('custom.json', '{"checks":[{"id":"app","path":"app.test.js"}]}');
  git('add', 'custom.json');
  const result = JSON.parse(run('--json', '--config', 'custom.json'));
  assert.equal(result.mode, 'full');
  assert.ok(result.fallback.some(({ code, path }) => code === 'selector-policy' && path === 'custom.json'));
});

test('invalid configuration and conflicting output flags fail without a plan', (t) => {
  const { root, config } = fixture(t);
  const run = (...args) => spawnSync(process.execPath, [cli, '--root', root, '--config', config, ...args],
    { encoding: 'utf8' });
  const flags = run('--json', '--dry');
  assert.equal(flags.status, 1);
  assert.equal(flags.stdout, '');
  writeFileSync(config, '{"checks":[]}');
  const inventory = run('--json');
  assert.equal(inventory.status, 1);
  assert.equal(inventory.stdout, '');
});
