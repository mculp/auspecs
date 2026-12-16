import { execFileSync } from 'node:child_process';
import { closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readlinkSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fingerprint, isRepoPath } from './planner.js';
import { gitMarker, scopeLinkAudit } from './repo-path.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const conversionAttributes = new Set(['text', 'crlf', 'eol', 'ident', 'filter', 'working-tree-encoding']);

function gitRunner(root, offline = false) {
  return (args, input) => execFileSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      // Older Git can ignore GIT_NO_LAZY_FETCH. Block its fetch transports too.
      ...(offline && { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }),
    },
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function paths(output) {
  const value = decoder.decode(output);
  if (!value) return [];
  if (!value.endsWith('\0')) throw new Error('Incomplete Git paths.');
  return value.slice(0, -1).split('\0');
}

function* indexEntries(git) {
  for (const entry of paths(git(['ls-files', '-v', '--stage', '-z', '--']))) {
    const record = /^([a-z]) (\d{6}) ([0-9a-f]+) ([0-3])\t([\s\S]*)$/i.exec(entry);
    if (!record) throw new Error('Unexpected index record.');
    if (!isRepoPath(record[5])) throw new Error('Unexpected index path.');
    yield record.slice(1);
  }
}

function parseDiff(output) {
  const fields = paths(output);
  const changes = [];
  for (let i = 0; i < fields.length;) {
    const header = /^:(\d{6}) (\d{6}) \w+ \w+ ([A-Z])\d*$/.exec(fields[i++]);
    if (!header) throw new Error('Unexpected Git diff record.');
    const [, oldMode, newMode, status] = header;
    const twoPaths = status === 'R' || status === 'C';
    const from = twoPaths ? fields[i++] : undefined;
    const path = fields[i++];
    if (!isRepoPath(path) || (twoPaths && !isRepoPath(from))) {
      throw new Error('Unexpected Git diff path.');
    }
    const special = [oldMode, newMode].some((mode) => !['000000', '100644', '100755'].includes(mode));
    changes.push({ status, path, from, special });
  }
  return changes;
}

export function repositoryRoot(start, { offline = false } = {}) {
  const git = gitRunner(start, offline);
  return realpathSync(decoder.decode(git(['rev-parse', '--show-toplevel'])).replace(/\n$/, ''));
}

function diff(git, ...range) {
  return git(['diff', '--raw', '-z', '--no-abbrev', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', '--find-renames', ...range, '--']);
}

function commit(git, ref) {
  return decoder.decode(git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
}

function commitConfigBlob(git, tip, path) {
  return decoder.decode(git(['rev-parse', '--verify', '--end-of-options', `${tip}:${path}`])).trim();
}

function privateObjectPaths(root, git) {
  const admin = join(root, '.git');
  const objects = join(admin, 'objects');
  try {
    if (!lstatSync(admin, { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(objects, { throwIfNoEntry: false })?.isDirectory() || realpathSync(objects) !== objects) return;
    const [dir, common, store, format, ...rest] = decoder.decode(git([
      'rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir',
      '--git-path', 'objects', '--show-object-format=storage',
    ])).replace(/\n$/, '').split('\n');
    if (dir !== admin || common !== admin || store !== objects || rest.length) return;
    if (format !== 'sha1' && format !== 'sha256') return;
    const digits = format === 'sha1' ? 40 : 64;
    // Local clones share object payloads and Git's private indexes.
    const loose = `[a-f0-9]{2}/[a-f0-9]{${digits - 2}}`;
    const pack = `pack/pack-[a-f0-9]{${digits}}\\.(?:pack|idx|rev|bitmap|mtimes)`;
    const splitGraph = `commit-graphs/(?:commit-graph-chain|graph-[a-f0-9]{${digits}}\\.graph)`;
    const info = `info/(?:commit-graph|packs|${splitGraph})`;
    return new RegExp(`^\\.git/objects/(?:${loose}|${pack}|pack/multi-pack-index|${info})$`);
  } catch {
    // Keep inspecting all regular files when Git's storage layout is unclear.
  }
}

function uniqueMergeBase(git, base, head) {
  const bases = decoder.decode(git(['merge-base', '--all', base, head])).trim().split('\n');
  if (bases.length !== 1) throw new Error('Ambiguous merge base.');
  return bases[0];
}

function ciHistoryIssue(root, git, { base, head }) {
  try {
    const grafts = decoder.decode(git(['rev-parse', '--git-path', 'info/grafts'])).replace(/\n$/, '');
    if (process.env.GIT_GRAFT_FILE !== undefined || process.env.GIT_SHALLOW_FILE !== undefined ||
        lstatSync(resolve(root, grafts), { throwIfNoEntry: false })) return 'ci-history-unverified';
    if (decoder.decode(git(['rev-parse', '--is-shallow-repository'])).trim() !== 'false') {
      return 'shallow-history';
    }
    if (commit(git, base) !== base || commit(git, head) !== head) return 'ci-history-unverified';
    // Merge-base alone can succeed before reaching a missing parent. Walk both
    // histories with the commit graph cache disabled to check the objects.
    git(['-c', 'core.commitGraph=false', 'rev-list', '--quiet', base, head, '--']);
  } catch {
    return 'ci-history-unverified';
  }
}

export function readSubmoduleCheckout(root, oid, pinned) {
  try {
    if (!lstatSync(root).isDirectory() || realpathSync(root) !== root) return null;
    const marker = gitMarker(root);
    if (!marker || repositoryRoot(root) !== root) return null;
    const { refs, issues, gitlinks } = readChangeSet(root, {
      base: oid, at: pinned ? oid : undefined, verifyWorktree: true, sameCommitCheckout: true,
    });
    if (refs.head === oid && !issues.some(({ code }) => code === 'snapshot-not-checked-out')) {
      return { marker, issues, gitlinks };
    }
  } catch {
    // An unavailable worktree or unreadable marker cannot identify an initialized submodule.
  }
  return null;
}

function rawBlobId(file, algorithm, buffer) {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    const hash = createHash(algorithm).update(`blob ${size}\0`);
    let length;
    while ((length = readSync(fd, buffer)) !== 0) hash.update(buffer.subarray(0, length));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function verifyStatSettings(git, issues) {
  const checkStat = decoder.decode(git(['config', '--null', '--default=default', '--get', 'core.checkStat']));
  if (checkStat.toLowerCase() !== 'default\0') {
    issues.push({ code: 'relaxed-git-stat', detail: 'core.checkStat' });
  }
  for (const detail of ['core.trustctime', 'core.fileMode']) {
    const enabled = decoder.decode(git(['config', '--null', '--type=bool', '--default=true', '--get', detail]));
    if (enabled !== 'true\0') issues.push({ code: 'relaxed-git-stat', detail });
  }
}

function verifyCheckoutBytes(root, git, tracked, issues, code, changedBytes = new Set()) {
  if (!tracked.size) return;
  const input = `${[...tracked.keys()].join('\0')}\0`;
  const attributes = paths(git(['check-attr', '--all', '--stdin', '-z'], input));
  if (attributes.length % 3 !== 0) throw new Error('Incomplete Git attributes.');
  const autocrlf = decoder.decode(git(['config', '--default=false', '--get', 'core.autocrlf'])).trim();
  const candidates = new Set(/^(?:false|no|off|0)$/i.test(autocrlf) ? [] : tracked.keys());
  for (let i = 0; i < attributes.length; i += 3) {
    if (conversionAttributes.has(attributes[i + 1])) candidates.add(attributes[i]);
  }
  if (!candidates.size) return;
  const algorithm = decoder.decode(git(['rev-parse', '--show-object-format'])).trim();
  const buffer = Buffer.alloc(64 * 1024);
  for (const path of candidates) {
    if (changedBytes.has(path)) continue;
    const file = resolve(root, path);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file ||
        rawBlobId(file, algorithm, buffer) !== tracked.get(path)) {
      issues.push({ code, path });
    }
  }
}

function verifyAuditConfig(git, { auditedAt, head, configPath, tracked, changes, auditChanges, issues }) {
  if (!configPath || changes.some(({ path, from }) => path === configPath || from === configPath)) return;
  const history = decoder.decode(git(['log', '--full-history', '-m',
    '--no-patch', '--no-notes', '--no-show-signature', '--format=%H %P',
    `${auditedAt}..${head}`, '--', `:(literal)${configPath}`])).trim();
  const [entry, ...others] = history ? history.split('\n') : [];
  const parents = entry?.split(' ').slice(1) ?? [];
  const index = auditChanges.findIndex(({ path }) => path === configPath);
  const recorded = auditChanges[index];
  if (tracked.has(configPath) && !history && !recorded) return;
  // A path-limited full history checks each merge against its parents and
  // retains intervening edits even if the final tree restores the same bytes.
  if (tracked.has(configPath) && parents.length === 1 && parents[0] === auditedAt && !others.length &&
      recorded?.status === 'A' && !recorded.special && !recorded.from) {
    auditChanges.splice(index, 1);
    return true;
  }
  issues.push({ code: 'scope-audit-drift', path: configPath, detail: auditedAt });
}

function cumulativeChanges(git, auditedAt, tip, net, introducedConfig) {
  // Inspect each parent diff, including changes later reverted. Renames appear
  // as deletions and additions so their old paths stay visible.
  const history = parseDiff(git(['log', '--format=', '--full-history', '--diff-merges=separate', '--root',
    '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none',
    '--no-notes', '--no-show-signature', '--no-decorate', '--no-color', `${auditedAt}..${tip}`, '--']));
  const changes = [...net, ...history].filter(({ path }) => path !== introducedConfig);
  return [...new Map(changes.map((change) => [JSON.stringify(change), change])).values()];
}

function predecessorLink(git, algorithm, path, oid, directories, files) {
  const bytes = git(['cat-file', 'blob', oid]);
  const actual = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const target = decoder.decode(bytes);
  if (actual !== oid || !Buffer.from(target).equals(bytes) || /[\\:\x00-\x1f\x7f]/.test(target)) {
    throw new Error('Invalid predecessor link bytes.');
  }
  const parts = target.split('/');
  const leaf = parts.pop();
  const directory = path.split('/').slice(0, -1);
  for (const part of parts) {
    // Check each component in the tree. Normalizing first would hide a
    // missing directory or a link followed by a parent traversal.
    if (part === '.') continue;
    if (part === '..' && directory.length) {
      directory.pop();
    } else {
      directory.push(part);
      if (!part || !directories.has(directory.join('/'))) throw new Error('Invalid predecessor link directory.');
    }
  }
  if (!files.has([...directory, leaf].join('/'))) throw new Error('Predecessor link needs a regular in-tree target.');
  return { target, bytes };
}

export async function withPredecessorSnapshot(root, changeSet, inspect) {
  const git = gitRunner(root, true);
  const dir = mkdtempSync(join(tmpdir(), 'auspex-predecessor-'));
  try {
    const snapshot = realpathSync(dir);
    const files = new Set();
    const directories = new Set();
    const links = new Map();
    const edited = new Set(changeSet.changes.flatMap(({ path, from }) => from ? [path, from] : [path]));
    const algorithm = decoder.decode(git(['rev-parse', '--show-object-format'])).trim();
    const buffer = Buffer.alloc(64 * 1024);
    for (const entry of paths(git(['ls-tree', '-r', '-t', '-z', '--full-tree', changeSet.refs.mergeBase]))) {
      const match = /^(040000 tree|100644 blob|100755 blob|120000 blob) ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
      if (!match) throw new Error('Unsupported predecessor tree entry.');
      const [, mode, oid, path] = match;
      if (!isRepoPath(path) || /[\\:]|(?:^|\/)\.git(?:\/|$)/i.test(path) ||
          (process.platform === 'win32' && path.split('/').some((part) =>
            /[<>"|?*\x01-\x1f]|[ .]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(part)))) {
        throw new Error('Invalid predecessor path.');
      }
      const target = resolve(snapshot, path);
      if (mode === '040000 tree') {
        mkdirSync(target);
        if (realpathSync(target) !== target) throw new Error('Invalid predecessor directory.');
        directories.add(path);
        continue;
      }
      if (mode === '120000 blob') {
        if (edited.has(path)) throw new Error('Changed predecessor link.');
        links.set(path, oid);
        continue;
      }
      if (edited.has(path)) {
        writeFileSync(target, git(['cat-file', 'blob', oid]), { flag: 'wx', mode: Number.parseInt(mode.slice(0, 6), 8) & 0o777 });
      } else {
        const source = resolve(root, path);
        if (!lstatSync(source).isFile() || realpathSync(source) !== source) throw new Error('Invalid checkout file.');
        copyFileSync(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      }
      if (realpathSync(target) !== target || rawBlobId(target, algorithm, buffer) !== oid) {
        throw new Error('Predecessor file differs from its Git blob.');
      }
      files.add(path);
    }
    const provenLinks = [...links].map(([path, oid]) => [path, predecessorLink(git, algorithm, path, oid, directories, files)]);
    for (const [path, { target, bytes }] of provenLinks) {
      const link = resolve(snapshot, path);
      symlinkSync(target, link, 'file');
      if (!readlinkSync(link, { encoding: 'buffer' }).equals(bytes)) throw new Error('Predecessor link differs from its Git blob.');
    }
    for (const path of links.keys()) files.add(path);
    return await inspect(snapshot, files, new Set(links.keys()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function readChangeSet(root, {
  base = 'origin/main', at, auditedAt, configPath, verifyWorktree = false, sameCommitCheckout = false, ci,
} = {}) {
  const git = gitRunner(root, Boolean(ci));
  if (ci) {
    base = ci.base ?? null;
    at = ci.head ?? null;
  }
  const refs = {
    mode: ci ? (ci.name ? `ci-${ci.name}` : 'ci') : (at === undefined ? 'worktree' : 'commit'),
    baseRef: base,
    headRef: at ?? 'HEAD',
    base: null,
    head: null,
    mergeBase: null,
    ...(ci?.policy && { policy: ci.policy }),
  };
  const issues = [];
  const changes = [];
  const files = new Set();
  const gitlinks = new Map();
  const auditChanges = [];
  const result = { refs, changes, issues, digest: null, files, gitlinks,
    ...(auditedAt !== undefined && { auditChanges }) };
  const scopedWorktree = at === undefined && auditedAt !== undefined;
  const verifyWorkspaceBytes = at === undefined && (scopedWorktree || verifyWorktree);
  const verifyCheckout = at !== undefined || verifyWorkspaceBytes;
  function fallback(code) {
    issues.push({ code });
    return result;
  }
  try {
    if (ci) {
      const issue = ci.issue?.code ?? ciHistoryIssue(root, git, ci);
      if (issue) return fallback(issue);
    }
    const checkedOut = commit(git, 'HEAD');
    refs.head = at === undefined ? checkedOut : commit(git, at);
    refs.base = commit(git, base);
    if (!ci && !(sameCommitCheckout && refs.base === refs.head) &&
        decoder.decode(git(['rev-parse', '--is-shallow-repository'])).trim() === 'true') {
      issues.push({ code: 'shallow-history' });
    }
    try {
      refs.mergeBase = uniqueMergeBase(git, refs.base, refs.head);
    } catch (error) {
      if (ci) return fallback('ci-ancestry-unverified');
      throw error;
    }
    if (ci?.name === 'push' && refs.mergeBase !== refs.base) return fallback('ci-ancestry-unverified');
    if (ci && refs.mergeBase !== ci.predecessor) return fallback('ci-predecessor-sha-mismatch');
    if (verifyCheckout) verifyStatSettings(git, issues);

    // Lowercase index tags mark assume-unchanged paths. S marks skip-worktree.
    const tracked = new Map();
    for (const [tag, mode, oid, stage, path] of indexEntries(git)) {
      if (/^[a-zS]$/.test(tag)) issues.push({ code: 'incomplete-index', path });
      if (stage === '0' && ['100644', '100755'].includes(mode)) tracked.set(path, oid);
      if (stage === '0' && mode === '160000') gitlinks.set(path, oid);
      // Git can materialize a symlink as a file containing the link target.
      if (verifyCheckout && stage === '0' && mode === '120000' &&
          lstatSync(resolve(root, path), { throwIfNoEntry: false })?.isFile()) {
        issues.push({ code: 'materialized-symlink', path });
      }
      files.add(path);
    }
    const untracked = paths(git(['ls-files', '--others', '--exclude-standard', '-z']));
    for (const path of untracked) {
      if (!isRepoPath(path)) throw new Error('Unexpected untracked path.');
      files.add(path);
    }
    const committed = diff(git, refs.mergeBase, refs.head);
    const staged = diff(git, '--cached', checkedOut);
    const unstaged = diff(git);
    if (at !== undefined && checkedOut !== refs.head) issues.push({ code: 'snapshot-not-checked-out' });
    if (at !== undefined && (staged.length || unstaged.length || untracked.length)) {
      issues.push({ code: 'snapshot-worktree-dirty' });
    }
    if (at !== undefined && !issues.length) verifyCheckoutBytes(root, git, tracked, issues, 'snapshot-converted-bytes');
    const workspaceBytes = new Set(untracked);
    changes.push(...parseDiff(committed));
    const workspaceChanges = [];
    if (at === undefined) {
      const unstagedChanges = parseDiff(unstaged);
      workspaceChanges.push(...parseDiff(staged), ...unstagedChanges);
      for (const { path } of unstagedChanges) workspaceBytes.add(path);
      for (const path of untracked) workspaceChanges.push({ status: '?', path });
    }
    changes.push(...workspaceChanges);
    const changedPaths = new Set(changes.map(({ path }) => path));
    if (verifyWorkspaceBytes) {
      // The runner sees the checkout even when Git recorded normalized bytes
      // in the index or commit. Hash requested files before trusting them.
      for (const path of changedPaths) workspaceBytes.add(path);
      if (!issues.length) verifyCheckoutBytes(root, git, tracked, issues, 'worktree-converted-bytes', workspaceBytes);
    }

    let auditDiff;
    if (auditedAt !== undefined) {
      try {
        if (commit(git, auditedAt) !== auditedAt) throw new Error('Expected a full audit commit ID.');
        git(['merge-base', '--is-ancestor', auditedAt, refs.head]);
        auditDiff = diff(git, auditedAt, refs.head);
        auditChanges.push(...parseDiff(auditDiff), ...workspaceChanges);
        const introduced = verifyAuditConfig(git, {
          auditedAt, head: refs.head, configPath, tracked, changes, auditChanges, issues,
        });
        if (ci && !issues.length) {
          const predecessor = refs.mergeBase;
          git(['merge-base', '--is-ancestor', auditedAt, predecessor]);
          const configBlob = configPath && tracked.get(configPath);
          if (!configBlob || commitConfigBlob(git, predecessor, configPath) !== configBlob) {
            issues.push({ code: 'scope-audit-drift', path: configPath ?? undefined, detail: auditedAt });
          } else {
            const introducedConfig = introduced ? configPath : undefined;
            const headChanges = cumulativeChanges(git, auditedAt, refs.head, auditChanges, introducedConfig);
            const historyPaths = new Set(headChanges.map(({ path }) => path));
            if (changes.some(({ path, from }) => !historyPaths.has(path) || (from && !historyPaths.has(from)))) {
              throw new Error('Event paths are missing from the scope history.');
            }
            const linkAudit = scopeLinkAudit(root, tracked, privateObjectPaths(root, git));
            result.ciScope = {
              head: headChanges,
              predecessor: cumulativeChanges(git, auditedAt, predecessor,
                parseDiff(diff(git, auditedAt, predecessor)), introducedConfig),
              ...(linkAudit && { linkAudit }),
            };
          }
        }
      } catch {
        issues.push({ code: 'scope-audit-unavailable', detail: auditedAt });
      }
    }

    const fileDigests = [];
    for (const path of [...changedPaths].sort()) {
      const file = resolve(root, path);
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info) {
        if (!changes.some((change) => change.path === path && change.status === 'D') &&
            !changes.some((change) => change.from === path)) {
          issues.push({ code: 'changed-file-missing', path });
        }
      } else if (info.isFile() && realpathSync(file) === file) {
        if (at === undefined && workspaceBytes.has(path)) {
          fileDigests.push([path, info.mode, createHash('sha256').update(readFileSync(file)).digest('hex')]);
        }
      } else {
        issues.push({ code: 'special-file', path });
      }
    }
    for (const change of changes) {
      if (change.special) issues.push({ code: 'special-file', path: change.path });
    }
    result.digest = fingerprint([
      committed.toString('base64'), staged.toString('base64'), unstaged.toString('base64'),
      untracked, fileDigests, ...(auditDiff ? [auditDiff.toString('base64')] : []),
      ...(result.ciScope ? [result.ciScope] : []),
    ]);
  } catch {
    issues.push({ code: 'incomplete-diff' });
  }
  return result;
}
