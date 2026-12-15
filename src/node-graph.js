import { parse } from 'acorn';
import { simple } from 'acorn-walk';
import { cruise } from 'dependency-cruiser';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, extname, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRepoPath } from './planner.js';
import manifest from '../package.json' with { type: 'json' };

const js = new Set(['.js', '.cjs', '.mjs']);
const external = '(^|/)node_modules/';
const externalPath = new RegExp(external);
const version = ['dependency-cruiser', 'acorn', 'acorn-walk']
  .map((name) => `${name}@${manifest.dependencies[name]}`).join('/');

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

function localResolutionMatches(root, file, request, system, resolved) {
  try {
    const source = resolve(root, file);
    const expected = system === 'cjs'
      ? createRequire(source).resolve(request)
      : fileURLToPath(new URL(request, pathToFileURL(source)));
    return resolve(root, resolved) === expected;
  } catch {
    return false;
  }
}

// The cruiser can recover from invalid syntax and can silently omit computed
// loads. Check whether each dependency we find with the strict AST was extracted.
function auditSource(root, source, file, dependencies, issues, packageType) {
  const extension = extname(file);
  if (extension === '.json') {
    JSON.parse(source);
    return;
  }
  const ast = parseJavaScript(source, extension, packageType);
  const specifiers = new Map(dependencies.map((dep) => [`${dep.moduleSystem} ${dep.module}`, dep]));
  function check(node, system) {
    const request = literal(node);
    if (request === null) {
      issues.push({ code: 'computed-import', path: file });
      return;
    }
    if (isBuiltin(request)) return;
    const dep = specifiers.get(`${system} ${request}`);
    if (!dep) {
      issues.push({ code: 'missing-import-edge', path: file, detail: request });
    } else if (!dep.couldNotResolve && /^(?:\.{1,2}\/|\/|file:)/.test(request) &&
        !localResolutionMatches(root, file, request, system, dep.resolved)) {
      issues.push({ code: 'resolution-failure', path: file, detail: request });
    }
  }
  const esm = ({ source: request }) => { if (request) check(request, 'es6'); };
  simple(ast, {
    ImportDeclaration: esm,
    ExportNamedDeclaration: esm,
    ExportAllDeclaration: esm,
    ImportExpression: esm,
    CallExpression({ callee, arguments: args }) {
      if (callee.type === 'Identifier' && callee.name === 'require') check(args[0], 'cjs');
      if (callee.type === 'MemberExpression' && callee.object.name === 'module' &&
          (callee.computed ? literal(callee.property) : callee.property.name) === 'require') {
        check(args[0], 'cjs');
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
        auditSource(root, readFileSync(resolve(root, path), 'utf8'), path, module.dependencies, issues, type);
      } catch {
        issues.push({ code: 'parse-failure', path });
      }
      for (const dependency of module.dependencies) {
        const { resolved, coreModule, couldNotResolve } = dependency;
        if (coreModule) continue;
        if (couldNotResolve || !isRepoPath(resolved)) {
          issues.push({ code: 'resolution-failure', path, detail: dependency.module });
        } else if (!externalPath.test(resolved) || files.has(resolved)) {
          edges.push([path, resolved]);
          visited.add(resolved);
        }
      }
    }
  } catch {
    issues.push({ code: 'graph-failure' });
  }
  return { version, edges, issues };
}
