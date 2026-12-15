import { execFileSync } from 'node:child_process';
import { parse } from 'acorn';
import { simple } from 'acorn-walk';
import { cruise } from 'dependency-cruiser';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, extname, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRepoPath } from './planner.js';
import { relativeGitPath } from './repo-path.js';
import manifest from '../package.json' with { type: 'json' };

const js = new Set(['.js', '.cjs', '.mjs']);
const external = '(^|/)node_modules/';
const version = ['dependency-cruiser', 'acorn', 'acorn-walk']
  .map((name) => `${name}@${manifest.dependencies[name]}`).join('/');
const customResolution = /(?:^|\s)(?:-[Cr]|--(?:conditions|require|import|loader|experimental-loader|preserve-symlinks(?:-main)?|experimental-default-type|no-addons|(?:no-)?experimental-require-module)(?:[=\s]|$))/;

function literal(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

function parseJavaScript(source, extension, packageType) {
  const options = { ecmaVersion: 'latest' };
  if (extension === '.cjs' || (extension === '.js' && packageType === 'commonjs')) {
    return parse(source, { ...options, sourceType: 'commonjs' });
  }
  try {
    return parse(source, { ...options, sourceType: 'module' });
  } catch (error) {
    if (extension === '.mjs' || packageType === 'module') throw error;
    return parse(source, { ...options, sourceType: 'commonjs' });
  }
}

function packageTypeAt(root, directory, files, cache) {
  if (cache.has(directory)) return cache.get(directory);
  const path = posix.join(directory, 'package.json');
  const file = resolve(root, path);
  let type;
  if (lstatSync(file, { throwIfNoEntry: false })) {
    if (!verifiedFile(root, path, files)) throw new Error('Untracked package boundary.');
    type = JSON.parse(readFileSync(file, 'utf8')).type;
  } else if (directory !== '.') {
    type = packageTypeAt(root, posix.dirname(directory), files, cache);
  }
  cache.set(directory, type);
  return type;
}

function installedPackage(path) {
  if (!path) return null;
  const parts = path.split('/');
  const index = parts.lastIndexOf('node_modules');
  if (index < 0) return null;
  const end = index + (parts[index + 1]?.startsWith('@') ? 3 : 2);
  return parts.length > end ? parts.slice(0, end).join('/') : null;
}

function matchesResolution(root, resolved, nativePath, trackedPackages) {
  const graphPath = resolve(root, resolved);
  if (nativePath === graphPath) return true;
  if (!nativePath) return false;
  const pkg = installedPackage(resolved);
  // Both entry points may differ in an installed external package whose
  // contents are outside the inventory of Git files.
  return pkg && !trackedPackages.has(pkg) &&
    pkg === installedPackage(relativeGitPath(root, nativePath)) &&
    lstatSync(nativePath, { throwIfNoEntry: false })?.isFile();
}

// Use Node's contextual resolver without importing consumer modules. The
// parent URL parameter needs a flag, so batch ESM requests in one process.
function verifyEsm(root, requests, issues, trackedPackages) {
  if (!requests.length) return;
  const script = `
    import { readFileSync } from 'node:fs';
    import { fileURLToPath } from 'node:url';
    const requests = JSON.parse(readFileSync(0, 'utf8'));
    console.log(JSON.stringify(requests.map(([request, parent]) => {
      try { return fileURLToPath(import.meta.resolve(request, parent)); }
      catch { return null; }
    })));
  `;
  const input = JSON.stringify(requests.map(({ path, detail }) => [detail, pathToFileURL(resolve(root, path)).href]));
  const output = execFileSync(process.execPath, ['--experimental-import-meta-resolve', '--input-type=module', '--eval', script], {
    input,
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '' },
    maxBuffer: 64 * 1024 * 1024,
  });
  const results = JSON.parse(output);
  for (const [index, { path, detail, resolved }] of requests.entries()) {
    if (!matchesResolution(root, resolved, results[index], trackedPackages)) {
      issues.push({ code: 'resolution-failure', path, detail });
    }
  }
}

// The cruiser can recover from invalid syntax and can silently omit computed
// loads. Check whether each dependency we find with the strict AST was extracted.
function auditSource(root, source, file, dependencies, issues, packageType, esmRequests, trackedPackages) {
  const extension = extname(file);
  if (extension === '.json') {
    JSON.parse(source);
    return;
  }
  const ast = parseJavaScript(source, extension, packageType);
  const specifiers = new Map(dependencies.map((dep) => [`${dep.moduleSystem} ${dep.module}`, dep]));
  const requireFromFile = createRequire(resolve(root, file));
  function check(node, system, mayLoadFactory = true) {
    const request = literal(node);
    if (request === null) {
      issues.push({ code: 'computed-import', path: file });
      return;
    }
    if (mayLoadFactory && (request === 'module' || request === 'node:module')) {
      issues.push({ code: 'unverified-module-loader', path: file, detail: request });
    }
    if (isBuiltin(request)) return;
    const dep = specifiers.get(`${system} ${request}`);
    if (!dep) {
      issues.push({ code: 'missing-import-edge', path: file, detail: request });
      return;
    }
    if (dep.couldNotResolve || !isRepoPath(dep.resolved)) return;
    if (system === 'es6') {
      esmRequests.push({ path: file, detail: request, resolved: dep.resolved });
      return;
    }
    try {
      if (matchesResolution(root, dep.resolved, requireFromFile.resolve(request), trackedPackages)) return;
    } catch {
      // Node may reject a path the graph resolver accepts.
    }
    issues.push({ code: 'resolution-failure', path: file, detail: request });
  }
  function usesLoader(specifiers) {
    return specifiers.some(({ type, imported, local }) =>
      type === 'ImportNamespaceSpecifier' || type === 'ImportDefaultSpecifier' ||
      ['createRequire', 'Module', 'default'].includes((imported ?? local)?.name ?? (imported ?? local)?.value));
  }
  const esm = ({ source: request, specifiers }) => {
    if (request) check(request, 'es6', !specifiers || usesLoader(specifiers));
  };
  simple(ast, {
    ImportDeclaration: esm,
    ExportNamedDeclaration: esm,
    ExportAllDeclaration: esm,
    ImportExpression: esm,
    CallExpression({ callee, arguments: args }) {
      if (callee.type === 'Identifier' && callee.name === 'require') check(args[0], 'cjs');
      if (callee.type !== 'MemberExpression') return;
      const property = callee.computed ? literal(callee.property) : callee.property.name;
      if (callee.object.name === 'module' && property === 'require') check(args[0], 'cjs');
      if (property === 'getBuiltinModule' && ['module', 'node:module'].includes(literal(args[0]))) {
        issues.push({ code: 'unverified-module-loader', path: file, detail: literal(args[0]) });
      }
    },
  });
}

function verifiedFile(root, path, files) {
  const absolute = resolve(root, path);
  return files.has(path) && lstatSync(absolute, { throwIfNoEntry: false })?.isFile() &&
    realpathSync(absolute) === absolute;
}

export async function nodeImportGraph({ root, checks, files }) {
  const edges = [];
  const issues = [];
  const entries = [];
  try {
    if (customResolution.test([process.env.NODE_OPTIONS, ...process.execArgv].join(' '))) {
      return { version, edges, issues: [{ code: 'custom-node-resolution' }] };
    }
    for (const path of [...new Set(checks.map((check) => check.path))].sort()) {
      if (!isRepoPath(path) || !verifiedFile(root, path, files)) {
        issues.push({ code: 'missing-check-file', path });
      } else if (!js.has(extname(path)) || /[*?{}\[\]\\]/.test(path)) {
        issues.push({ code: 'unsupported-check-file', path });
      } else {
        entries.push(path);
      }
    }
    if (issues.length) return { version, edges, issues };

    const result = await cruise(entries, {
      baseDir: root,
      outputType: 'json',
      moduleSystems: ['es6', 'cjs'],
      doNotFollow: { path: external },
    });
    const { modules } = JSON.parse(result.output);
    const graph = new Map(modules.map((module) => [module.source, module]));
    const trackedPackages = new Set([...files].map(installedPackage).filter(Boolean));
    const esmRequests = [];
    const packageTypes = new Map();
    const visited = new Set(entries);
    for (const path of visited) {
      const module = graph.get(path);
      if (!module || !verifiedFile(root, path, files)) {
        issues.push({ code: 'missing-graph-module', path });
        continue;
      }
      if (!js.has(extname(path)) && extname(path) !== '.json') {
        issues.push({ code: 'unsupported-module', path });
        continue;
      }
      try {
        const type = extname(path) === '.js' ? packageTypeAt(root, posix.dirname(path), files, packageTypes) : undefined;
        auditSource(root, readFileSync(resolve(root, path), 'utf8'), path, module.dependencies,
          issues, type, esmRequests, trackedPackages);
      } catch {
        issues.push({ code: 'parse-failure', path });
      }
      for (const dependency of module.dependencies) {
        const { resolved, coreModule, couldNotResolve } = dependency;
        if (coreModule) continue;
        if (couldNotResolve || !isRepoPath(resolved)) {
          issues.push({ code: 'resolution-failure', path, detail: dependency.module });
          continue;
        }
        const pkg = installedPackage(resolved);
        if (pkg && !trackedPackages.has(pkg)) continue;
        edges.push([path, resolved]);
        visited.add(resolved);
      }
    }
    verifyEsm(root, esmRequests, issues, trackedPackages);
  } catch {
    issues.push({ code: 'graph-failure' });
  }
  return { version, edges, issues };
}
