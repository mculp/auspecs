import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlan, fingerprint, isRepoPath } from 'auspex';
import { readChangeSet, repositoryRoot } from 'auspex/git';
import { verifiedFile } from '../../src/repo-path.js';

export const stock = { argv: ['bin/test'], env: { GIRAFFE_TEST_JOBS: '1' } };
const graders = ['evals/grade_test.py', 'evals/build/grade_test.py'];
const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const rubyTest = /^tests\/[A-Za-z0-9_]+_test\.rb$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function safePath(path) {
  return isRepoPath(path) && path.split('/').every((part) =>
    /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(part) && part.toLowerCase() !== '.git');
}

function hasKeys(object, keys) {
  return object && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key));
}

function uniqueList(value, valid) {
  return Array.isArray(value) && new Set(value).size === value.length && value.every(valid);
}

function readAudit(path, root, base) {
  const file = realpathSync(path);
  const fromRoot = relative(root, file);
  if (!isAbsolute(fromRoot) && !fromRoot.startsWith('..' + sep)) return null;
  const audit = JSON.parse(readFileSync(file, 'utf8'));
  if (!hasKeys(audit, ['version', 'base', 'checks', 'paths', 'wrappers', 'external']) ||
      audit.version !== 1 || audit.base !== base ||
      !uniqueList(audit.checks, safePath) || !audit.checks.length ||
      !uniqueList(audit.paths, (path) => safePath(path) && path.endsWith('.rb')) || !audit.paths.length ||
      !uniqueList(audit.external, safePath) ||
      !audit.wrappers || typeof audit.wrappers !== 'object' || Array.isArray(audit.wrappers) ||
      !Object.entries(audit.wrappers).every(([path, targets]) =>
        safePath(path) && /^tests\/[^/]+_test\.sh$/.test(path) &&
        uniqueList(targets, (target) => typeof target === 'string' && rubyTest.test(target)) && targets.length)) {
    return null;
  }
  return audit;
}

function textFile(root, path) {
  return decoder.decode(readFileSync(resolve(root, path)));
}

function discover(root, files, audit) {
  const issues = [];
  const checks = [];
  const edges = [];
  const roots = new Set();
  const testSources = new Set();
  const narrow = new Set(audit.checks);
  const names = (path) => /^tests\/(?!\.)[^/]*_test\.(rb|sh)$/.test(path);
  const expected = [...files].filter(names).sort();
  const actual = readdirSync(resolve(root, 'tests')).map((name) => 'tests/' + name).filter(names).sort();
  const inventoryPaths = [...actual, ...graders];
  if (expected.length !== actual.length || expected.some((path, i) => path !== actual[i]) ||
      ![...inventoryPaths, 'bin/test'].every((path) => safePath(path) && verifiedFile(root, path, files))) {
    return { issues: [{ code: 'ruby-unverified-inventory' }] };
  }

  const wrappers = actual.filter((path) => path.endsWith('.sh'));
  const ruby = new Set(actual.filter((path) => path.endsWith('.rb')));
  const wrapped = new Set();
  for (const path of wrappers) {
    const source = textFile(root, path);
    // Match stock suppression, then prove these are real invocations.
    const hits = [...new Set([...source.matchAll(/ruby (tests\/[A-Za-z0-9_]+_test\.rb)/g)]
      .map((match) => match[1]))].sort();
    const simple = simpleWrapper(source, hits);
    const declared = audit.wrappers[path];
    if (source.includes('\0') || hits.some((target) => !ruby.has(target)) ||
        (declared && (declared.length !== hits.length || [...declared].sort().some((target, i) => target !== hits[i]))) ||
        (hits.length && !simple && !declared) || (narrow.has(path) && !simple)) {
      issues.push({ code: 'ruby-unverified-wrapper', path });
    }
    for (const target of hits) {
      wrapped.add(target);
      testSources.add(target);
      edges.push([path, target]);
      if (narrow.has(path) && simple) roots.add(target);
    }
    checks.push({ id: path, path, always: !narrow.has(path) });
  }
  for (const path of ruby) {
    if (wrapped.has(path)) continue;
    testSources.add(path);
    if (narrow.has(path)) roots.add(path);
    checks.push({ id: path, path, always: !narrow.has(path) });
  }
  for (const path of graders) checks.push({ id: path, path, always: true });
  if (audit.checks.some((path) => !checks.some((check) => check.path === path && !check.always)) ||
      Object.keys(audit.wrappers).some((path) => !wrappers.includes(path))) {
    issues.push({ code: 'ruby-audit-inventory-mismatch' });
  }
  // A stock grep match alone cannot establish the inventory.
  if (issues.length) return { issues };
  return { checks, edges, roots, issues, testSources };
}

function simpleWrapper(source, hits) {
  const [shebang, flags, ...commands] = source.replace(/\n+$/, '').split('\n');
  if (!['#!/bin/bash', '#!/usr/bin/env bash'].includes(shebang) ||
      !['set -e', 'set -eu', 'set -euo pipefail'].includes(flags)) return false;
  // Stock already runs wrappers from the repository root.
  if (/^cd "\$\(dirname "\$0"\)\/\.\."$/.test(commands[0])) commands.shift();
  return hits.length > 0 && commands.length === hits.length &&
    new Set(commands).size === hits.length && hits.every((target) => commands.includes('ruby ' + target));
}

function parseRuby(sources) {
  const parser = fileURLToPath(new URL('./loads.rb', import.meta.url));
  const input = JSON.stringify(sources);
  const result = execFileSync('ruby', ['--disable=gems', '-EUTF-8', parser], {
    input, encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(result);
}

function rubyGraph(root, files, { roots, edges, issues }, audit, transitive) {
  const external = new Set(audit.external);
  const visited = new Set();
  let pending = [...roots].sort();
  while (pending.length && !issues.length) {
    const inputs = pending;
    pending = [];
    const parsed = parseRuby(inputs.map((path) => textFile(root, path)));
    for (const [index, path] of inputs.entries()) {
      visited.add(path);
      const { issue, loads } = parsed[index];
      if (issue) {
        issues.push({ code: 'ruby-opaque-source', path, detail: issue });
        continue;
      }
      for (const [loader, request] of loads) {
        if (loader === 'require' && external.has(request)) continue;
        const target = resolveRelative(path, request);
        if (loader !== 'require_relative' || !target || !verifiedFile(root, target, files)) {
          issues.push({ code: 'ruby-unresolved-load', path });
          continue;
        }
        edges.push([path, target]);
        if (transitive && !visited.has(target)) pending.push(target);
      }
    }
    pending = [...new Set(pending)].filter((path) => !visited.has(path)).sort();
  }
  return visited;
}

function resolveRelative(reader, request) {
  if (!request || !/^[A-Za-z0-9_./-]+$/.test(request) ||
      request.startsWith('/') || request.split('/').some((part) => !part) ||
      request.endsWith('/.') || request.endsWith('/..') || ['.', '..'].includes(request)) return null;
  const extension = posix.extname(request);
  if (extension && extension !== '.rb') return null;
  const target = posix.join(posix.dirname(reader), request + (extension ? '' : '.rb'));
  return safePath(target) ? target : null;
}

function selectionFor(root, changeSet, plan) {
  if (plan.mode !== 'selected' || !plan.selectedChecks.length || plan.selectedChecks.length > 500) return [];
  const seen = new Set();
  const selection = [];
  for (const { path, reasons } of plan.selectedChecks) {
    if (seen.has(path) || !safePath(path) || !verifiedFile(root, path, changeSet.files)) return [];
    const reason = reasons.map(({ code, path: changed }) => changed ? code + ' ' + changed : code).join(', ');
    selection.push({ path, reason: reason.length <= 300 ? reason : reason.slice(0, 297) + '...' });
    seen.add(path);
  }
  return selection;
}

export function planRuby({ root, base, at, subject, auditPath }) {
  const context = { version: 1, candidate: at, subject, stock };
  const full = (fallback, plan) => ({
    ...context, mode: 'full', fallback, selection: [], ...(plan && { plan }),
  });
  if (typeof at !== 'string' || !commitId.test(at) || typeof base !== 'string' || !commitId.test(base) ||
      typeof subject !== 'string' || !subject.trim()) return full([{ code: 'ruby-unpinned-input' }]);
  try {
    root = repositoryRoot(root, { offline: true });
    const audit = readAudit(auditPath, root, base);
    if (!audit) return full([{ code: 'ruby-invalid-audit' }]);
    if (['RUBYOPT', 'RUBYLIB', 'BASH_ENV', 'ENV', 'GLOBIGNORE'].some((name) => process.env[name])) {
      return full([{ code: 'ruby-runner-environment' }]);
    }
    const changeSet = readChangeSet(root, { base, at });
    if (changeSet.issues.length) return full(changeSet.issues);
    if (changeSet.refs.mergeBase !== base || changeSet.refs.base !== base || changeSet.refs.head !== at) {
      return full([{ code: 'ruby-audit-base-mismatch' }]);
    }
    const ignored = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], {
      cwd: root, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (ignored.length || changeSet.gitlinks.size) return full([{ code: 'ruby-unverified-checkout' }]);
    if (!changeSet.changes.length) return full([{ code: 'ruby-no-changes' }]);
    const allowed = new Set(audit.paths);
    const outside = changeSet.changes.filter(({ path, status, from, special }) =>
      !allowed.has(path) || status !== 'M' || from || special);
    if (outside.length) {
      return full(outside.map(({ path }) => ({ code: 'ruby-outside-audit', path })));
    }
    const inventory = discover(root, changeSet.files, audit);
    if (inventory.issues.length) return full(inventory.issues);
    const visited = rubyGraph(root, changeSet.files, inventory, audit, true);
    // Changed test files already have a verified stock runner. Check their
    // own loads without traversing the graph of a suite that always runs.
    const testEdits = changeSet.changes.map(({ path }) => path)
      .filter((path) => !visited.has(path) && inventory.testSources.has(path));
    const tested = rubyGraph(root, changeSet.files, { ...inventory, roots: testEdits }, audit, false);
    for (const { path } of changeSet.changes) {
      if (!visited.has(path) && !tested.has(path)) inventory.issues.push({ code: 'ruby-unverified-impact', path });
    }
    const provider = { version: 'ruby-minitest@1:' + fingerprint(audit), edges: inventory.edges, issues: inventory.issues };
    const plan = createPlan({ changeSet, checks: inventory.checks, providers: [provider] });
    if (plan.mode !== 'selected') return full(plan.fallback, plan);
    const selection = selectionFor(root, changeSet, plan);
    if (!selection.length) return full([{ code: 'ruby-unusable-selection' }], plan);
    if (selection.length === plan.totalChecks) return full([{ code: 'ruby-no-subset' }], plan);
    return { ...context, mode: 'selected', fallback: [], selection, plan };
  } catch {
    return full([{ code: 'ruby-adapter-unavailable' }]);
  }
}
