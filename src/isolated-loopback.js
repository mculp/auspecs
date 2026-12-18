import { realpathSync } from 'node:fs';
import { isBuiltin, registerHooks } from 'node:module';
import { Server, Socket } from 'node:net';
import { isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// This preload is for trusted checks. An unsupported operation invalidates
// the receipt even if the check catches the error and reports a pass.
function deny(operation) {
  process.exitCode = 1;
  process.stderr.write(`auspecs isolation: ${operation}\n`);
  throw new Error(`Unsupported isolated operation: ${operation}`);
}

const loopback = '127.0.0.1';
const servers = new Set();
const originalListen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  const options = typeof args[0] === 'object' && args[0] !== null
    ? args[0] : { port: args[0], host: args[1] };
  if (options.port !== 0 || options.host !== loopback ||
      Object.keys(options).some((key) => key !== 'port' && key !== 'host')) {
    deny('listen requires an ephemeral IPv4 loopback endpoint');
  }
  const callback = typeof args.at(-1) === 'function' ? args.at(-1) : undefined;
  servers.add(this);
  this.once('close', () => servers.delete(this));
  return Reflect.apply(originalListen, this, [options, callback]);
};

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const { port, host, path, lookup } = typeof options === 'object' && options !== null
    ? options : { port: options, host: args[1] };
  if (path || lookup || host !== loopback || ![...servers].some((server) => {
    const endpoint = server.address();
    return endpoint?.address === loopback && endpoint.port === Number(port);
  })) deny('connect requires a listener owned by this check');
  return Reflect.apply(connect, this, args);
};

const root = realpathSync(process.cwd());
const unavailable = new Set(['cluster', 'dgram', 'dns', 'dns/promises', 'http2',
  'inspector', 'inspector/promises', 'repl', 'sqlite', 'vm']);
function within(parent, path) {
  const name = relative(parent, path);
  return name !== '' && !isAbsolute(name) && name !== '..' && !name.startsWith('../');
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (isBuiltin(result.url)) {
      if (unavailable.has(result.url.replace(/^node:/, ''))) deny('unsupported built-in module');
    } else {
      if (!result.url.startsWith('file:')) deny('non-file module');
      const path = realpathSync(fileURLToPath(result.url));
      if (!within(root, path)) deny('module outside the input projection');
    }
    return result;
  },
});
