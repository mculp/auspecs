import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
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
  const changeSet = readChangeSet(root, { base: at ?? 'HEAD', at, verifyWorktree: true });
  const issues = [...changeSet.issues];
  const hash = createHash('sha256');
  hash.update(JSON.stringify([changeSet.refs.head, changeSet.digest]));
  let ignored = [];
  try {
    const configLink = lstatSync(configPath, { throwIfNoEntry: false });
    if (configLink?.isSymbolicLink()) hash.update(readlinkSync(configPath));
    if (configLink) hash.update(readFileSync(configPath));

    ignored = ignoredPaths(root).sort();
    const known = new Set([...changeSet.files, ...ignored]);
    for (const path of ignored) {
      const file = resolve(root, path);
      const stat = lstatSync(file);
      hash.update(JSON.stringify([path, stat.mode, stat.size]));
      if (stat.isSymbolicLink()) {
        const target = realpathSync(file);
        hash.update(readlinkSync(file));
        // A linked directory or unknown target can expose bytes outside this inventory.
        if (!known.has(relativeGitPath(root, target)) || !lstatSync(target).isFile()) {
          issues.push({ code: 'unverified-ignored-link', path });
        }
      } else if (stat.isFile()) {
        hash.update(readFileSync(file));
      } else {
        issues.push({ code: 'unverified-ignored-file', path });
      }
    }
  } catch (error) {
    issues.push({ code: 'unverified-inputs', detail: error.code ?? 'input-snapshot-error' });
  }
  return { head: changeSet.refs.head, digest: hash.digest('hex'), ignoredCount: ignored.length, issues };
}
