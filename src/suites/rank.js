const common = new Set(['test', 'tests', 'spec', 'specs', 'src', 'lib', 'app', 'index', 'js', 'ts', 'jsx', 'tsx',
  'mjs', 'cjs', 'rb', 'py']);

function words(path) {
  return new Set(path.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
    .filter((word) => word && !common.has(word)));
}

function overlap(a, b) {
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  const total = a.size + b.size - shared;
  return total ? shared / total : 0;
}

// Orders tests by how likely they are to fail for this change. Past failures on the same files count most,
// then how often the test fails at all, then shared words in the paths. Ties break on the path.
export function rankTests({ tests, changes, history, suite }) {
  const changed = new Set(changes);
  const changedWords = changes.map(words);
  const failures = new Map();
  let runs = 0;
  for (const entry of history) {
    const failed = entry.suites?.[suite]?.failed;
    if (!Array.isArray(failed)) continue;
    runs += 1;
    const together = overlap(changed, new Set(entry.changes));
    for (const path of failed) {
      const past = failures.get(path) ?? { count: 0, together: 0 };
      failures.set(path, { count: past.count + 1, together: Math.max(past.together, together) });
    }
  }
  return tests.map((path) => {
    const past = failures.get(path) ?? { count: 0, together: 0 };
    const own = words(path);
    const named = changedWords.reduce((best, other) => Math.max(best, overlap(own, other)), 0);
    const score = 4 * past.together + 2 * (runs ? past.count / runs : 0) + named;
    return { path, score: Math.round(score * 1e6) / 1e6 };
  }).sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));
}
