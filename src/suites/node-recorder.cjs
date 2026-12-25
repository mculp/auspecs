'use strict';
// Preloaded into each test process of a recorded Node suite. It logs every repository file the test
// touches, and says so when the test does something it cannot watch. It must never change a result.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const nodeModule = require('node:module');
const net = require('node:net');
const path = require('node:path');
const workerThreads = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { fileURLToPath } = require('node:url');

const root = process.env.AUSPECS_ROOT;
const directory = process.env.AUSPECS_RECORD_DIR;
if (root && directory && (process.env.AUSPECS_TEST || process.env.NODE_TEST_CONTEXT)) start();

function start() {
  const append = fs.appendFileSync;
  const test = process.env.AUSPECS_TEST ??= path.relative(root, process.argv[1]).split(path.sep).join('/');
  const log = path.join(directory, `${createHash('sha256').update(test).digest('hex')}.log`);
  const seen = new Set();
  let writing = false;

  function write(kind, value) {
    writing = true;
    try {
      append(log, `${JSON.stringify([kind, value])}\n`);
    } finally {
      writing = false;
    }
  }
  function once(kind, value) {
    const key = `${kind}\0${value}`;
    if (writing || seen.has(key)) return;
    seen.add(key);
    write(kind, value);
  }
  const unwatched = (detail) => once('unwatched', detail);

  function inside(target) {
    if (target instanceof URL) {
      if (target.protocol !== 'file:') return;
      target = fileURLToPath(target);
    }
    if (Buffer.isBuffer(target)) target = target.toString();
    if (typeof target !== 'string' || target.includes('\0')) return;
    const relative = path.relative(root, path.resolve(target)).split(path.sep).join('/');
    if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) return;
    const parts = relative.split('/');
    if (parts.includes('node_modules')) return;
    if (parts.includes('.git')) return void unwatched('reads Git data');
    return relative || '.';
  }
  function touch(kind, target) {
    try {
      const relative = inside(target);
      if (relative !== undefined) once(kind, relative);
    } catch {
      unwatched('uses a path that could not be recorded');
    }
  }

  write(workerThreads.isMainThread ? 'process' : 'worker', test);
  touch('file', process.argv[1] ?? '');

  // Wrapping keeps each function's own properties, such as util.promisify's custom symbol.
  function wrap(object, name, before) {
    const original = object[name];
    if (typeof original !== 'function') return;
    object[name] = new Proxy(original, {
      apply(target, self, args) {
        before(...args);
        return Reflect.apply(target, self, args);
      },
    });
  }
  function wrapFs(names, before) {
    for (const name of names) {
      wrap(fs, name, before);
      wrap(fs, `${name}Sync`, before);
      wrap(fs.promises, name, before);
    }
  }
  wrapFs(['readFile', 'open', 'stat', 'lstat', 'readlink', 'createReadStream', 'openAsBlob'],
    (target) => touch('file', target));
  wrapFs(['access', 'exists', 'realpath'], (target) => touch('exists', target));
  wrapFs(['copyFile', 'link'], (source) => touch('file', source));
  wrapFs(['rename'], (source) => touch('file', source));
  wrapFs(['readdir', 'opendir'], (target, options) => touch(options?.recursive ? 'tree' : 'list', target));
  wrapFs(['glob'], (_pattern, options) => touch('tree', options?.cwd ?? process.cwd()));
  wrapFs(['cp'], (source) => {
    if (inside(source) !== undefined) unwatched('copies a repository tree');
  });
  for (const name of ['realpath', 'realpathSync']) {
    // The wrapper hides nothing: `.native` still resolves, so record it as well.
    wrap(fs[name], 'native', (target) => touch('exists', target));
  }
  wrap(process, 'loadEnvFile', (target = '.env') => touch('file', target));

  if (typeof nodeModule.registerHooks !== 'function') unwatched('needs a Node version with module.registerHooks');
  else {
    nodeModule.registerHooks({
      resolve(specifier, context, next) {
        if (/^(?:node:)?sqlite$/.test(specifier)) unwatched('uses node:sqlite');
        const relative = /^\.{0,2}\//.test(specifier) && context.parentURL?.startsWith('file:');
        const target = relative && path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier.split(/[?#]/)[0]);
        let result;
        try {
          result = next(specifier, context);
        } catch (error) {
          if (target) touch('list', path.dirname(target));
          throw error;
        }
        if (result.url.startsWith('file:')) {
          const file = fileURLToPath(result.url);
          touch('file', file);
          // An extensionless or directory request can resolve elsewhere when a file is added.
          if (target && target !== file && !specifier.includes('%')) touch('list', path.dirname(target));
        }
        return result;
      },
    });
  }
  wrap(nodeModule, 'register', () => unwatched('registers its own module loader'));

  const flag = path.basename(__filename);
  function launches(file, env) {
    const watched = /^node(?:\.exe)?$/.test(path.basename(String(file))) &&
      env?.NODE_OPTIONS?.includes(flag) && env.AUSPECS_TEST === test && env.AUSPECS_RECORD_DIR === directory;
    if (watched) write('launch', 'process');
    else unwatched(`starts ${path.basename(String(file))}`);
  }
  wrap(childProcess.ChildProcess.prototype, 'spawn', (options) => {
    const env = Object.fromEntries((options?.envPairs ?? []).map((pair) => {
      const split = pair.indexOf('=');
      return [pair.slice(0, split), pair.slice(split + 1)];
    }));
    launches(options?.file, env);
  });
  for (const name of ['spawnSync', 'execFileSync']) {
    wrap(childProcess, name, (file, args, options) => {
      const settings = (Array.isArray(args) ? options : args ?? options) ?? {};
      launches(settings.shell ? 'a shell' : file, settings.env ?? process.env);
    });
  }
  wrap(childProcess, 'execSync', () => unwatched('starts a shell'));

  workerThreads.Worker = new Proxy(workerThreads.Worker, {
    construct(target, args, self) {
      write('launch', 'worker');
      return Reflect.construct(target, args, self);
    },
  });

  wrap(net.Socket.prototype, 'connect', (...args) => {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = first && typeof first === 'object' ? first : { host: args[1] };
    const host = typeof options.host === 'string' ? options.host : 'localhost';
    if (!options.path && !/^(?:localhost|127\.\d+\.\d+\.\d+|::1|\[::1\])$/.test(host)) unwatched('uses the network');
  });

  nodeModule.syncBuiltinESMExports();
}
