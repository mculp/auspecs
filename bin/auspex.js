#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readCIEvidence } from '../src/ci-event.js';
import { readChangeSet, repositoryRoot } from '../src/git.js';
import { recordIsolatedCheck, verifyIsolatedChecks } from '../src/isolated-checks.js';
import { nodeImportGraph } from '../src/node-graph.js';
import { createPlan } from '../src/planner.js';
import { relativeGitPath } from '../src/repo-path.js';
import { ciScopedImportGraph, readScope, scopedImportGraph } from '../src/scope.js';
import { commands, main as suiteCommand } from '../src/suites/cli.js';

const usage = 'Usage: auspecs [--dry | --json] [--root DIR] [--config FILE] ' +
  '[--base REF] [--at REF] [--use-isolated-checks [--isolated-cache DIR]]\n       or: auspecs [--dry | --json] [--root DIR] [--config FILE] ' +
  '--ci-event EVENT.json --ci-context CONTEXT.json' +
  '\n       or: auspecs [--root DIR] --record-isolated-check TEST --inputs INPUTS.json [--isolated-cache DIR]' +
  '\n       or: auspecs run --help';
const implementation = [
  import.meta.url,
  ...['ci-event.js', 'git.js', 'isolated-cache.js', 'isolated-checks.js', 'isolated-loopback.js', 'node-graph.js', 'planner.js', 'repo-path.js', 'scope.js']
    .map((file) => new URL(`../src/${file}`, import.meta.url)),
];

function flagChangedFiles(changeSet, root, files, code) {
  const changedPaths = new Set(changeSet.changes.flatMap(({ path, from }) => from ? [path, from] : [path]));
  const paths = new Set(files.map((file) => relativeGitPath(root, file)));
  const identities = new Set(files.map((file) => fileIdentity(file).key));
  if (identities.delete(null) && changedPaths.size) {
    changeSet.issues.push({ code: 'selector-identity-uncertain', detail: code });
  }
  for (const path of changedPaths) {
    if (paths.has(path)) {
      changeSet.issues.push({ code, path });
      continue;
    }
    const { key, error } = fileIdentity(resolve(root, path));
    if (error) changeSet.issues.push({ code: 'selector-identity-uncertain', path, detail: error });
    if (identities.has(key)) changeSet.issues.push({ code, path });
  }
}

function fileIdentity(path) {
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return { key: stat?.isFile() && stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : null };
  } catch (error) {
    return { key: null, error: error.code === 'ENOTDIR' ? undefined : (error.code ?? 'stat-failure') };
  }
}

function describe({ code, path, from, detail, via, checks }) {
  const reason = [code.replaceAll('-', ' ')];
  if (from) reason.push(JSON.stringify(from), '→');
  if (path) reason.push(JSON.stringify(path));
  if (detail) reason.push(`(${JSON.stringify(detail)})`);
  if (via?.length > 1) reason.push(`via ${via.map((part) => JSON.stringify(part)).join(' → ')}`);
  if (checks?.length) reason.push(`for ${checks.map((check) => JSON.stringify(check)).join(', ')}`);
  return reason.join(' ');
}

function dry(plan) {
  const lines = [
    `Plan: ${plan.selectedChecks.length}/${plan.totalChecks} checks${plan.mode === 'full' ? ' (full suite)' : ''}`,
    `Range: ${plan.refs.mergeBase ?? '?'}..${plan.refs.head ?? '?'} (${plan.refs.mode})`,
  ];
  if (plan.scope) {
    lines.push(`Audited scope: ${plan.scope.auditedAt}`);
    for (const reason of plan.scope.isolatedOmissions ?? []) lines.push(`Omitted: ${describe(reason)}`);
    for (const reason of plan.scope.outsideScope) lines.push(`Outside scope: ${describe(reason)}`);
  }
  for (const reason of plan.fallback) lines.push(`Fallback: ${describe(reason)}`);
  for (const { id, path, reasons } of plan.selectedChecks) {
    lines.push(`- ${JSON.stringify(id)} (${JSON.stringify(path)}) — ${reasons.map(describe).join(', ')}`);
  }
  return lines.join('\n');
}

async function main() {
  const { values } = parseArgs({
    options: {
      dry: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      root: { type: 'string' },
      config: { type: 'string' },
      base: { type: 'string' },
      at: { type: 'string' },
      'use-isolated-checks': { type: 'boolean' },
      'isolated-cache': { type: 'string' },
      'record-isolated-check': { type: 'string' },
      inputs: { type: 'string' },
      'ci-event': { type: 'string' },
      'ci-context': { type: 'string' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (values.dry && values.json) throw new Error('Choose one of --dry and --json.');
  const ciMode = values['ci-event'] !== undefined || values['ci-context'] !== undefined;
  if (ciMode && (values.base !== undefined || values.at !== undefined)) {
    throw new Error('CI event planning supplies the base and tested commit.');
  }

  const root = repositoryRoot(values.root ?? process.cwd(), { offline: ciMode });
  if (values['record-isolated-check'] !== undefined || values.inputs !== undefined) {
    if (!values['record-isolated-check'] || !values.inputs ||
        Object.keys(values).some((key) => !['root', 'record-isolated-check', 'inputs', 'isolated-cache'].includes(key))) {
      throw new Error('Recording accepts --record-isolated-check, --inputs, --root and --isolated-cache.');
    }
    const changeSet = readChangeSet(root, { base: 'HEAD', at: 'HEAD', sameCommitCheckout: true });
    const spec = JSON.parse(readFileSync(values.inputs, 'utf8'));
    const proof = recordIsolatedCheck(root, changeSet, values['record-isolated-check'], spec, values['isolated-cache']);
    console.log(JSON.stringify(proof, null, 2));
    return;
  }
  const configPath = resolve(root, values.config ?? 'auspex.json');
  const configTarget = realpathSync(configPath);
  const configBytes = readFileSync(configPath);
  const config = JSON.parse(configBytes.toString('utf8'));
  if (!config || !Array.isArray(config.checks) || !config.checks.length ||
      Object.keys(config).some((key) => !['checks', 'policy', 'scope'].includes(key))) {
    throw new Error('The config needs a nonempty checks array and may include policy and scope.');
  }
  const { checks, policy } = config;
  let scope;
  let scopeIssue;
  if (Object.hasOwn(config, 'scope')) {
    try {
      scope = readScope(config.scope, checks);
    } catch (error) {
      scopeIssue = { code: 'scope-invalid', detail: error.message };
    }
  }
  const gitOptions = { ...values, auditedAt: scope?.auditedAt, configPath: relativeGitPath(root, configTarget) };
  function readChanges() {
    const ci = ciMode ? readCIEvidence(root, values['ci-event'], values['ci-context'], configBytes) : undefined;
    return readChangeSet(root, { ...gitOptions, ci });
  }
  const changeSet = readChanges();
  if (scopeIssue) changeSet.issues.push(scopeIssue);
  if (ciMode && scope?.discovery.length) changeSet.issues.push({ code: 'scope-discovery-local-only' });
  const watched = changeSet.ciScope
    ? { changes: [...changeSet.changes, ...changeSet.ciScope.head], issues: changeSet.issues }
    : changeSet;
  flagChangedFiles(watched, root, [configPath, configTarget], 'selector-policy');
  flagChangedFiles(watched, root, implementation.map(fileURLToPath), 'selector-implementation');
  const providers = [];
  if (!changeSet.issues.length) {
    if (changeSet.ciScope) {
      const { provider, issues } = await ciScopedImportGraph({ root, scope, changeSet, checks, policy });
      providers.push(provider);
      changeSet.issues.push(...issues);
    } else {
      providers.push(scope
        ? await scopedImportGraph({ root, scope, changeSet, policy })
        : await nodeImportGraph({ root, checks, files: changeSet.files }));
    }
    const recheck = readChanges();
    if (recheck.issues.length || recheck.digest !== changeSet.digest ||
        JSON.stringify(recheck.refs) !== JSON.stringify(changeSet.refs)) {
      changeSet.issues.push({ code: 'worktree-changed-during-planning' });
    }
  }
  if (!readFileSync(configPath).equals(configBytes)) {
    throw new Error('The check inventory or policy changed during planning. Retry.');
  }
  const isolatedEvidence = !ciMode && values['use-isolated-checks'] && !changeSet.issues.length
    ? verifyIsolatedChecks(root, changeSet, scope, values['isolated-cache']) : undefined;
  const plan = createPlan({ changeSet, checks, policy, providers, scope, isolatedEvidence });
  console.log(values.json ? JSON.stringify(plan, null, 2) : dry(plan));
}

const suite = commands.includes(process.argv[2]);
try {
  await (suite ? suiteCommand(process.argv.slice(2)) : main());
} catch (error) {
  console.error(`auspecs: ${error.message}`);
  process.exitCode = suite ? 2 : 1;
}
