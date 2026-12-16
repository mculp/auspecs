import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { ignoredPaths, readChangeSet } from '../src/git.js';
import { relativeGitPath } from '../src/repo-path.js';

export function stockSettings(root, env, execArgv) {
  const issues = [];
  const overrides = Object.keys(env).filter((name) => env[name] && (
    (/^NODE_/i.test(name) && name !== 'NODE_ENV') ||
    /^NPM_(?:LIFECYCLE_|CONFIG_(?:NODE_OPTIONS|SCRIPT_SHELL|IGNORE_SCRIPTS)$)/i.test(name) ||
    /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|CONFIG.*|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|ATTR_.*)$/i.test(name) ||
    /^(?:LD_PRELOAD|DYLD_INSERT_LIBRARIES)$/i.test(name)
  )).sort();
  if (overrides.length) issues.push({ code: 'unsupported-environment', names: overrides });
  if (execArgv.length) issues.push({ code: 'unsupported-node-argv', count: execArgv.length });
  try {
    const scripts = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))?.scripts;
    if (scripts?.test !== 'node --test') issues.push({ code: 'unsupported-stock-script' });
    if (scripts && (Object.hasOwn(scripts, 'pretest') || Object.hasOwn(scripts, 'posttest'))) {
      issues.push({ code: 'unsupported-package-lifecycle' });
    }
  } catch {
    issues.push({ code: 'unverified-package-script' });
  }
  const nodeEnv = env.NODE_ENV === undefined ? null :
    ['development', 'production', 'test'].includes(env.NODE_ENV) ? env.NODE_ENV : 'set';
  return {
    invocation: ['node', '--test'], nodeEnv, platform: process.platform, arch: process.arch,
    inputs: ['git-checkout', 'selector-config', 'git-ignored-files'], issues,
  };
}

export function snapshot(root, configPath, at) {
  const changeSet = readChangeSet(root, { base: at ?? 'HEAD', at, verifyWorktree: true, sameCommitCheckout: true });
  const issues = [...changeSet.issues];
  const hash = createHash('sha256');
  const metadata = createHash('sha256');
  hash.update(JSON.stringify([changeSet.refs.head, changeSet.digest]));
  const stats = new Map();
  const directories = new Map();
  const recordMetadata = (path, stat) => {
    metadata.update(JSON.stringify([path, [stat.dev, stat.ino, stat.mode, stat.size,
      stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].map(String)]));
  };
  function observedStat(path) {
    if (!stats.has(path)) {
      const stat = lstatSync(resolve(root, path), { bigint: true, throwIfNoEntry: false });
      stats.set(path, stat);
      if (stat) recordMetadata(path, stat);
      else metadata.update(JSON.stringify([path, null]));
    }
    return stats.get(path);
  }
  let ignored = [];
  try {
    const configLink = lstatSync(configPath, { bigint: true, throwIfNoEntry: false });
    if (configLink?.isSymbolicLink()) hash.update(readlinkSync(configPath));
    if (configLink) {
      hash.update(readFileSync(configPath));
      recordMetadata('config', configLink);
      if (configLink.isSymbolicLink()) recordMetadata('config-target', statSync(configPath, { bigint: true }));
    }

    ignored = ignoredPaths(root);
    const known = new Set([...changeSet.files, ...ignored]);
    const active = new Set();
    const linkedDirectories = new Map();

    function verifyLink(path) {
      let target;
      try { target = relativeGitPath(root, realpathSync(resolve(root, path))); }
      catch { return false; }
      if (!target) return false;
      const stat = observedStat(target);
      if (stat?.isFile()) return known.has(target);
      return stat?.isDirectory() && verifyDirectory(target);
    }

    function verifyDirectory(path) {
      if (active.has(path)) return false;
      if (linkedDirectories.has(path)) return linkedDirectories.get(path);
      active.add(path);
      const names = readdirSync(resolve(root, path)).sort();
      directories.set(path, [String(observedStat(path).mode), names]);
      const covered = names.every((name) => {
        const child = `${path}/${name}`;
        if (!relativeGitPath(root, resolve(root, child))) return false;
        const stat = observedStat(child);
        if (stat?.isDirectory()) return verifyDirectory(child);
        return known.has(child) && (stat?.isFile() || (stat?.isSymbolicLink() && verifyLink(child)));
      });
      active.delete(path);
      linkedDirectories.set(path, covered);
      return covered;
    }

    for (const path of [...known].sort()) {
      const stat = observedStat(path);
      if (!stat?.isSymbolicLink()) continue;
      if (!verifyLink(path)) issues.push({ code: 'unverified-input-link', path });
    }
    for (const path of ignored.sort()) {
      const file = resolve(root, path);
      const stat = observedStat(path);
      if (!stat) {
        issues.push({ code: 'unverified-ignored-file', path });
        continue;
      }
      hash.update(JSON.stringify([path, String(stat.mode), String(stat.size)]));
      if (stat.isSymbolicLink()) {
        hash.update(readlinkSync(file));
      } else if (stat.isFile()) {
        hash.update(readFileSync(file));
      } else {
        issues.push({ code: 'unverified-ignored-file', path });
      }
    }
    hash.update(JSON.stringify([...directories.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
  } catch (error) {
    issues.push({ code: 'unverified-inputs', detail: error.code ?? 'input-snapshot-error' });
  }
  return {
    head: changeSet.refs.head, digest: hash.digest('hex'), metadataDigest: metadata.digest('hex'),
    ignoredCount: ignored.length, issues,
  };
}
