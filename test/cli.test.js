import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

function inventory(config, ...paths) {
  writeFileSync(config, JSON.stringify({ checks: paths.map((path) => ({ id: path, path })) }));
}

for (const [label, consumer, direct, filename] of [
  ['workspace require', "require('local-dep')", "require('./packages/local-dep/actual.cjs')", 'consumer.test.cjs'],
  ['workspace import', "await import('local-dep')", "await import('./packages/local-dep/actual.cjs')", 'consumer.test.mjs'],
  ['conditional package imports', "require('#local')", "require('./packages/local-dep/actual.cjs')", 'consumer.test.cjs'],
]) {
  test(`falls back when ${label} resolves differently in Node`, (t) => {
    const { root, config, git, write, json } = fixture(t);
    const actual = 'packages/local-dep/actual.cjs';
    const esm = filename.endsWith('.mjs');
    const assertImport = esm ? "const assert = (await import('node:assert/strict')).default;" :
      "const assert = require('node:assert/strict');";
    write('.gitignore', '/node_modules/\n');
    write('package.json', JSON.stringify({
      private: true, workspaces: ['packages/*'],
      imports: { '#local': { node: `./${actual}`, default: './packages/local-dep/legacy.cjs' } },
    }));
    write('packages/local-dep/package.json', JSON.stringify({
      name: 'local-dep', main: './legacy.cjs', exports: { import: './actual.cjs', require: './actual.cjs' },
    }));
    write(actual, 'module.exports = 1;');
    write('packages/local-dep/legacy.cjs', 'module.exports = 7;');
    write(filename, `${assertImport} assert.equal((${consumer})${esm ? '.default' : ''}, 1);`);
    write('direct.test.cjs', direct.replace(/^await import/, 'require'));
    inventory(config, filename, 'direct.test.cjs', 'other.test.js');
    git('add', '.');
    git('commit', '-qm', 'package fixture');
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(join(root, 'packages/local-dep'), join(root, 'node_modules/local-dep'), 'junction');
    assert.equal(spawnSync(process.execPath, [filename], { cwd: root }).status, 0);
    write(actual, 'module.exports = 2;');
    assert.match(spawnSync(process.execPath, [filename], { cwd: root, encoding: 'utf8' }).stderr, /AssertionError/);
    const plan = json('--base', 'HEAD');
    assert.equal(plan.mode, 'full');
    assert.deepEqual(plan.selectedChecks.map(({ path }) => path), [filename, 'direct.test.cjs', 'other.test.js']);
    assert.ok(plan.fallback.some(({ code, path }) => code === 'resolution-failure' && path === filename));
  });
}

test('preserves pruning for a Node-verified workspace edge', (t) => {
  const { root, config, git, write, json } = fixture(t);
  write('.gitignore', '/node_modules/\n');
  write('packages/local-dep/package.json', '{"name":"local-dep","main":"./actual.cjs","exports":"./actual.cjs"}');
  write('packages/local-dep/actual.cjs', 'module.exports = 1;');
  write('consumer.test.cjs', "require('local-dep');");
  inventory(config, 'consumer.test.cjs', 'other.test.js');
  git('add', '.');
  git('commit', '-qm', 'package fixture');
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(join(root, 'packages/local-dep'), join(root, 'node_modules/local-dep'), 'junction');
  write('packages/local-dep/actual.cjs', 'module.exports = 2;');
  const result = json('--base', 'HEAD');
  assert.equal(result.mode, 'selected', JSON.stringify(result.fallback));
  assert.deepEqual(result.selectedChecks.map(({ path }) => path), ['consumer.test.cjs']);
});

test('preserves pruning when an installed external package has separate entry points', (t) => {
  const { config, git, write, json } = fixture(t);
  write('.gitignore', '/node_modules/\n');
  write('node_modules/ext-dep/package.json', '{"name":"ext-dep","main":"./legacy.cjs","exports":"./actual.mjs"}');
  write('node_modules/ext-dep/legacy.cjs', 'module.exports = 7;');
  write('node_modules/ext-dep/actual.mjs', 'export default 1;');
  write('app.test.js', "import 'ext-dep'; import './lib.js';");
  inventory(config, 'app.test.js', 'other.test.js');
  git('add', '.');
  git('commit', '-qm', 'external package fixture');
  write('lib.js', 'export const x = 2;');
  const result = json('--base', 'HEAD');
  assert.equal(result.mode, 'selected', JSON.stringify(result.fallback));
  assert.deepEqual(result.selectedChecks.map(({ path }) => path), ['app.test.js']);
});

for (const [label, createLoader, actual, extension] of [
  ['an aliased named factory', "import { createRequire as factory } from 'node:module'; const load = factory(import.meta.url);", 'value.cjs', 'mjs'],
  ['a namespace factory with an altered base', "import * as Module from 'node:module'; const load = Module.createRequire(new URL('./sub/check.cjs', import.meta.url));", 'sub/value.cjs', 'mjs'],
  ['a destructured CommonJS factory', "const { createRequire: factory } = require('module'); const load = factory(__filename);", 'value.cjs', 'cjs'],
]) {
  test(`falls back on ${label} with an already mapped dependency`, (t) => {
    const { root, config, git, write, json } = fixture(t);
    const consumer = `consumer.test.${extension}`;
    write('value.cjs', 'module.exports = 1;');
    write(actual, 'module.exports = 1;');
    write('direct.test.cjs', `require('./${actual}');`);
    write(consumer, `${createLoader} load('node:assert/strict').equal(load('./value.cjs'), 1);`);
    inventory(config, consumer, 'direct.test.cjs', 'other.test.js');
    git('add', '.');
    git('commit', '-qm', 'loader fixture');
    assert.equal(spawnSync(process.execPath, [consumer], { cwd: root }).status, 0);
    write(actual, 'module.exports = 2;');
    assert.match(spawnSync(process.execPath, [consumer], { cwd: root, encoding: 'utf8' }).stderr, /AssertionError/);
    const result = json('--base', 'HEAD');
    assert.equal(result.mode, 'full');
    assert.deepEqual(result.selectedChecks.map(({ path }) => path), [consumer, 'direct.test.cjs', 'other.test.js']);
    assert.ok(result.fallback.some(({ code, path }) => code === 'unverified-module-loader' && path === consumer));
  });
}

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

test('pinned checkout catches bytes hidden by an effective nested ident attribute', (t) => {
  const { root, config, git, write, json } = fixture(t);
  const hidden = 'nested/value.cjs';
  write('.gitattributes', '*.txt text\n');
  write('nested/.gitattributes', '*.cjs ident\n');
  write(hidden, "module.exports = '$Id$';");
  write('affected.test.cjs', "require('node:assert/strict').equal(require('./nested/value.cjs'), '$' + 'Id$');");
  inventory(config, 'affected.test.cjs', 'app.test.js', 'other.test.js');
  git('add', '.');
  git('commit', '-qm', 'conversion fixture');
  write('lib.js', 'export const x = 2;');
  git('commit', '-qam', 'mapped change');
  assert.equal(spawnSync(process.execPath, ['affected.test.cjs'], { cwd: root }).status, 0);
  const before = json('--at', 'HEAD', '--base', 'HEAD^');
  assert.equal(before.mode, 'selected');
  assert.deepEqual(before.selectedChecks.map(({ path }) => path), ['app.test.js']);
  write(hidden, "module.exports = '$Id: changed $';");
  git('diff', '--exit-code', '--', hidden);
  assert.match(spawnSync(process.execPath, ['affected.test.cjs'], { cwd: root, encoding: 'utf8' }).stderr, /AssertionError/);
  const result = json('--at', 'HEAD', '--base', 'HEAD^');
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.selectedChecks.map(({ path }) => path), ['affected.test.cjs', 'app.test.js', 'other.test.js']);
  assert.deepEqual(result.fallback, [{ code: 'snapshot-converted-bytes', path: hidden }]);
});

test('pinned checkout checks implicit CRLF conversion and accepts canonical bytes', (t) => {
  const { git, write, json } = fixture(t);
  git('config', 'core.autocrlf', 'input');
  assert.equal(json('--at', 'HEAD').mode, 'selected');
  write('legacy.cjs', 'module.exports = 1;\r\n');
  git('diff', '--exit-code', '--', 'legacy.cjs');
  const result = json('--at', 'HEAD');
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.fallback, [{ code: 'snapshot-converted-bytes', path: 'legacy.cjs' }]);
});

test('editing the active selector falls back only in the checkout running it', (t) => {
  const { root, config, write, git, json } = fixture(t);
  write('src/git.js', 'export const value = 1;');
  write('app.test.js', "import './src/git.js';");
  inventory(config, 'app.test.js', 'other.test.js');
  git('add', '.');
  git('commit', '-qm', 'unrelated src directory');
  write('src/git.js', 'export const value = 2;');
  assert.deepEqual(json('--base', 'HEAD').selectedChecks.map(({ path }) => path), ['app.test.js']);

  const source = dirname(dirname(cli));
  for (const path of ['bin', 'src', 'package.json']) cpSync(join(source, path), join(root, path), { recursive: true });
  write('.gitignore', '/node_modules/\n');
  symlinkSync(join(source, 'node_modules'), join(root, 'node_modules'), 'junction');
  git('add', '.');
  git('commit', '-qm', 'copy of active selector');
  write('src/git.js', execFileSync('git', ['show', 'HEAD:src/git.js'], { cwd: root, encoding: 'utf8' }) + '\n// local edit\n');
  const result = JSON.parse(execFileSync(process.execPath,
    [join(root, 'bin/auspex.js'), '--root', root, '--base', 'HEAD', '--config', config, '--json'],
    { encoding: 'utf8' }));
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.fallback, [{ code: 'selector-implementation', path: 'src/git.js' }]);
  assert.deepEqual(result.selectedChecks.map(({ path }) => path), ['app.test.js', 'other.test.js']);
});

test('uses full suite when a nested active policy file already mapped to a check changes', (t) => {
  const { write, run, git } = fixture(t);
  const cfg = 'config/selection.json';
  write('app.test.js', "import cfg from './config/selection.json' with { type: 'json' }; void cfg;");
  const checks = [{ id: 'app', path: 'app.test.js' }, { id: 'other', path: 'other.test.js' }];
  write(cfg, JSON.stringify({ checks }));
  git('add', '.');
  git('commit', '-qm', 'nested inventory fixture');
  write(cfg, JSON.stringify({ checks, policy: {} }));
  const result = JSON.parse(run('--json', '--base', 'HEAD', '--config', cfg));
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.fallback, [{ code: 'selector-policy', path: cfg }]);
  assert.deepEqual(result.selectedChecks.map(({ id }) => id), ['app', 'other']);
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
