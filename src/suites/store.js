import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync,
  writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fingerprint, isRepoPath } from '../planner.js';
import { matcher } from './patterns.js';

const keptPasses = 4;
const dayMs = 86_400_000;
// A pass can depend on the date, so it is not trusted forever.
export const maxAgeDays = 7;

const sha = (value) => createHash('sha256').update(value).digest('hex');
const recorder = readFileSync(new URL('./node-recorder.cjs', import.meta.url));

export function gitText(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
}

export function listFiles(root) {
  const listed = gitText(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0');
  return [...new Set(listed)].filter((path) =>
    isRepoPath(path) && lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()).sort();
}

// Records live beside Git's own data, so every worktree of a clone shares them and none shows up in status.
export function storeDirectory(root) {
  if (process.env.AUSPECS_STORE) return resolve(process.env.AUSPECS_STORE);
  return join(resolve(root, gitText(root, ['rev-parse', '--git-common-dir']).replace(/\n$/, '')), 'auspecs');
}

function stat(path) {
  try {
    return statSync(path);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

const kindOf = (entry) => entry.isDirectory() ? 'd' : entry.isFile() ? 'f' : 'o';

function listing(path, deep) {
  const names = [];
  (function walk(directory, prefix) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (['node_modules', '.git'].includes(entry.name)) continue;
      names.push(`${kindOf(entry)}${prefix}${entry.name}`);
      if (deep && entry.isDirectory()) walk(join(directory, entry.name), `${prefix}${entry.name}/`);
    }
  })(path, '');
  return sha(names.sort().join('\0'));
}

// Describes what a test could have seen at a path. The memo keeps one plan to one read per path.
export function inputReader(root) {
  const memo = new Map();
  function read(kind, path) {
    const absolute = join(root, path);
    const info = stat(absolute);
    if (!info) return 'absent';
    if (info.isDirectory()) return kind === 'list' || kind === 'tree' ? listing(absolute, kind === 'tree') : 'directory';
    if (kind === 'exists' || !info.isFile()) return kindOf(info);
    return `${info.mode & 0o111 ? 'x' : '-'}${sha(readFileSync(absolute))}`;
  }
  return (kind, path) => {
    const key = `${kind}:${path}`;
    if (!memo.has(key)) memo.set(key, read(kind, path));
    return memo.get(key);
  };
}

const sharedFiles = matcher(['**/{package-lock.json,npm-shrinkwrap.json,pnpm-lock.yaml,pnpm-workspace.yaml,yarn.lock,bun.lock,bun.lockb}']);
const manifests = matcher(['**/package.json']);

function manifest(root, path) {
  const text = readFileSync(join(root, path), 'utf8');
  try {
    // Scripts do not change what a module resolves to. A test that reads them has its own record of the file.
    const { scripts, description, ...rest } = JSON.parse(text);
    return fingerprint(rest);
  } catch {
    return sha(text);
  }
}

// Everything that can change every result of a recorded suite at once.
export function sharedState(root, files, suite, runAllOn) {
  const extra = matcher(runAllOn);
  const installed = join(root, 'node_modules', '.package-lock.json');
  return fingerprint([1, sha(recorder), process.version, process.platform, process.arch, suite.env,
    ['NODE_OPTIONS', 'NODE_ENV', 'NODE_PATH', 'CI', 'TZ', 'LANG', 'LC_ALL'].map((name) => process.env[name] ?? null),
    stat(installed) ? sha(readFileSync(installed)) : null,
    files.filter((path) => sharedFiles(path) || extra(path)).map((path) => [path, sha(readFileSync(join(root, path)))]),
    files.filter(manifests).map((path) => [path, manifest(root, path)])]);
}

const recordPath = (store, suite, test) => join(store, 'records', suite, `${sha(test)}.json`);

export function readRecord(store, suite, test) {
  try {
    const record = JSON.parse(readFileSync(recordPath(store, suite, test), 'utf8'));
    if (record.test === test && Array.isArray(record.passes)) return record;
  } catch {
    // A missing or damaged record cannot excuse a test from running.
  }
  return null;
}

function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}

export function writePass(store, suite, test, pass) {
  const earlier = readRecord(store, suite, test)?.passes ?? [];
  const same = fingerprint([pass.shared, pass.inputs]);
  const passes = [pass, ...earlier.filter((entry) => fingerprint([entry.shared, entry.inputs]) !== same)];
  writeAtomic(recordPath(store, suite, test), JSON.stringify({ test, passes: passes.slice(0, keptPasses) }));
}

// A failure also removes an earlier pass for the same inputs, because the test may be flaky.
export function dropRecord(store, suite, test) {
  rmSync(recordPath(store, suite, test), { force: true });
}

// Returns null when an earlier pass still proves the result, or the reason the test has to run.
export function staleReason(record, shared, readInput, now) {
  if (!record?.passes.length) return { code: 'no-record' };
  let reason;
  for (const pass of record.passes) {
    const changed = pass.shared === shared
      ? Object.entries(pass.inputs).filter(([key, state]) => {
        const split = key.indexOf(':');
        return readInput(key.slice(0, split), key.slice(split + 1)) !== state;
      }).map(([key]) => key.slice(key.indexOf(':') + 1)) : null;
    if (changed?.length === 0) {
      if (pass.unwatched.length) return { code: 'unwatched', detail: pass.unwatched.join(', ') };
      const age = now - Date.parse(pass.at);
      if (age >= 0 && age < maxAgeDays * dayMs) return null;
      reason ??= { code: 'record-expired' };
    } else {
      reason ??= changed ? { code: 'input-changed', paths: [...new Set(changed)].sort() } : { code: 'shared-input-changed' };
    }
  }
  return reason;
}

export function readHistory(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return text.split('\n').filter(Boolean).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`Damaged history at ${path}:${index + 1}.`);
    }
  });
}

export function appendHistory(path, entry) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}
