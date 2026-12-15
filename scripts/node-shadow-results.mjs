import { isAbsolute, relative, resolve } from 'node:path';

const categories = new Set(['static-graph', 'runtime-read', 'policy-config', 'diff-range']);
const cancelled = new Set(['cancelledByParent', 'testAborted', 'parentAlreadyFinished']);

export function readResults(root, output) {
  const files = new Set();
  const tests = [];
  const issues = new Set();
  const completed = new Set();
  const wrappers = new Set();
  const testStderr = [];
  let pending = [];
  let parents = [];
  let summary = null;

  function finishFile(file, wrapper = false) {
    // A file can report its tests and then fail at the process boundary.
    if (!files.has(file) || (wrapper ? wrappers.has(file) : completed.has(file))) issues.add('invalid-file-boundary');
    completed.add(file);
    if (wrapper) wrappers.add(file);
    const occurrences = new Map();
    for (const test of pending) {
      const { source, line, column, names } = test;
      const key = JSON.stringify([file, source, line, column, names]);
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);
      tests.push({ id: JSON.stringify([file, source, line, column, names, occurrence]), file, ...test });
    }
    if (parents.length) issues.add('unfinished-test');
    pending = [];
    parents = [];
  }

  for (const line of output.split('\n').filter(Boolean)) {
    let event;
    try { event = JSON.parse(line); } catch { issues.add('invalid-reporter-output'); continue; }
    const { type, name, nesting, skip, todo } = event;
    const file = event.file && relative(root, resolve(root, event.file));
    const wrapper = file && event.line === 1 && event.column === 1 && nesting === 0 &&
      typeof name === 'string' && (isAbsolute(name) ? relative(root, name) : name) === file;
    if (type === 'test:enqueue' && wrapper) files.add(file);
    if (type === 'test:stderr') testStderr.push({ file, message: event.message });
    if (type === 'test:start' && !wrapper) {
      if (parents.length !== nesting) issues.add('invalid-test-start');
      parents[nesting] = name;
    }
    if (type === 'test:pass' || type === 'test:fail') {
      const error = event.details?.error;
      if (!wrapper && (parents.length !== nesting + 1 || parents.pop() !== name)) {
        issues.add('invalid-test-end');
      }
      const status = skip ? 'skip' : todo ? 'todo' : type === 'test:pass' ? 'pass' :
        error?.type === 'subtestsFailed' ? 'subtests-failed' :
          cancelled.has(error?.type) ? 'cancelled' : 'fail';
      pending.push({
        source: file ?? null, line: event.line ?? null, column: event.column ?? null,
        names: [...parents, name], kind: wrapper ? 'file' : event.details?.type ?? 'test',
        status, ...(skip || todo ? { reason: skip || todo } : {}), ...(error ? { error } : {}),
      });
      if (wrapper) finishFile(file, true);
    }
    if (type === 'test:summary') {
      if (file) finishFile(file);
      else {
        if (summary) issues.add('duplicate-summary');
        summary = { success: event.success, counts: event.counts };
      }
    }
  }
  if (!summary) issues.add('missing-summary');
  if (!files.size || files.size !== completed.size || pending.length) issues.add('incomplete-files');
  if (summary && summary.counts.tests + summary.counts.suites !== tests.length) issues.add('incomplete-test-results');
  return { files: [...files].sort(), tests, summary, issues: [...issues], testStderr };
}

export function compareRuns(fullRuns, shadowRuns, selected, evidence, subset) {
  const full = fullRuns[0];
  const shadow = shadowRuns[0];
  const shadowById = new Map(shadow.tests.map((test) => [test.id, test]));
  const outsidePlan = new Map();
  if (selected) {
    for (const [index, run] of fullRuns.entries()) {
      for (const { id, file, status } of run.tests) {
        if (status !== 'fail' || selected.has(file)) continue;
        if (!outsidePlan.has(id)) outsidePlan.set(id, []);
        outsidePlan.get(id).push({ attempt: index + 1, verified: run.verified });
      }
    }
  }
  const matchedFailures = full.tests.filter(({ id, status }) => status === 'fail' && shadowById.get(id)?.status === 'fail')
    .map(({ id }) => id);
  const flakes = [];
  const flakyIds = new Set();
  for (const [mode, attempts] of [['full', fullRuns], ['shadow', shadowRuns]]) {
    const outcomes = new Map();
    for (const run of attempts.filter(({ verified }) => verified)) {
      for (const { id, status } of run.tests) {
        if (!outcomes.has(id)) outcomes.set(id, new Set());
        outcomes.get(id).add(status);
      }
    }
    for (const [id, statuses] of outcomes) {
      if (statuses.has('fail') && statuses.has('pass')) {
        flakes.push({ mode, id });
        if (mode === 'full') flakyIds.add(id);
      }
    }
  }
  const fullById = new Map(full.tests.map((test) => [test.id, test]));
  const differences = [];
  for (const id of new Set([...fullById.keys(), ...shadowById.keys()])) {
    const a = fullById.get(id);
    const b = shadowById.get(id);
    if ((!subset || selected?.has((a ?? b).file)) && a?.status !== b?.status) {
      differences.push({ id, full: a?.status ?? null, shadow: b?.status ?? null });
    }
  }
  const comparable = subset && full.verified && shadow.verified &&
    differences.every(({ full, shadow }) => full !== null && shadow !== null);
  const failuresOutsidePlan = selected ? [...outsidePlan].map(([id, failures]) => {
    const finding = evidence.find((entry) => entry?.id === id && categories.has(entry.category) &&
      typeof entry.detail === 'string' && entry.detail.trim());
    const reproduced = failures.filter(({ verified }) => verified).length >= 2;
    let status = 'unverified';
    if (!subset) status = 'full-fallback';
    else if (comparable && flakyIds.has(id)) status = 'flake';
    else if (comparable && reproduced) status = 'reproduced';
    return { id, status, failures, explanation: finding ?? null };
  }) : null;
  const unmatchedEvidence = evidence.filter((entry) =>
    !failuresOutsidePlan?.some(({ explanation }) => explanation === entry));
  return { comparable, matchedFailures, failuresOutsidePlan, flakes, differences, unmatchedEvidence };
}
