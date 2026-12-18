import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync,
  realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const maxEntryBytes = 4096;

function privateFile(info) {
  return info.uid === process.getuid() && !(info.mode & 0o077);
}

function cacheDirectory(directory, create) {
  const absolute = resolve(directory);
  if (create) mkdirSync(absolute, { recursive: true, mode: 0o700 });
  const stat = lstatSync(absolute);
  if (!stat.isDirectory() || !privateFile(stat) || realpathSync(absolute) !== absolute) {
    throw new Error('Isolated receipt cache must be a private directory owned by the current user.');
  }
  return absolute;
}

export function readIsolatedResult(directory, key) {
  try {
    const cache = cacheDirectory(directory, false);
    const fd = openSync(join(cache, `${key}.json`),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !privateFile(stat) || stat.nlink !== 1 || stat.size > maxEntryBytes) return;
      const bytes = Buffer.alloc(maxEntryBytes + 1);
      const size = readSync(fd, bytes);
      if (size !== stat.size) return;
      const result = JSON.parse(bytes.subarray(0, size).toString('utf8'));
      if (result.key === key && Number.isSafeInteger(result.tests) && result.tests > 0) return result.tests;
    } finally {
      closeSync(fd);
    }
  } catch {
    // An unavailable or corrupt cache cannot authorize a skip.
  }
}

export function writeIsolatedResult(directory, key, tests) {
  const cache = cacheDirectory(directory, true);
  const temporary = mkdtempSync(join(cache, '.receipt-'));
  try {
    const entry = join(temporary, 'receipt.json');
    writeFileSync(entry, JSON.stringify({ key, tests }), { mode: 0o600, flag: 'wx' });
    renameSync(entry, join(cache, `${key}.json`));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
