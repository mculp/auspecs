import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../src/suites/config.js';
import { failedFiles } from '../src/suites/junit.js';
import { proposeRules, recallFloor, score } from '../src/suites/learn.js';
import { matcher, ruleTargets } from '../src/suites/patterns.js';
import { rankTests } from '../src/suites/rank.js';

const cli = fileURLToPath(new URL('../bin/auspex.js', import.meta.url));
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
delete env.NODE_TEST_CONTEXT;
delete env.NODE_OPTIONS;

function repository(t, files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'auspecs-suites-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  function write(path, text) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof text === 'string' ? text : JSON.stringify(text));
  }
  function commit() {
    git('add', '-A');
    git('commit', '-qm', 'change');
  }
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Example');
  git('config', 'user.email', 'example@example.com');
  for (const [path, text] of Object.entries(files)) write(path, text);
  commit();
  function auspecs(...args) {
    const run = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env });
    return { status: run.status, out: run.stdout, err: run.stderr,
      get json() { return JSON.parse(run.stdout); } };
  }
  return { root, write, commit, git, auspecs };
}

const nodeConfig = { version: 1, base: 'HEAD', suites: [{ name: 'unit', runner: 'node', files: ['test/**/*.test.js'] }] };
const check = (body, imports = '') => `import test from 'node:test';import assert from 'node:assert/strict';${imports}\ntest('works', async () => {${body}});\n`;

function nodeRepository(t, extra = {}) {
  return repository(t, {
    'auspecs.json': nodeConfig,
    'package.json': { type: 'module' },
    'src/guns.js': 'export const damage = 5;\n',
    'src/doors.js': 'export const open = true;\n',
    'data/roads.txt': 'main street\n',
    'test/guns.test.js': check('assert.equal(damage, 5);', "import { damage } from '../src/guns.js';"),
    'test/doors.test.js': check('assert.ok(open);', "import { open } from '../src/doors.js';"),
    'test/roads.test.js': check("assert.match(readFileSync('data/' + 'roads' + '.txt', 'utf8'), /main/);", "import { readFileSync } from 'node:fs';"),
    ...extra,
  });
}

const planned = (repo, ...args) => {
  const [suite] = repo.auspecs('plan', '--json', ...args).json.suites;
  return suite.tests.map(({ path }) => path);
};

test('patterns match paths and carry captures into rule targets', () => {
  const match = matcher(['src/**/*.js', '*.{md,txt}', 'a/[id].js']);
  assert.deepEqual(['src/a.js', 'src/a/b.js', 'x.md', 'a/[id].js'].map(match), [true, true, true, true]);
  assert.deepEqual(['src/a.ts', 'docs/x.md', 'a/i.js'].map(match), [false, false, false]);
  const rule = { match: 'app/{path}.rb', run: ['spec/{path}_spec.rb', 'spec/requests/**'] };
  const specs = ['spec/controllers/users_controller_spec.rb', 'spec/models/user_spec.rb', 'spec/requests/a/b_spec.rb'];
  assert.deepEqual(ruleTargets(rule, 'app/controllers/users_controller.rb', specs), [specs[0], specs[2]]);
  assert.equal(ruleTargets(rule, 'lib/users.rb', specs), null);
});

test('the config rejects mistakes instead of ignoring them', () => {
  for (const [change, message] of [
    [{ version: 2 }, /version/],
    [{ extra: 1 }, /does not accept "extra"/],
    [{ rules: [{ match: 'a/*.rb', run: ['b/{name}.rb'] }] }, /does not capture/],
    [{ suites: [{ name: 'a', runner: 'cobol' }] }, /runner must be/],
    [{ suites: [{ name: 'a', files: ['x'], command: ['run'], all: ['run'] }] }, /needs one "\{files\}"/],
    [{ suites: [{ name: 'a', runner: 'rspec', fill: { percent: 101 } }] }, /percent/],
    [{ suites: [{ name: 'a', runner: 'node' }, { name: 'a', runner: 'node' }] }, /unique/],
  ]) assert.throws(() => parseConfig({ ...nodeConfig, ...change }), message);
});

test('a recorded suite runs only the tests that read a changed file', (t) => {
  const repo = nodeRepository(t);
  assert.equal(planned(repo).length, 3);
  const first = repo.auspecs('run', '--json');
  assert.equal(first.status, 0, first.err);
  assert.equal(first.json.ran.length, 3);
  assert.deepEqual(planned(repo), []);

  repo.write('src/guns.js', 'export const damage = 5; // tuned\n');
  assert.deepEqual(repo.auspecs('plan', '--json').json.suites[0].tests,
    [{ path: 'test/guns.test.js', reasons: [{ code: 'input-changed', paths: ['src/guns.js'] }] }]);
  repo.commit();
  assert.deepEqual(planned(repo), ['test/guns.test.js']);
  repo.write('data/roads.txt', 'main road\n');
  assert.deepEqual(planned(repo), ['test/guns.test.js', 'test/roads.test.js']);
  repo.write('notes.md', 'nothing reads this\n');
  assert.deepEqual(repo.auspecs('run', '--json').json.ran, ['test/guns.test.js', 'test/roads.test.js']);
  assert.deepEqual(planned(repo), []);

  repo.write('src/guns.js', 'export const damage = 5;\n');
  assert.deepEqual(planned(repo), [], 'an earlier pass for the same content still counts');
  repo.write('package.json', { type: 'module', imports: { '#x': './src/guns.js' } });
  assert.equal(planned(repo).length, 3);
});

test('a failure exits 1, stays selected and removes the earlier pass', (t) => {
  const repo = nodeRepository(t);
  assert.equal(repo.auspecs('run').status, 0);
  repo.write('src/guns.js', 'export const damage = 6;\n');
  const failed = repo.auspecs('run', '--json');
  assert.equal(failed.status, 1);
  assert.equal(failed.json.pass, false);
  assert.deepEqual(failed.json.suites[0].failed, ['test/guns.test.js']);
  assert.deepEqual(planned(repo), ['test/guns.test.js']);
});

test('tests that cannot be watched or that skip always run', (t) => {
  const repo = nodeRepository(t, {
    'test/git.test.js': check("execFileSync('git', ['--version']);", "import { execFileSync } from 'node:child_process';"),
    'test/skip.test.js': "import test from 'node:test';\ntest('later', { skip: true }, () => {});\n",
  });
  assert.equal(repo.auspecs('run').status, 0);
  const [suite] = repo.auspecs('plan', '--json').json.suites;
  assert.deepEqual(suite.tests, [
    { path: 'test/git.test.js', reasons: [{ code: 'unwatched', detail: 'starts git' }] },
    { path: 'test/skip.test.js', reasons: [{ code: 'unwatched', detail: 'skipped 1 test' }] },
  ]);
});

test('records cover directories, missing files, workers and child Node processes', (t) => {
  const repo = nodeRepository(t, {
    'tools/child.js': "import { readFileSync } from 'node:fs';\nreadFileSync('data/child.txt');\n",
    'tools/worker.js': "import { readFileSync } from 'node:fs';\nreadFileSync('data/worker.txt');\n",
    'data/child.txt': 'a', 'data/worker.txt': 'a', 'levels/one.txt': 'a',
    'test/child.test.js': check("execFileSync(process.execPath, ['tools/child.js']);", "import { execFileSync } from 'node:child_process';"),
    'test/worker.test.js': check("await once(new Worker('./tools/worker.js'), 'exit');", "import { once } from 'node:events';import { Worker } from 'node:worker_threads';"),
    'test/list.test.js': check("assert.ok((await readdir('levels')).length);", "import { readdir } from 'node:fs/promises';"),
    'test/absent.test.js': check("assert.equal(existsSync('override.json'), false);", "import { existsSync } from 'node:fs';"),
    'test/bare.test.js': check("execFileSync(process.execPath, ['tools/child.js'], { env: {} });", "import { execFileSync } from 'node:child_process';"),
  });
  const run = repo.auspecs('run');
  assert.equal(run.status, 0, run.out + run.err);
  assert.deepEqual(planned(repo), ['test/bare.test.js'], 'a child started without the recorder is not trusted');
  for (const [path, reader] of [['data/child.txt', 'child'], ['data/worker.txt', 'worker'], ['levels/two.txt', 'list'], ['override.json', 'absent']]) {
    repo.write(path, 'b');
    assert.ok(planned(repo).includes(`test/${reader}.test.js`), path);
  }
});

test('deleting and renaming a file selects its readers', (t) => {
  const repo = nodeRepository(t);
  assert.equal(repo.auspecs('run').status, 0);
  renameSync(join(repo.root, 'src/doors.js'), join(repo.root, 'src/gates.js'));
  assert.deepEqual(planned(repo), ['test/doors.test.js']);
});

test('a test file that crashes fails the run', (t) => {
  const repo = nodeRepository(t, { 'test/crash.test.js': 'process.exit(3);\n' });
  const run = repo.auspecs('run', '--json');
  assert.equal(run.status, 1, run.err);
  assert.deepEqual(run.json.suites[0].failed, ['test/crash.test.js']);
});

test('a file without tests still counts as run', (t) => {
  const repo = nodeRepository(t, { 'test/helper.test.js': "import '../src/doors.js';\n" });
  assert.equal(repo.auspecs('run').status, 0);
  assert.deepEqual(planned(repo), []);
});

test('worktrees share records', (t) => {
  const repo = nodeRepository(t);
  assert.equal(repo.auspecs('run').status, 0);
  const other = join(repo.root, '..', `${repo.root.split('/').at(-1)}-two`);
  t.after(() => rmSync(other, { recursive: true, force: true }));
  repo.git('worktree', 'add', '-q', '--detach', other);
  assert.deepEqual(planned(repo, '--root', other), []);
});

// A stand-in for any other framework: it fails a file whose text says so, and writes a JUnit report.
const fakeRunner = `
const fs = require('fs');
const all = fs.readdirSync('spec').map((name) => 'spec/' + name).sort();
const files = process.argv.length > 2 ? process.argv.slice(2) : all;
const bad = files.filter((file) => fs.readFileSync(file, 'utf8').includes('needs:') &&
  fs.readFileSync('app/' + fs.readFileSync(file, 'utf8').split('needs:')[1].trim(), 'utf8').includes('broken'));
fs.writeFileSync('ran.txt', files.join(' '));
fs.writeFileSync('report.xml', '<testsuites>' + files.map((file) => '<testsuite name="x"><testcase name="y" file="./' + file + '">' +
  (bad.includes(file) ? '<failure message="a &gt; b">no</failure>' : '') + '</testcase></testsuite>').join('') + '</testsuites>');
process.exit(bad.length ? 1 : 0);
`;
const otherConfig = (suite = {}, extra = {}) => ({ version: 1, base: 'HEAD', ignore: ['*.md'],
  rules: [{ match: 'app/{name}.rb', run: ['spec/{name}_spec.rb'] }],
  suites: [{ name: 'spec', files: ['spec/*_spec.rb'], command: ['node', 'runner.cjs', '{files}'], all: ['node', 'runner.cjs'],
    results: 'report.xml', fill: { percent: 0 }, ...suite }], ...extra });

function otherRepository(t, config = otherConfig()) {
  return repository(t, {
    '.gitignore': 'report.xml\nran.txt\n', 'auspecs.json': config, 'runner.cjs': fakeRunner,
    'app/user.rb': 'ok', 'app/order.rb': 'ok', 'app/mailer.rb': 'ok',
    'spec/user_spec.rb': 'x', 'spec/order_spec.rb': 'needs: user.rb', 'spec/mailer_spec.rb': 'x', 'spec/login_spec.rb': 'x',
  });
}

test('other runners select by rule, and run everything when unsure', (t) => {
  const repo = otherRepository(t);
  repo.write('app/user.rb', 'ok 2');
  repo.write('readme.md', 'ignored');
  assert.deepEqual(planned(repo), ['spec/user_spec.rb']);
  assert.equal(repo.auspecs('run').status, 0);
  assert.equal(readFileSync(join(repo.root, 'ran.txt'), 'utf8'), 'spec/user_spec.rb');
  repo.write('config/routes.rb', 'new');
  const [suite] = repo.auspecs('plan', '--json').json.suites;
  assert.equal(suite.mode, 'full');
  assert.deepEqual(suite.full, [{ code: 'unmapped-change', path: 'config/routes.rb' }]);
});

test('without a fill the owner has not accepted estimates, so everything runs', (t) => {
  const repo = otherRepository(t, otherConfig({ fill: undefined }));
  repo.write('app/user.rb', 'ok 2');
  assert.deepEqual(repo.auspecs('plan', '--json').json.suites[0].full, [{ code: 'no-fill-set' }]);
});

test('predictions add tests, are asked once per change, and fail safe', (t) => {
  const predictor = (body) => `const fs = require('fs');const q = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync('.git/asked', 'x');${body}`;
  const repo = otherRepository(t, otherConfig({}, { predict: { command: ['node', 'predict.cjs'] } }));
  repo.write('predict.cjs', predictor("console.log(JSON.stringify({tests:[{path:'spec/login_spec.rb',reason:'signs in'},{path:'spec/imaginary_spec.rb'}]}));"));
  repo.commit();
  repo.write('app/user.rb', 'ok 2');
  const plan = repo.auspecs('plan', '--json');
  assert.equal(plan.status, 0, plan.err);
  const first = plan.json;
  assert.deepEqual(first.suites[0].tests.map(({ path, reasons }) => [path, reasons[0].code]),
    [['spec/login_spec.rb', 'predicted'], ['spec/user_spec.rb', 'rule']]);
  assert.equal(repo.auspecs('plan', '--json').json.fingerprint, first.fingerprint);
  assert.equal(readFileSync(join(repo.root, '.git/asked'), 'utf8'), 'x');

  repo.write('predict.cjs', predictor('process.exit(1);'));
  repo.commit();
  repo.write('app/user.rb', 'ok 3');
  const [suite] = repo.auspecs('plan', '--json').json.suites;
  assert.deepEqual([suite.mode, suite.full[0].code], ['full', 'prediction-failed']);
});

test('the fill ranks past failures on the same files first', () => {
  const history = [{ changes: ['app/user.rb'], suites: { spec: { failed: ['spec/order_spec.rb'] } } },
    { changes: ['app/x.rb'], suites: { spec: { failed: [] } } }];
  const ranked = rankTests({ tests: ['spec/a_spec.rb', 'spec/order_spec.rb', 'spec/user_login_spec.rb'],
    changes: ['app/user.rb'], history, suite: 'spec' });
  assert.deepEqual(ranked.map(({ path, score: value }) => [path, value]),
    [['spec/order_spec.rb', 5], ['spec/user_login_spec.rb', 0.5], ['spec/a_spec.rb', 0]]);
});

test('a shadow run finds a miss, and learning from it closes the gap', (t) => {
  const repo = otherRepository(t);
  repo.write('app/user.rb', 'broken');
  assert.deepEqual(planned(repo), ['spec/user_spec.rb']);
  assert.equal(repo.auspecs('run').status, 0, 'the subset misses the failure');
  const shadow = repo.auspecs('run', '--shadow', '--json');
  assert.equal(shadow.status, 1);
  assert.deepEqual(shadow.json.suites[0].missed, ['spec/order_spec.rb']);
  assert.match(repo.auspecs('score').out, /caught 0 of 1 failing runs/);
  assert.equal(repo.auspecs('learn', '--write').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(repo.root, 'auspecs.json'), 'utf8')).rules.at(-1).run, ['spec/order_spec.rb']);
  repo.commit();
  repo.write('app/user.rb', 'broken again');
  assert.deepEqual(planned(repo), ['spec/order_spec.rb', 'spec/user_spec.rb']);
  assert.equal(repo.auspecs('run').status, 1);
  assert.match(repo.auspecs('learn').out, /No new rules/);
});

test('learn --pr proposes the rule from the base branch and leaves the checkout alone', (t) => {
  const repo = otherRepository(t, otherConfig({}, { base: 'origin/main' }));
  const origin = `${repo.root}-origin.git`;
  const bin = `${repo.root}-bin`;
  t.after(() => [origin, bin].forEach((path) => rmSync(path, { recursive: true, force: true })));
  execFileSync('git', ['clone', '-q', '--bare', repo.root, origin], { env });
  repo.git('remote', 'add', 'origin', origin);
  repo.git('fetch', '-q', 'origin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho https://example.com/pull/1\n');
  chmodSync(join(bin, 'gh'), 0o755);
  repo.write('app/user.rb', 'broken');
  assert.match(repo.auspecs('miss', 'spec/order_spec.rb').out, /Recorded: spec\/order_spec\.rb/);
  const before = repo.git('status', '--porcelain');
  const run = spawnSync(process.execPath, [cli, 'learn', '--pr'], { cwd: repo.root, encoding: 'utf8',
    env: { ...env, PATH: `${bin}:${env.PATH}` } });
  assert.match(run.stdout, /https:\/\/example\.com\/pull\/1/, run.stderr);
  assert.equal(repo.git('status', '--porcelain'), before);
  const [branch] = repo.git('ls-remote', '--heads', 'origin').split('\n').filter((line) => line.includes('auspecs/missed-'));
  repo.git('fetch', '-q', 'origin', branch.split('refs/heads/')[1]);
  assert.deepEqual(JSON.parse(repo.git('show', 'FETCH_HEAD:auspecs.json')).rules.at(-1).match, 'app/user.rb');
  const again = spawnSync(process.execPath, [cli, 'learn', '--pr'], { cwd: repo.root, encoding: 'utf8', env });
  assert.match(again.stdout, /already proposed/, again.stderr);
});

test('a runner that cannot start is not green', (t) => {
  const repo = otherRepository(t, otherConfig({ command: ['missing-runner', '{files}'], all: ['missing-runner'] }));
  repo.write('app/user.rb', 'ok 2');
  const run = repo.auspecs('run', '--json');
  assert.equal(run.status, 2);
  assert.deepEqual([run.json.pass, run.json.verified], [false, false]);
  assert.equal(repo.auspecs('run', '--nonsense').status, 2);
});

test('JUnit failures map to files, or to nothing when unclear', () => {
  const tests = ['src/a.test.ts', 'src/b.test.ts', 'web/a.test.ts'];
  const report = (attrs) => `<testsuites><testsuite name="src/b.test.ts"><testcase name="1 > 2" ${attrs}><failure/></testcase></testsuite></testsuites>`;
  assert.deepEqual(failedFiles(report(''), tests, '/repo'), ['src/b.test.ts']);
  assert.deepEqual(failedFiles(report('file="/repo/web/a.test.ts"'), tests, '/repo'), ['web/a.test.ts']);
  assert.equal(failedFiles('<testsuite name="a.test.ts"><testcase><error/></testcase></testsuite>', tests, '/repo'), null);
  assert.deepEqual(failedFiles('<testsuite name="x"><testcase file="src/a.test.ts"/><testcase file="src/b.test.ts"><error/></testcase></testsuite>', tests, '/repo'), ['src/b.test.ts']);
});

test('recall is only called proven when enough failures were seen', () => {
  assert.ok(recallFloor(299, 299) >= 0.99 && recallFloor(298, 298) < 0.99);
  assert.ok(recallFloor(99, 100) < 0.96);
  const entry = (missed) => ({ mode: 'shadow', suites: { spec: { total: 10, planned: 2, failed: ['a'], missed, flaky: [] } } });
  const [suite] = score([entry([]), entry(['a'])]);
  assert.deepEqual([suite.recall, suite.testsRun, suite.proven], [0.5, 0.2, false]);
});

test('a miss with nothing to blame is reported, not hidden', () => {
  const config = parseConfig(otherConfig());
  const { rules, unexplained } = proposeRules(config, [{ at: '2026-01-02T00:00:00Z', changes: ['notes.md'],
    suites: { spec: { missed: ['spec/user_spec.rb'] } } }]);
  assert.deepEqual([rules, unexplained.length], [[], 1]);
});
