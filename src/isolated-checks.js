import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readIsolatedResult, writeIsolatedResult } from './isolated-cache.js';

const preload = fileURLToPath(new URL('./isolated-loopback.js', import.meta.url));
const sandbox = '/usr/bin/sandbox-exec';
const profile = '(version 1) (allow default) (deny network*) ' +
  '(allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:*"))';
const version = 1;

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function environment() {
  if (process.platform !== 'darwin' || process.version !== 'v22.22.3' ||
      process.env.NODE_OPTIONS || process.env.NODE_PATH || process.execArgv.length) {
    throw new Error('Unsupported isolated-check runtime');
  }
  return digest(JSON.stringify([process.platform, process.arch, release(), process.versions,
    digest(readFileSync(process.execPath)), digest(readFileSync(sandbox)), profile,
    digest(readFileSync(fileURLToPath(import.meta.url))), digest(readFileSync(preload))]));
}

function pathOkay(path) {
  return typeof path === 'string' && path.split('/').every((part) =>
    part !== '.' && part !== '..' && part.toLowerCase() !== '.git' &&
    /^[\w.@+-]+$/.test(part));
}

function packageOkay(name) {
  return typeof name === 'string' && /^(?:@[\w-]+\/)?[\w][\w.-]*$/.test(name);
}

function inputFile(root, path) {
  const file = join(root, path);
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || realpathSync(file) !== file) {
    throw new Error('Input is not a single regular file');
  }
  return readFileSync(file);
}

function packageFiles(root, directory) {
  const absolute = join(root, directory);
  if (!lstatSync(absolute).isDirectory() || realpathSync(absolute) !== absolute) {
    throw new Error('Package directory is not a regular directory');
  }
  return readdirSync(absolute, { withFileTypes: true })
    .flatMap((entry) => {
      const path = `${directory}/${entry.name}`;
      if (!pathOkay(path)) throw new Error('Unsupported package path');
      return entry.isDirectory() ? packageFiles(root, path) : [path];
    });
}

function collect(root, files, inputs, packages) {
  if (!Array.isArray(inputs) || !Array.isArray(packages) ||
      !inputs.includes('package.json') || !inputs.includes('package-lock.json') ||
      new Set(inputs).size !== inputs.length || new Set(packages).size !== packages.length ||
      !inputs.every((path) => pathOkay(path) && files.has(path) && !path.includes('node_modules')) ||
      !packages.every(packageOkay)) throw new Error('Invalid isolated input list');

  const directories = new Set();
  for (const input of inputs) {
    for (let dir = dirname(input); dir !== '.' && !directories.has(dir); dir = dirname(dir)) {
      directories.add(dir);
    }
  }
  for (const dir of directories) {
    const manifest = `${dir}/package.json`;
    if ((lstatSync(join(root, manifest), { throwIfNoEntry: false }) && !inputs.includes(manifest)) ||
        lstatSync(join(root, dir, 'node_modules'), { throwIfNoEntry: false })) {
      throw new Error('Unlisted project package scope');
    }
  }

  const paths = [...inputs];
  const lock = JSON.parse(inputFile(root, 'package-lock.json'));
  for (const name of packages) {
    const dir = `node_modules/${name}`;
    const manifest = JSON.parse(inputFile(root, `${dir}/package.json`));
    const locked = lock.packages?.[dir];
    if (manifest.name !== name || manifest.version !== locked?.version || !locked.integrity || locked.link) {
      throw new Error('Installed package does not match the lockfile');
    }
    paths.push(...packageFiles(root, dir));
  }
  return new Map(paths.sort().map((path) => [path, inputFile(root, path)]));
}

function snapshot(contents) {
  return Object.fromEntries([...contents].map(([path, bytes]) => [path, digest(bytes)]));
}

function proofKey({ check, runtime, inputs, packages, files }) {
  return digest(JSON.stringify([version, check, runtime, inputs, packages, files]));
}

function describeInput(check, runtime, { inputs, packages }, contents) {
  return { check, runtime, inputs: [...inputs].sort(), packages: [...packages].sort(),
    files: snapshot(contents) };
}

export function recordIsolatedCheck(root, changeSet, check, recipe, cache) {
  const runtime = environment();
  if (changeSet.issues.length || changeSet.changes.length || !/\.[cm]?js$/.test(check) ||
      !recipe?.inputs?.includes(check)) {
    throw new Error('Recording requires a clean checked-out revision and its test entry');
  }
  const contents = collect(root, changeSet.files, recipe.inputs, recipe.packages);
  const input = describeInput(check, runtime, recipe, contents);
  const key = proofKey(input);
  const receipt = { version, auditedAt: changeSet.refs.head, ...input };
  const existing = cache && readIsolatedResult(cache, key);
  if (existing) return { ...receipt, tests: existing };

  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'auspecs-isolated-')));
  try {
    const projection = join(directory, 'repo');
    const scratch = join(directory, 'scratch');
    mkdirSync(scratch);
    for (const [path, bytes] of contents) {
      const target = join(projection, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
    const result = spawnSync(sandbox, ['-p', profile, process.execPath, '--permission',
      `--allow-fs-read=${projection}/`, `--allow-fs-read=${scratch}/`, `--allow-fs-write=${scratch}/`,
      `--allow-fs-read=${preload}`, '--no-global-search-paths', '--import', preload, join(projection, check)], {
      cwd: projection, env: { TZ: 'UTC', TMPDIR: scratch }, timeout: 120_000,
      encoding: 'utf8',
    });
    const passed = Number(/^# pass ([0-9]+)$/m.exec(result.stdout ?? '')?.[1]);
    const tests = Number(/^# tests ([0-9]+)$/m.exec(result.stdout ?? '')?.[1]);
    if (result.status !== 0 || !(passed > 0) || tests !== passed ||
        result.stderr?.includes('auspecs isolation:')) {
      throw new Error(`Isolated check did not pass completely\n${result.stdout ?? ''}${result.stderr ?? ''}`);
    }
    if (cache) writeIsolatedResult(cache, key, tests);
    return { ...receipt, tests };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function verifyIsolatedChecks(root, { changes, auditChanges, files }, scope, cache) {
  const evidence = new Map();
  if (!scope?.isolatedChecks?.length) return evidence;
  let runtime;
  try {
    runtime = environment();
  } catch {
    return evidence;
  }
  const touched = new Set([...changes, ...auditChanges].flatMap(({ path, from }) =>
    from ? [path, from] : [path]));
  for (const entry of scope.isolatedChecks) {
    const { check, inputs, packages } = entry;
    if (!Array.isArray(inputs) || !inputs.includes(check) || inputs.some((path) => touched.has(path))) continue;
    if (entry.cache === true ? !cache : !validInlineReceipt(entry, scope.auditedAt, runtime)) continue;
    try {
      const actual = describeInput(check, runtime, entry, collect(root, files, inputs, packages));
      const key = proofKey(actual);
      if (entry.cache === true ? readIsolatedResult(cache, key) :
          JSON.stringify(actual.files) === JSON.stringify(entry.files)) {
        evidence.set(check, { code: 'isolated-inputs-unchanged', path: check, detail: key });
      }
    } catch {
      // A stale or incomplete receipt leaves the check on its always-run path.
    }
  }
  return evidence;
}

function validInlineReceipt(entry, auditedAt, runtime) {
  return entry.version === version && entry.auditedAt === auditedAt && entry.runtime === runtime &&
    Number.isSafeInteger(entry.tests) && entry.tests > 0;
}
