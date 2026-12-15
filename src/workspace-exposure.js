import { lstatSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

// An opaque package can reach a peer through its own lookup paths or through
// another installed package. A link anywhere in those installations leaves
// that boundary unverified, even when the first package entry agrees.
export function hasUnverifiedWorkspace(root, edges, files) {
  if ([...files].some((path) => /(^|\/)node_modules\//.test(path))) return true;

  const pending = new Set();
  for (const path of new Set(edges.map(({ resolved }) => resolved))) {
    const lookup = createRequire(resolve(root, path)).resolve.paths('__auspex_lookup__');
    for (const directory of lookup) pending.add(directory);
  }
  for (const directory of pending) {
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) return true;
    if (!stat?.isDirectory()) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.bin') continue;
      if (entry.isSymbolicLink()) return true;
      if (entry.isDirectory()) pending.add(join(directory, entry.name));
    }
  }
  return false;
}
