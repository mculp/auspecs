import platformPath from 'node:path';
import { isRepoPath } from './planner.js';

export function relativeGitPath(root, path, pathApi = platformPath) {
  const relative = pathApi.relative(root, path);
  if (pathApi.isAbsolute(relative)) return null;
  const gitPath = relative.split(pathApi.sep).join('/');
  return isRepoPath(gitPath) ? gitPath : null;
}
