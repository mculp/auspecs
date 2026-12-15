#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readChangeSet, repositoryRoot } from '../src/git.js';
import { nodeImportGraph } from '../src/node-graph.js';
import { createPlan } from '../src/planner.js';

const usage = 'Usage: auspex [--dry | --json] [--root DIR] [--config FILE] [--base REF] [--at REF]';

function describe({ code, path, from, detail, via }) {
  const reason = [code.replaceAll('-', ' ')];
  if (from) reason.push(JSON.stringify(from), '→');
  if (path) reason.push(JSON.stringify(path));
  if (detail) reason.push(`(${JSON.stringify(detail)})`);
  if (via?.length > 1) reason.push(`via ${via.map((part) => JSON.stringify(part)).join(' → ')}`);
  return reason.join(' ');
}

function dry(plan) {
  const lines = [
    `Plan: ${plan.selectedChecks.length}/${plan.totalChecks} checks${plan.mode === 'full' ? ' (full suite)' : ''}`,
    `Range: ${plan.refs.mergeBase ?? '?'}..${plan.refs.head ?? '?'} (${plan.refs.mode})`,
  ];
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
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (values.dry && values.json) throw new Error('Choose one of --dry and --json.');

  const root = repositoryRoot(values.root ?? process.cwd());
  const configPath = resolve(root, values.config ?? 'auspex.json');
  const configBytes = readFileSync(configPath, 'utf8');
  const config = JSON.parse(configBytes);
  if (!config || !Array.isArray(config.checks) || !config.checks.length ||
      Object.keys(config).some((key) => !['checks', 'policy'].includes(key))) {
    throw new Error('The config needs a nonempty checks array and may include a policy.');
  }
  const { checks, policy } = config;
  const changeSet = readChangeSet(root, values);
  const providers = [];
  if (!changeSet.issues.length) {
    providers.push(await nodeImportGraph({ root, checks, files: changeSet.files }));
    const recheck = readChangeSet(root, values);
    if (recheck.issues.length || recheck.digest !== changeSet.digest ||
        JSON.stringify(recheck.refs) !== JSON.stringify(changeSet.refs)) {
      changeSet.issues.push({ code: 'worktree-changed-during-planning' });
    }
  }
  const configPaths = new Set([configPath, realpathSync(configPath)].map((path) => relative(root, path)));
  for (const path of configPaths) {
    if (changeSet.changes.some((change) => change.path === path || change.from === path)) {
      changeSet.issues.push({ code: 'selector-policy', path });
    }
  }
  if (readFileSync(configPath, 'utf8') !== configBytes) {
    throw new Error('The check inventory or policy changed during planning. Retry.');
  }
  const plan = createPlan({ changeSet, checks, policy, providers });
  console.log(values.json ? JSON.stringify(plan, null, 2) : dry(plan));
}

try {
  await main();
} catch (error) {
  console.error(`auspex: ${error.message}`);
  process.exitCode = 1;
}
