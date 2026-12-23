import { full, fullAncestor } from 'acorn-walk';
import { lstatSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withPredecessorSnapshot } from './git.js';
import { nodeImportGraph } from './node-graph.js';
import { createPlan, fingerprint, isRepoPath } from './planner.js';
import { relativeGitPath, scopeLinkAudit, verifiedFile } from './repo-path.js';

const harmlessBuiltins = new Set(['assert', 'assert/strict', 'buffer', 'path', 'path/posix',
  'path/win32', 'test', 'url', 'util']);
const runtimeNames = new Set(['Bun', 'Deno', 'Function', 'WebAssembly', 'WebSocket', 'Worker',
  'XMLHttpRequest', 'eval', 'fetch', 'process']);

function scopePath(path) {
  // These paths can be passed literally to the Node test runner on any platform.
  return isRepoPath(path) && !path.startsWith('-') &&
    !/[:*?{}\[\]\\\x00-\x1f\x7f]|[!+@]\(|(?:^|\/)(?:\.git|node_modules)(?:\/|$)/i.test(path);
}

function hasKeys(object, keys) {
  return object && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key));
}

export function readScope(scope, inventory) {
  const keys = ['version', 'auditedAt', 'paths'];
  if (scope && Object.hasOwn(scope, 'isolatedChecks')) keys.push('isolatedChecks');
  if (scope && Object.hasOwn(scope, 'discover')) keys.push('discover');
  const discover = scope && Object.hasOwn(scope, 'discover') ? scope.discover : [];
  if (!hasKeys(scope, keys) || scope.version !== 1 ||
      typeof scope.auditedAt !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(scope.auditedAt) ||
      !Array.isArray(scope.paths) || !Array.isArray(discover) ||
      !discover.every((glob) => typeof glob === 'string' && scopePath(glob.replace(/[?*]/g, 'x')) &&
        !/[()]/.test(glob)) || Boolean(scope.paths.length) === Boolean(discover.length)) {
    throw new Error('Expected scope version 1, a full audit commit ID, and either mapped paths or discovery globs.');
  }
  const checksByPath = new Map(inventory.map((check) => [check?.path, check]));
  if (checksByPath.size !== inventory.length ||
      ![...checksByPath.keys()].every((path) => scopePath(path) && /\.[cm]?js$/.test(path)) ||
      !inventory.some((check) => check.always === true)) {
    throw new Error('The scope needs unique test paths and an always-run check.');
  }
  const { isolatedChecks = [] } = scope;
  if (!Array.isArray(isolatedChecks) || isolatedChecks.some((entry) =>
    !entry || checksByPath.get(entry.check)?.always !== true) ||
    new Set(isolatedChecks.map(({ check }) => check)).size !== isolatedChecks.length) {
    throw new Error('Isolated receipts must each name a distinct always-run check.');
  }
  const impacts = new Map();
  for (const entry of scope.paths) {
    if (!hasKeys(entry, ['path', 'checks']) || !scopePath(entry.path) || impacts.has(entry.path) ||
        !Array.isArray(entry.checks) || !entry.checks.length ||
        new Set(entry.checks).size !== entry.checks.length ||
        !entry.checks.every((path) => checksByPath.has(path)) || checksByPath.get(entry.path)?.always === true ||
        (checksByPath.has(entry.path) && !entry.checks.includes(entry.path))) {
      throw new Error('Each scope path needs a unique path and known check paths. Only scoped checks may change.');
    }
    impacts.set(entry.path, [...entry.checks].sort());
  }
  const mappedChecks = [...new Set([...impacts.values()].flat())].sort()
    .map((path) => checksByPath.get(path)).filter(({ always }) => !always);
  if (!discover.length && !mappedChecks.length) throw new Error('The scope needs at least one scoped check.');
  const entries = [...impacts.keys()].sort().map((path) => [path, impacts.get(path)]);
  const discovery = [...new Set(discover)].sort();
  const version = `scope@1:${fingerprint([scope.auditedAt, discovery.length ? discovery : entries])}`;
  return { auditedAt: scope.auditedAt, impacts, inventory, mappedChecks, version, isolatedChecks, discovery };
}

function literal(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
  return null;
}

function moduleUrl(node) {
  return node?.type === 'MemberExpression' && !node.optional && !node.computed &&
    node.property.name === 'url' && node.object.type === 'MetaProperty' && node.object.meta.name === 'import';
}

function isWriteTarget(node, ancestors) {
  for (let index = ancestors.length - 2; index >= 0; index--) {
    const parent = ancestors[index];
    if ((parent.type === 'AssignmentExpression' || parent.type === 'ForInStatement' ||
         parent.type === 'ForOfStatement') && parent.left === node) return true;
    if (parent.type === 'UpdateExpression' && parent.argument === node) return true;
    if (parent.type === 'UnaryExpression' && parent.operator === 'delete' &&
        parent.argument === node) return true;
    if (parent.type === 'ArrayPattern' || parent.type === 'ObjectPattern' ||
        (parent.type === 'Property' && parent.value === node) ||
        (parent.type === 'RestElement' && parent.argument === node) ||
        (parent.type === 'AssignmentPattern' && parent.left === node)) {
      node = parent;
      continue;
    }
    return false;
  }
  return false;
}

function readUrlArgument(node) {
  if (node?.type !== 'NewExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'URL' ||
      node.arguments.length !== 2 || !moduleUrl(node.arguments[1])) return null;
  return literal(node.arguments[0]);
}

// A local const arrow can wrap a repository read. Prove every use is a
// direct call with a literal path component before expanding the template.
function literalHelperReads(call, ancestors) {
  const url = call?.arguments[0];
  if (url?.type !== 'NewExpression' || url.callee.type !== 'Identifier' ||
      url.callee.name !== 'URL' || url.arguments.length !== 2 ||
      !moduleUrl(url.arguments[1])) return [];
  const path = url.arguments[0];
  const template = path.type === 'TemplateLiteral' && path.expressions.length === 1;
  const component = template ? path.expressions[0] : path;

  let index = ancestors.length - 3;
  const wrapper = ancestors[index];
  if (wrapper.type === 'CallExpression' && !wrapper.optional && wrapper.arguments.length === 1 &&
      wrapper.arguments[0] === call && wrapper.callee.type === 'MemberExpression' &&
      !wrapper.callee.computed && !wrapper.callee.optional && wrapper.callee.object.name === 'JSON' &&
      wrapper.callee.property.name === 'parse') index--;
  const [block, declaration, declarator, arrow] = ancestors.slice(index - 3, index + 1);
  if (arrow?.type !== 'ArrowFunctionExpression' || arrow.async ||
      arrow.body !== ancestors[index + 1] || arrow.params.length !== 1 ||
      arrow.params[0].type !== 'Identifier' ||
      component.type !== 'Identifier' || component.name !== arrow.params[0].name ||
      declarator?.type !== 'VariableDeclarator' || declarator.id.type !== 'Identifier' ||
      declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const' ||
      (block?.type !== 'BlockStatement' && block?.type !== 'Program')) return [];

  const name = declarator.id.name;
  if (block.type === 'Program' && block.body.some((statement) =>
    statement.type === 'ExportNamedDeclaration' && !statement.source &&
    statement.specifiers.some(({ local }) => local.name === name))) return [];
  const references = new Set();
  const calls = new Map();
  full(block, (node) => {
    if (node.type === 'Identifier' && node.name === name && node !== declarator.id) {
      references.add(node);
    }
    if (node.type === 'CallExpression' && !node.optional && node.callee.type === 'Identifier' &&
        node.callee.name === name && node.arguments.length === 1) {
      const value = literal(node.arguments[0]);
      if (value !== null) calls.set(node.callee, value);
    }
  });
  if (!references.size || [...references].some((reference) => !calls.has(reference))) return [];
  const [before, after] = template ? path.quasis.map(({ value }) => value.cooked) : ['', ''];
  if (before === null || after === null) return [];
  return [...references].map((reference) => before + calls.get(reference) + after);
}

function urlPath(relative, root, file) {
  try {
    return relativeGitPath(root, fileURLToPath(new URL(relative, pathToFileURL(resolve(root, file)))));
  } catch {
    return null;
  }
}

function readTarget(relative, root, file) {
  if (!relative || !/^\.\.?\//.test(relative) || /[%#?\\]/.test(relative)) return null;
  const target = urlPath(relative, root, file);
  return scopePath(target) ? target : null;
}

function unresolvedReadPath(root, path) {
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    let entry;
    try {
      entry = lstatSync(current, { throwIfNoEntry: false });
    } catch {
      return true;
    }
    if (entry?.isSymbolicLink()) return true;
    if (!entry?.isDirectory()) return false;
  }
  return false;
}

function fileIdentity(path) {
  try {
    const stat = statSync(path, { bigint: true });
    return stat.isFile() && stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : null;
  } catch {
    return null;
  }
}

// A literal read can reach a changed file by another name, such as a symbolic
// or hard link. Compare the files themselves, as Node would open them.
function readsChangedAlias(root, file, relative, changed) {
  let target;
  try {
    target = fileURLToPath(new URL(relative, pathToFileURL(resolve(root, file))));
  } catch {
    return false;
  }
  return !changed.paths.has(relativeGitPath(root, target)) && changed.identities.has(fileIdentity(target));
}

// Scope v1 verifies ordinary ESM and literal repository reads. Other I/O
// and loader behavior still have their full-suite route.
function auditRuntime(ast, file, dependencies, root, files, inspectLinks, changed) {
  const reads = [];
  const issues = [];
  const linkedReads = [];
  const deferred = [];
  const { bindings, record } = importBindings(dependencies);
  const exportsByStatement = new Map();
  const fail = (detail, ancestors) => {
    const issue = { code: 'scope-unverified-runtime', path: file, detail };
    let bindings;
    if ((detail === 'WebSocket' || detail === 'fetch') && ancestors) {
      const statement = ancestors[1];
      if (!exportsByStatement.has(statement)) exportsByStatement.set(statement, runtimeExports(ast, ancestors));
      bindings = exportsByStatement.get(statement);
    }
    if (bindings) deferred.push({ issue, bindings });
    else issues.push(issue);
    return issue;
  };
  if (ast.sourceType !== 'module') {
    fail('CommonJS');
    return { reads, issues, linkedReads, deferred, bindings, visitors: {} };
  }
  const readBindings = new Set();
  const filesystemBindings = new Set();
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration' || !['fs', 'node:fs'].includes(literal(node.source))) continue;
    if (!node.specifiers.length) fail('fs');
    for (const specifier of node.specifiers) {
      if (specifier.type === 'ImportSpecifier' && specifier.imported.name === 'readFileSync') {
        readBindings.add(specifier.local.name);
      } else if (['ImportDefaultSpecifier', 'ImportNamespaceSpecifier'].includes(specifier.type)) {
        filesystemBindings.add(specifier.local.name);
      } else {
        fail('fs');
      }
    }
  }
  function checkBuiltin({ source }, allowRead = false) {
    const request = literal(source);
    if (!request || !isBuiltin(request)) return;
    const name = request.replace(/^node:/, '');
    if (!harmlessBuiltins.has(name) && !(name === 'fs' && allowRead)) fail(request);
  }
  const visitors = {
    ImportDeclaration(node) {
      checkBuiltin(node, true);
      if (node.specifiers.some(({ local }) => local.name === 'URL')) fail('shadowed URL');
      const names = node.specifiers.map(({ type, imported }) =>
        type === 'ImportDefaultSpecifier' ? 'default' :
          type === 'ImportSpecifier' ? (imported.name ?? imported.value) : null);
      record(node.source, names.includes(null) ? null : names);
    },
    ImportExpression(node) {
      checkBuiltin(node);
      record(node.source, null);
    },
    ExportNamedDeclaration(node) {
      checkBuiltin(node);
      if (!node.source && node.specifiers.some(({ local }) =>
        readBindings.has(local.name) || filesystemBindings.has(local.name))) fail('fs export');
      record(node.source, null);
    },
    ExportAllDeclaration(node) {
      checkBuiltin(node);
      record(node.source, null);
    },
    VariablePattern(node) {
      if (node.name === 'URL' || readBindings.has(node.name) || filesystemBindings.has(node.name)) {
        fail(`shadowed ${node.name}`);
      }
    },
    MetaProperty(node, _state, ancestors) {
      const member = ancestors.at(-2);
      if (!moduleUrl(member) || isWriteTarget(member, ancestors.slice(0, -1))) fail('import.meta');
    },
    MemberExpression(node, _state, ancestors) {
      const property = node.computed ? literal(node.property) : node.property.name;
      if (runtimeNames.has(property) || (property === 'URL' &&
          ['global', 'globalThis'].includes(node.object.name))) fail(property, ancestors);
    },
    Identifier(node, _state, ancestors) {
      if (runtimeNames.has(node.name)) fail(node.name, ancestors);
      const filesystem = filesystemBindings.has(node.name);
      if (!filesystem && !readBindings.has(node.name)) return;
      const reader = filesystem ? ancestors.at(-2) : node;
      if (filesystem && (reader.type !== 'MemberExpression' || reader.object !== node || reader.optional ||
          reader.computed || reader.property.name !== 'readFileSync')) {
        fail('fs');
        return;
      }
      const call = ancestors.at(filesystem ? -3 : -2);
      const directCall = call.type === 'CallExpression' && call.callee === reader && !call.optional;
      const relative = directCall ? readUrlArgument(call.arguments[0]) : null;
      const readerAncestors = filesystem ? ancestors.slice(0, -1) : ancestors;
      const requests = relative !== null ? [relative] : directCall ? literalHelperReads(call, readerAncestors) : [];
      const binding = filesystem ? 'readFileSync' : node.name;
      if (!requests.length) fail(binding);
      for (const relative of requests) verifyRead(relative, binding);
    },
  };
  return { reads, issues, linkedReads, deferred, bindings, visitors };

  function verifyRead(relative, binding) {
    const target = readTarget(relative, root, file);
    // Node accepts decorated file URLs our audit syntax rejects. Their
    // decoded paths may disprove an audit, but cannot prove a read rule.
    const hint = inspectLinks ? target ?? urlPath(relative, root, file) : null;
    const unresolved = hint && unresolvedReadPath(root, hint);
    if (unresolved) {
      linkedReads.push({ code: 'scope-unverified-read', path: hint, from: file });
    }
    if (changed && readsChangedAlias(root, file, relative, changed)) {
      linkedReads.push({ code: 'scope-unverified-read', from: file,
        path: urlPath(relative, root, file) ?? undefined });
    }
    if (!target) {
      const issue = fail(binding);
      if (inspectLinks && !hint) linkedReads.push(issue);
    } else if (unresolved || !verifiedFile(root, target, files)) {
      issues.push({ code: 'scope-unverified-read', path: target, from: file });
    } else {
      reads.push(target);
    }
  }
}

// Calling an exported function is the only way to execute its body or parameter
// defaults when the module itself never references or re-exports its binding.
function isolatedFunction(ast, ancestors) {
  const declaration = ancestors[1];
  const fn = ancestors[2];
  if (declaration?.type !== 'ExportNamedDeclaration' || fn?.type !== 'FunctionDeclaration' ||
      fn !== declaration.declaration || !fn.id) return;
  const { name } = fn.id;
  let referenced = false;
  for (const statement of ast.body) {
    if (statement === declaration) continue;
    if (statement.type === 'ExportNamedDeclaration' && !statement.source &&
        statement.specifiers.some(({ local }) => local.name === name)) return;
    full(statement, (node) => {
      if (node.type === 'Identifier' && node.name === name) referenced = true;
    });
    if (referenced) return;
  }
  return name;
}

function runtimeExports(ast, ancestors) {
  const exported = isolatedFunction(ast, ancestors);
  if (exported) return [exported];
  const bindings = new Set();
  const active = new Set();
  const verified = new Set();
  if (verifyHelper(ancestors[1]) && bindings.size) return [...bindings];

  function verifyHelper(helper) {
    if (helper?.type !== 'FunctionDeclaration' || !helper.id || active.has(helper)) return false;
    if (verified.has(helper)) return true;
    const { name } = helper.id;
    if (ast.body.some((statement) => statement.type === 'ExportNamedDeclaration' && !statement.source &&
        statement.specifiers.some(({ local }) => local.name === name))) return false;

    // Passing a helper around or calling it at module scope leaves it open.
    // Each private caller must itself be bounded by identifiable exports.
    const callers = new Set();
    let open = false;
    fullAncestor(ast, (node, _state, uses) => {
      if (open || node.type !== 'Identifier' || node.name !== name || uses[1] === helper) return;
      const call = uses.at(-2);
      if (call.type !== 'CallExpression' || call.callee !== node) {
        open = true;
        return;
      }
      const owner = isolatedFunction(ast, uses);
      if (owner) bindings.add(owner);
      else callers.add(uses[1]);
    });
    active.add(helper);
    const closed = !open && [...callers].every(verifyHelper);
    active.delete(helper);
    if (closed) verified.add(helper);
    return closed;
  }
}

function importBindings(dependencies) {
  const imports = new Map();
  // An edge with unknown binding use, such as a namespace import, stays open.
  const bindings = new Map();
  for (const { module, moduleSystem, resolved } of dependencies) {
    if (moduleSystem !== 'es6') {
      bindings.set(resolved, null);
      continue;
    }
    const list = imports.get(module) ?? [];
    list.push(resolved);
    imports.set(module, list);
  }
  function record(source, names) {
    for (const path of imports.get(literal(source)) ?? []) {
      if (!names || bindings.get(path) === null) bindings.set(path, null);
      else bindings.set(path, new Set([...(bindings.get(path) ?? []), ...names]));
    }
  }
  return { bindings, record };
}

function activeRuntimeIssues(edges, roots, bindings, deferred) {
  const incoming = new Map();
  for (const [from, to] of edges) {
    if (!incoming.has(to)) incoming.set(to, new Set());
    incoming.get(to).add(from);
  }
  const result = [];
  for (const { issue, bindings: runtimeBindings } of deferred) {
    // Narrow the first edge only. Every check that reaches a module with
    // access to this export must still account for the operation.
    const readers = new Set([...(incoming.get(issue.path) ?? [])].filter((from) => {
      const names = bindings.get(from)?.get(issue.path);
      return !names || runtimeBindings.some((name) => names.has(name));
    }));
    for (const reader of readers) {
      for (const parent of incoming.get(reader) ?? []) readers.add(parent);
    }
    const checks = roots.filter(({ path }) => readers.has(path)).map(({ path }) => path).sort();
    if (checks.length) result.push({ ...issue, checks });
  }
  return result;
}

export async function scopedImportGraph({ root, scope, changeSet, policy, inspectLinks = false }) {
  const { impacts, inventory, mappedChecks, version, discovery = [] } = scope;
  const { files, changes, auditChanges } = changeSet;
  const issues = [];
  const touched = new Set(changes.map(({ path }) => path));
  if (discovery.length && !touched.size) issues.push({ code: 'scope-no-discovery-changes' });
  for (const { path, status } of changes) {
    if (discovery.length) {
      if (!scopePath(path) || !discovery.some((glob) => posix.matchesGlob(path, glob))) {
        issues.push({ code: 'scope-unknown-path', path });
      } else if (status !== 'M' || lstatSync(resolve(root, path), { throwIfNoEntry: false })?.nlink !== 1) {
        issues.push({ code: 'scope-unverified-discovery-path', path });
      }
    } else if (!impacts.has(path)) {
      issues.push({ code: 'scope-unknown-path', path });
    }
  }
  for (const { path, from, special, status } of auditChanges) {
    if (special || from || !['A', 'M', '?'].includes(status) || !touched.has(path)) {
      issues.push({ code: 'scope-audit-drift', path, from, detail: scope.auditedAt });
    }
  }
  for (const { path } of inventory) {
    if (!verifiedFile(root, path, files)) issues.push({ code: 'missing-check-file', path });
  }
  if (issues.length) return { version, edges: [], issues };

  const readRules = policy?.readRules ?? [];
  if (!Array.isArray(readRules) || readRules.some((rule) =>
    !isRepoPath(rule?.glob) || !Array.isArray(rule?.readers) || !rule.readers.every(scopePath))) {
    return { version, edges: [], issues: [{ code: 'scope-invalid-read-rules' }] };
  }
  if (discovery.length) {
    if (inspectLinks) return { version, edges: [], issues: [{ code: 'scope-discovery-local-only' }] };
    const audit = await auditInventory({ root, inventory, files, touched, inspectLinks });
    return { version: `${version}/${audit.graph.version}`, edges: audit.graph.edges,
      issues: audit.issues, potentialEdges: audit.graph.edges, potentialReads: audit.potentialReads,
      outsideScope: audit.outsideScope };
  }
  const scopedBindings = new Map();
  const scopedDeferred = [];
  // Both passes independently resolve and audit imports. They can share a
  // parsed tree only when the second source read and package type match.
  const syntaxCache = touched.size ? new Map() : undefined;
  const graph = await nodeImportGraph({
    root, checks: mappedChecks, files, syntaxCache, rememberSyntax: Boolean(syntaxCache),
    extendAudit(ast, file, dependencies) {
      const runtime = auditRuntime(ast, file, dependencies, root, files, inspectLinks);
      return {
        visitors: runtime.visitors,
        finish() {
          issues.push(...runtime.issues);
          scopedBindings.set(file, runtime.bindings);
          scopedDeferred.push(...runtime.deferred);
          for (const path of runtime.reads) {
            if (!readRules.some(({ glob, readers }) => readers.includes(file) && posix.matchesGlob(path, glob))) {
              issues.push({ code: 'scope-unverified-read', path, from: file });
            }
          }
        },
      };
    },
  });
  issues.push(...graph.issues, ...activeRuntimeIssues(graph.edges, mappedChecks, scopedBindings, scopedDeferred));
  if (!touched.size || issues.length) return { version: `${version}/${graph.version}`, edges: graph.edges, issues };
  // The full inventory can disprove a mapped audit by revealing another reader.
  const audit = await auditInventory({ root, inventory, files, touched, inspectLinks, syntaxCache });
  return { version: `${version}/${graph.version}`, edges: graph.edges, issues: audit.issues,
    potentialEdges: audit.graph.edges, potentialReads: audit.potentialReads, outsideScope: audit.outsideScope };
}

async function auditInventory({ root, inventory, files, touched, inspectLinks, syntaxCache }) {
  // CI checks every link. A local plan checks literal reads for aliases of
  // the changed files, including hard links.
  const changed = inspectLinks ? undefined : {
    paths: touched,
    identities: new Set([...touched].map((path) => fileIdentity(resolve(root, path))).filter(Boolean)),
  };
  const bindings = new Map();
  const deferred = [];
  const potentialReads = [];
  const outsideScope = [];
  const issues = [];
  const graph = await nodeImportGraph({
    root, checks: inventory, files, syntaxCache,
    extendAudit(ast, file, dependencies) {
      const runtime = auditRuntime(ast, file, dependencies, root, files, inspectLinks, changed);
      return {
        visitors: runtime.visitors,
        finish() {
          potentialReads.push(...runtime.reads.filter((path) => touched.has(path)).map((path) => [file, path]));
          outsideScope.push(...runtime.issues);
          bindings.set(file, runtime.bindings);
          deferred.push(...runtime.deferred);
          issues.push(...runtime.linkedReads);
        },
      };
    },
  });
  outsideScope.push(...activeRuntimeIssues(graph.edges, inventory, bindings, deferred));
  const boundaries = new Set(['resolution-failure', 'opaque-external-dependency',
    'unverified-module-loader', 'computed-import']);
  for (const issue of graph.issues) {
    (boundaries.has(issue.code) ? outsideScope : issues).push(issue);
  }
  return { graph, issues, potentialReads, outsideScope };
}

export async function ciScopedImportGraph({ root, scope, changeSet, checks, policy }) {
  const { head, predecessor, linkAudit } = changeSet.ciScope;
  async function prove(snapshot, files, changes, aliases, aliasIssues) {
    if (aliasIssues.length) {
      return { provider: { version: scope.version, edges: [], issues: [] }, issues: aliasIssues };
    }
    const cumulative = { ...changeSet, files, changes, auditChanges: changes };
    const provider = await scopedImportGraph({
      root: snapshot, scope, changeSet: cumulative, policy, inspectLinks: true,
    });
    const validation = createPlan({ changeSet: cumulative, checks, policy, scope, providers: [provider] });
    const issues = [...validation.fallback];
    // Opaque code can load a changed input through an unchanged aliased
    // module. Comparing only direct link targets cannot rule out influence.
    if (aliases.length && provider.outsideScope?.length) {
      issues.push(...aliases.map(({ path, target }) =>
        ({ code: 'scope-link-impact-unverified', path, detail: target ?? undefined })),
        ...provider.outsideScope);
    }
    return { provider, issues };
  }

  // A gitlink also leads outside the tracked file set.
  const headAliases = [...(linkAudit?.links ?? []), ...[...changeSet.gitlinks.keys()].map((path) => ({ path }))];
  const result = await prove(root, changeSet.files, head, headAliases, linkAudit?.issues ?? []);
  // An empty history means the predecessor has the audited tree apart from
  // the verified config introduction. There is no predecessor drift to prove.
  if (!result.issues.length && predecessor.length) {
    try {
      const proof = await withPredecessorSnapshot(root, changeSet, (snapshot, files) => {
        const previous = scopeLinkAudit(snapshot, files);
        // The snapshot omits the ignored overlay. Retain the live aliases
        // when checking the predecessor's unresolved readers and imports.
        return prove(snapshot, files, predecessor, [...headAliases, ...(previous?.links ?? [])],
          previous?.issues ?? []);
      });
      result.issues.push(...proof.issues);
    } catch {
      result.issues.push({ code: 'scope-predecessor-unavailable', detail: changeSet.refs.mergeBase });
    }
  }
  return result;
}
