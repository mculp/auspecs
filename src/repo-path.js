import { lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import platformPath from 'node:path';
import { isRepoPath } from './planner.js';

export function isGitMarkerName(name) {
  return name.toLowerCase() === '.git';
}

export function gitMarker(root, entries = readdirSync(root)) {
  const names = entries.filter(isGitMarkerName);
  if (names.length !== 1) return null;
  const [name] = names;
  const options = { bigint: true, throwIfNoEntry: false };
  const marker = lstatSync(platformPath.resolve(root, '.git'), options);
  if (!marker?.isFile() && !marker?.isDirectory()) return null;
  if (name === '.git') return name;
  const listed = lstatSync(platformPath.resolve(root, name), options);
  return listed && listed.dev === marker.dev && listed.ino === marker.ino ? name : null;
}

export function relativeGitPath(root, path, pathApi = platformPath) {
  const relative = pathApi.relative(root, path);
  if (pathApi.isAbsolute(relative)) return null;
  const gitPath = relative.split(pathApi.sep).join('/');
  return isRepoPath(gitPath) ? gitPath : null;
}

export function verifiedFile(root, path, files) {
  const absolute = platformPath.resolve(root, path);
  return files.has(path) && lstatSync(absolute, { throwIfNoEntry: false })?.isFile() &&
    realpathSync(absolute) === absolute;
}

// Resolve a relative link one component at a time. Resolving the string
// first would hide a missing directory or a link followed by "..".
function confinedFile(root, directory, request) {
  if (!request || /[\\:\x00-\x1f\x7f]/.test(request)) return null;
  const parts = request.split('/');
  for (const [index, part] of parts.entries()) {
    if (!part) return null;
    if (part === '.') continue;
    if (part === '..') {
      if (!directory.length) return null;
      directory.pop();
      continue;
    }
    directory.push(part);
    const path = directory.join('/');
    const stat = lstatSync(platformPath.join(root, path), { throwIfNoEntry: false });
    if (index === parts.length - 1 && stat?.isFile() && stat.nlink === 1) return path;
    if (!stat?.isDirectory()) return null;
  }
  return null;
}

export function scopeLinkAudit(root, files, privateObjects) {
  const links = [];
  const issues = [];
  const directories = [''];
  let directory = '';
  try {
    // Include ignored trees, including installed packages. A directory's
    // ignore status says nothing about whether Node reads through its links.
    while (directories.length) {
      directory = directories.pop();
      for (const entry of readdirSync(platformPath.join(root, directory), { withFileTypes: true })) {
        const path = directory ? `${directory}/${entry.name}` : entry.name;
        if (entry.name.includes('\uFFFD')) {
          issues.push({ code: 'scope-link-unverified', path });
        } else if (entry.isDirectory()) {
          directories.push(path);
        } else if (entry.isSymbolicLink()) {
          const bytes = readlinkSync(platformPath.join(root, path), { encoding: 'buffer' });
          const request = bytes.toString('utf8');
          const parent = path.split('/').slice(0, -1);
          const target = Buffer.from(request).equals(bytes) ? confinedFile(root, parent, request) : null;
          links.push({ path, request, target });
          if (!files.has(target)) issues.push({ code: 'scope-link-unverified', path, detail: target ?? undefined });
        } else if (entry.isFile()) {
          // The other inode name may be ignored or outside the checkout.
          const stat = lstatSync(platformPath.join(root, path), { throwIfNoEntry: false });
          if (!stat?.isFile()) issues.push({ code: 'scope-link-unverified', path });
          else if (stat.nlink !== 1 && !privateObjects?.test(path)) {
            issues.push({ code: 'scope-hard-link-unverified', path });
          }
        }
      }
    }
  } catch {
    issues.push({ code: 'scope-link-unverified', path: directory || undefined });
  }
  if (links.length || issues.length) {
    const byPath = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    return { links: links.sort(byPath), issues: issues.sort(byPath) };
  }
}
