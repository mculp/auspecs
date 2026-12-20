import { createHash } from 'node:crypto';
import { posix } from 'node:path';

const byKey = (key) => (a, b) => a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0;
const reasonFields = ['code', 'path', 'from', 'detail', 'via', 'checks'];

export function fingerprint(value) {
  const json = JSON.stringify(value, (_key, entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    return Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]]));
  });
  return createHash('sha256').update(json).digest('hex');
}

export function isRepoPath(path) {
  return typeof path === 'string' && !path.includes('\0') &&
    path.split('/').every((part) => part && part !== '.' && part !== '..' && part !== '.git');
}

function sortedReasons(reasons) {
  const keyed = new Map(reasons.map((reason) => {
    const ordered = Object.fromEntries(reasonFields.flatMap((field) =>
      reason[field] === undefined ? [] : [[field, reason[field]]]));
    return [JSON.stringify(ordered), ordered];
  }));
  return [...keyed.keys()].sort().map((key) => keyed.get(key));
}

function expectObject(value, label, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error(`Invalid ${label}.`);
  }
}

function normalizeGlobs(globs, label) {
  if (!Array.isArray(globs) || !globs.every(isRepoPath)) {
    throw new Error(`Invalid ${label}. Use repository-relative glob patterns.`);
  }
  return [...new Set(globs)].sort();
}

function normalizeConfig(checks, policy) {
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new Error('Provide a nonempty check inventory.');
  }
  const ids = new Set();
  const inventory = checks.map((check) => {
    expectObject(check, 'check', ['id', 'path', 'always']);
    const { id, path, always = false } = check;
    if (typeof id !== 'string' || id.trim() !== id || !id || ids.has(id) ||
        !isRepoPath(path) || typeof always !== 'boolean') {
      throw new Error('Each check needs a unique ID, a repository-relative path, and an optional boolean always.');
    }
    ids.add(id);
    return { id, path, always };
  }).sort(byKey('id'));

  expectObject(policy, 'policy', ['readRules', 'fullSuiteOn']);
  const { readRules = [], fullSuiteOn = [] } = policy;
  if (!Array.isArray(readRules)) throw new Error('Invalid readRules.');
  const rules = new Map();
  for (const rule of readRules) {
    expectObject(rule, 'read rule', ['glob', 'readers']);
    const { glob, readers } = rule;
    if (!isRepoPath(glob) || !Array.isArray(readers) || !readers.length || !readers.every(isRepoPath)) {
      throw new Error('Each read rule needs a repository-relative glob and at least one reader path.');
    }
    rules.set(glob, new Set([...(rules.get(glob) ?? []), ...readers]));
  }
  return {
    inventory,
    rules: [...rules.keys()].sort().map((glob) => ({ glob, readers: [...rules.get(glob)].sort() })),
    fullSuiteOn: normalizeGlobs(fullSuiteOn, 'fullSuiteOn'),
  };
}

const riskyPaths = [
  ['package-manifest', /(^|\/)package\.json$/i],
  ['lockfile', /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock)$/i],
  ['workflow', /^\.github\/workflows\//i],
  ['selector-policy', /(^|\/)(auspex\.json|\.auspex(?:\.json|\/)|auspex\.config\.[^/]+|\.dependency-cruiser[^/]*|(?:ts|js)config[^/]*\.json|\.gitattributes|\.gitignore|\.gitmodules)/i],
  ['shared-entrypoint', /\.html?$|(^|\/)boot(?:-loader)?\.[cm]?js$/i],
  ['test-harness', /(^|\/)(?:(?:test|tests)\/(?:helpers|harness|setup|support)(?:\/|\.)|(?:test-harness|test-setup|test-utils|test-helpers)\.[cm]?js$)/i],
];

function changeReasons(changes, fullSuiteOn) {
  const reasons = [];
  for (const { status, path, from } of changes) {
    if (status === 'R' || status === 'D') {
      reasons.push({ code: status === 'R' ? 'rename' : 'deletion', path, from });
    } else if (!['A', 'M', '?'].includes(status)) {
      reasons.push({ code: 'unsupported-change', path, from, detail: status });
    }
    for (const changedPath of [path, from].filter(Boolean)) {
      for (const [code, pattern] of riskyPaths) {
        if (pattern.test(changedPath)) reasons.push({ code, path: changedPath });
      }
      for (const glob of fullSuiteOn) {
        if (posix.matchesGlob(changedPath, glob)) {
          reasons.push({ code: 'policy-full-suite', path: changedPath, detail: glob });
        }
      }
    }
  }
  return reasons;
}

function reverseEdges(edges) {
  const reverse = new Map();
  for (const [reader, dependency] of edges) {
    if (!reverse.has(dependency)) reverse.set(dependency, new Set());
    reverse.get(dependency).add(reader);
  }
  return reverse;
}

function reachChecks(start, reverse, checksByPath) {
  const queue = [start];
  const previous = new Map([[start, null]]);
  const found = [];
  for (const path of queue) {
    for (const check of checksByPath.get(path) ?? []) {
      const via = [];
      for (let step = path; step !== null; step = previous.get(step)) via.push(step);
      found.push([check, via]);
    }
    for (const reader of [...(reverse.get(path) ?? [])].sort()) {
      if (previous.has(reader)) continue;
      previous.set(reader, path);
      queue.push(reader);
    }
  }
  return found;
}

function isProviderResult(provider) {
  if (!provider || typeof provider.version !== 'string' || !provider.version.trim() ||
      !Array.isArray(provider.edges) || !Array.isArray(provider.issues)) return false;

  for (const edge of provider.edges) {
    if (!Array.isArray(edge) || edge.length !== 2 || !isRepoPath(edge[0]) || !isRepoPath(edge[1])) {
      return false;
    }
  }
  for (const issue of provider.issues) {
    if (!issue || typeof issue.code !== 'string' || !issue.code.trim() ||
        (issue.path !== undefined && !isRepoPath(issue.path)) ||
        (issue.from !== undefined && !isRepoPath(issue.from)) ||
        (issue.detail !== undefined && typeof issue.detail !== 'string')) return false;
    for (const paths of [issue.via, issue.checks]) {
      if (paths !== undefined && (!Array.isArray(paths) || !paths.every(isRepoPath))) return false;
    }
  }
  return true;
}

export function createPlan({ changeSet, checks, providers, policy = {}, scope, isolatedEvidence = new Map() }) {
  const { inventory, rules, fullSuiteOn } = normalizeConfig(checks, policy);
  const { changes, refs, issues, digest } = changeSet;
  const fallback = [...issues, ...changeReasons(changes, fullSuiteOn)];
  if (!Array.isArray(providers)) {
    fallback.push({ code: 'invalid-provider' });
    providers = [];
  }
  if (!providers.length && !fallback.length) fallback.push({ code: 'missing-provider' });
  const validProviders = [];
  const edges = [];
  for (const provider of providers) {
    if (!isProviderResult(provider)) {
      fallback.push({ code: 'invalid-provider' });
      continue;
    }
    validProviders.push(provider);
    for (const edge of provider.edges) edges.push(edge);
    for (const issue of provider.issues) fallback.push(issue);
  }

  const reverse = reverseEdges(edges);
  const potentialReverse = scope && reverseEdges(validProviders.flatMap(({ potentialEdges = [] }) => potentialEdges));
  const readCandidates = scope && reverseEdges(validProviders.flatMap(({ potentialReads = [] }) => potentialReads));
  const alwaysPaths = new Set(inventory.filter(({ always }) => always).map(({ path }) => path));
  const checksByPath = new Map();
  const selected = new Map();
  for (const check of inventory) {
    if (!checksByPath.has(check.path)) checksByPath.set(check.path, []);
    checksByPath.get(check.path).push(check);
    if (check.always && !isolatedEvidence.has(check.path)) selected.set(check.id, [{ code: 'always-run' }]);
  }

  const outsideScope = scope && sortedReasons(validProviders.flatMap(({ outsideScope = [] }) => outsideScope).map((reason) => {
    const matches = reachChecks(reason.from ?? reason.path, potentialReverse, checksByPath);
    return { ...reason, checks: reason.checks ?? [...new Set(matches.map(([check]) => check.path))].sort() };
  }));
  const discovery = Boolean(scope?.discovery?.length);
  if (discovery) {
    const retained = new Set();
    for (const issue of outsideScope) {
      if (!issue.checks.length || !issue.checks.every((path) => checksByPath.has(path))) {
        fallback.push({ ...issue, code: 'scope-unattributed-dependency' });
        continue;
      }
      for (const path of issue.checks) {
        if (retained.has(path) || isolatedEvidence.has(path)) continue;
        retained.add(path);
        for (const check of checksByPath.get(path)) {
          addReason(check.id, { code: 'unverified-dependency', from: issue.from ?? issue.path,
            detail: issue.detail ?? issue.code });
        }
      }
    }
  }

  if (!fallback.length) {
    for (const path of [...new Set(changes.map((change) => change.path))].sort()) {
      const reached = new Set();
      const readRoots = [];
      for (const [check, via] of reachChecks(path, reverse, checksByPath)) {
        addReason(check.id, { code: via.length === 1 ? 'changed-check' : 'import', path, via });
        reached.add(check.path);
      }
      for (const { glob, readers } of rules) {
        if (!posix.matchesGlob(path, glob)) continue;
        readRoots.push(...readers);
        for (const reader of readers) {
          const matches = reachChecks(reader, reverse, checksByPath);
          if (!matches.length) fallback.push({ code: 'unmapped-read', path, from: reader, detail: glob });
          for (const [check, via] of matches) {
            addReason(check.id, { code: 'read-rule', path, detail: glob, via: [...via, path] });
            reached.add(check.path);
          }
        }
      }
      if (discovery) {
        for (const reader of readCandidates.get(path) ?? []) {
          for (const [check, via] of reachChecks(reader, reverse, checksByPath)) {
            addReason(check.id, { code: 'literal-read', path, via: [...via, path] });
            reached.add(check.path);
          }
        }
      } else if (potentialReverse) {
        const declared = new Set(scope.impacts.get(path));
        for (const checkPath of declared) {
          if (isolatedEvidence.has(checkPath)) {
            for (const check of checksByPath.get(checkPath)) {
              addReason(check.id, { code: 'isolated-check-impact', path, from: checkPath });
            }
          }
          if (!alwaysPaths.has(checkPath) && !reached.has(checkPath)) {
            fallback.push({ code: 'scope-unverified-impact', path, from: checkPath });
          }
        }
        for (const start of new Set([path, ...readRoots, ...(readCandidates.get(path) ?? [])])) {
          for (const [check, via] of reachChecks(start, potentialReverse, checksByPath)) {
            if (isolatedEvidence.has(check.path)) {
              addReason(check.id, { code: 'isolated-check-impact', path, via });
            }
            if (check.always && declared.has(check.path)) {
              reached.add(check.path);
            } else if (!check.always && !declared.has(check.path)) {
              fallback.push({ code: 'scope-undeclared-impact', path, from: check.path,
                via: start === path ? via : [...via, path] });
            }
          }
        }
      }
      if (!reached.size) fallback.push({ code: 'unmapped-change', path });
    }
  }

  function addReason(id, reason) {
    if (!selected.has(id)) selected.set(id, []);
    selected.get(id).push(reason);
  }

  const causes = sortedReasons(fallback);
  const selectedChecks = inventory
    .filter(({ id }) => causes.length || selected.has(id))
    .map(({ id, path }) => ({
      id, path,
      reasons: causes.length ? [{ code: 'full-suite' }] : sortedReasons(selected.get(id)),
    }));
  const scopedAudit = scope && {
    version: 1,
    auditedAt: scope.auditedAt,
    ...(isolatedEvidence.size && !causes.length && {
      isolatedOmissions: sortedReasons(inventory.filter(({ id, path }) =>
        !selected.has(id) && isolatedEvidence.has(path)).map(({ path }) => isolatedEvidence.get(path))),
    }),
    outsideScope,
  };
  return {
    version: 1,
    refs: Object.fromEntries(Object.entries(refs).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    fingerprint: fingerprint([
      1, refs, digest, process.version, inventory, rules, fullSuiteOn,
      validProviders.map(({ version }) => version).sort(), edges.map((edge) => JSON.stringify(edge)).sort(),
      selectedChecks, causes, ...(scopedAudit ? [scopedAudit] : []),
    ]),
    mode: causes.length ? 'full' : 'selected',
    totalChecks: inventory.length,
    fallback: causes,
    selectedChecks,
    ...(scopedAudit && { scope: scopedAudit }),
  };
}
