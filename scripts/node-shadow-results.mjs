import platformPath from 'node:path';
import { relativeGitPath } from '../src/repo-path.js';

const categories = new Set(['static-graph', 'runtime-read', 'policy-config', 'diff-range']);
const cancelled = new Set(['cancelledByParent', 'testAborted', 'parentAlreadyFinished']);

export function readResults(root, output, pathApi = platformPath) {
  const tests = [];
  const files = new Set();
  const issues = new Set();
  const identityIssues = [];
  const testStderr = [];
  const summaries = new Map();
  const enqueues = new Map();
  const completions = new Map();
  const userBoundaries = new Map();
  const wrappers = new Set();
  const fileResults = [];
  let pending = [];
  let parents = [];
  let siblings = new Map();
  let summary = null;
  let reported = 0;
  const normalize = (path) => typeof path === 'string' && relativeGitPath(root, pathApi.resolve(root, path), pathApi);
  const events = output.split('\n').filter(Boolean).flatMap((line) => {
    try {
      const event = JSON.parse(line);
      if (typeof event?.type !== 'string') throw new Error('Invalid event');
      return [{ ...event, gitFile: normalize(event.file) || null }];
    } catch {
      issues.add('invalid-reporter-output');
      return [];
    }
  });

  for (const [index, event] of events.entries()) {
    if (event.type !== 'test:summary' || !event.file) continue;
    if (!event.gitFile || summaries.has(event.gitFile)) issues.add('invalid-file-boundary');
    summaries.set(event.gitFile, index);
  }

  function definition(event) {
    return [event.gitFile, event.line ?? null, event.column ?? null, event.name];
  }

  function frame(event, seen) {
    const location = definition(event);
    const key = JSON.stringify(location);
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    return { key, definition: [...location, occurrence], children: new Map() };
  }

  function finishFile(file) {
    if (files.has(file)) {
      if (pending.length || parents.length) issues.add('invalid-file-boundary');
      return;
    }
    files.add(file);
    for (const { definitions, ancestors, ...test } of pending) {
      const ambiguous = ancestors.some(({ seen, key }) => seen.get(key) > 1);
      const id = JSON.stringify([file, definitions]);
      if (ambiguous) identityIssues.push(id);
      tests.push({ id, file, definitions, ...test });
    }
    if (parents.length) issues.add('unfinished-test');
    pending = [];
    parents = [];
    siblings = new Map();
  }

  for (const [index, event] of events.entries()) {
    const { type, name, nesting, gitFile: file, details, skip, todo } = event;
    const candidate = file && event.line === 1 && event.column === 1 && nesting === 0 && normalize(name) === file;
    if (type === 'test:enqueue' && candidate) enqueues.set(file, (enqueues.get(file) ?? 0) + 1);
    if (type === 'test:complete' && candidate) {
      if (!completions.has(file)) completions.set(file, []);
      completions.get(file).push(details);
    }
    if (type === 'test:stderr') testStderr.push({ file, message: event.message });

    // Isolated children report their ordered tests before their own summary.
    // The parent can report a file wrapper when that summary is absent or after it.
    const wrapper = candidate && (!summaries.has(file) || index > summaries.get(file));
    if (type === 'test:start' && !wrapper) {
      if (parents.length !== nesting) issues.add('invalid-test-start');
      const seen = parents.at(-1)?.children ?? siblings;
      parents[nesting] = { ...frame(event, seen), seen };
    }
    if (type === 'test:pass' || type === 'test:fail') {
      reported++;
      const error = details?.error;
      if (wrapper) {
        if (wrappers.has(file)) issues.add('invalid-file-boundary');
        wrappers.add(file);
        finishFile(file);
        continue;
      }

      const hook = type === 'test:fail' && error?.type === 'hookFailed' && nesting === 0 && !parents.length;
      // Node names the standalone root after() event with its absolute source file.
      const hookEvent = hook && normalize(name) === file ? { ...event, name: 'after hook' } : event;
      const leaf = hook ? { ...frame(hookEvent, siblings), seen: siblings } : parents.pop();
      if (!leaf || (!hook && (parents.length !== nesting || leaf.key !== JSON.stringify(definition(event))))) {
        issues.add('invalid-test-end');
        continue;
      }
      if (!file) issues.add('unverified-test-source');
      if (candidate && !hook) {
        if (!userBoundaries.has(file)) userBoundaries.set(file, []);
        userBoundaries.get(file).push({ passed: type === 'test:pass', errorType: error?.type });
      }
      const ancestors = [...parents, leaf];
      const status = skip ? 'skip' : todo ? 'todo' : type === 'test:pass' ? 'pass' :
        error?.type === 'subtestsFailed' ? 'subtests-failed' :
          cancelled.has(error?.type) ? 'cancelled' : 'fail';
      pending.push({
        source: file, line: event.line ?? null, column: event.column ?? null,
        names: ancestors.map(({ definition }) => definition[3]),
        definitions: ancestors.map(({ definition }) => definition), ancestors,
        kind: hook ? 'hook' : details?.type ?? 'test',
        status, ...(skip || todo ? { reason: skip || todo } : {}), ...(error ? { error } : {}),
      });
    }
    if (type === 'test:summary') {
      if (file) finishFile(file);
      else if (!event.file) {
        if (summary) issues.add('duplicate-summary');
        summary = { success: event.success, counts: event.counts };
      }
    }
  }

  for (const file of new Set([...files, ...enqueues.keys(), ...completions.keys()])) {
    const completed = completions.get(file) ?? [];
    const nested = userBoundaries.get(file) ?? [];
    for (const { passed, errorType } of nested) {
      const index = completed.findIndex((details) => details?.passed === passed && details.error?.type === errorType &&
        details.error?.exitCode === undefined && details.error?.signal === undefined);
      if (index === -1) issues.add('invalid-file-boundary');
      else completed.splice(index, 1);
    }
    const expected = Number(files.has(file));
    if ((enqueues.get(file) ?? 0) - nested.length !== expected || completed.length !== expected) {
      issues.add('invalid-file-boundary');
    }
    if (!expected || completed.length !== 1) continue;
    const [{ passed, error }] = completed;
    if (typeof passed !== 'boolean') issues.add('invalid-file-boundary');
    const status = passed ? 'pass' : error?.type === 'subtestsFailed' ? 'subtests-failed' : 'fail';
    fileResults.push({
      id: JSON.stringify(['file', file]), file, kind: 'file', status,
      exit: passed ? 0 : error?.exitCode ?? null, signal: error?.signal ?? null, ...(error ? { error } : {}),
    });
  }
  if (!summary) issues.add('missing-summary');
  if (!files.size || pending.length || parents.length || fileResults.length !== files.size) issues.add('incomplete-files');
  if (summary && summary.counts.tests + summary.counts.suites !== reported) issues.add('incomplete-test-results');
  return { files: [...files].sort(), tests, fileResults, summary, issues: [...issues], identityIssues, testStderr };
}

export function compareRuns(fullRuns, shadowRuns, selected, evidence, subset, stableInputs = true) {
  const full = fullRuns[0];
  const shadow = shadowRuns[0];
  const observations = (run) => run ? [...run.tests, ...run.fileResults] : [];
  const comparableIdentities = [...fullRuns, ...shadowRuns].every(({ identityIssues }) => !identityIssues.length);
  const verifiedPair = stableInputs && comparableIdentities && Boolean(full?.verified && shadow?.verified);
  const shadowById = new Map(observations(shadow).map((test) => [test.id, test]));
  const outsidePlan = new Map();
  if (selected) {
    for (const [index, run] of fullRuns.entries()) {
      for (const { id, file, status } of observations(run)) {
        if (status !== 'fail' || selected.has(file)) continue;
        if (!outsidePlan.has(id)) outsidePlan.set(id, []);
        outsidePlan.get(id).push({ attempt: index + 1, verified: run.verified });
      }
    }
  }
  const matchedFailures = verifiedPair ? observations(full)
    .filter(({ id, status }) => status === 'fail' && shadowById.get(id)?.status === 'fail').map(({ id }) => id) : [];
  const flakes = [];
  const flakyIds = new Set();
  for (const [mode, attempts] of [['full', fullRuns], ['shadow', shadowRuns]]) {
    const outcomes = new Map();
    for (const run of attempts.filter(({ verified }) => stableInputs && comparableIdentities && verified)) {
      for (const { id, status } of observations(run)) {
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
  const fullById = new Map(observations(full).map((test) => [test.id, test]));
  const differences = [];
  for (const id of new Set([...fullById.keys(), ...shadowById.keys()])) {
    const a = fullById.get(id);
    const b = shadowById.get(id);
    if ((!subset || selected?.has((a ?? b).file)) && a?.status !== b?.status) {
      differences.push({ id, full: a?.status ?? null, shadow: b?.status ?? null });
    }
  }
  const comparable = subset && verifiedPair &&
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
  return { comparable, stableInputs, comparableIdentities, matchedFailures, failuresOutsidePlan, flakes, differences, unmatchedEvidence };
}
