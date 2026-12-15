import assert from 'node:assert/strict';
import { posix, win32 } from 'node:path';
import test from 'node:test';
import { relativeGitPath } from '../src/repo-path.js';

test('matches Git spelling for a nested Windows policy path', () => {
  assert.equal(relativeGitPath('C:/work/project', 'C:/work/project/config/selection.json', win32),
    'config/selection.json');
  assert.equal(relativeGitPath('C:/work/project', 'C:/work/selection.json', win32), null);
  assert.equal(relativeGitPath('C:/work/project', 'D:/config/selection.json', win32), null);
});

test('preserves literal POSIX backslashes in repository filenames', () => {
  assert.equal(relativeGitPath('/work/project', '/work/project/config/a\\b.json', posix), 'config/a\\b.json');
});
