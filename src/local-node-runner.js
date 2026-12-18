import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { run } from 'node:test';
import { isRepoPath } from './planner.js';

function testPaths(paths) {
  return Array.isArray(paths) && new Set(paths).size === paths.length && paths.every((path) =>
    isRepoPath(path) && !path.startsWith('-') && !/[:*?()[\]{}\\\x00-\x1f\x7f]|(?:^|\/)(?:\.git|node_modules)(?:\/|$)/i.test(path));
}

// Keep ownership of the stream so a reporting error cannot leave a group
// running while the complete suite starts.
export async function runNodeTestGroup({ paths, concurrency, signal, onEvent }) {
  if (!testPaths(paths) || !paths.length) throw new Error('Expected nonempty, literal Node test paths.');
  const stream = run({ files: paths.map((path) => resolve(path)), concurrency, isolation: 'process', signal });
  let summary;
  let reportingError;
  for await (const event of stream) {
    if (event.type === 'test:summary' && !event.data.file) summary = event.data;
    if (onEvent && !reportingError) {
      try {
        await onEvent(event);
      } catch (error) {
        reportingError = { error };
      }
    }
  }
  if (reportingError) throw reportingError.error;
  if (!summary) throw new Error('Node did not report a complete test result.');
  return summary;
}

function duration(timings, path) {
  const value = timings?.[path];
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

async function runGroup(runFiles, paths, concurrency, signal, group) {
  if (!paths.length) return null;
  try {
    const result = await runFiles({ paths, concurrency, signal, group });
    if (typeof result?.success !== 'boolean') throw new Error('Missing test group result.');
    return result;
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// Call after the consumer verifies the checkout, inventory, and policy.
// Required paths must be guaranteed to run independently of cached receipts.
export async function runLocalNodeChecks({
  plan, readSnapshot, runFull, runFiles = runNodeTestGroup, inventory, required,
  early = [], timings = {}, concurrency = Math.max(1, availableParallelism() - 1), signal,
}) {
  const stopIfAborted = () => signal?.throwIfAborted();
  let earlyRun;
  let laterRun;
  async function full(reason) {
    const [earlyResult, laterResult] = await Promise.all([earlyRun, laterRun]);
    stopIfAborted();
    const result = await runFull({ reason, signal });
    return { mode: 'full', reason, success: result.success === true, result, earlyResult, laterResult };
  }
  async function snapshot() {
    try {
      return await readSnapshot({ signal });
    } catch {
      return null;
    }
  }

  stopIfAborted();
  if (!testPaths(inventory) || !inventory.length || !testPaths(required) || !testPaths(early) ||
      !Number.isSafeInteger(concurrency) || concurrency < 1) return full('invalid-local-run-inputs');
  const known = new Set(inventory);
  const mandatory = new Set(required);
  if (!required.every((path) => known.has(path)) || !early.every((path) => mandatory.has(path))) {
    return full('unverified-early-check');
  }

  const startup = await snapshot();
  stopIfAborted();
  if (typeof startup !== 'string' || !startup) return full('unverified-checkout');
  const first = early.length < concurrency ? early : [];
  earlyRun = runGroup(runFiles, first, first.length, signal, 'early');
  let selection;
  try {
    selection = await plan({ signal });
  } catch {
    return full('local-plan-failed');
  }
  if (signal?.aborted) {
    await earlyRun;
    stopIfAborted();
  }
  if (selection?.mode !== 'selected') return full('local-plan-requires-full-suite');
  const paths = Array.isArray(selection.selectedChecks) && selection.selectedChecks.map((check) => check?.path);
  if (!testPaths(paths) || !paths.length || !paths.every((path) => known.has(path)) ||
      !required.every((path) => paths.includes(path))) return full('invalid-local-selection');
  if (await snapshot() !== startup) return full('checkout-changed-during-local-run');
  if (signal?.aborted) {
    await earlyRun;
    stopIfAborted();
  }
  const remaining = paths.filter((path) => !first.includes(path));
  remaining.sort((a, b) => duration(timings, b) - duration(timings, a) || (a < b ? -1 : a > b ? 1 : 0));
  laterRun = runGroup(runFiles, remaining, concurrency - first.length, signal, 'selected');
  const [earlyResult, laterResult] = await Promise.all([earlyRun, laterRun]);
  stopIfAborted();
  if (earlyResult?.error || laterResult?.error) return full('local-test-runner-failed');
  if (await snapshot() !== startup) return full('checkout-changed-during-local-run');
  stopIfAborted();
  return {
    mode: 'selected',
    success: (!earlyResult || earlyResult.success) && (!laterResult || laterResult.success),
    selectedPaths: paths,
    earlyResult,
    laterResult,
  };
}
