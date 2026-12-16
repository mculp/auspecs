import { readFileSync } from 'node:fs';

const baseline = { jobs: 137, minutes: 723 };
const kinds = ['suite', 'planner', 'retry', 'audit', 'other'];

function tally(rows, knownJobs) {
  if (!Array.isArray(rows)) throw new Error('Each ledger must be an array of jobs.');
  const seen = new Set();
  const byKind = Object.fromEntries(kinds.map((kind) => [kind, { jobs: 0, minutes: 0 }]));
  let minutes = 0;
  for (const row of rows) {
    if (!row || Object.keys(row).length !== 3) throw new Error('Expected only id, kind and seconds per job.');
    const { id, kind, seconds } = row;
    if (typeof id !== 'string' || !id.trim() || id.trim() !== id || !kinds.includes(kind) ||
        !Number.isFinite(seconds) || seconds < 0 || !Number.isSafeInteger(Math.ceil(seconds / 60))) {
      throw new Error('Invalid job ID, kind or elapsed seconds.');
    }
    const known = knownJobs.get(id);
    if (known && (known.seconds !== seconds || known.kind !== kind)) {
      throw new Error(`Conflicting records for job ${JSON.stringify(id)}.`);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    knownJobs.set(id, row);
    const rounded = seconds === 0 ? 0 : Math.max(1, Math.ceil(seconds / 60));
    minutes += rounded;
    byKind[kind].jobs++;
    byKind[kind].minutes += rounded;
  }
  if (!Number.isSafeInteger(minutes)) throw new Error('Total minutes exceed the safe integer range.');
  return { jobs: seen.size, minutes, byKind };
}

try {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/ci-minutes.mjs LEDGER.json');
  const ledger = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (!ledger || Object.keys(ledger).length !== 2) throw new Error('Expected stock and candidate ledgers.');
  const knownJobs = new Map();
  const stock = tally(ledger.stock, knownJobs);
  const candidate = tally(ledger.candidate, knownJobs);
  console.log(JSON.stringify({ baseline, stock, candidate,
    netSavedMinutes: stock.minutes - candidate.minutes,
    savedAgainstBaselineMinutes: baseline.minutes - candidate.minutes,
  }, null, 2));
} catch (error) {
  console.error(`auspex ci-minutes: ${error.message}`);
  process.exitCode = 1;
}
