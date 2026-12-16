import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, parse, relative as relativePath, resolve, sep } from 'node:path';
import { readChangeSet, readSubmoduleCheckout } from '../src/git.js';
import { gitMarker, isGitMarkerName, relativeGitPath } from '../src/repo-path.js';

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
    inputs: ['git-checkout', 'selector-config', 'in-checkout-files-and-directories'], issues,
  };
}


const componentSeparator = process.platform === 'win32' ? /[\\/]/ : '/';

function pathComponents(path) {
  return path.split(componentSeparator).filter(Boolean);
}

function relativeTarget(root, target) {
  const targetRoot = parse(target).root;
  if (!targetRoot) return null;
  const rootPrefix = parse(root).root;
  const original = pathComponents(root.slice(rootPrefix.length));
  const destination = pathComponents(target.slice(targetRoot.length));
  const norm = (part) => process.platform === 'win32' ? part.toLowerCase() : part;
  if (norm(targetRoot) !== norm(rootPrefix) ||
      original.some((part, index) => destination[index] === undefined || norm(part) !== norm(destination[index]))) return null;
  return destination.slice(original.length);
}

function resolveWithin(root, inventory, parts, start = [], active = new Set()) {
  let here = start.slice();
  for (const [index, part] of parts.entries()) {
    if (part === '.') {
      continue;
    }
    if (part === '..') {
      if (!here.length) return null;
      here.pop();
      continue;
    }
    here.push(part);
    const path = here.join('/');
    const entry = inventory.get(path);
    if (!entry || entry.kind === 'unsupported') return null;
    if (entry.kind === 'link') {
      if (active.has(path)) return null;
      const absolute = isAbsolute(entry.target);
      const target = absolute ? relativeTarget(root, entry.target) : pathComponents(entry.target);
      if (!target || (!absolute && parse(entry.target).root)) return null;
      active.add(path);
      here = resolveWithin(root, inventory, target, absolute ? [] : here.slice(0, -1), active);
      active.delete(path);
      if (!here) return null;
    }
    if (index + 1 < parts.length && inventory.get(here.join('/'))?.kind !== 'directory') return null;
  }
  return here;
}

export function snapshot(root, configPath, at) {
  const changeSet = readChangeSet(root, { base: at ?? 'HEAD', at, verifyWorktree: true, sameCommitCheckout: true });
  const issues = [...changeSet.issues];
  const contents = createHash('sha256');
  const metadata = createHash('sha256');
  const inventory = new Map();
  const submoduleMarkers = new Map();
  contents.update(JSON.stringify([changeSet.refs.head, changeSet.digest]));
  const recordMetadata = (path, stat) => {
    metadata.update(JSON.stringify([path, [stat.dev, stat.ino, stat.mode, stat.size,
      stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].map(String)]));
  };
  let ignoredCount = 0;

  function checkSubmodules(repository, prefix, gitlinks) {
    for (const [modulePath, oid] of gitlinks) {
      const path = prefix ? `${prefix}/${modulePath}` : modulePath;
      const actual = resolve(repository, modulePath);
      if (relativeGitPath(repository, actual) !== modulePath || modulePath.split('/').some(isGitMarkerName)) {
        issues.push({ code: 'unverified-submodule-checkout', path });
        continue;
      }
      const checkout = readSubmoduleCheckout(actual, oid, at !== undefined);
      if (!checkout) {
        if (at !== undefined) issues.push({ code: 'unverified-submodule-checkout', path });
        continue;
      }
      submoduleMarkers.set(path, checkout.marker);
      for (const issue of checkout.issues) {
        issues.push({ ...issue, path: issue.path ? `${path}/${issue.path}` : path });
      }
      checkSubmodules(actual, path, checkout.gitlinks);
    }
  }

  function walk(path) {
    const actual = resolve(root, path);
    if (path && (!relativeGitPath(root, actual) || isGitMarkerName(basename(actual)))) {
      issues.push({ code: 'unverified-input-path', path });
      inventory.set(path, { kind: 'unsupported' });
      return;
    }
    const stat = lstatSync(actual, { bigint: true });
    recordMetadata(path, stat);
    if (stat.isDirectory()) {
      const entries = readdirSync(actual);
      const marker = path ? submoduleMarkers.get(path) : gitMarker(actual, entries) ?? '.git';
      const names = entries.filter((name) => name !== marker).sort();
      const children = names.map((name) => path ? `${path}/${name}` : name);
      inventory.set(path, { kind: 'directory', children });
      contents.update(JSON.stringify([path, 'directory', String(stat.mode), names]));
      for (const child of children) walk(child);
    } else if (stat.isSymbolicLink()) {
      const target = readlinkSync(actual);
      inventory.set(path, { kind: 'link', target });
      contents.update(JSON.stringify([path, 'link', target]));
      if (!changeSet.files.has(path)) ignoredCount++;
    } else if (stat.isFile()) {
      inventory.set(path, { kind: 'file' });
      if (!changeSet.files.has(path)) {
        ignoredCount++;
        contents.update(JSON.stringify([path, 'file', String(stat.mode), String(stat.size)]));
        contents.update(readFileSync(actual));
      }
    } else {
      inventory.set(path, { kind: 'unsupported' });
      issues.push({ code: 'unverified-input-file', path });
    }
  }

  try {
    checkSubmodules(resolve(root), '', changeSet.gitlinks);
    walk('');
    const targets = new Map();
    for (const [path, entry] of inventory) {
      if (entry.kind !== 'link') continue;
      const resolved = resolveWithin(root, inventory, path.split('/'));
      try {
        if (resolved && realpathSync(resolve(root, path)) === resolve(root, ...resolved)) {
          targets.set(path, resolved.join('/'));
          continue;
        }
      } catch {
        // A broken link failed the final identity check.
      }
      issues.push({ code: 'unverified-input-link', path });
    }

    const active = new Set();
    const seen = new Set();
    function checkDirectory(path) {
      if (seen.has(path)) return;
      seen.add(path);
      active.add(path);
      for (const child of inventory.get(path).children) {
        const target = targets.get(child) ?? child;
        if (inventory.get(target)?.kind !== 'directory') continue;
        if (active.has(target)) issues.push({ code: 'unverified-input-link', path: child });
        else checkDirectory(target);
      }
      active.delete(path);
    }
    checkDirectory('');

    const selectorPath = relativeGitPath(root, configPath);
    const selector = lstatSync(configPath, { bigint: true, throwIfNoEntry: false });
    if (selector) {
      // A caller can explicitly supply an external regular config file.
      const relative = relativePath(root, configPath);
      const inside = !isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${sep}`);
      const target = inside && selectorPath ? resolveWithin(root, inventory, selectorPath.split('/')) : null;
      if ((inside && (!target || inventory.get(target.join('/'))?.kind !== 'file')) ||
          (!inside && !selector.isFile())) {
        issues.push({ code: 'unverified-selector-config' });
      } else {
        recordMetadata('config', selector);
        contents.update(readFileSync(configPath));
      }
    }
  } catch (error) {
    issues.push({ code: 'unverified-inputs', detail: error.code ?? 'input-snapshot-error' });
  }
  return {
    head: changeSet.refs.head, digest: contents.digest('hex'), metadataDigest: metadata.digest('hex'),
    ignoredCount, issues,
  };
}
