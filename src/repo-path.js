import { lstatSync, realpathSync } from 'node:fs';
import platformPath from 'node:path';
import { isRepoPath } from './planner.js';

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
