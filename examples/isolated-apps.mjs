import { createPlan } from 'auspex';

// Each app and its checks live under one directory. The inventory covers every
// app, and apps and checks have no dependencies on other app directories.
function selectAppChecks(path, checks) {
  const app = /^apps\/[^/]+\//.exec(path)?.[0];
  if (!app) return [];
  return checks.filter((check) => check.path.startsWith(app));
}

function appProvider(changes, checks) {
  const edges = [];
  const issues = [];
  for (const { path } of changes) {
    const affected = selectAppChecks(path, checks);
    if (!affected.length) issues.push({ code: 'unowned-path', path });
    for (const check of affected) edges.push([check.path, path]);
  }
  return { version: 'isolated-apps@1', edges, issues };
}

const checks = [
  { id: 'notes', path: 'apps/notes/check.py' },
  { id: 'calendar', path: 'apps/calendar/check.py' },
  { id: 'smoke', path: 'checks/smoke.py', always: true },
];
const path = process.argv[2] ?? 'apps/notes/format.py';
const changes = [{ status: 'M', path }];
const changeSet = { refs: { mode: 'example' }, changes, issues: [], digest: 'example' };
const providers = [appProvider(changes, checks)];

console.log(JSON.stringify(createPlan({ changeSet, checks, providers }), null, 2));
