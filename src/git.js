import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fingerprint, isRepoPath } from './planner.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function git(root, ...args) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: root,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function paths(output) {
  const value = decoder.decode(output);
  if (!value) return [];
  if (!value.endsWith('\0')) throw new Error('Incomplete Git paths.');
  return value.slice(0, -1).split('\0');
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

export function repositoryRoot(start) {
  return realpathSync(decoder.decode(git(start, 'rev-parse', '--show-toplevel')).replace(/\n$/, ''));
}

function diff(root, ...range) {
  return git(root, 'diff', '--raw', '-z', '--no-abbrev', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', '--find-renames', ...range, '--');
}

function commit(root, ref) {
  return decoder.decode(git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)).trim();
}

export function readChangeSet(root, { base = 'origin/main', at } = {}) {
  const refs = {
    mode: at === undefined ? 'worktree' : 'commit',
    baseRef: base,
    headRef: at ?? 'HEAD',
    base: null,
    head: null,
    mergeBase: null,
  };
  const issues = [];
  const changes = [];
  const files = new Set();
  let digest = null;
  try {
    const checkedOut = commit(root, 'HEAD');
    refs.head = at === undefined ? checkedOut : commit(root, at);
    refs.base = commit(root, base);
    if (decoder.decode(git(root, 'rev-parse', '--is-shallow-repository')).trim() === 'true') {
      issues.push({ code: 'shallow-history' });
    }
    const bases = decoder.decode(git(root, 'merge-base', '--all', refs.base, refs.head)).trim().split('\n');
    if (bases.length !== 1) throw new Error('Ambiguous merge base.');
    [refs.mergeBase] = bases;

    // Lowercase index tags mark assume-unchanged paths. S marks skip-worktree.
    for (const entry of paths(git(root, 'ls-files', '-v', '-z'))) {
      const path = entry.slice(2);
      if (!isRepoPath(path)) throw new Error('Unexpected index path.');
      if (/^[a-zS] /.test(entry)) issues.push({ code: 'incomplete-index', path });
      files.add(path);
    }
    const untracked = paths(git(root, 'ls-files', '--others', '--exclude-standard', '-z'));
    for (const path of untracked) {
      if (!isRepoPath(path)) throw new Error('Unexpected untracked path.');
      files.add(path);
    }
    const committed = diff(root, refs.mergeBase, refs.head);
    const staged = diff(root, '--cached', checkedOut);
    const unstaged = diff(root);
    if (at !== undefined && checkedOut !== refs.head) issues.push({ code: 'snapshot-not-checked-out' });
    if (at !== undefined && (staged.length || unstaged.length || untracked.length)) {
      issues.push({ code: 'snapshot-worktree-dirty' });
    }
    const workspaceBytes = new Set(untracked);
    changes.push(...parseDiff(committed));
    if (at === undefined) {
      const unstagedChanges = parseDiff(unstaged);
      changes.push(...parseDiff(staged), ...unstagedChanges);
      for (const { path } of unstagedChanges) workspaceBytes.add(path);
      for (const path of untracked) changes.push({ status: '?', path });
    }

    const fileDigests = [];
    for (const path of [...new Set(changes.map((change) => change.path))].sort()) {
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
    digest = fingerprint([
      committed.toString('base64'), staged.toString('base64'), unstaged.toString('base64'),
      untracked, fileDigests,
    ]);
  } catch {
    issues.push({ code: 'incomplete-diff' });
  }
  return { refs, changes, issues, digest, files };
}
