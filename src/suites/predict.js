import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fingerprint } from '../planner.js';

function parse(text, candidates) {
  const value = JSON.parse(text);
  if (!Array.isArray(value?.tests)) throw new Error('expected {"tests": [...]}');
  const known = new Set(candidates);
  const tests = value.tests.map(({ path, reason } = {}) => {
    if (typeof path !== 'string' || (reason !== undefined && typeof reason !== 'string')) {
      throw new Error('each test needs a path and may have a reason');
    }
    return { path, ...(reason && { reason }) };
  });
  // A model can name a test that does not exist. That is not evidence about any real one.
  return tests.filter(({ path }) => known.has(path)).sort((a, b) => a.path < b.path ? -1 : 1);
}

// The command gets the change and the test list as JSON on stdin. Its answer is saved under the exact
// question, so planning the same change again gives the same plan without asking again.
export function predictTests({ root, store, predict, base, changes, digest, candidates }) {
  const question = { version: 1, base, changes, tests: candidates };
  const key = fingerprint([question, digest, predict.command]);
  const saved = join(store, 'predictions', `${key}.json`);
  try {
    return { key, tests: parse(readFileSync(saved, 'utf8'), candidates) };
  } catch {
    // Not asked yet, or damaged.
  }
  const [file, ...args] = predict.command;
  const run = spawnSync(file, args, { cwd: root, input: JSON.stringify(question), encoding: 'utf8',
    timeout: predict.timeoutSeconds * 1000, maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'inherit'] });
  if (run.error || run.status !== 0) {
    return { key, tests: [], failed: run.error?.code ?? `exit ${run.status ?? run.signal}` };
  }
  let tests;
  try {
    tests = parse(run.stdout, candidates);
  } catch (error) {
    return { key, tests: [], failed: `bad answer: ${error.message}` };
  }
  mkdirSync(dirname(saved), { recursive: true });
  writeFileSync(`${saved}.${process.pid}`, JSON.stringify({ tests }));
  renameSync(`${saved}.${process.pid}`, saved);
  return { key, tests };
}
