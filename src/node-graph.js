import { execFileSync } from 'node:child_process';
import { parse } from 'acorn';
import { ancestor } from 'acorn-walk';
import { cruise } from 'dependency-cruiser';
import { lstatSync, readFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, extname, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRepoPath } from './planner.js';
import { verifiedFile } from './repo-path.js';
import manifest from '../package.json' with { type: 'json' };

const js = new Set(['.js', '.cjs', '.mjs']);
const external = '(^|/)node_modules/';
const installed = new RegExp(external);
const version = ['dependency-cruiser', 'acorn', 'acorn-walk']
  .map((name) => `${name}@${manifest.dependencies[name]}`).join('/');
const loaderBuiltins = new Set(['module', 'process']);
const ordinaryProcessProperties = new Set([
  'arch', 'argv', 'cwd', 'env', 'execPath', 'exit', 'exitCode', 'hrtime', 'pid',
  'platform', 'stderr', 'stdin', 'stdout', 'uptime', 'version', 'versions',
]);
const globalNames = new Set(['global', 'globalThis']);
const commonJSBindings = new Set(['require', 'module']);
const loaderProperties = new Set(['require', 'createRequire', 'getBuiltinModule', '_load', '_preloadModules']);
const receiverScopes = new Set([
  'FunctionDeclaration', 'FunctionExpression', 'ClassDeclaration', 'ClassExpression',
  'PropertyDefinition', 'StaticBlock',
]);
// These values are application/test metadata and leave Node's resolver in its
// default mode. Do not try to interpret runtime options meant for Node itself.
const safeNodeEnvironment = new Set(['NODE_ENV', 'NODE_TEST_CONTEXT']);

function literal(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

function memberName(node) {
  return node.computed ? literal(node.property) : node.property.name;
}

function isGlobal(node, commonJS) {
  if (node.type === 'ThisExpression') return commonJS;
  if (node.type === 'Identifier') return globalNames.has(node.name);
  return node.type === 'MemberExpression' && globalNames.has(memberName(node)) && isGlobal(node.object, commonJS);
}

function parseJavaScript(source, extension, packageType) {
  const options = { ecmaVersion: 'latest' };
  if (extension === '.mjs' || (extension === '.js' && packageType === 'module')) {
    return parse(source, { ...options, sourceType: 'module' });
  }
  try {
    return parse(source, { ...options, sourceType: 'commonjs' });
  } catch (error) {
    if (extension === '.cjs' || packageType === 'commonjs') throw error;
    return parse(source, { ...options, sourceType: 'module' });
  }
}

function verifiedSyntax(file, source, extension, packageType, syntaxCache, rememberSyntax) {
  const cached = syntaxCache?.get(file);
  if (cached) {
    syntaxCache.delete(file);
    if (cached.source === source && cached.packageType === packageType) return cached.ast;
  }
  const ast = parseJavaScript(source, extension, packageType);
  if (rememberSyntax) syntaxCache?.set(file, { source, packageType, ast });
  return ast;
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

function isLocalDependency(path, files) {
  return isRepoPath(path) && files.has(path) && !installed.test(path);
}

// Use Node's contextual resolver without importing consumer modules. The
// parent URL parameter needs a flag, so batch ESM requests in one process.
function verifyEsm(root, requests, issues) {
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
    timeout: 10_000,
    killSignal: 'SIGKILL',
  });
  const results = JSON.parse(output);
  for (const [index, { path, detail, resolved }] of requests.entries()) {
    if (results[index] !== resolve(root, resolved)) {
      issues.push({ code: 'resolution-failure', path, detail });
    }
  }
}

function directlyCalled(node, parent) {
  return parent?.type === 'CallExpression' && parent.callee === node && !parent.optional;
}

function isModuleRequire(node) {
  return node.type === 'MemberExpression' && !node.computed && !node.optional &&
    node.object.type === 'Identifier' && node.object.name === 'module' && node.property.name === 'require';
}

function bindsConstructorInstance(node, ancestors) {
  const call = ancestors.at(-2);
  if (call.type !== 'CallExpression' || call.optional || call.arguments[0] !== node) return false;
  const { callee } = call;
  if (callee.type !== 'MemberExpression' || callee.optional || memberName(callee) !== 'bind') return false;
  const method = callee.object;
  if (method.type !== 'MemberExpression' || method.computed || method.optional ||
      method.object.type !== 'ThisExpression' || method.property.type !== 'Identifier') return false;

  // Arrows inherit the receiver. Ordinary functions and nested class
  // initializers do not prove they are using this constructor's instance.
  const index = ancestors.findLastIndex(({ type }) => receiverScopes.has(type));
  const scope = ancestors[index];
  if (index < 3 || scope.type !== 'FunctionExpression' || scope.body !== ancestors[index + 1]) return false;
  const constructor = ancestors[index - 1];
  const owner = ancestors[index - 3];
  if (constructor.type !== 'MethodDefinition' || constructor.kind !== 'constructor' || owner.superClass !== null) {
    return false;
  }
  const matching = owner.body.body.filter((member) => !member.static &&
    (member.computed || (member.key?.name ?? literal(member.key)) === method.property.name));
  return matching.length === 1 && matching[0].type === 'MethodDefinition' &&
    matching[0].kind === 'method' && !matching[0].computed;
}

// The cruiser can recover from invalid syntax and can silently omit computed
// loads. Check whether each dependency we find with the strict AST was extracted.
function auditSource({ root, source, file, dependencies, issues, packageType, esmRequests, files,
  sourceAudit, extendAudit, syntaxCache, rememberSyntax }) {
  const extension = extname(file);
  if (extension === '.json') {
    JSON.parse(source);
    return;
  }
  const ast = verifiedSyntax(file, source, extension, packageType, syntaxCache, rememberSyntax);
  sourceAudit?.(ast, file, dependencies);
  const commonJS = ast.sourceType === 'script';
  const specifiers = new Map(dependencies.map((dep) => [`${dep.moduleSystem} ${dep.module}`, dep]));
  const requireFromFile = createRequire(resolve(root, file));
  const unverifiedLoader = (detail) => issues.push({ code: 'unverified-module-loader', path: file, detail });
  function check(node, system) {
    const request = literal(node);
    if (request === null) {
      issues.push({ code: 'computed-import', path: file });
      return;
    }
    if (loaderBuiltins.has(request.replace(/^node:/, ''))) unverifiedLoader(request);
    if (isBuiltin(request)) return;
    const dep = specifiers.get(`${system} ${request}`);
    if (!dep) {
      issues.push({ code: 'missing-import-edge', path: file, detail: request });
      return;
    }
    if (dep.couldNotResolve || !isLocalDependency(dep.resolved, files)) return;
    if (system === 'es6') {
      esmRequests.push({ path: file, detail: request, resolved: dep.resolved });
      return;
    }
    try {
      if (requireFromFile.resolve(request) === resolve(root, dep.resolved)) return;
    } catch {
      // Node may reject a path the graph resolver accepts.
    }
    issues.push({ code: 'resolution-failure', path: file, detail: request });
  }
  // Ordinary named property reads are visible. An escaped object or an
  // unknown property could expose a loader under an arbitrary binding.
  function auditObjectAccess(node, parent, name) {
    if (parent.type === 'UnaryExpression' && parent.operator === 'typeof') return;
    if (parent.type === 'MemberExpression' && parent.object === node) {
      const property = memberName(parent);
      if (property !== null && (name !== 'process' || ordinaryProcessProperties.has(property))) return;
    }
    unverifiedLoader(name);
  }
  const esm = ({ source: request }) => {
    if (request) check(request, 'es6');
  };
  const visitors = {
    ImportDeclaration(node) {
      for (const { local } of node.specifiers) {
        if (commonJSBindings.has(local.name)) unverifiedLoader(local.name);
      }
      esm(node);
    },
    ExportNamedDeclaration: esm,
    ExportAllDeclaration: esm,
    ImportExpression: esm,
    Identifier(node, _state, ancestors) {
      const parent = ancestors.at(-2);
      if (node.name === 'process' || isGlobal(node, commonJS)) {
        auditObjectAccess(node, parent, node.name);
      } else if (commonJSBindings.has(node.name)) {
        if (parent.type === 'UnaryExpression' && parent.operator === 'typeof') return;
        if (commonJS && node.name === 'require' && directlyCalled(node, parent)) return;
        if (commonJS && node.name === 'module' && parent.type === 'MemberExpression' && parent.object === node) {
          if (memberName(parent) === 'exports') return;
          if (isModuleRequire(parent) && directlyCalled(parent, ancestors.at(-3))) return;
        }
        unverifiedLoader(node.name);
      } else if (commonJS && node.name === 'arguments' &&
          !ancestors.some(({ type }) => type === 'FunctionDeclaration' || type === 'FunctionExpression')) {
        unverifiedLoader(node.name);
      }
    },
    VariablePattern(node) {
      if (commonJSBindings.has(node.name)) unverifiedLoader(node.name);
    },
    ObjectPattern(node) {
      for (const property of node.properties) {
        if (property.type !== 'Property') continue;
        const name = property.computed ? literal(property.key) : property.key.name ?? literal(property.key);
        if (loaderProperties.has(name)) unverifiedLoader(name);
      }
    },
    ThisExpression(node, _state, ancestors) {
      if (commonJS && !bindsConstructorInstance(node, ancestors)) {
        auditObjectAccess(node, ancestors.at(-2), 'this');
      }
    },
    MemberExpression(node, _state, ancestors) {
      const name = memberName(node);
      if (isGlobal(node, commonJS) || (name === 'process' && isGlobal(node.object, commonJS))) {
        auditObjectAccess(node, ancestors.at(-2), name);
      }
      if (loaderProperties.has(name) &&
          !(commonJS && isModuleRequire(node) && directlyCalled(node, ancestors.at(-2)))) {
        unverifiedLoader(name);
      }
    },
    CallExpression(node) {
      const { callee } = node;
      if (!commonJS || node.optional) return;
      if ((callee.type === 'Identifier' && callee.name === 'require') || isModuleRequire(callee)) {
        check(node.arguments[0], 'cjs');
      }
    },
  };
  const extensionAudit = extendAudit?.(ast, file, dependencies);
  for (const [type, visit] of Object.entries(extensionAudit?.visitors ?? {})) {
    const visitImport = visitors[type];
    visitors[type] = visitImport ? (node, state, ancestors) => {
      visitImport(node, state, ancestors);
      visit(node, state, ancestors);
    } : visit;
  }
  ancestor(ast, visitors);
  extensionAudit?.finish();
}

export async function nodeImportGraph({ root, checks, files, sourceAudit, extendAudit, syntaxCache, rememberSyntax }) {
  const edges = [];
  const issues = [];
  const entries = [];
  try {
    if (process.execArgv.length || Object.entries(process.env).some(([name, value]) =>
      value && name.toUpperCase().startsWith('NODE_') && !safeNodeEnvironment.has(name))) {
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
      exoticRequireStrings: ['module.require'],
      doNotFollow: { path: external },
    });
    const { modules } = JSON.parse(result.output);
    const graph = new Map(modules.map((module) => [module.source, module]));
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
        auditSource({ root, source: readFileSync(resolve(root, path), 'utf8'), file: path,
          dependencies: module.dependencies, issues, packageType: type, esmRequests, files,
          sourceAudit, extendAudit, syntaxCache, rememberSyntax });
      } catch {
        issues.push({ code: 'parse-failure', path });
      }
      for (const dependency of module.dependencies) {
        const { resolved, coreModule, couldNotResolve } = dependency;
        if (coreModule) continue;
        if (couldNotResolve) {
          issues.push({ code: 'resolution-failure', path, detail: dependency.module });
          continue;
        }
        if (!isLocalDependency(resolved, files)) {
          issues.push({ code: 'opaque-external-dependency', path, detail: dependency.module });
          continue;
        }
        edges.push([path, resolved]);
        visited.add(resolved);
      }
    }
    verifyEsm(root, esmRequests, issues);
  } catch {
    issues.push({ code: 'graph-failure' });
  }
  return { version, edges, issues };
}
