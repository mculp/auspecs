import { lstatSync, readdirSync, realpathSync } from 'node:fs';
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
