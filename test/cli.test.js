import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readChangeSet, withPredecessorSnapshot } from '../src/git.js';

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

test('the inventory reparses a module whose bytes changed after the scoped pass', (t) => {
  const { root, config } = fixture(t);
  const runner = join(dirname(config), 'inspect.mjs');
  const graphUrl = new URL('../src/node-graph.js', import.meta.url).href;
  writeFileSync(runner, `
    import { writeFileSync, realpathSync } from 'node:fs';
    import { nodeImportGraph } from ${JSON.stringify(graphUrl)};
    const root = realpathSync(process.cwd());
    const syntaxCache = new Map();
    const options = { root, syntaxCache, checks: [{ path: 'other.test.js' }],
      files: new Set(['other.test.js', 'lib.js', 'package.json']) };
    writeFileSync('other.test.js', "const file = './lib.js'; void file;".padEnd(64));
    const first = await nodeImportGraph({ ...options, rememberSyntax: true });
    writeFileSync('other.test.js', "const file = './lib.js'; await import(file);".padEnd(64));
    const second = await nodeImportGraph(options);
    console.log(JSON.stringify({ first: first.issues, second: second.issues }));
  `);
  const { first, second } = JSON.parse(execFileSync(process.execPath, [runner], { cwd: root, encoding: 'utf8' }));
  assert.deepEqual(first, []);
  assert.ok(second.some(({ code, path }) => code === 'computed-import' && path === 'other.test.js'));
});

function ciFixture(t) {
  const repo = fixture(t);
  const { config, git, write, json } = repo;
  const parent = git('rev-parse', 'HEAD');
  write('legacy.cjs', 'module.exports = 2;');
  git('commit', '-qam', 'change covered by the predecessor');
  const before = git('rev-parse', 'HEAD');
  write('lib.js', 'export const x = 2;');
  git('commit', '-qam', 'first commit in the push');
  write('lazy.js', 'export default 2;');
  git('commit', '-qam', 'second commit in the push');
  const head = git('rev-parse', 'HEAD');
  const dir = dirname(config);
  const eventPath = join(dir, 'event.json');
  const contextPath = join(dir, 'context.json');
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const event = { name: 'push', before, head, forced: false, created: false };
  const context = {
    policy: 'a'.repeat(64),
    configSha256: hash(readFileSync(config)),
    predecessor: { sha: before, policy: 'a'.repeat(64), conclusion: 'success', approved: true },
  };
  function save() {
    const bytes = JSON.stringify(event);
    writeFileSync(eventPath, bytes);
    writeFileSync(contextPath, JSON.stringify({ ...context, eventSha256: hash(bytes) }));
  }
  const plan = (...args) => json('--ci-event', eventPath, '--ci-context', contextPath, ...args);
  return { ...repo, parent, before, head, event, context, eventPath, contextPath, save, plan };
}

test('CI push selects the full before..head span and excludes earlier changes', (t) => {
  const repo = ciFixture(t);
  repo.save();
  const plan = repo.plan();
  assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
  assert.equal(plan.refs.mode, 'ci-push');
  assert.equal(plan.refs.mergeBase, repo.before);
  assert.equal(plan.refs.head, repo.head);
  assert.equal(plan.refs.policy, repo.context.policy);
  assert.deepEqual(plan.selectedChecks.map(({ id }) => id), ['app', 'smoke']);
  assert.deepEqual(plan.selectedChecks[0].reasons.map(({ path }) => path), ['lazy.js', 'lib.js']);
  assert.deepEqual(repo.plan(), plan);
});

test('CI pull request uses the unique merge base, excluding target-only changes', (t) => {
  const repo = ciFixture(t);
  repo.git('checkout', '--quiet', '--detach', repo.before);
  repo.write('other.test.js', 'export const targetOnly = true;');
  repo.git('commit', '-qam', 'target-only change');
  const target = repo.git('rev-parse', 'HEAD');
  repo.git('checkout', '--quiet', '--detach', repo.head);
  Object.assign(repo.event, { name: 'pull_request', base: target });
  delete repo.event.before;
  delete repo.event.created;
  repo.save();
  const plan = repo.plan();
  assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
  assert.equal(plan.refs.mode, 'ci-pull_request');
  assert.equal(plan.refs.base, target);
  assert.equal(plan.refs.mergeBase, repo.before);
  assert.deepEqual(plan.selectedChecks.map(({ id }) => id), ['app', 'smoke']);
  repo.context.predecessor.sha = target;
  repo.save();
  assertCIFallback(repo.plan(), 'ci-predecessor-sha-mismatch');
});

function assertCIFallback(plan, reason) {
  assert.equal(plan.mode, 'full');
  assert.equal(plan.selectedChecks.length, plan.totalChecks);
  assert.ok(plan.fallback.some(({ code }) => code === reason), JSON.stringify(plan.fallback));
}

for (const [label, change, reason] of [
  ['a force push even with valid ancestry', ({ event }) => { event.forced = true; }, 'ci-force-push'],
  ['a new branch', ({ event }) => { event.created = true; }, 'ci-new-branch'],
  ['an all-zero before SHA', ({ event }) => { event.before = '0'.repeat(40); }, 'ci-new-branch'],
  ['manual dispatch', ({ event }) => { event.name = 'workflow_dispatch'; }, 'ci-manual-dispatch'],
  ['an unknown event', ({ event }) => { event.name = 'custom'; }, 'ci-event-unsupported'],
  ['an unknown forced flag', ({ event }) => { delete event.forced; }, 'ci-event-unverified'],
  ['a revision expression in an event', ({ event }) => { event.before = '--help'; }, 'ci-event-unverified'],
  ['a non-string SHA', ({ event }) => { event.before = { toString: null }; }, 'ci-event-unverified'],
  ['a missing commit', ({ event }) => { event.before = '3'.repeat(40); }, 'ci-history-unverified'],
  ['a tag object in place of a commit', ({ event, git, before }) => {
    git('tag', '-a', '-m', 'test tag', 'before', before);
    event.before = git('rev-parse', 'before');
  }, 'ci-history-unverified'],
  ['a nonancestor push even when marked nonforced', ({ event, git, before }) => {
    event.before = git('commit-tree', 'HEAD^{tree}', '-m', 'sibling', '-p', before);
  }, 'ci-ancestry-unverified'],
  ['an unrelated pull request history', ({ event, git }) => {
    event.name = 'pull_request';
    event.base = git('commit-tree', 'HEAD^{tree}', '-m', 'orphan');
  }, 'ci-ancestry-unverified'],
  ['multiple pull request merge bases', ({ event, context, git, parent, before, head }) => {
    const sibling = git('commit-tree', 'HEAD^{tree}', '-m', 'sibling', '-p', parent);
    event.name = 'pull_request';
    event.base = git('commit-tree', 'HEAD^{tree}', '-m', 'target merge', '-p', sibling, '-p', before);
    event.head = git('commit-tree', 'HEAD^{tree}', '-m', 'head merge', '-p', head, '-p', sibling);
    git('checkout', '--quiet', '--detach', event.head);
    context.predecessor.sha = sibling;
  }, 'ci-ancestry-unverified'],
  ['a failed predecessor', ({ context }) => { context.predecessor.conclusion = 'failure'; }, 'ci-predecessor-not-green'],
  ['a cancelled predecessor', ({ context }) => { context.predecessor.conclusion = 'cancelled'; }, 'ci-predecessor-not-green'],
  ['an unknown predecessor conclusion', ({ context }) => { delete context.predecessor.conclusion; }, 'ci-predecessor-not-green'],
  ['a skipped predecessor', ({ context }) => { context.predecessor.conclusion = 'skipped'; }, 'ci-predecessor-not-green'],
  ['a missing predecessor', ({ context }) => { delete context.predecessor; }, 'ci-predecessor-unverified'],
  ['an unapproved predecessor', ({ context }) => { context.predecessor.approved = false; }, 'ci-predecessor-unapproved'],
  ['a different predecessor policy', ({ context }) => { context.predecessor.policy = 'b'.repeat(64); }, 'ci-predecessor-policy-mismatch'],
  ['a different predecessor commit', ({ context, parent }) => { context.predecessor.sha = parent; }, 'ci-predecessor-sha-mismatch'],
  ['a different config digest', ({ context }) => { context.configSha256 = 'a'.repeat(64); }, 'ci-policy-config-mismatch'],
  ['a different checkout', ({ git, before }) => git('checkout', '--quiet', '--detach', before), 'snapshot-not-checked-out'],
  ['a dirty checkout', ({ write }) => write('lib.js', 'export const x = 3;'), 'snapshot-worktree-dirty'],
  ['a missing historical parent behind the range', ({ git, root, parent }) => {
    git('commit-graph', 'write', '--reachable');
    rmSync(join(root, git('rev-parse', '--git-path', 'objects'), parent.slice(0, 2), parent.slice(2)));
  }, 'ci-history-unverified'],
]) {
  test(`CI falls back for ${label}`, (t) => {
    const repo = ciFixture(t);
    change(repo);
    repo.save();
    assertCIFallback(repo.plan(), reason);
  });
}

test('CI falls back on missing, malformed, tampered, or checkout-controlled evidence', (t) => {
  const repo = ciFixture(t);
  assertCIFallback(repo.plan(), 'ci-context-unverified');
  repo.save();
  assertCIFallback(repo.json('--ci-context', repo.contextPath), 'ci-event-unverified');
  assertCIFallback(repo.json('--ci-event', repo.eventPath), 'ci-context-unverified');
  writeFileSync(repo.eventPath, JSON.stringify({ ...repo.event, head: repo.before }));
  assertCIFallback(repo.plan(), 'ci-event-unverified');
  writeFileSync(repo.contextPath, '{');
  assertCIFallback(repo.plan(), 'ci-context-unverified');
  repo.save();
  const inCheckout = join(repo.root, 'context.json');
  symlinkSync(repo.contextPath, inCheckout);
  assertCIFallback(repo.json('--ci-event', repo.eventPath, '--ci-context', inCheckout), 'ci-context-in-checkout');
});

test('CI falls back for shallow history even when both endpoints are available', (t) => {
  const repo = ciFixture(t);
  const shallow = join(dirname(repo.config), 'shallow');
  repo.save();
  repo.git('clone', '--quiet', '--depth=3', pathToFileURL(repo.root).href, shallow);
  const plan = repo.plan('--root', shallow);
  assertCIFallback(plan, 'shallow-history');
});

test('CI keeps promisor objects offline while local and pinned plans honor Git settings', (t) => {
  const { root, config, git, before, head, eventPath, contextPath, save } = ciFixture(t);
  git('config', 'uploadpack.allowFilter', 'true');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  save();
  const environment = { ...process.env, GIT_ALLOW_PROTOCOL: 'file' };
  delete environment.GIT_NO_LAZY_FETCH;
  const dir = dirname(config);
  for (const [lane, flags, gitEnvironment, selected] of [
    ['worktree', ['--base', before], {}, true],
    ['pinned', ['--base', before, '--at', head], {}, true],
    ['caller-offline', ['--base', before, '--at', head], { GIT_ALLOW_PROTOCOL: '' }, false],
    ['ci', ['--ci-event', eventPath, '--ci-context', contextPath], { GIT_NO_LAZY_FETCH: '0' }, false],
  ]) {
    const clone = join(dir, lane);
    execFileSync('git', ['clone', '--quiet', '--no-checkout', '--filter=tree:0', pathToFileURL(root).href, clone],
      { env: environment });
    execFileSync('git', ['-C', clone, 'checkout', '--quiet', '--detach', head], { env: environment });
    const hasBaseTree = () => spawnSync('git', ['-C', clone, 'cat-file', '-e', `${before}^{tree}`], {
      env: { ...environment, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
    }).status === 0;
    assert.equal(hasBaseTree(), false, `${lane} needs a promised base tree`);
    const packDir = join(clone, '.git', 'objects', 'pack');
    const packsBefore = readdirSync(packDir).sort();
    const trace = join(dir, `${lane}.trace`);
    const env = { ...environment, GIT_TRACE_PACKET: trace, ...gitEnvironment };
    const plan = JSON.parse(execFileSync(process.execPath,
      [cli, '--json', '--root', clone, '--config', config, ...flags], { env, encoding: 'utf8' }));
    assert.equal(hasBaseTree(), selected, lane);
    if (selected) {
      assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
      assert.deepEqual(plan.selectedChecks.map(({ id }) => id), ['app', 'smoke']);
    } else {
      assertCIFallback(plan, 'incomplete-diff');
      assert.deepEqual(readdirSync(packDir).sort(), packsBefore, lane);
      assert.equal(statSync(trace, { throwIfNoEntry: false })?.size ?? 0, 0, lane);
    }
  }
});

function scopedFixture(t) {
  const repo = fixture(t);
  const { config, git, write } = repo;
  write('other.test.js', "const modulePath = './lazy.js'; await import(modulePath);");
  write('smoke.test.js', 'const globalObject = globalThis; if (!globalObject.Object) throw new Error("Missing Object.");');
  write('assets/value.json', '1');
  write('reader with space.test.js', `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import { readFileSync as read } from 'node:fs';
    test('value', () => assert.equal(JSON.parse(read(new URL('./assets/value.json', import.meta.url))), 2));
  `);
  git('add', '.');
  git('commit', '-qm', 'audit inputs');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const selection = JSON.parse(readFileSync(config, 'utf8'));
  const reader = 'reader with space.test.js';
  selection.checks.push({ id: 'reader', path: reader });
  selection.policy.readRules = [{ glob: 'assets/value.json', readers: [reader] }];
  selection.scope = {
    version: 1,
    auditedAt: git('rev-parse', 'HEAD'),
    paths: [
      { path: 'lib.js', checks: ['app.test.js'] },
      { path: 'assets/value.json', checks: [reader] },
    ],
  };
  const save = () => writeFileSync(config, JSON.stringify(selection));
  save();
  return { ...repo, selection, save, reader };
}

function scopedCIFixture(t, configure = () => {}) {
  const repo = fixture(t);
  const { root, config, git, write, json } = repo;
  const alphaSource = 'export const x = 1;\n';
  write('beta.js', 'export const beta = 1;\n');
  write('other.test.js', "import assert from 'node:assert/strict';\nimport { beta } from './beta.js';\nassert.ok(beta > 0);\n");
  write('assets/blue.json', '20');
  configure(repo);
  git('add', '.');
  git('commit', '-qm', 'audit inputs');
  const audit = git('rev-parse', 'HEAD');
  const selection = JSON.parse(readFileSync(config, 'utf8'));
  selection.policy = {};
  selection.scope = { version: 1, auditedAt: audit, paths: [
    { path: 'lib.js', checks: ['app.test.js'] },
    { path: 'app.test.js', checks: ['app.test.js'] },
    { path: 'beta.js', checks: ['other.test.js'] },
  ] };
  write('auspex.json', JSON.stringify(selection));
  git('add', 'auspex.json');
  git('commit', '-qm', 'introduce the audit config');
  const intro = git('rev-parse', 'HEAD');
  const eventPath = join(dirname(config), 'event.json');
  const contextPath = join(dirname(config), 'context.json');
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const policy = 'a'.repeat(64);
  function plan(base, { target, approval = {} } = {}) {
    const head = git('rev-parse', 'HEAD');
    const event = target ? { name: 'pull_request', base: target, head, forced: false }
      : { name: 'push', before: base, head, forced: false, created: false };
    const eventBytes = JSON.stringify(event);
    writeFileSync(eventPath, eventBytes);
    writeFileSync(contextPath, JSON.stringify({
      policy, eventSha256: hash(eventBytes), configSha256: hash(readFileSync(join(root, 'auspex.json'))),
      predecessor: { sha: base, policy, conclusion: 'success', approved: true, ...approval },
    }));
    return json('--config', 'auspex.json', '--ci-event', eventPath, '--ci-context', contextPath);
  }
  function advance(path, content) {
    write(path, content);
    git('add', '.');
    git('commit', '-qm', `change ${path}`);
    return git('rev-parse', 'HEAD');
  }
  return { ...repo, audit, intro, plan, advance, alphaSource };
}

function assertSeededLinkedFailure(repo, reader, code, later) {
  const predecessor = later ? repo.advance('lib.js', 'export const x = 2;') : repo.intro;
  const stockBefore = runNodeTests(repo.root);
  assert.equal(stockBefore.status, 0, stockBefore.stdout);
  assert.match(stockBefore.stdout, /^# pass 5$/m);
  assert.match(stockBefore.stdout, /^# skipped 0$/m);
  repo.advance('beta.js', 'export const beta = 2;');
  assert.equal(repo.git('status', '--porcelain'), '');
  const plan = repo.plan(predecessor);
  assertCIFallback(plan, code);
  assert.equal(plan.refs.mergeBase, predecessor);
  assert.ok(plan.selectedChecks.some(({ path }) => path === reader));
  for (const paths of [undefined, plan.selectedChecks.map(({ path }) => path)]) {
    const stock = runNodeTests(repo.root, paths);
    assert.equal(stock.status, 1, stock.stdout);
    assert.deepEqual([...stock.stdout.matchAll(/^not ok \d+ - (.+)$/gm)].map(([, path]) => path), [reader]);
    assert.match(stock.stdout, /^# pass 4$/m);
    assert.match(stock.stdout, /^# fail 1$/m);
    assert.match(stock.stdout, /^# skipped 0$/m);
  }
  return plan;
}

test('CI proves both cumulative scopes and keeps the genuine second-push selection', (t) => {
  const repo = scopedCIFixture(t);
  assert.equal(runNodeTests(repo.root).status, 0);
  const first = repo.advance('lib.js', 'export const x = 2;');
  assert.deepEqual(repo.plan(repo.intro).selectedChecks.map(({ id }) => id), ['app', 'smoke']);
  assert.equal(runNodeTests(repo.root).status, 0);
  const head = repo.advance('beta.js', 'export const beta = -1;');
  const plan = repo.plan(first);
  assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
  assert.equal(plan.refs.head, head);
  assert.equal(plan.refs.mergeBase, first);
  assert.deepEqual(plan.selectedChecks.map(({ id }) => id), ['other', 'smoke']);
  assert.deepEqual(repo.plan(first), plan);
  const selected = runNodeTests(repo.root, plan.selectedChecks.map(({ path }) => path));
  assert.equal(selected.status, 1);
  assert.match(selected.stdout, /not ok \d+ - other\.test\.js/);
  const stock = runNodeTests(repo.root);
  assert.equal(stock.status, 1);
  assert.match(stock.stdout, /not ok \d+ - other\.test\.js/);

  assertCIFallback(repo.plan(first, { approval: { approved: false } }), 'ci-predecessor-unapproved');
  assertCIFallback(repo.plan(first, { approval: { policy: 'b'.repeat(64) } }), 'ci-predecessor-policy-mismatch');
  assertCIFallback(repo.plan(first, { approval: { sha: repo.intro } }), 'ci-predecessor-sha-mismatch');
  assertCIFallback(repo.plan(first, { approval: { conclusion: 'failure' } }), 'ci-predecessor-not-green');
  assertCIFallback(repo.json('--config', 'auspex.json', '--base', first, '--at', head), 'scope-audit-drift');
});

for (const storage of ['loose', 'packed', 'multi-pack index', 'split commit graph']) {
  test(`CI preserves scoped selection in a local clone with shared ${storage} storage`, (t) => {
    const repo = scopedCIFixture(t);
    const first = repo.advance('lib.js', 'export const x = 2;');
    const before = runNodeTests(repo.root);
    assert.equal(before.status, 0, before.stdout);
    assert.match(before.stdout, /^# pass 4$/m);
    assert.match(before.stdout, /^# skipped 0$/m);
    if (storage === 'multi-pack index') repo.git('gc', '--quiet');
    if (storage === 'split commit graph') repo.git('commit-graph', 'write', '--reachable', '--split=no-merge');
    const head = repo.advance('beta.js', 'export const beta = 2;');
    const ordinary = repo.plan(first);
    assert.equal(ordinary.mode, 'selected');
    assert.deepEqual(ordinary.selectedChecks.map(({ id }) => id), ['other', 'smoke']);
    const objectDir = '.git/objects';
    const indexes = [];
    if (storage === 'packed') repo.git('gc', '--quiet');
    if (storage === 'multi-pack index') {
      repo.git('repack', '--quiet');
      assert.equal(readdirSync(join(repo.root, objectDir, 'pack')).filter((path) => path.endsWith('.pack')).length, 2);
      repo.git('multi-pack-index', 'write');
      repo.git('multi-pack-index', 'verify');
      indexes.push('pack/multi-pack-index');
    }
    if (storage === 'split commit graph') {
      repo.git('commit-graph', 'write', '--reachable', '--split=no-merge');
      repo.git('commit-graph', 'verify');
      const graphs = 'info/commit-graphs';
      const shards = readFileSync(join(repo.root, objectDir, graphs, 'commit-graph-chain'), 'utf8').trim().split('\n');
      assert.equal(shards.length, 2);
      indexes.push(`${graphs}/commit-graph-chain`, ...shards.map((shard) => `${graphs}/graph-${shard}.graph`));
    }

    const directory = dirname(repo.root);
    const shared = join(directory, 'shared');
    const copied = join(directory, 'copied');
    repo.git('clone', '--quiet', '--local', repo.root, shared);
    repo.git('clone', '--quiet', '--local', '--no-hardlinks', repo.root, copied);
    const object = storage === 'packed' || storage === 'multi-pack index'
      ? `pack/${readdirSync(join(shared, objectDir, 'pack')).find((path) => path.endsWith('.pack'))}`
      : `${head.slice(0, 2)}/${head.slice(2)}`;
    const sharedObject = join(shared, objectDir, object);
    for (const path of [object, ...indexes]) {
      const source = statSync(join(repo.root, objectDir, path), { bigint: true });
      const linked = statSync(join(shared, objectDir, path), { bigint: true });
      assert.equal(linked.ino, source.ino);
      assert.ok(linked.nlink > 1n);
      assert.equal(statSync(join(copied, objectDir, path)).nlink, 1);
    }
    const args = ['--config', 'auspex.json', '--ci-event', join(directory, 'event.json'),
      '--ci-context', join(directory, 'context.json')];
    assert.deepEqual(repo.json('--root', shared, ...args), ordinary);
    assert.deepEqual(repo.json('--root', copied, ...args), ordinary);

    if (indexes.length) {
      const metadata = `${objectDir}/${indexes[0]}`;
      const backup = `${metadata}.backup`;
      linkSync(join(shared, metadata), join(shared, backup));
      const extra = repo.json('--root', shared, ...args);
      assertCIFallback(extra, 'scope-hard-link-unverified');
      assert.deepEqual(extra.fallback, [{ code: 'scope-hard-link-unverified', path: backup }]);
    }

    if (storage === 'loose') {
      const ignored = 'ignored.txt';
      linkSync(sharedObject, join(shared, ignored));
      const aliased = repo.json('--root', shared, ...args);
      assertCIFallback(aliased, 'scope-hard-link-unverified');
      assert.deepEqual(aliased.fallback, [{ code: 'scope-hard-link-unverified', path: ignored }]);
      rmSync(join(shared, ignored));

      const otherPath = `${objectDir}/extra-input`;
      linkSync(sharedObject, join(shared, otherPath));
      const extra = repo.json('--root', shared, ...args);
      assertCIFallback(extra, 'scope-hard-link-unverified');
      assert.deepEqual(extra.fallback, [{ code: 'scope-hard-link-unverified', path: otherPath }]);
      rmSync(join(shared, otherPath));

      const lookalike = `${objectDir}/11/${'1'.repeat(38)}`;
      mkdirSync(dirname(join(shared, lookalike)), { recursive: true });
      symlinkSync('../../../missing-object', join(shared, lookalike));
      const symlink = repo.json('--root', shared, ...args);
      assertCIFallback(symlink, 'scope-link-unverified');
      assert.deepEqual(symlink.fallback, [{ code: 'scope-link-unverified', path: lookalike }]);
      rmSync(join(shared, lookalike));

      const redirected = JSON.parse(execFileSync(process.execPath, [cli, '--json', '--root', shared, ...args], {
        encoding: 'utf8', env: { ...process.env, GIT_OBJECT_DIRECTORY: join(repo.root, objectDir) },
      }));
      assertCIFallback(redirected, 'scope-hard-link-unverified');
      assert.ok(redirected.fallback.some(({ path }) => path === `${objectDir}/${object}`));

      const worktree = join(directory, 'worktree');
      repo.git('worktree', 'add', '--quiet', '--detach', worktree, head);
      assert.ok(statSync(join(worktree, '.git')).isFile());
      assert.deepEqual(repo.json('--root', worktree, ...args), ordinary);
      linkSync(sharedObject, join(worktree, ignored));
      const linkedWorktree = repo.json('--root', worktree, ...args);
      assertCIFallback(linkedWorktree, 'scope-hard-link-unverified');
      assert.deepEqual(linkedWorktree.fallback, [{ code: 'scope-hard-link-unverified', path: ignored }]);
    }
  });
}

test('CI preserves an unrelated unchanged link to a regular predecessor file', async (t) => {
  const linkPath = 'links/asset-link';
  const linkText = '../assets/blue.json';
  const repo = scopedCIFixture(t, ({ root, config }) => {
    mkdirSync(join(root, 'links'));
    symlinkSync(linkText, join(root, linkPath));
    rmSync(join(root, 'legacy.cjs'));
    rmSync(join(root, 'legacy.test.cjs'));
    const inventory = JSON.parse(readFileSync(config, 'utf8'));
    inventory.checks = inventory.checks.filter(({ id }) => id !== 'legacy');
    writeFileSync(config, JSON.stringify(inventory));
  });
  const first = repo.advance('lib.js', 'export const x = 2;');
  assert.equal(runNodeTests(repo.root).status, 0);
  const head = repo.advance('beta.js', 'export const beta = 2;');
  const changeSet = readChangeSet(realpathSync(repo.root), { base: first, at: head });
  assert.deepEqual(changeSet.issues, []);
  await withPredecessorSnapshot(realpathSync(repo.root), changeSet, (snapshot, files) => {
    assert.ok(files.has(linkPath));
    assert.equal(readlinkSync(join(snapshot, linkPath)), linkText);
    assert.equal(readFileSync(join(snapshot, 'assets/blue.json'), 'utf8'), '20');
    assert.equal(readFileSync(join(snapshot, 'beta.js'), 'utf8'), 'export const beta = 1;\n');
  });
  const plan = repo.plan(first);
  assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
  assert.deepEqual(plan.selectedChecks.map(({ id }) => id), ['other', 'smoke']);
});

test('CI rejects an unverified literal read through a preserved link outside the mapped scope', (t) => {
  const repo = scopedCIFixture(t, ({ root, write }) => {
    symlinkSync('assets/blue.json', join(root, 'asset-link'));
    write('legacy.test.cjs', "require('./linked-reader.mjs');\n");
    write('linked-reader.mjs', "import { readFileSync } from 'node:fs';\n" +
      "readFileSync(new URL('./asset-link', import.meta.url), 'utf8');\n");
  });
  const first = repo.advance('lib.js', 'export const x = 2;');
  assert.equal(runNodeTests(repo.root).status, 0);
  repo.advance('beta.js', 'export const beta = 2;');
  const plan = repo.plan(first);
  assertCIFallback(plan, 'scope-unverified-read');
  assert.ok(plan.fallback.some(({ path, from }) => path === 'asset-link' && from === 'linked-reader.mjs'));
});

for (const [label, alias, request, later, code, namespace] of [
  ['ordinary URL on the first push', 'asset-link.js', '"./asset-link.js"', false, 'scope-unverified-read'],
  ['encoded space', 'asset link.js', '"./asset%20link.js"', true, 'scope-unverified-read'],
  ['query', 'asset-link.js', '"./asset-link.js?raw"', true, 'scope-unverified-read'],
  ['fragment', 'asset-link.js', '"./asset-link.js#raw"', true, 'scope-unverified-read'],
  ['encoded ignored link', 'ignored.txt', '"./ignored%2Etxt"', false, 'scope-unverified-read'],
  ['computed URL', 'asset-link.js', 'target', false, 'scope-unverified-runtime'],
  ['literal URL with a filesystem namespace', 'asset-link.js', '"./asset-link.js"', false, 'scope-unverified-read', true],
  ['computed URL with a filesystem namespace', 'asset-link.js', 'target', true, 'scope-unverified-runtime', true],
]) {
  test(`CI includes the seeded failing linked reader with ${label}`, (t) => {
    const reader = 'linked-reader.test.js';
    const repo = scopedCIFixture(t, ({ root, write, config }) => {
      symlinkSync('beta.js', join(root, alias));
      const fsImport = namespace ? '* as fs' : '{ readFileSync }';
      write(reader, `import assert from 'node:assert/strict';\nimport ${fsImport} from 'node:fs';\n` +
        (request === 'target' ? `const target = ${JSON.stringify(`./${alias}`)};\n` : '') +
        `assert.match(${namespace ? 'fs.' : ''}readFileSync(new URL(${request}, import.meta.url), 'utf8'), /beta = 1;/);\n`);
      const inventory = JSON.parse(readFileSync(config, 'utf8'));
      inventory.checks.push({ id: 'linked-reader', path: reader });
      writeFileSync(config, JSON.stringify(inventory));
    });
    const plan = assertSeededLinkedFailure(repo, reader, code, later);
    assert.ok(plan.fallback.some((reason) => reason.code === code && (code === 'scope-unverified-read'
      ? reason.path === alias && reason.from === reader : reason.path === reader)));
  });
}

const betaAssertion = "assert.match(readFileSync(path, 'utf8'), /beta = 1;/);\n";
const esmAssert = "import assert from 'node:assert/strict';\n";

for (const [label, later] of [['first push', false], ['later push', true]]) {
  test(`CI includes a failing reader of an ignored hard link on the ${label}`, (t) => {
    const reader = 'linked-reader.test.js';
    const alias = 'ignored.txt';
    const repo = scopedCIFixture(t, ({ root, write, config }) => {
      linkSync(join(root, 'beta.js'), join(root, alias));
      write(reader, esmAssert + "import { readFileSync } from 'node:fs';\n" +
        "const input = './ignored.txt';\nconst path = new URL(input, import.meta.url);\n" + betaAssertion);
      const inventory = JSON.parse(readFileSync(config, 'utf8'));
      inventory.checks.push({ id: 'linked-reader', path: reader });
      writeFileSync(config, JSON.stringify(inventory));
    });
    assert.equal(repo.git('check-ignore', alias), alias);
    assert.equal(repo.git('ls-tree', 'HEAD', '--', alias), '');
    const plan = assertSeededLinkedFailure(repo, reader, 'scope-hard-link-unverified', later);
    const aliasFile = join(repo.root, alias);
    assert.equal(statSync(aliasFile).ino, statSync(join(repo.root, 'beta.js')).ino);
    assert.equal(statSync(aliasFile).nlink, 2);
    assert.deepEqual(plan.fallback, [
      { code: 'scope-hard-link-unverified', path: 'beta.js' },
      { code: 'scope-hard-link-unverified', path: alias },
    ]);

    // The same plan may prune when the ignored input has separate storage.
    rmSync(aliasFile);
    repo.write(alias, 'export const beta = 1;\n');
    assert.equal(statSync(aliasFile).nlink, 1);
    assert.equal(repo.git('status', '--porcelain'), '');
    const stock = runNodeTests(repo.root);
    assert.equal(stock.status, 0, stock.stdout);
    assert.match(stock.stdout, /^# pass 5$/m);
    assert.match(stock.stdout, /^# skipped 0$/m);
    const separate = repo.plan(plan.refs.mergeBase);
    assert.equal(separate.mode, 'selected', JSON.stringify(separate.fallback));
    assert.deepEqual(separate.selectedChecks.map(({ id }) => id), ['other', 'smoke']);
  });
}

for (const [label, alias, ignored, commonJS, later, code, source, target = 'beta.js'] of [
  ['encoded static import', 'asset link.js', false, false, true, 'resolution-failure',
    "import { beta } from './asset%20link.js';\nassert.equal(beta, 1);\n"],
  ['fragment static import', 'asset-link.js', false, false, true, 'opaque-external-dependency',
    "import { beta } from './asset-link.js#raw';\nassert.equal(beta, 1);\n"],
  ['encoded static import through an unchanged bridge', 'asset link.js', false, false, true,
    'resolution-failure', "import { beta } from './asset%20link.js';\nassert.equal(beta, 1);\n", 'bridge.js'],
  ['computed URL through an ignored alias', 'ignored.txt', true, false, true, 'scope-unverified-runtime',
    "import { readFileSync } from 'node:fs';\nconst alias = './ignored.txt';\n" +
    "const path = new URL(alias, import.meta.url);\n" + betaAssertion],
  ['namespace read inside an ignored subtree on the first push', 'node_modules/.bin/fixture.txt',
    true, false, false, 'scope-unverified-runtime',
    "import * as fs from 'node:fs';\n" +
    "assert.match(fs.readFileSync(new URL('./node_modules/.bin/fixture.txt', import.meta.url), 'utf8'), /beta = 1;/);\n"],
  ['CommonJS read through a tracked alias', 'asset-link.js', false, true, true, 'scope-unverified-runtime',
    "const assert = require('node:assert/strict');\nconst { readFileSync } = require('node:fs');\n" +
    "const path = require('node:path').join(__dirname, 'asset-link.js');\n" + betaAssertion],
]) {
  test(`CI promotes unresolved influence for a seeded ${label}`, (t) => {
    const reader = commonJS ? 'linked-reader.test.cjs' : 'linked-reader.test.js';
    const repo = scopedCIFixture(t, ({ root, write, config }) => {
      mkdirSync(dirname(join(root, alias)), { recursive: true });
      if (alias.includes('/')) write('.gitignore', '/node_modules/\n');
      symlinkSync(alias.includes('/') ? `../../${target}` : target, join(root, alias));
      if (target === 'bridge.js') write(target, "export { beta } from './beta.js';\n");
      write(reader, (commonJS ? '' : esmAssert) + source);
      const inventory = JSON.parse(readFileSync(config, 'utf8'));
      inventory.checks.push({ id: 'linked-reader', path: reader });
      writeFileSync(config, JSON.stringify(inventory));
    });
    const tree = repo.git('ls-tree', 'HEAD', '--', alias);
    if (ignored) {
      assert.equal(tree, '');
      assert.equal(repo.git('check-ignore', alias), alias);
    } else {
      assert.match(tree, /^120000 blob /);
    }
    const plan = assertSeededLinkedFailure(repo, reader, code, later);
    assert.ok(plan.fallback.some((reason) => reason.code === code && reason.path === reader));
    assert.ok(plan.fallback.some((reason) => reason.code === 'scope-link-impact-unverified' &&
      reason.path === alias && reason.detail === target));
  });
}

test('CI cannot prove an alias into ignored package content', (t) => {
  const repo = scopedCIFixture(t, ({ root, write }) => {
    write('.gitignore', '/node_modules/\n');
    write('node_modules/pkg/run.js', 'export {};\n');
    mkdirSync(join(root, 'node_modules/.bin'));
    symlinkSync('../pkg/run.js', join(root, 'node_modules/.bin/run'));
  });
  assert.equal(repo.git('status', '--porcelain'), '');
  assert.equal(runNodeTests(repo.root).status, 0);
  repo.advance('beta.js', 'export const beta = 2;');
  const plan = repo.plan(repo.intro);
  assertCIFallback(plan, 'scope-link-unverified');
  assert.ok(plan.fallback.some(({ code, path, detail }) => code === 'scope-link-unverified' &&
    path === 'node_modules/.bin/run' && detail === 'node_modules/pkg/run.js'));
});

test('CI checks the predecessor inventory with live ignored aliases in view', (t) => {
  const repo = scopedCIFixture(t, ({ root, write, config }) => {
    rmSync(join(root, 'legacy.cjs'));
    rmSync(join(root, 'legacy.test.cjs'));
    write('.gitignore', '/ignored-link.js\n');
    write('stable.js', 'export const stable = true;\n');
    write('extra.test.js', "import './ignored-link.js';\n");
    symlinkSync('stable.js', join(root, 'ignored-link.js'));
    const inventory = JSON.parse(readFileSync(config, 'utf8'));
    inventory.checks = inventory.checks.filter(({ id }) => id !== 'legacy');
    inventory.checks.push({ id: 'extra', path: 'extra.test.js' });
    writeFileSync(config, JSON.stringify(inventory));
  });
  const first = repo.advance('lib.js', 'export const x = 2;');
  assert.equal(runNodeTests(repo.root).status, 0);
  assert.equal(repo.plan(repo.intro).mode, 'selected');
  repo.advance('beta.js', 'export const beta = 2;');
  const plan = repo.plan(first);
  assertCIFallback(plan, 'scope-link-impact-unverified');
  assert.ok(plan.fallback.some(({ code, path }) => code === 'resolution-failure' && path === 'extra.test.js'));
});

test('CI retains an undeclared import impact through an unchanged link', (t) => {
  const repo = scopedCIFixture(t, ({ root, write }) => {
    symlinkSync('beta.js', join(root, 'linked-beta.js'));
    write('legacy.test.cjs', "require('./linked-beta.js');\n");
  });
  const first = repo.advance('lib.js', 'export const x = 2;');
  assert.equal(runNodeTests(repo.root).status, 0);
  repo.advance('beta.js', 'export const beta = 2;');
  const plan = repo.plan(first);
  assertCIFallback(plan, 'scope-undeclared-impact');
  assert.ok(plan.fallback.some(({ path, from }) => path === 'beta.js' && from === 'legacy.test.cjs'));
});

for (const [label, target] of [
  ['external', '../config.json'],
  ['absolute', '/assets/blue.json'],
  ['dangling', 'assets/missing.json'],
  ['looping', 'asset-link'],
  ['directory', 'assets'],
  ['missing path component before a parent traversal', 'missing/../assets/blue.json'],
  ['link before a parent traversal', 'another-link/../assets/blue.json'],
  ['link chain', 'another-link'],
]) {
  test(`CI rejects an unchanged ${label} predecessor link`, (t) => {
    const repo = scopedCIFixture(t, ({ root }) => {
      symlinkSync('assets/blue.json', join(root, 'another-link'));
      symlinkSync(target, join(root, 'asset-link'));
    });
    const first = repo.advance('lib.js', 'export const x = 2;');
    repo.advance('beta.js', 'export const beta = 2;');
    const plan = repo.plan(first);
    assertCIFallback(plan, 'scope-link-unverified');
    assert.deepEqual(plan.fallback, [{ code: 'scope-link-unverified', path: 'asset-link' }]);
  });
}

test('CI rechecks undeclared imports on the cumulative head', (t) => {
  const repo = scopedCIFixture(t);
  const first = repo.advance('app.test.js', "import './beta.js'; import './lib.js';");
  assert.equal(repo.plan(repo.intro).mode, 'selected');
  repo.advance('beta.js', 'export const beta = 2;');
  const plan = repo.plan(first);
  assertCIFallback(plan, 'scope-undeclared-impact');
  assert.ok(plan.fallback.some(({ path, from }) => path === 'beta.js' && from === 'app.test.js'));
});

test('CI rechecks lost declared import evidence after the predecessor', (t) => {
  const repo = scopedCIFixture(t);
  const first = repo.advance('lib.js', 'export const x = 2;');
  repo.write('app.test.js', 'export {};');
  repo.advance('beta.js', 'export const beta = 2;');
  const plan = repo.plan(first);
  assertCIFallback(plan, 'scope-unverified-impact');
  assert.ok(plan.fallback.some(({ path, from }) => path === 'lib.js' && from === 'app.test.js'));
});

test('CI checks literal-reader drift in the predecessor even when the head repairs it', (t) => {
  const repo = scopedCIFixture(t);
  const first = repo.advance('lib.js', "import { readFileSync } from 'node:fs';\n" +
    "export const x = Number(readFileSync(new URL('./assets/blue.json', import.meta.url), 'utf8'));\n");
  assert.equal(runNodeTests(repo.root).status, 0);
  repo.write('lib.js', repo.alphaSource);
  repo.advance('beta.js', 'export const beta = 2;');
  const plan = repo.plan(first);
  assertCIFallback(plan, 'scope-unverified-read');
  assert.ok(plan.fallback.some(({ path, from }) => path === 'assets/blue.json' && from === 'lib.js'));
});

test('CI rejects persistent and reverted unknown paths, including on merged branches', (t) => {
  const repo = scopedCIFixture(t);
  const first = repo.advance('notes.txt', 'outside the audit');
  const second = repo.advance('beta.js', 'export const beta = 2;');
  assertCIFallback(repo.plan(first), 'scope-unknown-path');
  repo.git('rm', 'notes.txt');
  repo.git('commit', '-qm', 'revert the unknown path');
  assertCIFallback(repo.plan(second), 'scope-unknown-path');
  assertCIFallback(repo.plan(repo.intro), 'scope-unknown-path');
  repo.git('branch', 'outside');
  repo.git('checkout', '--quiet', '--detach', repo.intro);
  const clean = repo.advance('lib.js', 'export const x = 2;');
  repo.git('merge', '--no-ff', '-qm', 'merge transient unknown changes', 'outside');
  assertCIFallback(repo.plan(clean), 'scope-unknown-path');
});

test('CI rejects changed and restored scope config history', (t) => {
  const repo = scopedCIFixture(t);
  const original = readFileSync(join(repo.root, 'auspex.json'), 'utf8');
  repo.advance('auspex.json', `${original}\n`);
  const first = repo.advance('auspex.json', original);
  repo.advance('beta.js', 'export const beta = 2;');
  const plan = repo.plan(first);
  assertCIFallback(plan, 'scope-audit-drift');
  assert.ok(plan.fallback.some(({ path }) => path === 'auspex.json'));
});

test('CI rejects missing trees needed only for the cumulative path history', (t) => {
  const repo = scopedCIFixture(t);
  const intermediate = repo.advance('lib.js', 'export const x = 2;');
  const before = repo.advance('lib.js', 'export const x = 3;');
  repo.advance('beta.js', 'export const beta = 2;');
  const tree = repo.git('rev-parse', `${intermediate}^{tree}`);
  rmSync(join(repo.root, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
  assertCIFallback(repo.plan(before), 'scope-audit-unavailable');
});

test('CI scoped PRs prove the merge base and exclude target-only drift', (t) => {
  const repo = scopedCIFixture(t);
  const predecessor = repo.advance('lib.js', 'export const x = 2;');
  const head = repo.advance('beta.js', 'export const beta = 2;');
  repo.git('checkout', '--quiet', '--detach', predecessor);
  const target = repo.advance('target-only.txt', 'outside the audit');
  repo.git('checkout', '--quiet', '--detach', head);
  const plan = repo.plan(predecessor, { target });
  assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
  assert.equal(plan.refs.base, target);
  assert.equal(plan.refs.mergeBase, predecessor);
  assert.deepEqual(plan.selectedChecks.map(({ id }) => id), ['other', 'smoke']);
  assertCIFallback(repo.plan(target, { target }), 'ci-predecessor-sha-mismatch');
});

test('audited scope selects verified imports and reads alongside the smoke check', (t) => {
  const { root, git, write, json, selection, save, reader } = scopedFixture(t);
  write('lib.js', 'export const x = 2;');
  write('assets/value.json', '2');
  git('commit', '-qam', 'change the audited files');
  const plan = json('--at', 'HEAD');
  assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
  assert.equal(plan.totalChecks, 5);
  assert.ok(plan.scope.outsideScope.some(({ code, path }) => code === 'computed-import' && path === 'other.test.js'));
  assert.ok(plan.scope.outsideScope.some(({ code, path }) =>
    code === 'unverified-module-loader' && path === 'smoke.test.js'));
  assert.deepEqual(plan.selectedChecks.map(({ path, reasons }) => [path, reasons[0].code]), [
    ['app.test.js', 'import'], [reader, 'read-rule'], ['smoke.test.js', 'always-run'],
  ]);
  const result = runNodeTests(root, plan.selectedChecks.map(({ path }) => path));
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /# pass 3\b/);
  assert.doesNotMatch(result.stdout, /other\.test\.js/);
  delete selection.scope;
  save();
  assert.ok(json('--at', 'HEAD').fallback.some(({ code, path }) => code === 'computed-import' && path === 'other.test.js'));
});

test('local discovery includes imports, literal readers, and opaque roots', (t) => {
  const { git, write, json, selection, save, reader } = scopedFixture(t);
  write('unrelated.test.js', 'export {};');
  git('add', 'unrelated.test.js');
  git('commit', '-qm', 'add an independent test');
  selection.checks.push({ id: 'unrelated', path: 'unrelated.test.js' });
  selection.policy.readRules = [];
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  selection.scope.paths = [];
  selection.scope.discover = ['lib.js', 'assets/*.json'];
  save();
  write('lib.js', 'export const x = 2;');
  write('assets/value.json', '2');
  const plan = json('--base', selection.scope.auditedAt);
  assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
  const reasons = Object.fromEntries(plan.selectedChecks.map(({ path, reasons }) => [path, reasons.map(({ code }) => code)]));
  assert.deepEqual(reasons['app.test.js'], ['import']);
  assert.deepEqual(reasons[reader], ['literal-read']);
  assert.ok(reasons['other.test.js'].includes('unverified-dependency'));
  assert.ok(reasons['legacy.test.cjs'].includes('unverified-dependency'));
  assert.ok(reasons['smoke.test.js'].includes('always-run'));
  assert.equal(reasons['unrelated.test.js'], undefined);
  assert.deepEqual(json('--base', selection.scope.auditedAt), plan);
});

test('local discovery falls back on a new file, shared trigger, and an unreviewed path', (t) => {
  const { write, json, selection, save } = scopedFixture(t);
  selection.scope.paths = [];
  selection.scope.discover = ['*.js', 'assets/*.json'];
  selection.policy.fullSuiteOn = ['lib.js'];
  save();
  write('assets/new.json', '2');
  write('settings.txt', 'outside the review');
  write('lib.js', 'export const x = 2;');
  const plan = json();
  assert.equal(plan.mode, 'full');
  assert.ok(plan.fallback.some(({ code, path }) => code === 'scope-unverified-discovery-path' && path === 'assets/new.json'));
  assert.ok(plan.fallback.some(({ code, path }) => code === 'scope-unknown-path' && path === 'settings.txt'));
  assert.ok(plan.fallback.some(({ code, path }) => code === 'policy-full-suite' && path === 'lib.js'));
});

test('CI event plans keep discovery on the full-suite path', (t) => {
  const repo = ciFixture(t);
  const config = JSON.parse(readFileSync(repo.config, 'utf8'));
  config.scope = { version: 1, auditedAt: repo.before, paths: [], discover: ['lib.js'] };
  writeFileSync(repo.config, JSON.stringify(config));
  repo.save();
  assertCIFallback(repo.plan(), 'scope-discovery-local-only');
});

for (const [label, change, reason] of [
  ['unknown input', ({ write }) => write('settings.txt', 'unknown'), 'scope-unknown-path'],
  ['invalid scope version', ({ selection, save }) => { selection.scope.version++; save(); }, 'scope-invalid'],
  ['missing audit commit', ({ selection, save }) => { selection.scope.auditedAt = '0'.repeat(40); save(); }, 'scope-audit-unavailable'],
  ['nonancestor audit commit', ({ git, selection, save }) => {
    selection.scope.auditedAt = git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated root');
    save();
  }, 'scope-audit-unavailable'],
  ['omitted mapped check', ({ selection, save }) => {
    selection.checks = selection.checks.filter(({ id }) => id !== 'reader');
    save();
  }, 'scope-invalid'],
  ['stale inventory entry', ({ selection, save }) => {
    selection.checks.push({ id: 'missing', path: 'missing.test.js' });
    save();
  }, 'missing-check-file'],
  ['ambiguous runner path', ({ selection, save }) => {
    selection.checks.push({ id: 'dash', path: '-dash.test.js' });
    save();
  }, 'scope-invalid'],
  ['historic drift', ({ git, write }) => {
    write('other.test.js', 'export {};');
    git('add', 'other.test.js');
    git('commit', '-qm', 'edit outside the audit');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  }, 'scope-audit-drift'],
  ['unknown read contract', ({ selection, save }) => { selection.policy.readRules = []; save(); }, 'scope-unverified-read'],
  ['unproved impact', ({ selection, save, reader }) => {
    selection.scope.paths[0].checks.push(reader);
    save();
  }, 'scope-unverified-impact'],
  ['graph parse failure', ({ write }) => write('lib.js', 'export const x = ;'), 'parse-failure'],
  ['computed loader', ({ write }) => write('lib.js', "const path = './lazy.js'; await import(path);"), 'computed-import'],
  ['unknown runtime', ({ write }) => write('lib.js', "export const x = fetch('data:,1');"), 'scope-unverified-runtime'],
]) {
  test(`audited scope falls back for ${label}`, (t) => {
    const repo = scopedFixture(t);
    repo.write('lib.js', 'export const x = 2;');
    change(repo);
    const plan = repo.json();
    assert.equal(plan.mode, 'full');
    assert.equal(plan.selectedChecks.length, plan.totalChecks);
    assert.ok(plan.fallback.some(({ code }) => code === reason), JSON.stringify(plan.fallback));
  });
}

test('audited scope falls back when an omitted check has a discoverable import', (t) => {
  const { git, write, json, selection, save } = scopedFixture(t);
  write('other.test.js', "import './lib.js'; const name = './lazy.js'; await import(name);");
  git('commit', '-qam', 'audit an additional importer');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  save();
  write('lib.js', 'export const x = 2;');
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'full');
  assert.deepEqual(plan.fallback, [{
    code: 'scope-undeclared-impact', path: 'lib.js', from: 'other.test.js', via: ['other.test.js', 'lib.js'],
  }]);
});

test('an in-repo scope config can land after the audit but forces full runs when edited', (t) => {
  const { root, git, write, json, selection } = scopedFixture(t);
  write('scope-config.json', JSON.stringify(selection));
  git('add', 'scope-config.json');
  git('commit', '-qm', 'introduce the contract');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write('lib.js', 'export const x = 2;');
  const path = join(root, 'scope-config.json');
  assert.equal(json('--config', path).mode, 'selected');
  assert.deepEqual(json('--config', path, '--base', selection.scope.auditedAt).fallback,
    [{ code: 'selector-policy', path: 'scope-config.json' }]);
  write('scope-config.json', JSON.stringify(selection, null, 2));
  assert.deepEqual(json('--config', path).fallback, [{ code: 'selector-policy', path: 'scope-config.json' }]);
});

for (const history of [
  'preexisting', 'delayed introduction', 'edited after introduction', 'reverted edit',
  'introduced by merge', 'reverted parallel edit',
]) {
  test(`audited scope falls back for config history: ${history}`, (t) => {
    const { git, write, json, selection } = scopedFixture(t);
    const path = 'scope-config.json';
    const commitConfig = (contents) => {
      write(path, contents);
      git('add', path);
      git('commit', '-qm', 'change scope config');
    };
    if (history === 'preexisting') {
      commitConfig('{}');
      selection.scope.auditedAt = git('rev-parse', 'HEAD');
    }
    if (history === 'delayed introduction') git('commit', '-qm', 'intervening commit', '--allow-empty');
    if (history === 'introduced by merge') {
      git('switch', '-qc', 'without-config');
      git('commit', '-qm', 'parallel history', '--allow-empty');
      git('switch', '-q', '-');
    }
    const config = JSON.stringify(selection);
    commitConfig(config);
    if (history === 'edited after introduction' || history === 'reverted edit') commitConfig(`${config}\n`);
    if (history === 'reverted edit') commitConfig(config);
    if (history === 'introduced by merge') git('merge', '--no-ff', 'without-config');
    if (history === 'reverted parallel edit') {
      git('switch', '-qc', 'edited-config');
      commitConfig(`${config}\n`);
      commitConfig(config);
      git('switch', '-q', '-');
      git('merge', '--no-ff', '-m', 'merge reverted edits', 'edited-config');
    }
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    write('lib.js', 'export const x = 2;');
    git('commit', '-qam', 'change covered source');
    const plan = json('--config', path, '--at', 'HEAD');
    assert.equal(plan.mode, 'full');
    assert.deepEqual(plan.fallback, [{ code: 'scope-audit-drift', path, detail: selection.scope.auditedAt }]);
  });
}

test('audited scope verifies Git-normalized bytes outside the requested worktree diff', (t) => {
  const { git, write, json, selection, save } = scopedFixture(t);
  write('.gitattributes', 'outside.txt text\n');
  write('outside.txt', 'expected\n');
  git('add', '.');
  git('commit', '-qm', 'audit text fixture');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  save();
  write('lib.js', 'export const x = 2;');
  git('commit', '-qam', 'change covered source');
  write('outside.txt', 'expected\r\n');
  assert.equal(git('diff', '--raw'), '');
  const base = selection.scope.auditedAt;
  assert.deepEqual(json('--base', base).fallback, [{ code: 'worktree-converted-bytes', path: 'outside.txt' }]);
  assert.deepEqual(json('--base', base, '--at', 'HEAD').fallback,
    [{ code: 'snapshot-converted-bytes', path: 'outside.txt' }]);
});

for (const settings of [
  [['core.checkStat', 'minimal']],
  [['core.trustctime', 'off']],
  [['core.checkStat', 'minimal'], ['core.trustctime', 'false']],
]) {
  test(`pinned and scoped plans fall back under relaxed Git stat settings (${settings.map(([key]) => key).join(', ')})`, (t) => {
    const { root, git, write, json, selection, save } = scopedFixture(t);
    const path = 'outside.txt';
    const file = join(root, path);
    const mtime = new Date('2020-01-01T00:00:00Z');
    write(path, 'original\n');
    utimesSync(file, mtime, mtime);
    git('add', path);
    git('commit', '-qm', 'audit unrelated bytes');
    selection.scope.auditedAt = git('rev-parse', 'HEAD');
    save();
    const args = ['--base', selection.scope.auditedAt];
    write('lib.js', 'export const x = 2;');
    git('commit', '-qam', 'change covered source');
    assert.equal(json(...args).mode, 'selected');
    assert.equal(json(...args, '--at', 'HEAD').mode, 'selected');
    for (const [key, value] of settings) git('config', key, value);

    const before = statSync(file);
    const index = readFileSync(join(root, '.git/index'));
    // Change the inode so default Git stat checks can detect the edit even
    // when the original and modified ctime fall in the same second.
    const replacement = join(root, 'replacement.tmp');
    writeFileSync(replacement, 'modified\n');
    renameSync(replacement, file);
    utimesSync(file, mtime, mtime);
    const after = statSync(file);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(git('check-attr', '--all', '--', path), '');
    if (settings.length === 2) {
      assert.equal(git('diff', '--raw'), '');
      assert.equal(git('status', '--porcelain'), '');
    }

    const expected = settings.map(([detail]) => ({ code: 'relaxed-git-stat', detail }));
    for (const plan of [json(...args), json(...args, '--at', 'HEAD')]) {
      assert.equal(plan.mode, 'full');
      assert.deepEqual(plan.fallback.filter(({ code }) => code === 'relaxed-git-stat'), expected);
    }
    delete selection.scope;
    save();
    assert.deepEqual(json(...args, '--at', 'HEAD').fallback.filter(({ code }) => code === 'relaxed-git-stat'), expected);
    assert.ok(!json(...args).fallback.some(({ code }) => code === 'relaxed-git-stat'));

    if (settings.length === 2) {
      writeFileSync(join(root, '.git/index'), index);
      git('config', 'core.checkStat', 'default');
      git('config', 'core.trustctime', 'yes');
      assert.match(git('diff', '--raw'), /outside\.txt/);
      assert.deepEqual(json(...args, '--at', 'HEAD').fallback, [{ code: 'snapshot-worktree-dirty' }]);
    }
  });
}

test('audited scope selects and fingerprints the raw bytes of covered CRLF edits after staging', (t) => {
  const { root, git, write, json, selection, save } = scopedFixture(t);
  write('.gitattributes', 'lib.js text\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'audit the conversion rule');
  const audit = git('rev-parse', 'HEAD');
  selection.scope.auditedAt = audit;
  save();
  const args = ['--base', audit];
  const lf = 'export const x = 2;\n';
  const crlf = 'export const x = 2;\r\n';
  write('lib.js', crlf);
  const unstaged = json(...args);
  assert.equal(unstaged.mode, 'selected');
  assert.deepEqual(unstaged.selectedChecks.map(({ path }) => path), ['app.test.js', 'smoke.test.js']);
  const unstagedDiff = git('diff', '--raw');
  write('lib.js', lf);
  assert.equal(git('diff', '--raw'), unstagedDiff);
  assert.notEqual(json(...args).fingerprint, unstaged.fingerprint);
  write('lib.js', crlf);
  git('add', 'lib.js');
  assert.equal(git('diff', '--raw'), '');
  const stagedDiff = git('diff', '--cached', '--raw');
  assert.equal(readFileSync(join(root, 'lib.js'), 'utf8'), crlf);
  const staged = json(...args);
  assert.equal(staged.mode, 'selected');
  assert.deepEqual(staged.selectedChecks, unstaged.selectedChecks);

  write('lib.js', lf);
  assert.equal(git('diff', '--raw'), '');
  assert.equal(git('diff', '--cached', '--raw'), stagedDiff);
  const normalized = json(...args);
  assert.deepEqual(normalized.selectedChecks, staged.selectedChecks);
  assert.notEqual(normalized.fingerprint, staged.fingerprint);
  write('lib.js', 'export const x = 3;\r\n');
  const bothDiff = git('diff', '--raw');
  assert.notEqual(bothDiff, '');
  const both = json(...args);
  assert.deepEqual(both.selectedChecks, staged.selectedChecks);
  write('lib.js', 'export const x = 3;\n');
  assert.equal(git('diff', '--raw'), bothDiff);
  assert.notEqual(json(...args).fingerprint, both.fingerprint);

  write('lib.js', crlf);
  git('commit', '-qm', 'commit the staged bytes');
  assert.equal(git('status', '--porcelain'), '');
  const committed = json(...args);
  assert.equal(committed.mode, 'selected');
  assert.deepEqual(committed.selectedChecks, staged.selectedChecks);
  assert.deepEqual(json(...args, '--at', 'HEAD').fallback, [{ code: 'snapshot-converted-bytes', path: 'lib.js' }]);
  write('lib.js', lf);
  assert.notEqual(json(...args).fingerprint, committed.fingerprint);
  assert.equal(json(...args, '--at', 'HEAD').mode, 'selected');
});

test('pinned and scoped plans fall back when Git ignores executable mode drift', (t) => {
  const { root, git, write, json, selection, save } = scopedFixture(t);
  const path = 'outside.sh';
  const file = join(root, path);
  write(path, '#!/bin/sh\nexit 0\n');
  chmodSync(file, 0o755);
  git('config', 'core.fileMode', 'true');
  write('assets/value.json', '2');
  write('other.test.js', "import assert from 'node:assert/strict'; import { statSync } from 'node:fs'; assert.equal(statSync(new URL('./outside.sh', import.meta.url)).mode & 0o111, 0o111);");
  git('add', '.');
  git('commit', '-qm', 'audit executable mode');
  const audit = git('rev-parse', 'HEAD');
  selection.scope.auditedAt = audit;
  save();
  const local = ['--base', audit];
  const pinned = [...local, '--at', 'HEAD'];
  write('lib.js', 'export const x = 2;');
  git('commit', '-qam', 'change covered source');
  assert.match(git('ls-files', '--stage', path), /^100755 /);
  assert.equal(runNodeTests(root).status, 0);
  assert.equal(json(...local).mode, 'selected');
  assert.equal(json(...pinned).mode, 'selected');

  const original = readFileSync(file);
  git('config', 'core.fileMode', 'false');
  chmodSync(file, 0o644);
  assert.deepEqual(readFileSync(file), original);
  assert.equal(git('diff', '--raw'), '');
  assert.equal(git('status', '--porcelain'), '');
  const stock = runNodeTests(root);
  assert.equal(stock.status, 1, stock.stdout);
  assert.match(stock.stdout, /not ok \d+ - other\.test\.js/);
  for (const plan of [json(...local), json(...pinned)]) {
    assert.equal(plan.mode, 'full');
    assert.equal(plan.selectedChecks.length, plan.totalChecks);
    assert.deepEqual(plan.fallback, [{ code: 'relaxed-git-stat', detail: 'core.fileMode' }]);
  }
  const scope = selection.scope;
  delete selection.scope;
  save();
  assert.deepEqual(json(...pinned).fallback, [{ code: 'relaxed-git-stat', detail: 'core.fileMode' }]);
  assert.ok(!json(...local).fallback.some(({ code }) => code === 'relaxed-git-stat'));

  git('config', 'core.fileMode', 'true');
  assert.match(git('diff', '--raw'), /100755 100644.+outside\.sh/);
  selection.scope = scope;
  save();
  assert.deepEqual(json(...local).fallback, [{ code: 'scope-unknown-path', path }]);
  assert.deepEqual(json(...pinned).fallback, [{ code: 'snapshot-worktree-dirty' }]);
});

test('pinned and scoped plans detect tracked symlinks materialized as regular files', (t) => {
  const { root, git, write, json, selection, save } = scopedFixture(t);
  const path = 'asset-link';
  git('config', 'core.symlinks', 'true');
  symlinkSync('lib.js', join(root, path));
  git('add', path);
  git('commit', '-qm', 'audit a tracked symlink');
  const audit = git('rev-parse', 'HEAD');
  selection.scope.auditedAt = audit;
  save();
  const args = ['--base', audit];
  write('lib.js', 'export const x = 2;');
  git('commit', '-qam', 'change covered source');
  assert.equal(json(...args).mode, 'selected');
  assert.equal(json(...args, '--at', 'HEAD').mode, 'selected');

  git('config', 'core.symlinks', 'false');
  rmSync(join(root, path));
  write(path, 'lib.js');
  assert.equal(git('diff', '--raw'), '');
  assert.equal(git('status', '--porcelain'), '');
  for (const plan of [json(...args), json(...args, '--at', 'HEAD')]) {
    assert.equal(plan.mode, 'full');
    assert.deepEqual(plan.fallback, [{ code: 'materialized-symlink', path }]);
  }
});

test('audited scope resolves exact commits and ancestry with Git replacements disabled', (t) => {
  const { git, write, json, selection } = scopedFixture(t);
  const base = selection.scope.auditedAt;
  write('outside.txt', 'uncovered\n');
  git('add', 'outside.txt');
  const replacement = git('commit-tree', git('write-tree'), '-m', 'hide the uncovered file');
  write('lib.js', 'export const x = 2;');
  git('commit', '-qam', 'change covered and uncovered source');
  const expected = json('--at', 'HEAD');
  git('replace', base, replacement);
  // The replacement has no parent, so Git would also lose the audit ancestry
  // if it used this object while looking up the tested head.
  git('replace', 'HEAD', replacement);
  assert.deepEqual(json('--at', 'HEAD'), expected);
  assert.deepEqual(expected.fallback, [{ code: 'scope-unknown-path', path: 'outside.txt' }]);
});

function runNodeTests(root, paths) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const args = paths ? ['--', ...paths.map((path) => `./${path}`)] : [];
  return spawnSync(process.execPath, ['--test', ...args], { cwd: root, encoding: 'utf8', env });
}

test('audited scope rejects a mandatory extglob filename that Node would reinterpret', (t) => {
  const { root, git, write, json, selection, save } = scopedFixture(t);
  const literalPath = '@(smoke).test.js';
  write(literalPath, 'throw new Error("literal mandatory test ran");');
  git('add', '--', literalPath);
  git('commit', '-qm', 'audit the literal filename');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  selection.checks.push({ id: 'literal', path: literalPath, always: true });
  save();
  const runner = runNodeTests(root, [literalPath]);
  if (runner.status === 0) {
    assert.match(runner.stdout, /# Subtest: smoke\.test\.js/);
    assert.doesNotMatch(runner.stdout, /literal mandatory test ran/);
  } else {
    assert.equal(runner.status, 1, runner.stderr);
    assert.match(runner.stdout, /literal mandatory test ran/);
  }
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'full');
  assert.equal(plan.fallback[0].code, 'scope-invalid');
  assert.match(runNodeTests(root).stdout, /literal mandatory test ran/);
});

test('audited scope accepts an always-run dependent without requiring its opaque graph', (t) => {
  const { git, write, json, selection, save } = scopedFixture(t);
  write('smoke.test.js', "import './lib.js'; await import(['node', 'fs'].join(':'));");
  git('commit', '-qam', 'audit the smoke import');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  selection.scope.paths[0].checks.push('smoke.test.js');
  save();
  write('lib.js', 'export const x = 2;');
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'selected');
  assert.deepEqual(plan.selectedChecks.find(({ id }) => id === 'smoke').reasons, [{ code: 'always-run' }]);
});

test('audited scope selects when a mapped file is covered only by verified always-run checks', (t) => {
  const { git, write, json, selection, save } = scopedFixture(t);
  write('only-always.js', 'export const a = 1;');
  write('smoke.test.js', "import './only-always.js'; await import(['node', 'fs'].join(':'));");
  git('add', 'only-always.js');
  git('commit', '-qam', 'audit file covered only by always-run check');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  selection.scope.paths.push({ path: 'only-always.js', checks: ['smoke.test.js'] });
  save();
  write('only-always.js', 'export const a = 2;');
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'selected');
  assert.deepEqual(plan.fallback, []);
  assert.deepEqual(plan.selectedChecks.map(({ id }) => id), ['smoke']);
  assert.deepEqual(plan.selectedChecks[0].reasons, [{ code: 'always-run' }]);
});

test('audited scope falls back with unmapped-change when a declared always-run link is unverified', (t) => {
  const { git, write, json, selection, save } = scopedFixture(t);
  write('only-always.js', 'export const a = 1;');
  git('add', 'only-always.js');
  git('commit', '-qm', 'audit file not imported by always-run check');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  selection.scope.paths.push({ path: 'only-always.js', checks: ['smoke.test.js'] });
  save();
  write('only-always.js', 'export const a = 2;');
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'full');
  assert.deepEqual(plan.fallback, [{ code: 'unmapped-change', path: 'only-always.js' }]);
});

test('audited scope detects literal readers of a covered input across the inventory', (t) => {
  const { git, write, json, selection, save } = scopedFixture(t);
  write('reader.js', "import { readFileSync as read } from 'node:fs'; read(new URL('./lib.js', import.meta.url));");
  write('other.test.js', "import './reader.js';");
  git('add', '.');
  git('commit', '-qm', 'audit the literal reader');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  save();
  write('lib.js', 'export const x = 2;');
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'full');
  assert.deepEqual(plan.fallback, [{
    code: 'scope-undeclared-impact', path: 'lib.js', from: 'other.test.js',
    via: ['other.test.js', 'reader.js', 'lib.js'],
  }]);
});

test('a local helper can expose a reader omitted from the audit', (t) => {
  const { git, write, json, selection, save } = scopedFixture(t);
  write('other.test.js', [
    "import { readFileSync } from 'node:fs';",
    '{',
    'const readValue = (path) => readFileSync(new URL(path, import.meta.url));',
    "readValue('./lib.js');",
    '}',
  ].join('\n'));
  git('add', '.');
  git('commit', '-qm', 'audit an undeclared reader');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  save();
  write('lib.js', 'export const x = 2;');
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'full');
  assert.ok(plan.fallback.some(({ code, path, from }) =>
    code === 'scope-undeclared-impact' && path === 'lib.js' && from === 'other.test.js'));
});

for (const [label, consumer, expected] of [
  ['an unrelated named import', "import { stable } from './network.js'; export const x = stable;", 'selected'],
  ['the runtime export', "import { connect } from './network.js'; export const x = connect;", 'full'],
  ['a namespace import', "import * as net from './network.js'; export const x = net.stable;", 'full'],
  ['a dynamic import', "const net = await import('./network.js'); export const x = net.stable;", 'full'],
  ['a re-export', "export { stable as x } from './network.js';", 'full'],
]) {
  test(`scoped network audit handles ${label}`, (t) => {
    const { git, write, json, selection, save } = scopedFixture(t);
    write('network.js', 'export function connect() { return fetch("data:,example"); } export const stable = 1;');
    write('lib.js', consumer);
    write('other.test.js', "import { connect } from './network.js'; void connect;");
    git('add', '.');
    git('commit', '-qm', 'audit network consumers');
    selection.scope.auditedAt = git('rev-parse', 'HEAD');
    save();
    write('lib.js', `${consumer}\n// edited\n`);
    const plan = json('--base', 'HEAD');
    assert.equal(plan.mode, expected);
    if (expected === 'selected') {
      assert.deepEqual(plan.scope.outsideScope.find(({ path }) => path === 'network.js')?.checks, ['other.test.js']);
    } else {
      assert.ok(plan.fallback.some(({ code, path }) => code === 'scope-unverified-runtime' && path === 'network.js'));
    }
  });
}

for (const [label, invocation, selected] of [
  ['direct literal calls', "readValue('value'); readValue('other');", true],
  ['a computed argument', "readValue(String(1));", false],
  ['an escaped helper', "const alias = readValue; alias('value');", false],
  ['a shadowed helper', "{ const readValue = () => {}; readValue('value'); }", false],
]) {
  test(`audited scope checks local read helpers with ${label}`, (t) => {
    const { git, write, json, selection, save, reader } = scopedFixture(t);
    write('assets/other.json', '2');
    write(reader, [
      "import { readFileSync } from 'node:fs';",
      '{',
      'const readValue = (name) => JSON.parse(readFileSync(new URL(`./assets/${name}.json`, import.meta.url)));',
      invocation,
      '}',
    ].join('\n'));
    git('add', '.');
    git('commit', '-qm', 'audit a local read helper');
    selection.scope.auditedAt = git('rev-parse', 'HEAD');
    selection.policy.readRules.push({ glob: 'assets/other.json', readers: [reader] });
    save();
    write('assets/value.json', '2');
    const plan = json('--base', 'HEAD');
    assert.equal(plan.mode, selected ? 'selected' : 'full');
    if (selected) {
      assert.ok(plan.selectedChecks.some(({ id, reasons }) =>
        id === 'reader' && reasons.some(({ code }) => code === 'read-rule')));
    } else {
      assert.ok(plan.fallback.some(({ code }) => code === 'scope-unverified-runtime'));
    }
  });
}

for (const [label, body, expectedSelected] of [
  ['direct read with reassigned import.meta.url',
    "import.meta.url = new URL('./assets/x', import.meta.url).href;\nconst v = readFileSync(new URL('./value.json', import.meta.url), 'utf8');",
    true],
  ['helper literal read with reassigned import.meta.url',
    "import.meta.url = new URL('./assets/x', import.meta.url).href;\nconst f = (n) => readFileSync(new URL(n, import.meta.url), 'utf8');\nconst v = f('./value.json');",
    true],
  ['helper literal read with for-of import.meta.url write',
    "for (import.meta.url of [new URL('./assets/x', import.meta.url).href]) {}\nconst f = (n) => readFileSync(new URL(n, import.meta.url), 'utf8');\nconst v = f('./value.json');",
    true],
  ['helper literal read with for-in import.meta.url write',
    "for (import.meta.url in { [new URL('./assets/x', import.meta.url).href]: 1 }) {}\nconst f = (n) => readFileSync(new URL(n, import.meta.url), 'utf8');\nconst v = f('./value.json');",
    true],
  ['helper literal read with destructured import.meta.url write',
    "[import.meta.url] = [new URL('./assets/x', import.meta.url).href];\nconst f = (n) => readFileSync(new URL(n, import.meta.url), 'utf8');\nconst v = f('./value.json');",
    true],
  ['helper literal read with deleted import.meta.url',
    "delete import.meta.url;\nconst f = (n) => readFileSync(new URL(n, import.meta.url), 'utf8');\nconst v = f('./value.json');",
    true],
  ['stable helper literal read of unchanged sibling',
    "const f = (n) => readFileSync(new URL(n, import.meta.url), 'utf8');\nconst v = f('./value.json');",
    false],
]) {
  test(`discovery scope handles ${label}`, (t) => {
    const { root, git, write, json, selection, save } = scopedFixture(t);
    const isDelete = label.includes('deleted');
    write('value.json', '1');
    write('assets/value.json', '1');
    write('reader.test.js',
      `import assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\n${body}\nassert.equal(v, '1');\n`);
    git('add', 'value.json', 'assets/value.json', 'reader.test.js');
    git('commit', '-qm', 'audit import.meta.url discovery case');
    selection.checks = [
      { id: 'reader', path: 'reader.test.js' },
      { id: 'smoke', path: 'smoke.test.js', always: true },
    ];
    selection.policy = { readRules: [{ glob: 'assets/*.json', readers: ['smoke.test.js'] }] };
    selection.scope = {
      version: 1,
      auditedAt: git('rev-parse', 'HEAD'),
      paths: [],
      discover: ['assets/*.json'],
    };
    save();
    if (!isDelete) {
      const before = runNodeTests(root, ['reader.test.js']);
      assert.equal(before.status, 0, before.stdout);
    }
    write('assets/value.json', '2');
    const stock = runNodeTests(root, ['reader.test.js']);
    assert.equal(stock.status, expectedSelected ? 1 : 0, stock.stdout);
    const plan = json('--base', 'HEAD');
    assert.equal(plan.mode, 'selected');
    const selected = plan.selectedChecks.some(({ id }) => id === 'reader');
    assert.equal(selected, expectedSelected, JSON.stringify(plan));
    if (expectedSelected) {
      const reasons = plan.selectedChecks.find(({ id }) => id === 'reader').reasons;
      assert.ok(reasons.some(({ code, detail }) =>
        code === 'unverified-dependency' && detail === 'import.meta'), JSON.stringify(reasons));
    }
  });
}

for (const [label, body] of [
  ['before literal read',
    "assert.ok(import.meta.dirname);\nassert.equal(readFileSync(new URL('./assets/value.json', import.meta.url), 'utf8'), '1');"],
  ['after literal read',
    "assert.equal(readFileSync(new URL('./assets/value.json', import.meta.url), 'utf8'), '1');\nassert.ok(import.meta.dirname);"],
]) {
  test(`mapped scope keeps literal read evidence when import.meta.dirname appears ${label}`, (t) => {
    const { root, git, write, json, selection, save } = scopedFixture(t);
    const declaredRead = "readFileSync(new URL('./assets/value.json', import.meta.url), 'utf8')";
    write('declared.test.js', `import assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nassert.ok(${declaredRead});\n`);
    write('undeclared.test.js', `import assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\n${body}\n`);
    git('add', 'declared.test.js', 'undeclared.test.js');
    git('commit', '-qm', 'audit undeclared dirname reader');
    selection.checks = [
      { id: 'undeclared', path: 'undeclared.test.js' },
      { id: 'declared', path: 'declared.test.js' },
      { id: 'smoke', path: 'smoke.test.js', always: true },
    ];
    selection.policy = { readRules: [{ glob: 'assets/*.json', readers: ['declared.test.js'] }] };
    selection.scope = {
      version: 1,
      auditedAt: git('rev-parse', 'HEAD'),
      paths: [{ path: 'assets/value.json', checks: ['declared.test.js'] }],
    };
    save();
    assert.equal(runNodeTests(root, ['undeclared.test.js']).status, 0);
    write('assets/value.json', '2');
    const plan = json('--base', 'HEAD');
    assert.equal(plan.mode, 'full', JSON.stringify(plan));
    assert.ok(plan.fallback.some(({ code, path, from }) =>
      code === 'scope-undeclared-impact' && path === 'assets/value.json' && from === 'undeclared.test.js'),
    JSON.stringify(plan.fallback));
    const stock = runNodeTests(root, ['undeclared.test.js', 'declared.test.js', 'smoke.test.js']);
    const subset = runNodeTests(root, plan.selectedChecks.map(({ path }) => path));
    assert.equal(stock.status, 1, stock.stdout);
    assert.equal(subset.status, 1, subset.stdout);
    assert.match(subset.stdout, /^not ok \d+ - undeclared\.test\.js$/m);
  });
}

for (const [label, extra, imported, expected] of [
  ['only reachable via named exports', '', 'stable', 'selected'],
  ['reachable via the second export', '', 'connectAgain', 'full'],
  ['reachable during module initialization', 'void connectPrivate();', 'stable', 'full'],
  ['exposed through an alias', 'export const alias = request;', 'stable', 'full'],
  ['directly re-exported', 'export { request as alias };', 'stable', 'full'],
  ['used by a recursive helper chain', 'function loop() { return connectPrivate(); }', 'stable', 'full'],
]) {
  test(`scoped network audit keeps a private helper ${label}`, (t) => {
    const { git, write, json, selection, save } = scopedFixture(t);
    write('network.js', [
      'function request(send = () => fetch("data:,example")) { return send(); }',
      `function connectPrivate() { return request()${extra.includes('function loop') ? ' || loop()' : ''}; }`,
      'export function connect() { return request(); }',
      'export function connectAgain() { return () => connectPrivate(); }',
      'export const stable = 1;',
      extra,
    ].join('\n'));
    const source = `import { ${imported} as x } from './network.js'; export { x };`;
    write('lib.js', source);
    write('other.test.js', "import { connect } from './network.js'; void connect;");
    git('add', '.');
    git('commit', '-qm', 'audit private network helper');
    selection.scope.auditedAt = git('rev-parse', 'HEAD');
    save();
    write('lib.js', `${source}\n// edited\n`);
    const plan = json('--base', 'HEAD');
    assert.equal(plan.mode, expected);
    if (expected === 'selected') {
      assert.deepEqual(plan.scope.outsideScope.find(({ path }) => path === 'network.js')?.checks, ['other.test.js']);
    } else {
      assert.ok(plan.fallback.some(({ code, path }) => code === 'scope-unverified-runtime' && path === 'network.js'));
    }
  });
}

test('a module-local read helper can be audited until it is exported', (t) => {
  const { git, write, json, selection, save, reader } = scopedFixture(t);
  const source = [
    "import { readFileSync } from 'node:fs';",
    "const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url))), value = read('./assets/value.json');",
    'void value;',
  ].join('\n');
  for (const exported of [false, true]) {
    write(reader, source + (exported ? '\nexport { read };' : ''));
    write('assets/value.json', '1');
    git('add', '.');
    git('commit', '-qm', 'audit a module-local read helper');
    selection.scope.auditedAt = git('rev-parse', 'HEAD');
    save();
    write('assets/value.json', '2');
    const plan = json('--base', 'HEAD');
    assert.equal(plan.mode, exported ? 'full' : 'selected');
    if (exported) assert.ok(plan.fallback.some(({ code }) => code === 'scope-unverified-runtime'));
  }
});

for (const [label, binding, invocation, expected] of [
  ['default import', 'fs', "fs.readFileSync(new URL('./assets/value.json', import.meta.url));", 'selected'],
  ['namespace import', '* as fs', "fs.readFileSync(new URL('./assets/value.json', import.meta.url));", 'selected'],
  ['extracted reader', 'fs', 'const reader = fs.readFileSync; void reader;', 'full'],
  ['another filesystem operation', 'fs', "fs.readdirSync('.');", 'full'],
  ['shadowed filesystem binding', 'fs', "function run(fs) { fs.readFileSync(new URL('./assets/value.json', import.meta.url)); }", 'full'],
  ['re-exported object', '* as fs', 'export { fs };', 'full'],
]) {
  test(`audited scope handles a filesystem ${label}`, (t) => {
    const { git, write, json, selection, save, reader } = scopedFixture(t);
    write(reader, `import ${binding} from 'node:fs';\n${invocation}`);
    git('add', '.');
    git('commit', '-qm', 'audit filesystem object uses');
    selection.scope.auditedAt = git('rev-parse', 'HEAD');
    save();
    write('assets/value.json', '2');
    const plan = json('--base', 'HEAD');
    assert.equal(plan.mode, expected);
    if (expected === 'selected') {
      assert.ok(plan.selectedChecks.some(({ id, reasons }) =>
        id === 'reader' && reasons.some(({ code }) => code === 'read-rule')));
    } else {
      assert.ok(plan.fallback.some(({ code }) => code === 'scope-unverified-runtime'));
    }
  });
}

test('a filesystem namespace exposes readers omitted from the scope', (t) => {
  const { git, write, json, selection, save } = scopedFixture(t);
  write('other.test.js', [
    "import * as fs from 'node:fs';",
    "fs.readFileSync(new URL('./lib.js', import.meta.url));",
  ].join('\n'));
  git('add', '.');
  git('commit', '-qm', 'audit filesystem namespace readers');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  save();
  write('lib.js', 'export const x = 2;');
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'full');
  assert.ok(plan.fallback.some(({ code, path, from }) =>
    code === 'scope-undeclared-impact' && path === 'lib.js' && from === 'other.test.js'));
});

for (const [source, request, kind] of [
  ['external', './data/link', 'symbolic'],
  ['committed', './data/link', 'symbolic'],
  ['external', './data/%6Cink?raw', 'symbolic'],
  ['committed', './data/link', 'hard'],
]) {
  test(`local scope with ${source} config includes a failing ${kind} link reader of ${request}`, (t) => {
    const reader = 'linked-reader.test.js';
    const { root, config, git, write, json, selection, save } = scopedFixture(t);
    mkdirSync(join(root, 'data'));
    if (kind === 'symbolic') symlinkSync('../lib.js', join(root, 'data/link'));
    else {
      write('.gitignore', '/data/link\n');
      linkSync(join(root, 'lib.js'), join(root, 'data/link'));
    }
    write(reader, "import assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\n" +
      `assert.match(readFileSync(new URL('${request}', import.meta.url), 'utf8'), /x = 1;/);\n`);
    git('add', '.');
    git('commit', '-qm', 'audit a linked reader');
    selection.checks.push({ id: 'linked-reader', path: reader });
    selection.scope.auditedAt = git('rev-parse', 'HEAD');
    save();
    let args = [];
    if (source === 'committed') {
      write('scope-config.json', readFileSync(config));
      git('add', 'scope-config.json');
      git('commit', '-qm', 'introduce the contract');
      args = ['--config', join(root, 'scope-config.json')];
    }
    const base = git('rev-parse', 'HEAD');
    write('lib.js', 'export const x = 2;\n');
    git('commit', '-qam', 'change the linked source');

    const plan = json(...args, '--base', base, '--at', 'HEAD');
    assert.equal(plan.mode, 'full');
    assert.equal(plan.selectedChecks.length, plan.totalChecks);
    assert.deepEqual(plan.fallback, [{ code: 'scope-unverified-read', path: 'data/link', from: reader }]);
    const stock = runNodeTests(root, plan.selectedChecks.map(({ path }) => path));
    assert.equal(stock.status, 1, stock.stdout);
    assert.match(stock.stdout, /^not ok \d+ - linked-reader\.test\.js$/m);
  });
}

test('local scope still selects when a linked read reaches an unchanged file', (t) => {
  const { root, git, write, json, selection, save } = scopedFixture(t);
  symlinkSync('assets/value.json', join(root, 'value-link'));
  write('other.test.js', "import { readFileSync } from 'node:fs';\n" +
    "readFileSync(new URL('./value-link', import.meta.url));\n");
  git('add', '.');
  git('commit', '-qm', 'audit an unrelated link');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  save();
  write('lib.js', 'export const x = 2;');
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'selected', JSON.stringify(plan.fallback));
  assert.deepEqual(plan.selectedChecks.map(({ id }) => id), ['app', 'smoke']);
});

test('audited scope names inventory roots for unresolved runtime reads', (t) => {
  const { git, write, json, selection, save } = scopedFixture(t);
  write('reader.js', "import { readFileSync } from 'node:fs'; export const read = (file) => readFileSync(new URL(file, import.meta.url));");
  write('other.test.js', "import { read } from './reader.js'; read('./lib.js');");
  git('add', '.');
  git('commit', '-qm', 'audit a computed reader');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  save();
  write('lib.js', 'export const x = 2;');
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'selected');
  assert.ok(plan.scope.outsideScope.some(({ code, path, checks }) =>
    code === 'scope-unverified-runtime' && path === 'reader.js' && checks.includes('other.test.js')));
});

test('stock Node discovery can exceed a clean checkout’s tracked inventory', (t) => {
  const { root, git, write, json, selection, save } = scopedFixture(t);
  const path = 'ignored-local.test.js';
  write('.gitignore', `/${path}\n`);
  write('assets/value.json', '2');
  git('commit', '-qam', 'ignore a local test');
  selection.scope.auditedAt = git('rev-parse', 'HEAD');
  write('lib.js', 'export const x = 2;');
  git('commit', '-qam', 'change covered source');
  save();
  assert.equal(runNodeTests(root).status, 0);
  write(path, 'throw new Error("ignored test ran under stock discovery");');
  assert.equal(git('status', '--porcelain'), '');
  const trackedOnly = json('--base', selection.scope.auditedAt, '--at', 'HEAD');
  assert.equal(trackedOnly.mode, 'selected');
  const stock = runNodeTests(root);
  assert.equal(stock.status, 1);
  assert.match(stock.stdout, /ignored test ran under stock discovery/);
  assert.match(stock.stdout, /# fail 1\b/);
  selection.checks.push({ id: 'ignored', path });
  save();
  const complete = json('--base', selection.scope.auditedAt, '--at', 'HEAD');
  assert.equal(complete.mode, 'full');
  assert.deepEqual(complete.fallback, [{ code: 'missing-check-file', path }]);
});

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

function runtimePlan(root, config, flags, options) {
  return JSON.parse(execFileSync(process.execPath, [...flags, cli, '--root', root, '--config', config, '--base', 'HEAD', '--json'], options));
}

test('falls back before resolving package conditions under custom Node options', (t) => {
  const { root, config, git, write, json } = fixture(t);
  write('package.json', '{"imports":{"#value":{"development":"./dev.mjs","default":"./normal.mjs"}}}');
  write('dev.mjs', 'export default 1;');
  write('normal.mjs', 'export default 1;');
  write('direct.test.mjs', "import './dev.mjs';");
  write('consumer.test.mjs', "import assert from 'node:assert/strict'; import value from '#value'; assert.equal(value, 1);");
  inventory(config, 'consumer.test.mjs', 'direct.test.mjs', 'other.test.js');
  git('add', '.');
  git('commit', '-qm', 'package conditions fixture');
  const cases = [
    { flags: ['--conditions', 'development'], inherited: '' },
    { flags: [], inherited: '"--conditions=development"' },
  ];
  for (const { flags, inherited } of cases) {
    const options = { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: inherited } };
    write('dev.mjs', 'export default 1;');
    assert.equal(spawnSync(process.execPath, [...flags, 'consumer.test.mjs'], options).status, 0);
    write('dev.mjs', 'export default 2;');
    assert.match(spawnSync(process.execPath, [...flags, 'consumer.test.mjs'], options).stderr, /AssertionError/);
    const plan = runtimePlan(root, config, flags, options);
    assert.equal(plan.mode, 'full');
    assert.equal(plan.selectedChecks.length, 3);
    assert.deepEqual(plan.fallback, [{ code: 'custom-node-resolution' }]);
  }
  assert.deepEqual(json('--base', 'HEAD').selectedChecks.map(({ path }) => path), ['direct.test.mjs']);
  const env = { ...process.env, NODE_ENV: 'development' };
  assert.equal(runtimePlan(root, config, [], { env }).mode, 'selected');
  assert.deepEqual(runtimePlan(root, config, [], { env: { ...env, NODE_PATH: root } }).fallback,
    [{ code: 'custom-node-resolution' }]);
});

test('falls back for symlink preservation passed through Node flags and inherited options', (t) => {
  const { root, config, git, write, json } = fixture(t);
  write('.gitignore', '/links/bridge.mjs\n');
  write('src/bridge.mjs', "export { default } from './value.mjs';");
  write('src/value.mjs', 'export default 1;');
  write('links/value.mjs', 'export default 1;');
  write('direct.test.mjs', "import './links/value.mjs';");
  write('consumer.test.mjs', "import assert from 'node:assert/strict'; import value from './links/bridge.mjs'; assert.equal(value, 1);");
  symlinkSync(join(root, 'src/bridge.mjs'), join(root, 'links/bridge.mjs'));
  inventory(config, 'consumer.test.mjs', 'direct.test.mjs', 'other.test.js');
  git('add', '.');
  git('commit', '-qm', 'symlink resolution fixture');
  for (const [flags, env] of [
    [['--preserve-symlinks'], {}],
    [['--preserve_symlinks'], {}],
    [[], { NODE_OPTIONS: '"--preserve-symlinks"' }],
    [[], { NODE_OPTIONS: '"--preserve_symlinks"' }],
    [[], { NODE_PRESERVE_SYMLINKS: '1' }],
  ]) {
    const options = { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', ...env } };
    write('links/value.mjs', 'export default 1;');
    assert.equal(spawnSync(process.execPath, [...flags, 'consumer.test.mjs'], options).status, 0);
    write('links/value.mjs', 'export default 2;');
    assert.match(spawnSync(process.execPath, [...flags, 'consumer.test.mjs'], options).stderr, /AssertionError/);
    const plan = runtimePlan(root, config, flags, options);
    assert.equal(plan.mode, 'full');
    assert.equal(plan.selectedChecks.length, 3);
    assert.deepEqual(plan.fallback, [{ code: 'custom-node-resolution' }]);
  }
  assert.deepEqual(json('--base', 'HEAD').selectedChecks.map(({ path }) => path), ['direct.test.mjs']);
});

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

test('falls back for a self-contained installed package with a matching entry point', (t) => {
  const { config, git, write, json } = fixture(t);
  write('.gitignore', '/node_modules/\n');
  write('package.json', '{"type":"module","workspaces":["packages/*"]}');
  write('packages/unlinked/package.json', '{"name":"unlinked","main":"./index.js"}');
  write('packages/unlinked/index.js', 'export default 1;');
  write('node_modules/ext-dep/package.json', '{"name":"ext-dep","main":"./actual.mjs","exports":"./actual.mjs"}');
  write('node_modules/ext-dep/actual.mjs', 'export default 1;');
  write('app.test.js', "import 'ext-dep'; import './lib.js';");
  inventory(config, 'app.test.js', 'other.test.js');
  git('add', '.');
  git('commit', '-qm', 'external package fixture');
  write('lib.js', 'export const x = 2;');
  const result = json('--base', 'HEAD');
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.selectedChecks.map(({ path }) => path), ['app.test.js', 'other.test.js']);
  assert.deepEqual(result.fallback,
    [{ code: 'opaque-external-dependency', path: 'app.test.js', detail: 'ext-dep' }]);
});

for (const label of ['root workspace peer', 'nested undeclared link', 'relative tracked file', 'hard-linked file']) {
  test(`falls back when an opaque installed package can load a ${label}`, (t) => {
    const { root, config, git, write, json } = fixture(t);
    const installed = 'node_modules/external-plugin';
    const workspace = 'packages/workspace-dep';
    const transitive = label === 'nested undeclared link';
    const peerLink = transitive ? `${installed}/node_modules/bridge/node_modules/workspace-dep` : 'node_modules/workspace-dep';
    write('.gitignore', '/node_modules/\n');
    if (!transitive) write('package.json', '{"private":true,"workspaces":["packages/*"]}');
    write(`${workspace}/package.json`, '{"name":"workspace-dep","main":"./value.cjs"}');
    write(`${workspace}/value.cjs`, 'module.exports = 1;');
    write(`${installed}/package.json`, JSON.stringify({
      name: 'external-plugin', main: './entry.cjs', exports: './entry.cjs',
      ...(transitive ? {} : { peerDependencies: { 'workspace-dep': '*' } }),
    }));
    const request = transitive ? 'bridge' :
      label === 'relative tracked file' ? `../../${workspace}/value.cjs` : 'workspace-dep';
    write(`${installed}/entry.cjs`, `module.exports = require(${JSON.stringify(request)});`);
    if (transitive) {
      write(`${installed}/node_modules/bridge/index.js`, "module.exports = require('workspace-dep');");
    }
    if (label === 'hard-linked file') {
      write(`${peerLink}/package.json`, '{"name":"workspace-dep","main":"./value.cjs"}');
      linkSync(join(root, workspace, 'value.cjs'), join(root, peerLink, 'value.cjs'));
    } else if (label !== 'relative tracked file') {
      mkdirSync(dirname(join(root, peerLink)), { recursive: true });
      symlinkSync(join(root, workspace), join(root, peerLink), 'junction');
    }
    write('direct.test.cjs', `require('./${workspace}/value.cjs');`);
    write('consumer.test.cjs', "require('node:assert/strict').equal(require('external-plugin'), 1);");
    inventory(config, 'consumer.test.cjs', 'direct.test.cjs', 'other.test.js');
    git('add', '.');
    git('commit', '-qm', 'workspace exposure fixture');
    assert.equal(spawnSync(process.execPath, ['consumer.test.cjs'], { cwd: root }).status, 0);
    write(`${workspace}/value.cjs`, 'module.exports = 2;');
    assert.match(spawnSync(process.execPath, ['consumer.test.cjs'], { cwd: root, encoding: 'utf8' }).stderr, /AssertionError/);
    const result = json('--base', 'HEAD');
    assert.equal(result.mode, 'full');
    assert.deepEqual(result.selectedChecks.map(({ path }) => path), ['consumer.test.cjs', 'direct.test.cjs', 'other.test.js']);
    assert.deepEqual(result.fallback,
      [{ code: 'opaque-external-dependency', path: 'consumer.test.cjs', detail: 'external-plugin' }]);
  });
}

for (const [label, createLoader, actual, extension] of [
  ['an escaped require binding', "const load = require;", 'value.cjs', 'cjs'],
  ['an extracted module.require method', "const load = module.require.bind(module);", 'value.cjs', 'cjs'],
  ['a computed CommonJS method', "const key = 'require'; const load = module[key].bind(module);", 'value.cjs', 'cjs'],
  ['a destructured CommonJS module method', "const { require: method } = module; const load = method.bind(module);", 'value.cjs', 'cjs'],
  ['the CommonJS wrapper arguments', "const load = arguments[1];", 'value.cjs', 'cjs'],
  ['a shadowed require binding', "function factory(require) { return require; } const load = factory(module.require.bind(module));", 'value.cjs', 'cjs'],
  ['sloppy this.process access', "function factory() { return this.process.getBuiltinModule('node:module').createRequire(__filename); } const load = factory();", 'value.cjs', 'cjs'],
  ['sloppy this.process in a nested ordinary function', "function outer() { function inner() { return this.process.getBuiltinModule('node:module').createRequire(__filename); } return inner(); } const load = outer();", 'value.cjs', 'cjs'],
  ['receiver-independent loader property access', "const container = { receiver: process }; const get = container.receiver.getBuiltinModule; const load = get('node:module').createRequire(__filename);", 'value.cjs', 'cjs'],
  ['an aliased named factory', "import { createRequire as factory } from 'node:module'; const load = factory(import.meta.url);", 'value.cjs', 'mjs'],
  ['a namespace factory with an altered base', "import * as Module from 'node:module'; const load = Module.createRequire(new URL('./sub/check.cjs', import.meta.url));", 'sub/value.cjs', 'mjs'],
  ['a destructured CommonJS factory', "const { createRequire: factory } = require('module'); const load = factory(__filename);", 'value.cjs', 'cjs'],
  ['a destructured process loader', "const { getBuiltinModule: get } = process; const load = get('node:module').createRequire(import.meta.url);", 'value.cjs', 'mjs'],
  ['an aliased process object with a computed method name', "const proc = process; const key = 'getBuiltinModule'; const load = proc[key]('module').createRequire(import.meta.url);", 'value.cjs', 'mjs'],
  ['computed access through the global object', "const key = 'process'; const target = 'node:module'; const load = globalThis[key].getBuiltinModule(target).createRequire(import.meta.url);", 'value.cjs', 'mjs'],
  ['a dynamic built-in request on the process object', "const target = 'node:module'; const load = process.getBuiltinModule(target).createRequire(import.meta.url);", 'value.cjs', 'mjs'],
  ['an aliased named node:process import', "import { getBuiltinModule as get } from 'node:process'; const load = get('module').createRequire(import.meta.url);", 'value.cjs', 'mjs'],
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

for (const [builtin, binding, argument, assertion] of [
  ['node:module', '_load', 'target', 'globalThis.fixtureValue'],
  ['node:module', '_preloadModules', '[target]', 'globalThis.fixtureValue'],
  ['node:process', 'getBuiltinModule', "'node:module'", "loaded.createRequire(import.meta.url)(target)"],
]) {
  for (const reexport of [false, true]) {
    const form = reexport ? 're-export' : 'named import';
    test(`falls back for a ${form} of ${builtin} ${binding} under an alias`, (t) => {
      const { root, config, git, write, json } = fixture(t);
      const consumer = 'consumer.test.mjs';
      const source = reexport ? 'loader.mjs' : consumer;
      if (reexport) write(source, `export { ${binding} as loader } from '${builtin}';`);
      write('value.cjs', 'module.exports = globalThis.fixtureValue = 1;');
      write('direct.test.cjs', "require('./value.cjs');");
      write(consumer, `
        import assert from 'node:assert/strict';
        import { fileURLToPath } from 'node:url';
        import { ${reexport ? 'loader' : binding} as invoke } from '${reexport ? './loader.mjs' : builtin}';
        const target = fileURLToPath(new URL('./value.cjs', import.meta.url));
        const loaded = invoke(${argument});
        assert.equal(${assertion}, 1);
      `);
      inventory(config, consumer, 'direct.test.cjs', 'other.test.js');
      git('add', '.');
      git('commit', '-qm', 'builtin alias fixture');
      const options = { cwd: root, encoding: 'utf8' };
      const before = spawnSync(process.execPath, [consumer], options);
      write('value.cjs', 'module.exports = globalThis.fixtureValue = 2;');
      if (before.status === 0) {
        assert.match(spawnSync(process.execPath, [consumer], options).stderr, /AssertionError/);
      } else {
        // Undocumented loader exports may disappear on another Node release.
        assert.ok(before.stderr.includes(`does not provide an export named '${binding}'`), before.stderr);
      }
      const plan = json('--base', 'HEAD');
      assert.equal(plan.mode, 'full');
      assert.equal(plan.selectedChecks.length, 3);
      assert.ok(plan.fallback.some(({ code, path, detail }) =>
        code === 'unverified-module-loader' && path === source && detail === builtin));
    });
  }
}

test('named imports and re-exports from loader built-ins share the same fallback', (t) => {
  const { config, git, write, json } = fixture(t);
  write('consumer.test.mjs', "import { isBuiltin } from 'node:module'; import './process.mjs'; void isBuiltin;");
  write('process.mjs', "export { cwd as workingDirectory } from 'node:process';");
  inventory(config, 'consumer.test.mjs', 'legacy.test.cjs');
  git('add', '.');
  git('commit', '-qm', 'loader builtin fixture');
  write('legacy.cjs', 'module.exports = 2;');
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'full');
  assert.deepEqual(plan.fallback, [
    { code: 'unverified-module-loader', path: 'consumer.test.mjs', detail: 'node:module' },
    { code: 'unverified-module-loader', path: 'process.mjs', detail: 'node:process' },
  ]);
});

for (const [label, base, initializer, mode] of [
  ['base constructor', '', 'this.callback = this.onReady.bind(this);', 'selected'],
  ['constructor arrow', '', 'this.callback = (() => this.onReady.bind(this))();', 'selected'],
  ['ordinary nested function', '', `
    function bind() { return this.onReady.bind(this); }
    this.callback = bind.call({ onReady() { return true; } });
  `, 'full'],
  ['derived constructor', 'extends class {}', 'super(); this.callback = this.onReady.bind(this);', 'full'],
  ['escaped constructor instance', '', 'this.callback = (() => this.onReady).call(this);', 'full'],
  ['computed constructor method', '', "const name = 'onReady'; this.callback = this[name].bind(this);", 'full'],
]) {
  test(`checks callback receiver scope for ${label}`, (t) => {
    const { root, config, git, write, json } = fixture(t);
    write('service.cjs', `
      const { EventEmitter } = require('node:events');
      class Service ${base} {
        constructor() { ${initializer} this.events = new EventEmitter(); }
        onReady() { return true; }
      }
      module.exports = Service;
    `);
    write('service.test.cjs', `
      const assert = require('node:assert/strict');
      const Service = require('./service.cjs');
      assert.equal(new Service().callback(), true);
    `);
    inventory(config, 'legacy.test.cjs', 'other.test.js', 'service.test.cjs');
    git('add', '.');
    git('commit', '-qm', 'callback receiver fixture');
    assert.equal(spawnSync(process.execPath, ['service.test.cjs'], { cwd: root }).status, 0);
    write('legacy.cjs', 'module.exports = 2;');
    const plan = json('--base', 'HEAD');
    assert.equal(plan.mode, mode, JSON.stringify(plan.fallback));
    if (mode === 'selected') {
      assert.deepEqual(plan.selectedChecks.map(({ path }) => path), ['legacy.test.cjs']);
      assert.deepEqual(plan.fallback, []);
    } else {
      assert.equal(plan.selectedChecks.length, 3);
      assert.deepEqual(plan.fallback, [{ code: 'unverified-module-loader', path: 'service.cjs', detail: 'this' }]);
    }
  });
}

test('direct literal require and module.require with ordinary built-ins still prune', (t) => {
  const { config, git, write, json } = fixture(t);
  write('direct.test.cjs', "require('node:fs'); require('./legacy.cjs');");
  write('module.test.cjs', "module.require('node:path'); module.require('./legacy.cjs');");
  inventory(config, 'direct.test.cjs', 'module.test.cjs', 'other.test.js');
  git('add', '.');
  git('commit', '-qm', 'direct CommonJS fixtures');
  write('legacy.cjs', 'module.exports = 2;');
  const result = json('--base', 'HEAD');
  assert.equal(result.mode, 'selected', JSON.stringify(result.fallback));
  assert.deepEqual(result.selectedChecks.map(({ path }) => path), ['direct.test.cjs', 'module.test.cjs']);
});

test('changing module metadata can rebase a direct literal require', (t) => {
  const { root, config, git, write, json } = fixture(t);
  write('value.cjs', 'module.exports = 7;');
  write('sub/value.cjs', 'module.exports = 1;');
  write('direct.test.cjs', "require('./sub/value.cjs');");
  write('consumer.test.cjs', `
    module.filename = __dirname + '/sub/consumer.cjs';
    require('node:assert/strict').equal(require('./value.cjs'), 1);
  `);
  inventory(config, 'consumer.test.cjs', 'direct.test.cjs', 'other.test.js');
  git('add', '.');
  git('commit', '-qm', 'rebased CommonJS fixture');
  assert.equal(spawnSync(process.execPath, ['consumer.test.cjs'], { cwd: root }).status, 0);
  write('sub/value.cjs', 'module.exports = 2;');
  assert.match(spawnSync(process.execPath, ['consumer.test.cjs'], { cwd: root, encoding: 'utf8' }).stderr, /AssertionError/);
  const plan = json('--base', 'HEAD');
  assert.equal(plan.mode, 'full');
  assert.equal(plan.selectedChecks.length, 3);
  assert.deepEqual(plan.fallback, [{ code: 'unverified-module-loader', path: 'consumer.test.cjs', detail: 'module' }]);
});

function instrumentedPlan(root, config, setup) {
  const driver = join(dirname(root), 'instrumented-plan.mjs');
  writeFileSync(driver, `
    import { syncBuiltinESMExports } from 'node:module';
    ${setup}
    syncBuiltinESMExports();
    await import(${JSON.stringify(pathToFileURL(cli).href)});
  `);
  return JSON.parse(execFileSync(process.execPath,
    [driver, '--root', root, '--config', config, '--json', '--base', 'HEAD'],
    { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' }));
}

test('a stuck ESM resolver child is killed and triggers graph fallback', (t) => {
  const { root, config, write } = fixture(t);
  write('lib.js', 'export const x = 2;');
  const evidence = join(dirname(root), 'resolver-timeout.json');
  const result = instrumentedPlan(root, config, `
    import childProcess from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const exec = childProcess.execFileSync;
    childProcess.execFileSync = (file, args, options) => {
      if (!args.includes('--experimental-import-meta-resolve')) return exec(file, args, options);
      try {
        return exec(file, ['--eval', 'setInterval(() => {}, 1000)'], {
          ...options, input: Buffer.alloc(512 * 1024), timeout: 100,
        });
      } catch (error) {
        writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({
          timeout: options.timeout, killSignal: options.killSignal, childError: error.code,
        }));
        throw error;
      }
    };
  `);
  assert.deepEqual(JSON.parse(readFileSync(evidence, 'utf8')),
    { timeout: 10000, killSignal: 'SIGKILL', childError: 'ETIMEDOUT' });
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.fallback, [{ code: 'graph-failure' }]);
  assert.equal(result.selectedChecks.length, 4);
});

test('a changed symlink loop still emits a full plan with its original reason', (t) => {
  const { root, git, json } = fixture(t);
  const path = 'asset-link';
  symlinkSync('lib.js', join(root, path));
  git('add', path);
  git('commit', '-qm', 'asset symlink');
  rmSync(join(root, path));
  symlinkSync(path, join(root, path));
  const result = json('--base', 'HEAD');
  assert.equal(result.mode, 'full');
  assert.equal(result.selectedChecks.length, 4);
  assert.deepEqual(result.fallback, [
    { code: 'selector-identity-uncertain', path, detail: 'ELOOP' },
    { code: 'special-file', path },
  ]);
});

test('a denied identity lookup preserves the reasons already found by Git', (t) => {
  const { root, config, git } = fixture(t);
  const path = 'asset-link';
  symlinkSync('lib.js', join(root, path));
  git('add', path);
  const result = instrumentedPlan(root, config, `
    import fs from 'node:fs';
    const stat = fs.statSync;
    fs.statSync = (path, options) => {
      if (path === ${JSON.stringify(join(realpathSync(root), path))} && options?.bigint) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return stat(path, options);
    };
  `);
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.fallback, [
    { code: 'selector-identity-uncertain', path, detail: 'EACCES' },
    { code: 'special-file', path },
  ]);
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
  const { git, write, json } = fixture(t);
  assert.equal(json('--base', 'missing').fallback[0].code, 'incomplete-diff');
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    git('update-index', `--${flag}`, 'lazy.js');
    write('lazy.js', 'export default 2;');
    assert.equal(git('diff', '--raw'), '');
    assert.deepEqual(json().fallback, [{ code: 'incomplete-index', path: 'lazy.js' }]);
    assert.deepEqual(json('--at', 'HEAD').fallback, [{ code: 'incomplete-index', path: 'lazy.js' }]);
    write('lazy.js', 'export default 1;\n');
    git('update-index', `--no-${flag}`, 'lazy.js');
  }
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
  const { root, write, run, git } = fixture(t);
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

  const uppercase = join(root, 'CONFIG/SELECTION.JSON');
  // Use a file-identity alias even on a case-sensitive filesystem.
  const alias = existsSync(uppercase) ? uppercase : join(dirname(root), 'SELECTION.JSON');
  if (alias !== uppercase) linkSync(join(root, cfg), alias);
  const aliased = JSON.parse(run('--json', '--base', 'HEAD', '--config', alias));
  assert.deepEqual(aliased, result);
  const distinct = join(dirname(root), 'distinct.json');
  writeFileSync(distinct, JSON.stringify({ checks, policy: {} }));
  const external = JSON.parse(run('--json', '--base', 'HEAD', '--config', distinct));
  assert.equal(external.mode, 'selected');
  assert.deepEqual(external.selectedChecks.map(({ id }) => id), ['app']);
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
